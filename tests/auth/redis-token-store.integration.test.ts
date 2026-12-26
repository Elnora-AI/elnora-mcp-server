import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Redis } from "ioredis";
import { RedisTokenStore, type RedisClientLike } from "../../src/auth/redis-token-store.js";
import type { AuthorizationSession, TokenRecord } from "../../src/types.js";

const REDIS_URL = process.env.REDIS_URL;
const TEST_PREFIX = "elnora:mcp:";

let store: RedisTokenStore;
let cleanupRedis: Redis;

beforeAll(async () => {
  if (!REDIS_URL) return;
  cleanupRedis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
  await cleanupRedis.ping();
  store = new RedisTokenStore(REDIS_URL);
});

afterAll(async () => {
  await store?.disconnect();
  cleanupRedis?.disconnect();
});

beforeEach(async () => {
  if (!REDIS_URL) return;
  // Clean up token keys without deleting the parallel client suite's keys.
  // Delete one key per command so cleanup is safe against cluster-mode Redis/Valkey.
  const keys = (await cleanupRedis.keys(`${TEST_PREFIX}*`)).filter((key) => !key.startsWith(`${TEST_PREFIX}client:`));
  for (const key of keys) {
    await cleanupRedis.del(key);
  }
});

describe.skipIf(!REDIS_URL)("RedisTokenStore integration", () => {
  const mockSession: AuthorizationSession = {
    clientId: "test-client",
    codeChallenge: "challenge-123",
    redirectUri: "http://localhost:3000/callback",
    scopes: ["tasks:read"],
    state: "test-state",
    platformState: "platform-state-123",
    createdAt: Date.now(),
  };

  const mockTokenRecord: TokenRecord = {
    accessToken: "access-token-123",
    refreshToken: "refresh-token-123",
    platformToken: "platform-token-123",
    clientId: "test-client",
    scopes: ["tasks:read"],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    createdAt: Math.floor(Date.now() / 1000),
  };

  describe("ping", () => {
    it("succeeds when Redis is available", async () => {
      await expect(store.ping()).resolves.not.toThrow();
    });
  });

  describe("sessions", () => {
    it("stores and retrieves a session", async () => {
      await store.setSession("auth-code-1", mockSession, 300);
      const retrieved = await store.getSession("auth-code-1");
      expect(retrieved).toEqual(mockSession);
    });

    it("returns undefined for missing session", async () => {
      const result = await store.getSession("nonexistent");
      expect(result).toBeUndefined();
    });

    it("deletes a session", async () => {
      await store.setSession("auth-code-2", mockSession, 300);
      await store.deleteSession("auth-code-2");
      const result = await store.getSession("auth-code-2");
      expect(result).toBeUndefined();
    });

    it("updates a session atomically", async () => {
      await store.setSession("auth-code-3", mockSession, 300);
      await store.updateSession("auth-code-3", { platformCode: "new-platform-code" });
      const updated = await store.getSession("auth-code-3");
      expect(updated?.platformCode).toBe("new-platform-code");
      expect(updated?.clientId).toBe("test-client"); // Other fields preserved
    });

    it("respects TTL on sessions", async () => {
      await store.setSession("auth-code-ttl", mockSession, 1);
      // Verify key exists
      const before = await store.getSession("auth-code-ttl");
      expect(before).toBeDefined();
      // Wait for TTL to expire
      await new Promise((r) => setTimeout(r, 1500));
      const after = await store.getSession("auth-code-ttl");
      expect(after).toBeUndefined();
    });
  });

  describe("token records", () => {
    it("stores and retrieves a token record", async () => {
      await store.setTokenRecord("access-token-1", mockTokenRecord, 86400);
      const retrieved = await store.getTokenRecord("access-token-1");
      expect(retrieved).toEqual(mockTokenRecord);
    });

    it("returns undefined for missing token record", async () => {
      const result = await store.getTokenRecord("nonexistent");
      expect(result).toBeUndefined();
    });

    it("deletes a token record", async () => {
      await store.setTokenRecord("access-token-2", mockTokenRecord, 86400);
      await store.deleteTokenRecord("access-token-2");
      const result = await store.getTokenRecord("access-token-2");
      expect(result).toBeUndefined();
    });

    it("stores token records with prefixed keys", async () => {
      await store.setTokenRecord("test-token-value", mockTokenRecord, 86400);
      const keys = await cleanupRedis.keys(`${TEST_PREFIX}token:*`);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys[0]).toBe("elnora:mcp:token:test-token-value");
    });
  });

  describe("refresh index", () => {
    it("stores and retrieves a refresh-to-access mapping", async () => {
      await store.setRefreshIndex("refresh-1", "access-1", 86400);
      const accessToken = await store.getRefreshIndex("refresh-1");
      expect(accessToken).toBe("access-1");
    });

    it("returns undefined for missing refresh token", async () => {
      const result = await store.getRefreshIndex("nonexistent");
      expect(result).toBeUndefined();
    });

    it("deletes a refresh index entry", async () => {
      await store.setRefreshIndex("refresh-2", "access-2", 86400);
      await store.deleteRefreshIndex("refresh-2");
      const result = await store.getRefreshIndex("refresh-2");
      expect(result).toBeUndefined();
    });
  });

  describe("grant family revocation and atomic rotation", () => {
    it("atomically rotates a live grant and tombstones rotated tokens on revocation", async () => {
      const grantId = "grant-family-1";
      const oldRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "old-access", refreshToken: "old-refresh" };
      const newRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "new-access", refreshToken: "new-refresh" };
      await store.setTokenRecord(oldRecord.accessToken, oldRecord, 86400);
      await store.setRefreshIndex(oldRecord.refreshToken, oldRecord.accessToken, 86400);

      const rotated = await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, newRecord, 86400);
      expect(rotated).toBe(true);
      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBeUndefined();
      expect(await store.getRefreshIndex(newRecord.refreshToken)).toBe(newRecord.accessToken);
      expect(await store.getTokenRecord(newRecord.accessToken)).toEqual(newRecord);

      // Revoking the already-rotated old refresh token tombstones the shared grant family via lineage.
      const revoked = await store.revokeTokenAtomically(oldRecord.refreshToken, oldRecord.clientId, 86400);
      expect(revoked).toBe("refresh");
      expect(await store.isGrantRevoked(grantId)).toBe(true);

      // Subsequent updates/rotations against the tombstoned grant family are rejected atomically.
      expect(await store.updateTokenRecordIfExists(newRecord.accessToken, newRecord, 86400)).toBe(false);
      const secondRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "third-access", refreshToken: "third-refresh" };
      expect(await store.rotateGrantAtomically(newRecord.accessToken, newRecord.refreshToken, grantId, secondRecord, 86400)).toBe(false);
      expect(await store.getTokenRecord(secondRecord.accessToken)).toBeUndefined();
    });

    it("refuses atomic rotation when the grant was revoked concurrently", async () => {
      const grantId = "grant-family-2";
      const oldRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "old-access-2", refreshToken: "old-refresh-2" };
      const newRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "new-access-2", refreshToken: "new-refresh-2" };
      await store.setTokenRecord(oldRecord.accessToken, oldRecord, 86400);
      await store.setRefreshIndex(oldRecord.refreshToken, oldRecord.accessToken, 86400);

      expect(await store.revokeTokenAtomically(oldRecord.accessToken, "wrong-client", 86400)).toBeNull();
      expect(await store.revokeTokenAtomically(oldRecord.accessToken, oldRecord.clientId, 86400)).toBe("access");

      const rotated = await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, newRecord, 86400);
      expect(rotated).toBe(false);
      expect(await store.getTokenRecord(newRecord.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(newRecord.refreshToken)).toBeUndefined();
    });

    it("restores refresh:{old} with preserved TTL on write failure using real Redis Lua", async () => {
      const grantId = "grant-family-rollback";
      const oldRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "rb-old-acc", refreshToken: "rb-old-ref" };
      const failRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "rb-fail-acc", refreshToken: "rb-fail-ref" };
      const retryRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "rb-retry-acc", refreshToken: "rb-retry-ref" };

      await store.setTokenRecord(oldRecord.accessToken, oldRecord, 3600);
      await store.setRefreshIndex(oldRecord.refreshToken, oldRecord.accessToken, 3600);

      // Wrap live Redis client to fail once on writing refresh:{new} while executing all real Lua scripts on Redis.
      let failedOnce = false;
      const faultingClient: RedisClientLike = {
        get: (k) => cleanupRedis.get(k),
        set: ((k: string, v: string | Buffer | number, ...rest: unknown[]) => {
          if (!failedOnce && k === `${TEST_PREFIX}refresh:${failRecord.refreshToken}`) {
            failedOnce = true;
            return Promise.reject(new Error("Simulated transient Redis write error"));
          }
          return (cleanupRedis.set as (...a: unknown[]) => Promise<"OK" | null>)(k, v, ...rest);
        }) as RedisClientLike["set"],
        del: ((...keys: string[]) => cleanupRedis.del(...keys)) as RedisClientLike["del"],
        exists: ((...keys: string[]) => cleanupRedis.exists(...keys)) as RedisClientLike["exists"],
        call: ((cmd: string, ...args: unknown[]) => cleanupRedis.call(cmd, ...(args as string[]))) as RedisClientLike["call"],
        ping: () => cleanupRedis.ping(),
        quit: () => Promise.resolve("OK" as const),
      };
      const faultingStore = new RedisTokenStore(faultingClient);

      await expect(
        faultingStore.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, failRecord, 3600),
      ).rejects.toThrow("Simulated transient Redis write error");

      // Real RESTORE_REFRESH_INDEX_LUA restored refresh:{old} back to oldAccessToken and preserved TTL.
      expect(await cleanupRedis.get(`${TEST_PREFIX}refresh:${oldRecord.refreshToken}`)).toBe(oldRecord.accessToken);
      const remainingPttl = await cleanupRedis.pttl(`${TEST_PREFIX}refresh:${oldRecord.refreshToken}`);
      expect(remainingPttl).toBeGreaterThan(3_000_000);
      expect(await store.getTokenRecord(failRecord.accessToken)).toBeUndefined();

      // Retry succeeds cleanly.
      expect(
        await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, retryRecord, 3600),
      ).toBe(true);
      expect(await store.getTokenRecord(retryRecord.accessToken)).toEqual(retryRecord);
      expect(await store.getRefreshIndex(retryRecord.refreshToken)).toBe(retryRecord.accessToken);
      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(oldRecord.accessToken)).toBeUndefined();
    });

    it("handles active/expired pending claims and pending-state revocation cleanly on real Redis", async () => {
      // 1. Active vs expired pending claim without successor -> reject before expiry, reclaim after expiry.
      const grantId = "grant-family-pending";
      const oldRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "pend-old-acc", refreshToken: "pend-old-ref" };
      const retryRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "pend-new-acc", refreshToken: "pend-new-ref" };
      await store.setTokenRecord(oldRecord.accessToken, oldRecord, 3600);
      await cleanupRedis.set(
        `${TEST_PREFIX}refresh:${oldRecord.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "active-claim-1",
          oldAccessToken: oldRecord.accessToken,
          newAccessToken: "unwritten-acc",
          leaseUntil: Date.now() + 15_000,
        }),
        "EX",
        3600,
      );

      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBeUndefined();
      expect(
        await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, retryRecord, 3600),
      ).toBe(false);

      // Expire the lease and verify real CLAIM_REFRESH_INDEX_LUA reclaims it cleanly.
      await cleanupRedis.set(
        `${TEST_PREFIX}refresh:${oldRecord.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "expired-claim-1",
          oldAccessToken: oldRecord.accessToken,
          newAccessToken: "unwritten-acc",
          leaseUntil: Date.now() - 1000,
        }),
        "EX",
        3600,
      );
      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBe(oldRecord.accessToken);
      expect(
        await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, retryRecord, 3600),
      ).toBe(true);
      expect(await store.getTokenRecord(retryRecord.accessToken)).toEqual(retryRecord);
      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBeUndefined();

      // 2. Pending claim revocation tombstones grantId and purges both old and new tokens.
      const revGrantId = "grant-family-pending-rev";
      const revOld: TokenRecord = { ...mockTokenRecord, grantId: revGrantId, accessToken: "prev-old-acc", refreshToken: "prev-old-ref" };
      const revNew: TokenRecord = { ...mockTokenRecord, grantId: revGrantId, accessToken: "prev-new-acc", refreshToken: "prev-new-ref" };
      await store.setTokenRecord(revOld.accessToken, revOld, 3600);
      await store.setTokenRecord(revNew.accessToken, revNew, 3600);
      await store.setRefreshIndex(revNew.refreshToken, revNew.accessToken, 3600);
      await cleanupRedis.set(
        `${TEST_PREFIX}refresh:${revOld.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "pending-rev-claim",
          oldAccessToken: revOld.accessToken,
          newAccessToken: revNew.accessToken,
          leaseUntil: Date.now() + 15_000,
        }),
        "EX",
        3600,
      );

      expect(await store.revokeTokenAtomically(revOld.refreshToken, revOld.clientId, 3600)).toBe("refresh");
      expect(await store.isGrantRevoked(revGrantId)).toBe(true);
      expect(await store.getTokenRecord(revOld.accessToken)).toBeUndefined();
      expect(await store.getTokenRecord(revNew.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(revNew.refreshToken)).toBeUndefined();
      expect(await cleanupRedis.get(`${TEST_PREFIX}refresh:${revOld.refreshToken}`)).toBeNull();
    });
  });

  describe("validation cache", () => {
    it("stores and retrieves a validation timestamp", async () => {
      const now = Math.floor(Date.now() / 1000);
      await store.setValidationCache("access-vc-1", now, 30);
      const retrieved = await store.getValidationCache("access-vc-1");
      expect(retrieved).toBe(now);
    });

    it("returns undefined for missing cache entry", async () => {
      const result = await store.getValidationCache("nonexistent");
      expect(result).toBeUndefined();
    });

    it("deletes a validation cache entry", async () => {
      const now = Math.floor(Date.now() / 1000);
      await store.setValidationCache("access-vc-2", now, 30);
      await store.deleteValidationCache("access-vc-2");
      const result = await store.getValidationCache("access-vc-2");
      expect(result).toBeUndefined();
    });
  });

  describe("API-key validation cache", () => {
    it("round-trips an API-key validation result", async () => {
      await store.setApiKeyValidation("key-hash-1", { userId: "42", organizationId: "org-1", scopes: ["tasks:read"] }, 60);
      const result = await store.getApiKeyValidation("key-hash-1");
      expect(result).toEqual({ userId: "42", organizationId: "org-1", scopes: ["tasks:read"] });
    });

    it("returns undefined for missing entries", async () => {
      const result = await store.getApiKeyValidation("does-not-exist");
      expect(result).toBeUndefined();
    });

    it("preserves a negative result separately from a cache miss", async () => {
      await store.setApiKeyValidation("key-hash-invalid", null, 30);
      expect(await store.getApiKeyValidation("key-hash-invalid")).toBeNull();
      await store.deleteApiKeyValidation("key-hash-invalid");
      expect(await store.getApiKeyValidation("key-hash-invalid")).toBeUndefined();
    });

    it("respects TTL", async () => {
      await store.setApiKeyValidation("key-hash-ttl", { userId: "1", scopes: [] }, 1);
      await new Promise((r) => setTimeout(r, 1500));
      const result = await store.getApiKeyValidation("key-hash-ttl");
      expect(result).toBeUndefined();
    });

    it("deletes on request", async () => {
      await store.setApiKeyValidation("key-hash-del", { userId: "1", scopes: [] }, 60);
      await store.deleteApiKeyValidation("key-hash-del");
      const result = await store.getApiKeyValidation("key-hash-del");
      expect(result).toBeUndefined();
    });
  });
});
