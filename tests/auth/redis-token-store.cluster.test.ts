import { describe, it, expect, vi, beforeEach } from "vitest";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { RedisTokenStore, type RedisClientLike } from "../../src/auth/redis-token-store.js";
import { ElnoraOAuthProvider } from "../../src/auth/provider.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import type { AuthorizationSession, ElnoraConfig, TokenRecord } from "../../src/types.js";
import { startConsentedAuthorization } from "./consent-test-utils.js";

vi.mock("axios", () => ({
  default: {
    post: vi.fn(),
    isAxiosError: (e: unknown) =>
      e instanceof Error && "isAxiosError" in (e as Record<string, unknown>) && (e as Record<string, unknown>).isAxiosError === true,
  },
}));

import axios from "axios";

/**
 * Exact Redis Cluster CRC16-CCITT (XMODEM, poly 0x1021) hash slot calculation
 * with `{hash_tag}` extraction per the Redis Cluster specification.
 */
function redisHashSlot(key: string): number {
  const open = key.indexOf("{");
  let target = key;
  if (open !== -1) {
    const close = key.indexOf("}", open + 1);
    if (close !== -1 && close > open + 1) {
      target = key.slice(open + 1, close);
    }
  }
  const buf = Buffer.from(target, "utf8");
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc % 16384;
}

class ClusterReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplyError";
  }
}

interface StoredEntry {
  value: string;
  expiresAtMs?: number;
}

export interface CommandEvent {
  command: string;
  keys: string[];
  args: unknown[];
}

type CommandHook = (event: CommandEvent) => Promise<void> | void;

/**
 * Cluster-mode Redis/Valkey simulator that enforces Redis Cluster hash-slot rules on
 * every command and Lua EVAL, throwing `ReplyError: CROSSSLOT Keys in request don't hash to the same slot`
 * if any request touches keys across different slots or accesses undeclared keys inside Lua.
 */
class ClusterEnforcingRedisMock implements RedisClientLike {
  private data = new Map<string, StoredEntry>();
  readonly evalHistory: Array<{ numKeys: number; keys: string[]; script: string }> = [];
  readonly commandHistory: CommandEvent[] = [];
  private beforeHooks: Array<{ match: (e: CommandEvent) => boolean; fn: CommandHook; once: boolean }> = [];
  private afterHooks: Array<{ match: (e: CommandEvent) => boolean; fn: CommandHook; once: boolean }> = [];

  onBefore(match: (e: CommandEvent) => boolean, fn: CommandHook, once = true): void {
    this.beforeHooks.push({ match, fn, once });
  }

  onAfter(match: (e: CommandEvent) => boolean, fn: CommandHook, once = true): void {
    this.afterHooks.push({ match, fn, once });
  }

  private async runHooks(
    hooks: Array<{ match: (e: CommandEvent) => boolean; fn: CommandHook; once: boolean }>,
    event: CommandEvent,
  ): Promise<void> {
    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i];
      if (hook.match(event)) {
        if (hook.once) {
          hooks.splice(i, 1);
          i--;
        }
        await hook.fn(event);
      }
    }
  }

  private assertSingleSlot(keys: string[]): void {
    if (keys.length <= 1) return;
    const expectedSlot = redisHashSlot(keys[0]);
    for (let i = 1; i < keys.length; i++) {
      if (redisHashSlot(keys[i]) !== expectedSlot) {
        throw new ClusterReplyError("CROSSSLOT Keys in request don't hash to the same slot");
      }
    }
  }

  private getEntry(key: string): StoredEntry | undefined {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  private setEntry(key: string, value: string, ttlSeconds?: number): void {
    this.data.set(key, {
      value,
      ...(ttlSeconds !== undefined ? { expiresAtMs: Date.now() + ttlSeconds * 1000 } : {}),
    });
  }

  rawHas(key: string): boolean {
    return this.getEntry(key) !== undefined;
  }

  rawGet(key: string): string | undefined {
    return this.getEntry(key)?.value;
  }

  async get(key: string): Promise<string | null> {
    const event: CommandEvent = { command: "GET", keys: [key], args: [key] };
    this.commandHistory.push(event);
    await this.runHooks(this.beforeHooks, event);
    const result = this.getEntry(key)?.value ?? null;
    await this.runHooks(this.afterHooks, event);
    return result;
  }

  async set(key: string, value: string | Buffer | number, ...args: unknown[]): Promise<"OK" | null> {
    const event: CommandEvent = { command: "SET", keys: [key], args: [key, value, ...args] };
    this.commandHistory.push(event);
    await this.runHooks(this.beforeHooks, event);

    let ttlSeconds: number | undefined;
    let onlyIfAbsent = false;
    let onlyIfPresent = false;
    for (let i = 0; i < args.length; i++) {
      const flag = String(args[i]).toUpperCase();
      if (flag === "EX") {
        ttlSeconds = Number(args[++i]);
      } else if (flag === "NX") {
        onlyIfAbsent = true;
      } else if (flag === "XX") {
        onlyIfPresent = true;
      }
    }

    const exists = this.getEntry(key) !== undefined;
    let result: "OK" | null = "OK";
    if (onlyIfAbsent && exists) {
      result = null;
    } else if (onlyIfPresent && !exists) {
      result = null;
    } else {
      this.setEntry(key, String(value), ttlSeconds);
    }

    await this.runHooks(this.afterHooks, event);
    return result;
  }

  async del(...keys: string[]): Promise<number> {
    this.assertSingleSlot(keys);
    const event: CommandEvent = { command: "DEL", keys, args: keys };
    this.commandHistory.push(event);
    await this.runHooks(this.beforeHooks, event);

    let deleted = 0;
    for (const key of keys) {
      if (this.getEntry(key) !== undefined) {
        this.data.delete(key);
        deleted++;
      }
    }

    await this.runHooks(this.afterHooks, event);
    return deleted;
  }

  async exists(...keys: string[]): Promise<number> {
    this.assertSingleSlot(keys);
    const event: CommandEvent = { command: "EXISTS", keys, args: keys };
    this.commandHistory.push(event);
    await this.runHooks(this.beforeHooks, event);

    let count = 0;
    for (const key of keys) {
      if (this.getEntry(key) !== undefined) count++;
    }

    await this.runHooks(this.afterHooks, event);
    return count;
  }

  async call(command: string, ...args: unknown[]): Promise<unknown> {
    const cmd = command.toUpperCase();
    if (cmd !== "EVAL") {
      throw new Error(`Unsupported mock call command: ${command}`);
    }

    const script = String(args[0]);
    const numKeys = Number(args[1]);
    const keys = args.slice(2, 2 + numKeys).map(String);
    const argv = args.slice(2 + numKeys).map(String);

    // Enforce Redis Cluster single-slot rule across all declared KEYS.
    this.assertSingleSlot(keys);

    // Reject Lua scripts that construct dynamic keys outside KEYS[1] (non-local cluster key access).
    const keyAccessMatches = script.match(/redis\.call\s*\(\s*['"][A-Z]+['"]\s*,\s*([^,)\n]+)/g) ?? [];
    for (const match of keyAccessMatches) {
      if (!/,\s*KEYS\[1\]\s*$/.test(match)) {
        throw new ClusterReplyError(
          `CROSSSLOT Lua script attempted to access a non-local or undeclared key: ${match}`,
        );
      }
    }

    this.evalHistory.push({ numKeys, keys, script });
    const event: CommandEvent = { command: "EVAL", keys, args };
    this.commandHistory.push(event);
    await this.runHooks(this.beforeHooks, event);

    let result: unknown;
    const key = keys[0];

    if (script.includes("cjson.decode(current)") && script.includes("TTL")) {
      // UPDATE_SESSION_LUA
      const entry = this.getEntry(key);
      if (!entry) {
        result = 0;
      } else {
        const session = JSON.parse(entry.value) as Record<string, unknown>;
        const update = JSON.parse(argv[0]) as Record<string, unknown>;
        Object.assign(session, update);
        const remainingSeconds =
          entry.expiresAtMs !== undefined ? Math.ceil((entry.expiresAtMs - Date.now()) / 1000) : undefined;
        this.setEntry(key, JSON.stringify(session), remainingSeconds && remainingSeconds > 0 ? remainingSeconds : undefined);
        result = 1;
      }
    } else if (script.includes("EXISTS") && script.includes("SET")) {
      // UPDATE_TOKEN_RECORD_IF_EXISTS_LUA
      if (this.getEntry(key) !== undefined) {
        this.setEntry(key, argv[0], Number(argv[1]));
        result = 1;
      } else {
        result = 0;
      }
    } else if (script.includes("GET") && script.includes("DEL")) {
      // CLAIM_REFRESH_INDEX_LUA
      const entry = this.getEntry(key);
      if (entry && entry.value === argv[0]) {
        this.data.delete(key);
        result = 1;
      } else {
        result = 0;
      }
    } else {
      throw new Error(`Unexpected Lua script in cluster mock: ${script}`);
    }

    await this.runHooks(this.afterHooks, event);
    return result;
  }

  async ping(): Promise<"PONG"> {
    return "PONG";
  }

  async quit(): Promise<"OK"> {
    return "OK";
  }
}

const config: ElnoraConfig = {
  apiUrl: "https://api.example.com",
  tokenValidationUrl: "https://api.example.com/auth/validate-token",
  port: 3001,
  publicUrl: "https://mcp.example.com",
  loginUrl: "https://platform.example.com/login",
  tokenExchangeUrl: "https://api.example.com/oauth/token",
  platformClientId: "mcp-server",
  platformClientSecret: "secret",
  mcpServiceKey: "test-service-key",
  redisUrl: "redis://localhost:6379",
  allowHostedClients: false,
};

const platformRenewal = {
  data: { access_token: "platform-token-new", refresh_token: "platform-refresh-new", expires_in: 3600 },
};

function makeRecord(overrides: Partial<TokenRecord> = {}): TokenRecord {
  const now = Math.floor(Date.now() / 1000);
  return {
    grantId: "grant-1",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    platformToken: "platform-access-1",
    platformRefreshToken: "platform-refresh-1",
    clientId: "client-1",
    scopes: ["tasks:read"],
    expiresAt: now + 3600,
    createdAt: now,
    ...overrides,
  };
}

describe("RedisTokenStore — cluster-mode CROSSSLOT safety & concurrency races", () => {
  let redis: ClusterEnforcingRedisMock;
  let store: RedisTokenStore;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(axios.post).mockReset();
    redis = new ClusterEnforcingRedisMock();
    store = new RedisTokenStore(redis);
  });

  describe("cluster hash-slot guard self-check", () => {
    it("computes standard Redis CRC16 slots and honors {hash_tag}", () => {
      expect(redisHashSlot("123456789")).toBe(12739);
      expect(redisHashSlot("{grant-1}:token")).toBe(redisHashSlot("{grant-1}:revoked"));
      expect(redisHashSlot("elnora:mcp:token:tok-a")).not.toBe(
        redisHashSlot("elnora:mcp:revoked-grant:grant-1"),
      );
    });

    it("throws CROSSSLOT on cross-slot multi-key EVAL and DEL", async () => {
      await expect(
        redis.call(
          "EVAL",
          "return 1",
          "2",
          "elnora:mcp:token:tok-a",
          "elnora:mcp:revoked-grant:grant-1",
        ),
      ).rejects.toThrow(/CROSSSLOT/);

      await expect(
        redis.del("elnora:mcp:token:tok-a", "elnora:mcp:refresh:ref-a"),
      ).rejects.toThrow(/CROSSSLOT/);
    });
  });

  describe("all RedisTokenStore operations execute strictly single-key (zero CROSSSLOT)", () => {
    it("runs full session, token, rotation, revocation, and cache lifecycle with numKeys === 1 on every EVAL", async () => {
      const session: AuthorizationSession = {
        clientId: "client-1",
        codeChallenge: "challenge",
        redirectUri: "http://localhost:3000/callback",
        scopes: ["tasks:read"],
        platformState: "pstate",
        browserBinding: "binding",
        consented: true,
        createdAt: Date.now(),
      };
      await store.setSession("code-1", session, 300);
      await store.updateSession("code-1", { platformCode: "plat-code" });
      expect((await store.getSession("code-1"))?.platformCode).toBe("plat-code");
      await store.deleteSession("code-1");

      const r1 = makeRecord({ grantId: "g-cluster", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-cluster", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);
      await store.setValidationCache(r1.accessToken, Math.floor(Date.now() / 1000), 30);
      await store.setApiKeyValidation("hash-1", { userId: "u-1", scopes: ["tasks:read"] }, 90);

      // Single-key in-place update
      expect(await store.updateTokenRecordIfExists(r1.accessToken, { ...r1, userId: "u-1" }, 86400)).toBe(true);
      expect((await store.getTokenRecord(r1.accessToken))?.userId).toBe("u-1");

      // Cluster-safe rotation
      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-cluster", r2, 86400)).toBe(true);
      expect(await store.getRefreshIndex(r1.refreshToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBe(r2.accessToken);
      expect(await store.getTokenRecord(r2.accessToken)).toEqual(r2);

      // Revoking the already-rotated old refresh token tombstones the grant and eagerly deletes r2
      expect(await store.revokeTokenAtomically(r1.refreshToken, "wrong-client", 86400)).toBeNull();
      expect(await store.isGrantRevoked("g-cluster")).toBe(false);

      expect(await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400)).toBe("refresh");
      expect(await store.isGrantRevoked("g-cluster")).toBe(true);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();

      // Post-revocation update & rotation fail closed
      expect(await store.updateTokenRecordIfExists(r2.accessToken, r2, 86400)).toBe(false);
      const r3 = makeRecord({ grantId: "g-cluster", accessToken: "acc-3", refreshToken: "ref-3" });
      expect(await store.rotateGrantAtomically(r2.accessToken, r2.refreshToken, "g-cluster", r3, 86400)).toBe(false);
      expect(await store.getTokenRecord(r3.accessToken)).toBeUndefined();

      // Every single EVAL call MUST touch exactly 1 key; every command MUST touch at most 1 key.
      expect(redis.evalHistory.length).toBeGreaterThanOrEqual(3);
      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
        expect(ev.keys).toHaveLength(1);
      }
      for (const cmd of redis.commandHistory) {
        expect(cmd.keys.length).toBeLessThanOrEqual(1);
      }
    });
  });

  describe("concurrent refresh vs refresh races", () => {
    it("allows strictly one of two simultaneous rotations to win", async () => {
      const r1 = makeRecord({ grantId: "g-race", accessToken: "acc-1", refreshToken: "ref-1" });
      const winA = makeRecord({ grantId: "g-race", accessToken: "acc-a", refreshToken: "ref-a" });
      const winB = makeRecord({ grantId: "g-race", accessToken: "acc-b", refreshToken: "ref-b" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      const [resA, resB] = await Promise.all([
        store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-race", winA, 86400),
        store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-race", winB, 86400),
      ]);

      expect([resA, resB].filter(Boolean)).toHaveLength(1);
      const winner = resA ? winA : winB;
      const loser = resA ? winB : winA;

      expect(await store.getTokenRecord(winner.accessToken)).toEqual(winner);
      expect(await store.getRefreshIndex(winner.refreshToken)).toBe(winner.accessToken);
      expect(await store.getTokenRecord(loser.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(loser.refreshToken)).toBeUndefined();

      // Revoking the old token still eagerly removes the winner's tokens.
      expect(await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400)).toBe("refresh");
      expect(await store.isGrantRevoked("g-race")).toBe(true);
      expect(await store.getTokenRecord(winner.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(winner.refreshToken)).toBeUndefined();
    });

    it("prevents a lagging losing refresh from overwriting the winner's lineage pointers", async () => {
      const r1 = makeRecord({ grantId: "g-lag", accessToken: "acc-1", refreshToken: "ref-1" });
      const winner = makeRecord({ grantId: "g-lag", accessToken: "acc-win", refreshToken: "ref-win" });
      const loser = makeRecord({ grantId: "g-lag", accessToken: "acc-lose", refreshToken: "ref-lose" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      // Pause the losing rotation right before its provisional NX lineage write while winner completes.
      let releaseLoser!: () => void;
      const loserPaused = new Promise<void>((resolve) => {
        redis.onBefore(
          (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:lineage:acc-1" && e.args.includes("NX"),
          async () => {
            resolve();
            await new Promise<void>((r) => {
              releaseLoser = r;
            });
          },
          true,
        );
      });

      const loserPromise = store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-lag", loser, 86400);
      await loserPaused;

      // Winner runs to completion while loser is paused.
      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-lag", winner, 86400)).toBe(true);

      // Resume loser: its NX write must be a no-op and its claim must fail.
      releaseLoser();
      expect(await loserPromise).toBe(false);

      // Winner's lineage pointers remain intact and revoking oldRefreshToken purges winner.
      expect(await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400)).toBe("refresh");
      expect(await store.getTokenRecord(winner.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(winner.refreshToken)).toBeUndefined();
    });
  });

  describe("concurrent refresh vs revocation races across every interleaving window", () => {
    it("aborts when revoke(oldRefreshToken) lands right after CLAIM_REFRESH_INDEX_LUA", async () => {
      const r1 = makeRecord({ grantId: "g-win1", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-win1", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      // Inject revocation of oldRefreshToken immediately after oldRefreshToken was deleted by CLAIM_REFRESH_INDEX_LUA.
      redis.onAfter(
        (e) => e.command === "EVAL" && e.keys[0] === "elnora:mcp:refresh:ref-1",
        async () => {
          const kind = await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400);
          expect(kind).toBe("refresh");
        },
        true,
      );

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-win1", r2, 86400)).toBe(false);
      expect(await store.isGrantRevoked("g-win1")).toBe(true);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
    });

    it("purges replacement tokens when revoke(oldRefreshToken) lands between post-claim check and committed lineage write", async () => {
      const r1 = makeRecord({ grantId: "g-win1b", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-win1b", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      // Inject revocation right BEFORE committed lineage is written (after Step 5 passed).
      // Revocation sees provisional lineage, writes tombstone; rotation's post-write fence purges r2.
      redis.onBefore(
        (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:lineage:acc-1" && !e.args.includes("NX"),
        async () => {
          const kind = await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400);
          expect(kind).toBe("refresh");
        },
        true,
      );

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-win1b", r2, 86400)).toBe(false);
      expect(await store.isGrantRevoked("g-win1b")).toBe(true);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
    });

    it("purges replacement tokens when revoke(oldAccessToken) lands between writing token:new and refresh:new", async () => {
      const r1 = makeRecord({ grantId: "g-win2", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-win2", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      redis.onAfter(
        (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:token:acc-2",
        async () => {
          const kind = await store.revokeTokenAtomically(r1.accessToken, r1.clientId, 86400);
          expect(kind).toBe("access");
        },
        true,
      );

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-win2", r2, 86400)).toBe(false);
      expect(await store.isGrantRevoked("g-win2")).toBe(true);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();
    });

    it("purges replacement tokens when revoke(oldRefreshToken) lands right before the post-write tombstone fence", async () => {
      const r1 = makeRecord({ grantId: "g-win3", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-win3", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      redis.onAfter(
        (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:refresh:ref-2",
        async () => {
          const kind = await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400);
          expect(kind).toBe("refresh");
        },
        true,
      );

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-win3", r2, 86400)).toBe(false);
      expect(await store.isGrantRevoked("g-win3")).toBe(true);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
    });

    it("eagerly purges chained multi-hop rotations when revoking an ancestor token", async () => {
      const r1 = makeRecord({ grantId: "g-chain", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-chain", accessToken: "acc-2", refreshToken: "ref-2" });
      const r3 = makeRecord({ grantId: "g-chain", accessToken: "acc-3", refreshToken: "ref-3" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-chain", r2, 86400)).toBe(true);
      await store.deleteTokenRecord(r1.accessToken);
      expect(await store.rotateGrantAtomically(r2.accessToken, r2.refreshToken, "g-chain", r3, 86400)).toBe(true);
      await store.deleteTokenRecord(r2.accessToken);

      expect(await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400)).toBe("refresh");
      expect(await store.isGrantRevoked("g-chain")).toBe(true);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(r3.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r3.refreshToken)).toBeUndefined();
    });
  });

  describe("concurrent in-place renewal (updateTokenRecordIfExists) vs revocation", () => {
    it("refuses to resurrect a token deleted by revocation between pre-check and single-key Lua", async () => {
      const r1 = makeRecord({ grantId: "g-upd1", accessToken: "acc-1", refreshToken: "ref-1" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      redis.onBefore(
        (e) => e.command === "EVAL" && e.keys[0] === "elnora:mcp:token:acc-1",
        async () => {
          await store.revokeTokenAtomically(r1.accessToken, r1.clientId, 86400);
        },
        true,
      );

      expect(
        await store.updateTokenRecordIfExists(r1.accessToken, { ...r1, platformToken: "renewed" }, 86400),
      ).toBe(false);
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();
      expect(await store.isGrantRevoked("g-upd1")).toBe(true);
    });

    it("purges the token when revocation tombstones the grant right after the single-key Lua write", async () => {
      const r1 = makeRecord({ grantId: "g-upd2", accessToken: "acc-1", refreshToken: "ref-1" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

      redis.onAfter(
        (e) => e.command === "EVAL" && e.keys[0] === "elnora:mcp:token:acc-1",
        async () => {
          await store.markGrantRevoked("g-upd2", 86400);
        },
        true,
      );

      expect(
        await store.updateTokenRecordIfExists(r1.accessToken, { ...r1, platformToken: "renewed" }, 86400),
      ).toBe(false);
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();
    });
  });

  describe("end-to-end ElnoraOAuthProvider on cluster-enforcing RedisTokenStore", () => {
    async function issueTokens(provider: ElnoraOAuthProvider) {
      const registered = await provider.clientsStore.registerClient!({
        redirect_uris: ["http://localhost:3000/callback"],
      });
      const client = { client_id: registered.client_id, redirect_uris: ["http://localhost:3000/callback"] };
      const flow = await startConsentedAuthorization(provider, client, {
        codeChallenge: "challenge",
        redirectUri: "http://localhost:3000/callback",
        scopes: ["tasks:read"],
      });
      await provider.handlePlatformCallback(flow.mcpCode, "platform-auth-code", flow.platformState, flow.binding);
      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { access_token: "platform-token-1", refresh_token: "platform-refresh-1" },
      });
      const tokens = await provider.exchangeAuthorizationCode(
        client,
        flow.mcpCode,
        undefined,
        "http://localhost:3000/callback",
      );
      return { client, tokens };
    }

    it("completes authorize → verify → refresh → revoke without any CROSSSLOT error", async () => {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { client, tokens } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true, userId: "u-7", organizationId: "org-9" } });
      const info = await provider.verifyAccessToken(tokens.access_token);
      expect(info.extra?.userId).toBe("u-7");
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-token-1");

      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      const rotated = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      expect(rotated.access_token).not.toBe(tokens.access_token);

      // Revoking the rotated-out old refresh token immediately invalidates the newly minted grant.
      await provider.revokeToken(client, { token: tokens.refresh_token!, token_type_hint: "refresh_token" });
      await expect(provider.verifyAccessToken(rotated.access_token)).rejects.toBeInstanceOf(InvalidTokenError);
      expect(await provider.getPlatformToken(rotated.access_token)).toBeUndefined();
      await expect(provider.exchangeRefreshToken(client, rotated.refresh_token!)).rejects.toBeInstanceOf(
        InvalidGrantError,
      );

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
    });

    it("leaves zero usable tokens when revokeToken races with exchangeRefreshToken in ElnoraOAuthProvider", async () => {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { client, tokens } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);

      let mintedAccessToken: string | undefined;
      redis.onAfter(
        (e) =>
          e.command === "SET" &&
          e.keys[0].startsWith("elnora:mcp:token:") &&
          e.keys[0] !== `elnora:mcp:token:${tokens.access_token}`,
        async (e) => {
          mintedAccessToken = e.keys[0].slice("elnora:mcp:token:".length);
          await provider.revokeToken(client, { token: tokens.refresh_token!, token_type_hint: "refresh_token" });
        },
        true,
      );

      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(
        InvalidGrantError,
      );
      expect(mintedAccessToken).toBeDefined();
      await expect(provider.verifyAccessToken(mintedAccessToken!)).rejects.toBeInstanceOf(InvalidTokenError);
      expect(await provider.getPlatformToken(mintedAccessToken!)).toBeUndefined();
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toBeInstanceOf(InvalidTokenError);
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(
        InvalidGrantError,
      );
    });

    it("deletes lingering token and rejects on verifyAccessToken / getPlatformToken when grant is tombstoned", async () => {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { tokens } = await issueTokens(provider);
      const record = await store.getTokenRecord(tokens.access_token);
      expect(record?.grantId).toBeDefined();

      // Simulate tombstone present before cleanup reaches the token key.
      await store.markGrantRevoked(record!.grantId!, 86400);

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow("Access token has been revoked");
      expect(await store.getTokenRecord(tokens.access_token)).toBeUndefined();
      expect(await provider.getPlatformToken(tokens.access_token)).toBeUndefined();
    });
  });
});
