import { describe, it, expect, vi, beforeEach } from "vitest";
import axios from "axios";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { ElnoraOAuthProvider } from "../../src/auth/provider.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import { RedisTokenStore } from "../../src/auth/redis-token-store.js";
import type { ElnoraConfig, TokenRecord } from "../../src/types.js";

const { FakeClusterRedis, db } = vi.hoisted(() => {
  const db = new Map<string, string>();
  /** Like a Redis cluster, it refuses a command or script over keys of different hash slots. */
  const oneSlot = (keys: string[]) => {
    if (keys.length !== 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
  };
  class FakeClusterRedis {
    async get(key: string) {
      return db.get(key) ?? null;
    }
    async set(key: string, value: string, ...options: (string | number)[]) {
      if (options.includes("XX") && !db.has(key)) return null;
      db.set(key, value);
      return "OK";
    }
    async del(...keys: string[]) {
      oneSlot(keys);
      return db.delete(keys[0]) ? 1 : 0;
    }
    async exists(...keys: string[]) {
      oneSlot(keys);
      return db.has(keys[0]) ? 1 : 0;
    }
    async call(_command: string, _script: string, keyCount: string, ...args: string[]) {
      oneSlot(args.slice(0, Number(keyCount)));
      throw new Error("scripts are not emulated");
    }
  }
  return { FakeClusterRedis, db };
});
vi.mock("ioredis", () => ({ Redis: FakeClusterRedis }));

const config: ElnoraConfig = {
  apiUrl: "https://api.example.com",
  tokenValidationUrl: "https://api.example.com/auth/validate-token",
  port: 0,
  publicUrl: "https://mcp.example.com",
  loginUrl: "https://platform.example.com/login",
  tokenExchangeUrl: "https://api.example.com/oauth/token",
  platformClientId: "mcp-server",
  platformClientSecret: "secret",
  mcpServiceKey: "test-service-key",
  redisUrl: "redis://localhost:6379",
  allowHostedClients: false,
};
const TTL = 3600;
const client = { client_id: "client-1", redirect_uris: ["http://localhost/callback"] } as OAuthClientInformationFull;

function tokenRecord(name: string, extra: Partial<TokenRecord> = {}): TokenRecord {
  const now = Math.floor(Date.now() / 1000);
  return {
    grantId: "grant-1",
    accessToken: `access-${name}`,
    refreshToken: `refresh-${name}`,
    platformToken: `platform-${name}`,
    platformRefreshToken: `platform-refresh-${name}`,
    clientId: client.client_id,
    scopes: ["tasks:read"],
    expiresAt: now + TTL,
    createdAt: now,
    ...extra,
  };
}

describe("RedisTokenStore on a cluster", () => {
  let store: RedisTokenStore;

  const save = async (record: TokenRecord) => {
    await store.setTokenRecord(record.accessToken, record, TTL);
    await store.setRefreshIndex(record.refreshToken, record.accessToken, TTL);
  };
  const rotate = (from: TokenRecord, to: TokenRecord) =>
    store.rotateGrantAtomically(from.accessToken, from.refreshToken, "grant-1", to, TTL);

  beforeEach(() => {
    db.clear();
    store = new RedisTokenStore(config.redisUrl);
  });

  it.each([
    ["a new sign-in", {}],
    ["a sign-in from before grant families", { grantId: undefined }],
  ])("refreshes %s, and revoking its old token ends the new ones", async (_label, extra) => {
    const post = vi.spyOn(axios, "post").mockResolvedValue({ data: { access_token: "platform-new", refresh_token: "platform-refresh-new", expires_in: TTL } });
    try {
      const provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
      const old = tokenRecord("old", extra);
      await save(old);

      const tokens = await provider.exchangeRefreshToken(client, old.refreshToken);
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-new");
      expect(await store.getTokenRecord(old.accessToken)).toBeUndefined();
      await expect(provider.exchangeRefreshToken(client, old.refreshToken)).rejects.toThrow("Invalid refresh token");

      await provider.revokeToken(client, { token: old.refreshToken });
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow("no longer valid");
      expect(await provider.getPlatformToken(tokens.access_token)).toBeUndefined();
    } finally {
      post.mockRestore();
    }
  });

  it("lets only one of two rotations of a refresh token win", async () => {
    const [old, first, second] = [tokenRecord("old"), tokenRecord("first"), tokenRecord("second")];
    await save(old);

    const won = await Promise.all([rotate(old, first), rotate(old, second)]);
    expect([...won].sort()).toEqual([false, true]);

    const [winner, loser] = won[0] ? [first, second] : [second, first];
    expect(await store.getRefreshIndex(winner.refreshToken)).toBe(winner.accessToken);
    expect(await store.getTokenRecord(loser.accessToken)).toBeUndefined();
    expect(await store.getRefreshIndex(loser.refreshToken)).toBeUndefined();
  });

  it.each(["access", "refresh"] as const)("a revocation of the old %s token during its rotation ends the grant", async (kind) => {
    const old = tokenRecord("old");
    await save(old);

    const token = kind === "access" ? old.accessToken : old.refreshToken;
    await Promise.all([rotate(old, tokenRecord("new")), store.revokeTokenAtomically(token, client.client_id, TTL)]);
    expect(await store.isGrantRevoked("grant-1")).toBe(true);
    expect(await store.updateTokenRecordIfExists("access-new", tokenRecord("new"), TTL)).toBe(false);
  });

  it("finds the grant of a replaced token, and only for the client that owns it", async () => {
    const [old, next] = [tokenRecord("old"), tokenRecord("new")];
    await save(old);
    expect(await rotate(old, next)).toBe(true);
    await store.deleteTokenRecord(old.accessToken);

    for (const token of [old.accessToken, old.refreshToken, next.accessToken, next.refreshToken, "unknown"]) {
      expect(await store.revokeTokenAtomically(token, "another-client", TTL)).toBeNull();
    }
    expect(await store.isGrantRevoked("grant-1")).toBe(false);
    expect(await store.revokeTokenAtomically(old.accessToken, client.client_id, TTL)).toBe("access");
    expect(await store.isGrantRevoked("grant-1")).toBe(true);
    expect(await rotate(next, tokenRecord("later"))).toBe(false);
  });

  it("does not bring a deleted token record back", async () => {
    expect(await store.updateTokenRecordIfExists("access-old", tokenRecord("old"), TTL)).toBe(false);
    expect(await store.getTokenRecord("access-old")).toBeUndefined();
  });
});
