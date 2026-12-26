import { describe, it, expect, vi, beforeEach } from "vitest";
import { InvalidGrantError, InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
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

  rawPttl(key: string): number {
    const entry = this.getEntry(key);
    if (!entry) return -2;
    if (entry.expiresAtMs === undefined) return -1;
    return Math.max(0, entry.expiresAtMs - Date.now());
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

    if (script.includes("session[k] = v") && script.includes("TTL")) {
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
    } else if (script.includes("parsed.oldAccessToken")) {
      // CLAIM_REFRESH_INDEX_LUA
      const entry = this.getEntry(key);
      if (!entry) {
        result = 0;
      } else {
        let canClaim = false;
        if (entry.value === argv[0] || entry.value === argv[1]) {
          canClaim = true;
        } else if (argv[2] && argv[2] !== "") {
          const nowMs = Number(argv[3]);
          try {
            const parsed = JSON.parse(entry.value) as Record<string, unknown>;
            if (
              Number.isFinite(nowMs) &&
              parsed &&
              typeof parsed === "object" &&
              parsed.pending === true &&
              parsed.oldAccessToken === argv[0] &&
              parsed.claimId === argv[2] &&
              typeof parsed.leaseUntil === "number" &&
              nowMs >= parsed.leaseUntil
            ) {
              canClaim = true;
            }
          } catch {
            canClaim = false;
          }
        }
        if (!canClaim) {
          result = 0;
        } else if (entry.expiresAtMs === undefined) {
          this.data.set(key, { value: argv[1] });
          result = 1;
        } else if (entry.expiresAtMs - Date.now() > 0) {
          this.data.set(key, { value: argv[1], expiresAtMs: entry.expiresAtMs });
          result = 1;
        } else {
          this.data.delete(key);
          result = 0;
        }
      }
    } else if (script.includes("parsed.claimId") && script.includes("PTTL")) {
      // RESTORE_REFRESH_INDEX_LUA
      const entry = this.getEntry(key);
      let matched = false;
      if (entry) {
        try {
          const parsed = JSON.parse(entry.value) as Record<string, unknown>;
          matched = Boolean(parsed && typeof parsed === "object" && parsed.pending === true && parsed.claimId === argv[0]);
        } catch {
          matched = false;
        }
      }
      if (!entry || !matched) {
        result = 0;
      } else if (entry.expiresAtMs === undefined) {
        this.data.set(key, { value: argv[1] });
        result = 1;
      } else if (entry.expiresAtMs - Date.now() > 0) {
        this.data.set(key, { value: argv[1], expiresAtMs: entry.expiresAtMs });
        result = 1;
      } else {
        this.data.delete(key);
        result = 0;
      }
    } else if (script.includes("parsed.claimId") && script.includes("DEL")) {
      // FINALIZE_REFRESH_CLAIM_LUA
      const entry = this.getEntry(key);
      let matched = false;
      if (entry) {
        try {
          const parsed = JSON.parse(entry.value) as Record<string, unknown>;
          matched = Boolean(parsed && typeof parsed === "object" && parsed.pending === true && parsed.claimId === argv[0]);
          if (matched && argv[1] && argv[1] !== "") {
            const nowMs = Number(argv[1]);
            if (!Number.isFinite(nowMs) || typeof parsed.leaseUntil !== "number" || nowMs >= parsed.leaseUntil) {
              matched = false;
            }
          }
        } catch {
          matched = false;
        }
      }
      if (entry && matched) {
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
      await store.setValidationCache(r1.accessToken, { checkedAt: Math.floor(Date.now() / 1000) }, 30);
      await store.setApiKeyValidation("hash-1", { userId: "u-1", scopes: ["tasks:read"] }, 90);

      // Single-key in-place update
      expect(await store.updateTokenRecordIfExists(r1.accessToken, { ...r1, platformToken: "renewed" }, 86400)).toBe(true);
      expect((await store.getTokenRecord(r1.accessToken))?.platformToken).toBe("renewed");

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

  describe("grant families and their owners", () => {
    const owner = { client_id: "client-1", redirect_uris: ["http://localhost:3000/callback"] };

    const save = async (record: TokenRecord) => {
      await store.setTokenRecord(record.accessToken, record, 3600);
      await store.setRefreshIndex(record.refreshToken, record.accessToken, 3600);
    };
    const rotate = (from: TokenRecord, to: TokenRecord) =>
      store.rotateGrantAtomically(from.accessToken, from.refreshToken, "grant-1", to, 3600);

    it.each([
      ["a new sign-in", {}],
      ["a sign-in from before grant families", { grantId: undefined }],
    ])("refreshes %s, and revoking its old token ends the new ones", async (_label, extra) => {
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const old = makeRecord(extra);
      await save(old);

      const tokens = await provider.exchangeRefreshToken(owner, old.refreshToken);
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-token-new");
      expect(await store.getTokenRecord(old.accessToken)).toBeUndefined();
      await expect(provider.exchangeRefreshToken(owner, old.refreshToken)).rejects.toThrow("Invalid refresh token");

      await provider.revokeToken(owner, { token: old.refreshToken });
      await expect(provider.exchangeRefreshToken(owner, tokens.refresh_token!)).rejects.toBeInstanceOf(InvalidGrantError);
      expect(await provider.getPlatformToken(tokens.access_token)).toBeUndefined();
    });

    it.each(["access", "refresh"] as const)("a revocation of the old %s token during its rotation ends the grant", async (kind) => {
      const old = makeRecord();
      const next = makeRecord({ accessToken: "access-2", refreshToken: "refresh-2" });
      await save(old);

      const token = kind === "access" ? old.accessToken : old.refreshToken;
      await Promise.all([rotate(old, next), store.revokeTokenAtomically(token, old.clientId, 3600)]);
      expect(await store.isGrantRevoked("grant-1")).toBe(true);
      expect(await store.updateTokenRecordIfExists(next.accessToken, next, 3600)).toBe(false);
    });

    it("finds the grant of a replaced token, and only for the client that owns it", async () => {
      const old = makeRecord();
      const next = makeRecord({ accessToken: "access-2", refreshToken: "refresh-2" });
      await save(old);
      expect(await rotate(old, next)).toBe(true);

      for (const token of [old.accessToken, old.refreshToken, next.accessToken, next.refreshToken, "unknown"]) {
        expect(await store.revokeTokenAtomically(token, "another-client", 3600)).toBeNull();
      }
      expect(await store.isGrantRevoked("grant-1")).toBe(false);
      expect(await store.revokeTokenAtomically(old.accessToken, old.clientId, 3600)).toBe("access");
      expect(await store.isGrantRevoked("grant-1")).toBe(true);
      expect(await rotate(next, makeRecord({ accessToken: "access-3", refreshToken: "refresh-3" }))).toBe(false);
    });

    it("does not bring a deleted token record back", async () => {
      expect(await store.updateTokenRecordIfExists("access-1", makeRecord(), 3600)).toBe(false);
      expect(await store.getTokenRecord("access-1")).toBeUndefined();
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

    it("recovers cleanly when storing refresh:{new} fails mid-rotation and the client retries", async () => {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { client, tokens } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      redis.onBefore(
        (e) =>
          e.command === "SET" &&
          e.keys[0].startsWith("elnora:mcp:refresh:") &&
          e.keys[0] !== `elnora:mcp:refresh:${tokens.refresh_token}`,
        () => {
          throw new Error("Simulated Redis write failure");
        },
        true,
      );

      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        "Simulated Redis write failure",
      );

      // Grant must NOT be stranded: refresh index was restored and old access record carries renewed platform tokens.
      expect(await store.getRefreshIndex(tokens.refresh_token!)).toBe(tokens.access_token);
      expect((await store.getTokenRecord(tokens.access_token))?.platformRefreshToken).toBe("platform-refresh-new");

      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { access_token: "platform-token-retry", refresh_token: "platform-refresh-retry", expires_in: 3600 },
      });
      const retried = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      expect(retried.access_token).not.toBe(tokens.access_token);
      expect(await provider.getPlatformToken(retried.access_token)).toBe("platform-token-retry");

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
    });

    it("recovers via ElnoraOAuthProvider after a crashed worker leaves an expired pending claim without writing token:new", async () => {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { client, tokens } = await issueTokens(provider);
      const record = (await store.getTokenRecord(tokens.access_token))!;
      const now = Date.now();

      // Simulate a worker crash after claiming refresh:{old} but before writing token:{new}.
      await redis.set(
        `elnora:mcp:refresh:${tokens.refresh_token}`,
        JSON.stringify({
          pending: true,
          claimId: "crashed-claim-1",
          oldAccessToken: tokens.access_token,
          newAccessToken: "never-written-access",
          newRefreshToken: "never-written-refresh",
          grantId: record.grantId,
          clientId: client.client_id,
          leaseUntil: now + 15_000,
        }),
        "EX",
        3600,
      );

      // Before lease expiry: concurrent refresh is rejected without destroying token:{old}.
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(
        InvalidGrantError,
      );
      expect(await store.getTokenRecord(tokens.access_token)).toBeDefined();

      // After lease expiry: retry reclaims the expired pending claim and succeeds cleanly.
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now + 15_001);
      try {
        vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
        const recovered = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
        expect(recovered.access_token).not.toBe(tokens.access_token);
        expect(await provider.getPlatformToken(recovered.access_token)).toBe("platform-token-new");
        expect(await store.getRefreshIndex(tokens.refresh_token!)).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("asks the client to retry, not to sign in again, when the claim lease ends in a slow store", async () => {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { client, tokens } = await issueTokens(provider);
      let currentNow = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
      try {
        redis.onAfter(
          (e) =>
            e.command === "SET" &&
            e.keys[0].startsWith("elnora:mcp:refresh:") &&
            e.keys[0] !== `elnora:mcp:refresh:${tokens.refresh_token}`,
          () => {
            currentNow += 15_001;
          },
          true,
        );
        vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
        await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(ServerError);

        vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
        const retried = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
        expect(await provider.getPlatformToken(retried.access_token)).toBe("platform-token-new");
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("tombstones grantId on upstream permanent refresh rejection (400 invalid_grant) across both exchangeRefreshToken and verifyAccessToken in-place renewal", async () => {
      const makeInvalidGrantError = (description: string) =>
        Object.assign(new Error("Request failed with status code 400"), {
          isAxiosError: true,
          response: { status: 400, data: { error: "invalid_grant", error_description: description } },
        });

      // 1. Upstream permanent rejection on exchangeRefreshToken tombstones grantId and blocks concurrent rotation.
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const { client, tokens } = await issueTokens(provider);
      const record = (await store.getTokenRecord(tokens.access_token))!;
      const grantId = record.grantId!;

      vi.mocked(axios.post).mockRejectedValueOnce(makeInvalidGrantError("Refresh token has expired."));
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(
        InvalidGrantError,
      );

      expect(await store.isGrantRevoked(grantId)).toBe(true);
      expect(await store.getTokenRecord(tokens.access_token)).toBeUndefined();
      expect(await store.getRefreshIndex(tokens.refresh_token!)).toBeUndefined();
      const rogueReplacement = makeRecord({
        grantId,
        clientId: client.client_id,
        accessToken: "rogue-at-1",
        refreshToken: "rogue-rt-1",
      });
      expect(
        await store.rotateGrantAtomically(tokens.access_token, tokens.refresh_token!, grantId, rogueReplacement, 86400),
      ).toBe(false);
      expect(await store.getTokenRecord(rogueReplacement.accessToken)).toBeUndefined();

      // 2. Upstream permanent rejection on verifyAccessToken in-place renewal also tombstones grantId.
      const second = await issueTokens(provider);
      const secondRecord = (await store.getTokenRecord(second.tokens.access_token))!;
      const secondGrantId = secondRecord.grantId!;

      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      vi.mocked(axios.post).mockRejectedValueOnce(makeInvalidGrantError("Access to this organization has ended."));
      await expect(provider.verifyAccessToken(second.tokens.access_token)).rejects.toBeInstanceOf(InvalidTokenError);

      expect(await store.isGrantRevoked(secondGrantId)).toBe(true);
      expect(await store.getTokenRecord(second.tokens.access_token)).toBeUndefined();
      expect(await store.getRefreshIndex(second.tokens.refresh_token!)).toBeUndefined();
      await expect(
        provider.exchangeRefreshToken(second.client, second.tokens.refresh_token!),
      ).rejects.toBeInstanceOf(InvalidGrantError);

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
      for (const cmd of redis.commandHistory) {
        expect(cmd.keys.length).toBeLessThanOrEqual(1);
      }
    });
  });

  describe("interrupted refresh rotation recovery & leased pending claims", () => {
    it("restores refresh:{old} with preserved TTL when writing token:{new} fails, so a subsequent refresh succeeds", async () => {
      const r1 = makeRecord({ grantId: "g-fail-tok", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-fail-tok", accessToken: "acc-2", refreshToken: "ref-2" });
      const r3 = makeRecord({ grantId: "g-fail-tok", accessToken: "acc-3", refreshToken: "ref-3" });
      await store.setTokenRecord(r1.accessToken, r1, 3600);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 3600);

      redis.onBefore(
        (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:token:acc-2",
        () => {
          throw new Error("Simulated token write failure");
        },
        true,
      );

      await expect(
        store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-fail-tok", r2, 3600),
      ).rejects.toThrow("Simulated token write failure");

      // Old refresh index was atomically restored to plain oldAccessToken with remaining TTL preserved.
      expect(redis.rawGet("elnora:mcp:refresh:ref-1")).toBe("acc-1");
      expect(redis.rawPttl("elnora:mcp:refresh:ref-1")).toBeGreaterThan(3_000_000);
      expect(await store.getRefreshIndex(r1.refreshToken)).toBe(r1.accessToken);
      expect(await store.getTokenRecord(r1.accessToken)).toEqual(r1);
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();

      // Subsequent retry rotates cleanly.
      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-fail-tok", r3, 3600)).toBe(true);
      expect(await store.getTokenRecord(r3.accessToken)).toEqual(r3);
      expect(await store.getRefreshIndex(r3.refreshToken)).toBe(r3.accessToken);
      expect(await store.getRefreshIndex(r1.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
    });

    it("cleans up partial token:{new} and restores refresh:{old} when writing refresh:{new} fails", async () => {
      const r1 = makeRecord({ grantId: "g-fail-ref", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-fail-ref", accessToken: "acc-2", refreshToken: "ref-2" });
      const r3 = makeRecord({ grantId: "g-fail-ref", accessToken: "acc-3", refreshToken: "ref-3" });
      await store.setTokenRecord(r1.accessToken, r1, 3600);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 3600);

      redis.onBefore(
        (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:refresh:ref-2",
        () => {
          throw new Error("Simulated refresh index write failure");
        },
        true,
      );

      await expect(
        store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-fail-ref", r2, 3600),
      ).rejects.toThrow("Simulated refresh index write failure");

      // Partial token:acc-2 was removed and refresh:ref-1 was restored to plain acc-1.
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
      expect(redis.rawGet("elnora:mcp:refresh:ref-1")).toBe("acc-1");
      expect(redis.rawPttl("elnora:mcp:refresh:ref-1")).toBeGreaterThan(3_000_000);
      expect(await store.getTokenRecord(r1.accessToken)).toEqual(r1);

      // Subsequent retry succeeds cleanly.
      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-fail-ref", r3, 3600)).toBe(true);
      expect(await store.getTokenRecord(r3.accessToken)).toEqual(r3);
      expect(await store.getRefreshIndex(r3.refreshToken)).toBe(r3.accessToken);
      expect(await store.getRefreshIndex(r1.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
    });

    it("restores refresh:{old} when retiring it fails, so a subsequent refresh succeeds", async () => {
      const r1 = makeRecord({ grantId: "g-fail-fin", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-fail-fin", accessToken: "acc-2", refreshToken: "ref-2" });
      const r3 = makeRecord({ grantId: "g-fail-fin", accessToken: "acc-3", refreshToken: "ref-3" });
      await store.setTokenRecord(r1.accessToken, r1, 3600);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 3600);

      // The claim is the first EVAL on refresh:{old}, retiring it is the second one.
      redis.onBefore(
        (e) => e.command === "EVAL" && e.keys[0] === "elnora:mcp:refresh:ref-1" && redis.rawHas("elnora:mcp:refresh:ref-2"),
        () => {
          throw new Error("Simulated finalize failure");
        },
        true,
      );

      await expect(
        store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-fail-fin", r2, 3600),
      ).rejects.toThrow("Simulated finalize failure");
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r1.refreshToken)).toBe(r1.accessToken);

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-fail-fin", r3, 3600)).toBe(true);
      expect(await store.getRefreshIndex(r3.refreshToken)).toBe(r3.accessToken);
    });

    it.each(["claim", "retire"])("still wins when the Redis client sends the script to %s refresh:{old} twice because the first reply was lost", async (step) => {
      const r1 = makeRecord({ grantId: "g-resend", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-resend", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 3600);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 3600);

      const send = redis.call.bind(redis);
      const call = vi.spyOn(redis, "call");
      if (step === "retire") call.mockImplementationOnce(send);
      call.mockImplementationOnce(async (command, ...args) => {
        await send(command, ...args);
        return send(command, ...args);
      });

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-resend", r2, 3600)).toBe(true);
      expect(await store.getRefreshIndex(r2.refreshToken)).toBe(r2.accessToken);
      expect(redis.rawHas("elnora:mcp:refresh:ref-1")).toBe(false);
      expect(redis.evalHistory).toHaveLength(3);
    });

    it("gets the refresh lock when the Redis client sends the command twice because the first reply was lost", async () => {
      const send = redis.set.bind(redis);
      vi.spyOn(redis, "set").mockImplementationOnce(async (...args: Parameters<typeof send>) => {
        await send(...args);
        return send(...args);
      });

      expect(await store.lockRefresh("ref-1", 60)).toBe(true);
      expect(await store.lockRefresh("ref-1", 60)).toBe(false);
      await store.unlockRefresh("ref-1");
      expect(await store.lockRefresh("ref-1", 60)).toBe(true);
    });

    it.each([
      ["a tombstone read", (e: CommandEvent) => e.command === "EXISTS" && e.keys[0] === "elnora:mcp:revoked-grant:g-late"],
      ["a lineage write", (e: CommandEvent) => e.command === "SET" && e.keys[0].startsWith("elnora:mcp:lineage:")],
    ])("keeps the new tokens when %s fails after refresh:{old} is retired", async (_label, matches) => {
      const r1 = makeRecord({ grantId: "g-late", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-late", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 3600);
      await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 3600);

      let failures = 0;
      redis.onBefore(
        (e) => matches(e) && redis.rawHas("elnora:mcp:refresh:ref-2") && !redis.rawHas("elnora:mcp:refresh:ref-1"),
        () => {
          failures++;
          throw new Error("Simulated Redis failure");
        },
        false,
      );

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-late", r2, 3600)).toBe(true);
      expect(failures).toBeGreaterThan(0);
      expect(await store.getTokenRecord(r2.accessToken)).toEqual(r2);
      expect(await store.getRefreshIndex(r2.refreshToken)).toBe(r2.accessToken);
    });

    it("rejects concurrent refreshes while a pending claim lease is active, then recovers after lease expiry with strictly one winner", async () => {
      const baseNow = Date.now();
      let currentNow = baseNow;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);

      try {
        const r1 = makeRecord({ grantId: "g-crash", accessToken: "acc-1", refreshToken: "ref-1" });
        const rCrashed = makeRecord({ grantId: "g-crash", accessToken: "acc-crashed", refreshToken: "ref-crashed" });
        const rBeforeExpiry = makeRecord({ grantId: "g-crash", accessToken: "acc-early", refreshToken: "ref-early" });
        const rRetryA = makeRecord({ grantId: "g-crash", accessToken: "acc-retry-a", refreshToken: "ref-retry-a" });
        const rRetryB = makeRecord({ grantId: "g-crash", accessToken: "acc-retry-b", refreshToken: "ref-retry-b" });
        await store.setTokenRecord(r1.accessToken, r1, 86400);
        await store.setRefreshIndex(r1.refreshToken, r1.accessToken, 86400);

        // Stall worker 1 right after CLAIM_REFRESH_INDEX_LUA (before writing token:{new}) to simulate a mid-rotation crash/hang.
        let releaseStalledWorker!: () => void;
        const workerStalled = new Promise<void>((resolve) => {
          redis.onBefore(
            (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:token:acc-crashed",
            async () => {
              resolve();
              await new Promise<void>((r) => {
                releaseStalledWorker = r;
              });
            },
            true,
          );
        });

        const stalledPromise = store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-crash", rCrashed, 86400);
        await workerStalled;

        // Verify refresh:{old} holds a leased pending claim JSON and preserves remaining TTL.
        const rawPending = redis.rawGet("elnora:mcp:refresh:ref-1");
        expect(rawPending).toBeDefined();
        const parsedPending = JSON.parse(rawPending!) as Record<string, unknown>;
        expect(parsedPending.pending).toBe(true);
        expect(parsedPending.oldAccessToken).toBe("acc-1");
        expect(parsedPending.newAccessToken).toBe("acc-crashed");
        expect(parsedPending.leaseUntil).toBe(baseNow + 15_000);
        expect(redis.rawPttl("elnora:mcp:refresh:ref-1")).toBeGreaterThan(80_000_000);

        // BEFORE lease expiry: concurrent refresh is rejected and never mints a second successor.
        currentNow = baseNow + 10_000;
        expect(await store.getRefreshIndex(r1.refreshToken)).toBeUndefined();
        expect(
          await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-crash", rBeforeExpiry, 86400),
        ).toBe(false);
        expect(await store.getTokenRecord(rBeforeExpiry.accessToken)).toBeUndefined();
        expect(await store.getRefreshIndex(rBeforeExpiry.refreshToken)).toBeUndefined();

        // AFTER lease expiry: grant is recoverable, and two racing retries still yield strictly one winner.
        currentNow = baseNow + 15_001;
        expect(await store.getRefreshIndex(r1.refreshToken)).toBe("acc-1");
        const [resA, resB] = await Promise.all([
          store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-crash", rRetryA, 86400),
          store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-crash", rRetryB, 86400),
        ]);
        expect([resA, resB].filter(Boolean)).toHaveLength(1);
        const winner = resA ? rRetryA : rRetryB;
        const loser = resA ? rRetryB : rRetryA;

        expect(await store.getTokenRecord(winner.accessToken)).toEqual(winner);
        expect(await store.getRefreshIndex(winner.refreshToken)).toBe(winner.accessToken);
        expect(await store.getTokenRecord(loser.accessToken)).toBeUndefined();
        expect(await store.getRefreshIndex(loser.refreshToken)).toBeUndefined();
        expect(redis.rawHas("elnora:mcp:refresh:ref-1")).toBe(false);
        expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();

        // Even if the stalled worker wakes up late after its lease was reclaimed, its CAS finalize fails
        // and it purges its own replacement tokens so two successors never coexist.
        releaseStalledWorker();
        expect(await stalledPromise).toBe(false);
        expect(await store.getTokenRecord(rCrashed.accessToken)).toBeUndefined();
        expect(await store.getRefreshIndex(rCrashed.refreshToken)).toBeUndefined();
        expect(await store.getTokenRecord(winner.accessToken)).toEqual(winner);
        expect(await store.getRefreshIndex(winner.refreshToken)).toBe(winner.accessToken);

        for (const ev of redis.evalHistory) {
          expect(ev.numKeys).toBe(1);
        }
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("refuses to mint a second successor after lease expiry when crashed worker already wrote token:{new} and cleans up if complete", async () => {
      const r1 = makeRecord({ grantId: "g-post-tok", accessToken: "acc-1", refreshToken: "ref-1" });
      const rWritten = makeRecord({ grantId: "g-post-tok", accessToken: "acc-written", refreshToken: "ref-written" });
      const rDuplicate = makeRecord({ grantId: "g-post-tok", accessToken: "acc-dup", refreshToken: "ref-dup" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setTokenRecord(rWritten.accessToken, rWritten, 86400);
      await store.setRefreshIndex(rWritten.refreshToken, rWritten.accessToken, 86400);

      // Simulate worker crash after writing both token:{new} and refresh:{new}, before deleting refresh:{old}.
      await redis.set(
        `elnora:mcp:refresh:${r1.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "claim-written-complete",
          oldAccessToken: r1.accessToken,
          newAccessToken: rWritten.accessToken,
          leaseUntil: Date.now() - 1000,
        }),
        "EX",
        86400,
      );

      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-post-tok", rDuplicate, 86400)).toBe(
        false,
      );
      expect(await store.getTokenRecord(rDuplicate.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(rDuplicate.refreshToken)).toBeUndefined();

      // Completed stale claim and old access token were cleaned up; written successor remains intact.
      expect(redis.rawHas(`elnora:mcp:refresh:${r1.refreshToken}`)).toBe(false);
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();
      expect(await store.getTokenRecord(rWritten.accessToken)).toEqual(rWritten);
      expect(await store.getRefreshIndex(rWritten.refreshToken)).toBe(rWritten.accessToken);

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
    });

    it("deletes orphaned token:{newAccess} (and vcache) and recovers cleanly on retry after lease expiry when crashed between token:{newAccess} and refresh:{newRefresh}", async () => {
      // 1. Direct store recovery (both via getRefreshIndex + rotateGrantAtomically and direct rotateGrantAtomically).
      const r1 = makeRecord({ grantId: "g-mid-crash", accessToken: "acc-mc1", refreshToken: "ref-mc1" });
      const rOrphan = makeRecord({ grantId: "g-mid-crash", accessToken: "acc-mc-orphan", refreshToken: "ref-mc-orphan" });
      const rRecovered = makeRecord({ grantId: "g-mid-crash", accessToken: "acc-mc-ok", refreshToken: "ref-mc-ok" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setTokenRecord(rOrphan.accessToken, rOrphan, 86400);
      await store.setValidationCache(rOrphan.accessToken, { checkedAt: Math.floor(Date.now() / 1000) }, 30);
      // Note: refresh:{rOrphan.refreshToken} was NEVER written (simulated crash between the two SETs).
      await redis.set(
        `elnora:mcp:refresh:${r1.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "claim-crashed-between-writes",
          oldAccessToken: r1.accessToken,
          newAccessToken: rOrphan.accessToken,
          newRefreshToken: rOrphan.refreshToken,
          grantId: "g-mid-crash",
          clientId: r1.clientId,
          leaseUntil: Date.now() - 1000,
        }),
        "EX",
        86400,
      );

      // getRefreshIndex deletes orphaned token:{newAccess} + vcache and returns oldAccessToken for reclaim.
      expect(await store.getRefreshIndex(r1.refreshToken)).toBe(r1.accessToken);
      expect(await store.getTokenRecord(rOrphan.accessToken)).toBeUndefined();
      expect(await store.getValidationCache(rOrphan.accessToken)).toBeUndefined();

      // rotateGrantAtomically reclaims the expired pending claim via expectedExpiredClaimId CAS.
      expect(await store.rotateGrantAtomically(r1.accessToken, r1.refreshToken, "g-mid-crash", rRecovered, 86400)).toBe(
        true,
      );
      expect(await store.getTokenRecord(rRecovered.accessToken)).toEqual(rRecovered);
      expect(await store.getRefreshIndex(rRecovered.refreshToken)).toBe(rRecovered.accessToken);
      expect(await store.getRefreshIndex(r1.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();

      // 2. Direct rotateGrantAtomically (without prior getRefreshIndex) also deletes the orphan & recovers,
      // even when the pending claim omits optional newRefreshToken (resolved from token record).
      const r2 = makeRecord({ grantId: "g-mid-crash-2", accessToken: "acc-mc2", refreshToken: "ref-mc2" });
      const rOrphan2 = makeRecord({ grantId: "g-mid-crash-2", accessToken: "acc-mc-orphan2", refreshToken: "ref-mc-orphan2" });
      const rRetryA = makeRecord({ grantId: "g-mid-crash-2", accessToken: "acc-mc-a", refreshToken: "ref-mc-a" });
      const rRetryB = makeRecord({ grantId: "g-mid-crash-2", accessToken: "acc-mc-b", refreshToken: "ref-mc-b" });
      await store.setTokenRecord(r2.accessToken, r2, 86400);
      await store.setTokenRecord(rOrphan2.accessToken, rOrphan2, 86400);
      await store.setValidationCache(rOrphan2.accessToken, { checkedAt: Math.floor(Date.now() / 1000) }, 30);
      await redis.set(
        `elnora:mcp:refresh:${r2.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "claim-crashed-between-writes-2",
          oldAccessToken: r2.accessToken,
          newAccessToken: rOrphan2.accessToken,
          leaseUntil: Date.now() - 1000,
        }),
        "EX",
        86400,
      );

      // Two racing retries after lease expiry yield strictly one winner and purge the orphan.
      const [resA, resB] = await Promise.all([
        store.rotateGrantAtomically(r2.accessToken, r2.refreshToken, "g-mid-crash-2", rRetryA, 86400),
        store.rotateGrantAtomically(r2.accessToken, r2.refreshToken, "g-mid-crash-2", rRetryB, 86400),
      ]);
      expect([resA, resB].filter(Boolean)).toHaveLength(1);
      const winner = resA ? rRetryA : rRetryB;
      const loser = resA ? rRetryB : rRetryA;
      expect(await store.getTokenRecord(rOrphan2.accessToken)).toBeUndefined();
      expect(await store.getValidationCache(rOrphan2.accessToken)).toBeUndefined();
      expect(await store.getTokenRecord(winner.accessToken)).toEqual(winner);
      expect(await store.getRefreshIndex(winner.refreshToken)).toBe(winner.accessToken);
      expect(await store.getTokenRecord(loser.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(loser.refreshToken)).toBeUndefined();

      for (const ev of redis.evalHistory) {
        expect(ev.numKeys).toBe(1);
      }
      for (const cmd of redis.commandHistory) {
        expect(cmd.keys.length).toBeLessThanOrEqual(1);
      }
    });

    it("stale-lease fencing: slow worker A whose lease expired and was reclaimed by worker B fails closed at every write fence, leaving worker B intact and zero keys from worker A", async () => {
      const baseNow = Date.now();
      let currentNow = baseNow;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);

      try {
        // Case 1: Worker A stalls right after CLAIM_REFRESH_INDEX_LUA (before pre-token fence).
        // Worker B reclaims and succeeds; when Worker A resumes, pre-token fence aborts WITHOUT writing token:{at-A}.
        {
          const rOld = makeRecord({ grantId: "g-fence-1", accessToken: "at-old-1", refreshToken: "rt-old-1" });
          const rA = makeRecord({ grantId: "g-fence-1", accessToken: "at-A-1", refreshToken: "rt-A-1" });
          const rB = makeRecord({ grantId: "g-fence-1", accessToken: "at-B-1", refreshToken: "rt-B-1" });
          await store.setTokenRecord(rOld.accessToken, rOld, 86400);
          await store.setRefreshIndex(rOld.refreshToken, rOld.accessToken, 86400);

          let releaseA!: () => void;
          const aStalled = new Promise<void>((resolve) => {
            redis.onAfter(
              (e) => e.command === "EVAL" && e.keys[0] === "elnora:mcp:refresh:rt-old-1",
              async () => {
                resolve();
                await new Promise<void>((r) => {
                  releaseA = r;
                });
              },
              true,
            );
          });

          const workerA = store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-1", rA, 86400);
          await aStalled;

          currentNow = baseNow + 15_001;
          expect(await store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-1", rB, 86400)).toBe(
            true,
          );

          const cmdsBeforeResume = redis.commandHistory.length;
          releaseA();
          expect(await workerA).toBe(false);

          // Pre-token fence prevented Worker A from ever issuing SET token:{at-A-1} or SET refresh:{rt-A-1}.
          const aCmdsAfter = redis.commandHistory.slice(cmdsBeforeResume);
          expect(aCmdsAfter.some((c) => c.command === "SET" && c.keys[0] === "elnora:mcp:token:at-A-1")).toBe(false);
          expect(aCmdsAfter.some((c) => c.command === "SET" && c.keys[0] === "elnora:mcp:refresh:rt-A-1")).toBe(false);
          expect(await store.getTokenRecord(rA.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(rA.refreshToken)).toBeUndefined();
          expect(await store.getTokenRecord(rB.accessToken)).toEqual(rB);
          expect(await store.getRefreshIndex(rB.refreshToken)).toBe(rB.accessToken);
        }

        // Case 2: Worker A passes pre-token fence, writes token:{at-A-2}, then stalls before pre-refresh fence.
        // Lease expires; Worker B reclaims (deleting orphaned token:{at-A-2}) and succeeds; Worker A resumes ->
        // pre-refresh fence aborts WITHOUT writing refresh:{rt-A-2} and leaves Worker B + lineage intact.
        {
          currentNow = baseNow + 30_000;
          const rOld = makeRecord({ grantId: "g-fence-2", accessToken: "at-old-2", refreshToken: "rt-old-2" });
          const rA = makeRecord({ grantId: "g-fence-2", accessToken: "at-A-2", refreshToken: "rt-A-2" });
          const rB = makeRecord({ grantId: "g-fence-2", accessToken: "at-B-2", refreshToken: "rt-B-2" });
          await store.setTokenRecord(rOld.accessToken, rOld, 86400);
          await store.setRefreshIndex(rOld.refreshToken, rOld.accessToken, 86400);

          let releaseA!: () => void;
          const aStalled = new Promise<void>((resolve) => {
            redis.onAfter(
              (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:token:at-A-2",
              async () => {
                resolve();
                await new Promise<void>((r) => {
                  releaseA = r;
                });
              },
              true,
            );
          });

          const workerA = store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-2", rA, 86400);
          await aStalled;

          currentNow = baseNow + 45_001;
          expect(await store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-2", rB, 86400)).toBe(
            true,
          );

          const cmdsBeforeResume = redis.commandHistory.length;
          releaseA();
          expect(await workerA).toBe(false);

          // Pre-refresh fence prevented Worker A from ever writing refresh:{rt-A-2}.
          const aCmdsAfter = redis.commandHistory.slice(cmdsBeforeResume);
          expect(aCmdsAfter.some((c) => c.command === "SET" && c.keys[0] === "elnora:mcp:refresh:rt-A-2")).toBe(false);
          expect(await store.getTokenRecord(rA.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(rA.refreshToken)).toBeUndefined();
          expect(await store.getTokenRecord(rB.accessToken)).toEqual(rB);
          expect(await store.getRefreshIndex(rB.refreshToken)).toBe(rB.accessToken);
        }

        // Case 3: Worker A passes BOTH fences and stalls right BEFORE SET refresh:{rt-A-3}.
        // Lease expires; Worker B reclaims (deleting orphaned token:{at-A-3}) and completes rotation + committed lineage.
        // Worker A wakes up, writes refresh:{rt-A-3}, immediately hits FINALIZE_REFRESH_CLAIM_LUA !== 1,
        // purges ONLY (at-A-3, rt-A-3), never clobbers Worker B's committed lineage, and leaves Worker B intact.
        {
          currentNow = baseNow + 60_000;
          const rOld = makeRecord({ grantId: "g-fence-3", accessToken: "at-old-3", refreshToken: "rt-old-3" });
          const rA = makeRecord({ grantId: "g-fence-3", accessToken: "at-A-3", refreshToken: "rt-A-3" });
          const rB = makeRecord({ grantId: "g-fence-3", accessToken: "at-B-3", refreshToken: "rt-B-3" });
          await store.setTokenRecord(rOld.accessToken, rOld, 86400);
          await store.setRefreshIndex(rOld.refreshToken, rOld.accessToken, 86400);

          let releaseA!: () => void;
          const aStalled = new Promise<void>((resolve) => {
            redis.onBefore(
              (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:refresh:rt-A-3",
              async () => {
                resolve();
                await new Promise<void>((r) => {
                  releaseA = r;
                });
              },
              true,
            );
          });

          const workerA = store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-3", rA, 86400);
          await aStalled;

          currentNow = baseNow + 75_001;
          expect(await store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-3", rB, 86400)).toBe(
            true,
          );
          expect(await store.getTokenRecord(rB.accessToken)).toEqual(rB);
          expect(await store.getRefreshIndex(rB.refreshToken)).toBe(rB.accessToken);

          releaseA();
          expect(await workerA).toBe(false);

          // ZERO active keys from Worker A; Worker B's (at-B-3, rt-B-3) are 100% intact.
          expect(await store.getTokenRecord(rA.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(rA.refreshToken)).toBeUndefined();
          expect(await store.getTokenRecord(rB.accessToken)).toEqual(rB);
          expect(await store.getRefreshIndex(rB.refreshToken)).toBe(rB.accessToken);

          // Worker A did NOT clobber Worker B's committed lineage: revoking rt-old-3 still eagerly purges Worker B.
          expect(await store.revokeTokenAtomically(rOld.refreshToken, rOld.clientId, 86400)).toBe("refresh");
          expect(await store.isGrantRevoked("g-fence-3")).toBe(true);
          expect(await store.getTokenRecord(rB.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(rB.refreshToken)).toBeUndefined();
        }

        // Case 4: Worker A stalls after SET refresh:{rt-A-4}, lease expires before FINALIZE_REFRESH_CLAIM_LUA
        // with NO reclaiming worker yet: FINALIZE_REFRESH_CLAIM_LUA rejects expired lease, Worker A purges
        // ONLY (at-A-4, rt-A-4), keeps oldAccessToken untouched, and a retry cleanly recovers.
        {
          currentNow = baseNow + 90_000;
          const rOld = makeRecord({ grantId: "g-fence-4", accessToken: "at-old-4", refreshToken: "rt-old-4" });
          const rA = makeRecord({ grantId: "g-fence-4", accessToken: "at-A-4", refreshToken: "rt-A-4" });
          const rRetry = makeRecord({ grantId: "g-fence-4", accessToken: "at-retry-4", refreshToken: "rt-retry-4" });
          await store.setTokenRecord(rOld.accessToken, rOld, 86400);
          await store.setRefreshIndex(rOld.refreshToken, rOld.accessToken, 86400);

          redis.onAfter(
            (e) => e.command === "SET" && e.keys[0] === "elnora:mcp:refresh:rt-A-4",
            () => {
              currentNow = baseNow + 105_001;
            },
            true,
          );

          expect(await store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-4", rA, 86400)).toBe(
            false,
          );
          expect(await store.getTokenRecord(rA.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(rA.refreshToken)).toBeUndefined();
          expect(await store.getTokenRecord(rOld.accessToken)).toEqual(rOld);

          // Retry reclaims cleanly and succeeds.
          expect(
            await store.rotateGrantAtomically(rOld.accessToken, rOld.refreshToken, "g-fence-4", rRetry, 86400),
          ).toBe(true);
          expect(await store.getTokenRecord(rRetry.accessToken)).toEqual(rRetry);
          expect(await store.getRefreshIndex(rRetry.refreshToken)).toBe(rRetry.accessToken);
        }

        for (const ev of redis.evalHistory) {
          expect(ev.numKeys).toBe(1);
        }
        for (const cmd of redis.commandHistory) {
          expect(cmd.keys.length).toBeLessThanOrEqual(1);
        }
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("tombstones grant and purges both old and new tokens when revoking while refresh:{old} is in pending state", async () => {
      const r1 = makeRecord({ grantId: "g-rev-pend", accessToken: "acc-1", refreshToken: "ref-1" });
      const r2 = makeRecord({ grantId: "g-rev-pend", accessToken: "acc-2", refreshToken: "ref-2" });
      await store.setTokenRecord(r1.accessToken, r1, 86400);
      await store.setTokenRecord(r2.accessToken, r2, 86400);
      await store.setRefreshIndex(r2.refreshToken, r2.accessToken, 86400);
      await store.setValidationCache(r1.accessToken, { checkedAt: Math.floor(Date.now() / 1000) }, 30);
      await store.setValidationCache(r2.accessToken, { checkedAt: Math.floor(Date.now() / 1000) }, 30);

      // Put refresh:{old} into pending claim state (minimal payload without optional fields).
      await redis.set(
        `elnora:mcp:refresh:${r1.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "claim-pending-rev",
          oldAccessToken: r1.accessToken,
          newAccessToken: r2.accessToken,
          leaseUntil: Date.now() + 15_000,
        }),
        "EX",
        86400,
      );

      // Wrong clientId must fail closed without touching anything.
      expect(await store.revokeTokenAtomically(r1.refreshToken, "wrong-client", 86400)).toBeNull();
      expect(await store.isGrantRevoked("g-rev-pend")).toBe(false);
      expect(redis.rawHas(`elnora:mcp:refresh:${r1.refreshToken}`)).toBe(true);
      expect(await store.getTokenRecord(r1.accessToken)).toEqual(r1);
      expect(await store.getTokenRecord(r2.accessToken)).toEqual(r2);

      // Right clientId tombstones grantId first and purges oldAccessToken, newAccessToken, newRefreshToken, and refresh:{old}.
      expect(await store.revokeTokenAtomically(r1.refreshToken, r1.clientId, 86400)).toBe("refresh");
      expect(await store.isGrantRevoked("g-rev-pend")).toBe(true);
      expect(redis.rawHas(`elnora:mcp:refresh:${r1.refreshToken}`)).toBe(false);
      expect(await store.getTokenRecord(r1.accessToken)).toBeUndefined();
      expect(await store.getValidationCache(r1.accessToken)).toBeUndefined();
      expect(await store.getTokenRecord(r2.accessToken)).toBeUndefined();
      expect(await store.getValidationCache(r2.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r2.refreshToken)).toBeUndefined();

      // Also verify revoking oldAccessToken while refresh:{old} is pending purges both old and new tokens.
      const r3 = makeRecord({ grantId: "g-rev-pend-acc", accessToken: "acc-3", refreshToken: "ref-3" });
      const r4 = makeRecord({ grantId: "g-rev-pend-acc", accessToken: "acc-4", refreshToken: "ref-4" });
      await store.setTokenRecord(r3.accessToken, r3, 86400);
      await store.setTokenRecord(r4.accessToken, r4, 86400);
      await store.setRefreshIndex(r4.refreshToken, r4.accessToken, 86400);
      await redis.set(
        `elnora:mcp:refresh:${r3.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "claim-pending-rev-acc",
          oldAccessToken: r3.accessToken,
          newAccessToken: r4.accessToken,
          leaseUntil: Date.now() + 15_000,
        }),
        "EX",
        86400,
      );

      expect(await store.revokeTokenAtomically(r3.accessToken, r3.clientId, 86400)).toBe("access");
      expect(await store.isGrantRevoked("g-rev-pend-acc")).toBe(true);
      expect(redis.rawHas(`elnora:mcp:refresh:${r3.refreshToken}`)).toBe(false);
      expect(await store.getTokenRecord(r3.accessToken)).toBeUndefined();
      expect(await store.getTokenRecord(r4.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(r4.refreshToken)).toBeUndefined();

      for (const cmd of redis.commandHistory) {
        expect(cmd.keys.length).toBeLessThanOrEqual(1);
      }
    });
  });
});
