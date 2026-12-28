import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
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

  describe("the scripts themselves", () => {
    it("does not bring a deleted record back", async () => {
      await expect(store.updateTokenRecordIfExists("gone", { ...mockTokenRecord, accessToken: "gone" }, 60)).resolves.toBe(false);
      expect(await cleanupRedis.exists(`${TEST_PREFIX}token:gone`)).toBe(0);
    });

    it("loses the claim when another server claimed the refresh token a moment earlier", async () => {
      const record = { ...mockTokenRecord, accessToken: "old-a", refreshToken: "old-r", grantId: "g" };
      await store.setTokenRecord("old-a", record, 60);
      await store.setRefreshIndex("old-r", "old-a", 60);
      const theirs = JSON.stringify({ pending: true, claimId: "theirs", oldAccessToken: "old-a", newAccessToken: "their-a", leaseUntil: Date.now() + 15_000 });
      let raced = false;
      const racing = new Proxy(cleanupRedis, {
        get: (target, key) => key !== "call" ? Reflect.get(target, key, target).bind(target) : async (...args: [string, ...string[]]) => {
          if (!raced) { raced = true; await cleanupRedis.set(`${TEST_PREFIX}refresh:old-r`, theirs, "EX", 60); }
          return target.call(...args);
        },
      }) as unknown as RedisClientLike;
      const next = { ...record, accessToken: "new-a", refreshToken: "new-r" };

      await expect(new RedisTokenStore(racing).rotateGrantAtomically("old-a", "old-r", "g", next, 60)).resolves.toBe(false);
      expect(await cleanupRedis.get(`${TEST_PREFIX}refresh:old-r`)).toBe(theirs);
      expect(await cleanupRedis.exists(`${TEST_PREFIX}token:new-a`)).toBe(0);
    });
  });

  describe("grant-state and lineage Lua guards", () => {
    const grantId = "lua-guards";
    const grantKey = `${TEST_PREFIX}grant-state:${grantId}`;
    const ttl = 60;
    const oldRecord = { ...mockTokenRecord, grantId, accessToken: "lua-old-a", refreshToken: "lua-old-r" };
    const nextRecord = { ...oldRecord, accessToken: "lua-next-a", refreshToken: "lua-next-r" };

    async function seedRotation() {
      await store.setTokenRecord(oldRecord.accessToken, oldRecord, ttl);
      await store.setRefreshIndex(oldRecord.refreshToken, oldRecord.accessToken, ttl);
    }

    function rotate(using = store) {
      return using.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, nextRecord, ttl);
    }

    function beforeEval(name: string, setup: (key: string, argv: string[]) => Promise<unknown>) {
      const client = new Proxy(cleanupRedis, {
        get: (target, key) => key !== "call" ? Reflect.get(target, key, target).bind(target)
          : async (command: string, ...args: string[]) => {
            if (command === "EVAL" && args[0].startsWith(`\n-- ${name}\n`)) {
              await setup(args[2], args.slice(3));
            }
            return target.call(command, ...args);
          },
      }) as RedisClientLike;
      return new RedisTokenStore(client);
    }

    it.each([
      ["a live rotation claim", { currentAccessToken: oldRecord.accessToken, activeClaimId: "other" }],
      ["a different current access token", { currentAccessToken: nextRecord.accessToken }],
    ] as const)("refuses conditional revocation with %s", async (_reason, state) => {
      const now = Date.now();
      const protectedState = "activeClaimId" in state ? { ...state, activeClaimExpiresAt: now + 30_000 } : state;
      const raw = JSON.stringify(protectedState);
      await cleanupRedis.set(grantKey, raw, "EX", ttl);

      await expect(store.markGrantRevokedIfUnrotated(grantId, oldRecord.accessToken, ttl, now)).resolves.toBe(false);
      expect(await cleanupRedis.get(grantKey)).toBe(raw);
    });

    it.each([
      ["a revoked grant", { revoked: true }],
      ["a different current access token", { currentAccessToken: nextRecord.accessToken }],
      ["another live claim", { currentAccessToken: oldRecord.accessToken, activeClaimId: "other" }],
    ] as const)("refuses a rotation claim with %s", async (_reason, state) => {
      await seedRotation();
      let raw: string | undefined;
      const racing = beforeEval("claim_grant_state", (key, argv) => {
        const protectedState = "activeClaimId" in state
          ? { ...state, activeClaimExpiresAt: Number(argv[4]) + 30_000 }
          : state;
        raw = JSON.stringify(protectedState);
        return cleanupRedis.set(key, raw, "EX", ttl);
      });

      await expect(rotate(racing)).resolves.toBe(false);
      expect(raw).toBeDefined();
      expect(await cleanupRedis.get(grantKey)).toBe(raw);
      expect(await store.getTokenRecord(nextRecord.accessToken)).toBeUndefined();
    });

    it.each([
      ["the grant is revoked", { revoked: true }],
      ["another server took over the claim", { activeClaimId: "other" }],
    ])("does not commit if %s", async (_reason, change) => {
      await seedRotation();
      let raw: string | undefined;
      const racing = beforeEval("commit_grant_state", async (key) => {
        const state = JSON.parse((await cleanupRedis.get(key))!);
        raw = JSON.stringify({ ...state, ...change });
        await cleanupRedis.set(key, raw, "EX", ttl);
      });

      await expect(rotate(racing)).resolves.toBe(false);
      expect(raw).toBeDefined();
      expect(await cleanupRedis.get(grantKey)).toBe(raw);
      expect(await store.getTokenRecord(nextRecord.accessToken)).toBeUndefined();
    });

    it("a claim protects the grant from revocation only until its lease ends", async () => {
      await seedRotation();
      const dead = beforeEval("commit_grant_state", () => Promise.reject(new Error("Connection is closed.")));
      const undo = vi.spyOn(dead as unknown as { releaseGrantStateClaim(): Promise<boolean> }, "releaseGrantStateClaim");
      undo.mockRejectedValue(new Error("Connection is closed."));
      await expect(rotate(dead)).rejects.toThrow("Connection is closed.");

      const revoke = (now: number) => store.markGrantRevokedIfUnrotated(grantId, oldRecord.accessToken, ttl, now);
      expect(await revoke(Date.now())).toBe(false);
      expect(await revoke(Date.now() + 15_001)).toBe(true);
    });

    it("saves the renewed platform token's hash also when the first try fails", async () => {
      await seedRotation();
      let failures = 0;
      const flaky = beforeEval("sync_grant_state_on_update", async () => {
        if (failures++ === 0) throw new Error("Connection is closed.");
      });
      const renewed = { ...oldRecord, platformRefreshToken: "renewed-platform-refresh" };
      expect(await flaky.updateTokenRecordIfExists(oldRecord.accessToken, renewed, ttl)).toBe(true);

      // With a stale hash, the platform's rejection of the renewed token could not end the grant.
      expect(
        await store.markGrantRevokedIfUnrotated(grantId, oldRecord.accessToken, ttl, Date.now(), "renewed-platform-refresh"),
      ).toBe(true);
    });

    it("advances the grant's current access token on commit", async () => {
      await seedRotation();

      await expect(rotate()).resolves.toBe(true);
      expect(JSON.parse((await cleanupRedis.get(grantKey))!)).toMatchObject({
        currentAccessToken: nextRecord.accessToken,
      });
    });

    it("does not overwrite lineage from a newer claim lease", async () => {
      await seedRotation();
      const lineageKey = `${TEST_PREFIX}lineage:${oldRecord.accessToken}`;
      let raw: string | undefined;
      const racing = beforeEval("set_lineage_for_claim", async (key, argv) => {
        if (key !== lineageKey) return;
        raw = JSON.stringify({
          grantId,
          clientId: oldRecord.clientId,
          tokenType: "access",
          newAccessToken: "newer-a",
          newRefreshToken: "newer-r",
          claimId: "newer-claim",
          claimLeaseUntil: Number(argv[2]) + 30_000,
        });
        await cleanupRedis.set(key, raw, "EX", ttl);
      });

      await expect(rotate(racing)).resolves.toBe(false);
      expect(raw).toBeDefined();
      expect(await cleanupRedis.get(lineageKey)).toBe(raw);
      expect(await store.getTokenRecord(nextRecord.accessToken)).toBeUndefined();
    });

    it("clears expired claim lineage even when the retry cannot rotate", async () => {
      await seedRotation();
      const claimId = "expired-claim";
      const leaseUntil = Date.now() - 1_000;
      await cleanupRedis.set(`${TEST_PREFIX}refresh:${oldRecord.refreshToken}`, JSON.stringify({
        pending: true,
        claimId,
        oldAccessToken: oldRecord.accessToken,
        newAccessToken: "undisclosed-a",
        newRefreshToken: "undisclosed-r",
        leaseUntil,
      }), "EX", ttl);
      await cleanupRedis.set(grantKey, JSON.stringify({ currentAccessToken: "different-a" }), "EX", ttl);
      const lineages = [
        [oldRecord.accessToken, "access"],
        [oldRecord.refreshToken, "refresh"],
      ] as const;
      for (const [token, tokenType] of lineages) {
        await cleanupRedis.set(`${TEST_PREFIX}lineage:${token}`, JSON.stringify({
          grantId,
          clientId: oldRecord.clientId,
          tokenType,
          newAccessToken: "undisclosed-a",
          newRefreshToken: "undisclosed-r",
          claimId,
          claimLeaseUntil: leaseUntil,
        }), "EX", ttl);
      }

      await expect(rotate()).resolves.toBe(false);
      for (const [token, tokenType] of lineages) {
        const key = `${TEST_PREFIX}lineage:${token}`;
        expect(JSON.parse((await cleanupRedis.get(key))!)).toEqual({
          grantId,
          clientId: oldRecord.clientId,
          tokenType,
        });
        expect(await cleanupRedis.pttl(key)).toBeGreaterThan(0);
      }
    });
  });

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

    describe("one failed Redis command never strands a sign-in", () => {
      const grantId = "grant-one-failure";
      const record = (name: string): TokenRecord => ({
        ...mockTokenRecord,
        grantId,
        accessToken: `of-${name}-acc`,
        refreshToken: `of-${name}-ref`,
        platformRefreshToken: "platform-refresh",
      });
      const [old, lost, retry, next] = ["old", "lost", "retry", "next"].map(record);
      const rotate = (using: RedisTokenStore, from: TokenRecord, to: TokenRecord) =>
        using.rotateGrantAtomically(from.accessToken, from.refreshToken, grantId, to, 3600);

      /** Fails the EVALs that `fails` names. `applied`: Redis ran the script, and only its answer was lost. */
      function faultingStore(fails: (script: string, count: number) => boolean, applied: boolean): RedisTokenStore {
        let count = 0;
        const client = new Proxy(cleanupRedis, {
          get: (target, key) => {
            if (key !== "call") return Reflect.get(target, key, target).bind(target);
            return async (command: string, ...args: string[]) => {
              if (!fails(args[0], ++count)) return target.call(command, ...args);
              if (applied) await target.call(command, ...args);
              throw new Error("Connection is closed.");
            };
          },
        });
        return new RedisTokenStore(client);
      }

      beforeEach(async () => {
        await store.setTokenRecord(old.accessToken, old, 3600);
        await store.setRefreshIndex(old.refreshToken, old.accessToken, 3600);
      });

      // The scripts of one rotation: claim refresh, claim grant, 2 x lineage, commit, retire.
      it.each([1, 2, 3, 4, 5, 6].flatMap((step) => [[step, false], [step, true]] as const))(
        "script %i fails (applied: %s): the same refresh token works at once, and so does the one after it",
        async (step, applied) => {
          await expect(rotate(faultingStore((_script, count) => count === step, applied), old, lost)).rejects.toThrow(
            "Connection is closed.",
          );
          expect(await store.getTokenRecord(lost.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(lost.refreshToken)).toBeUndefined();
          expect(await store.getRefreshIndex(old.refreshToken)).toBe(old.accessToken);

          expect(await rotate(store, old, retry)).toBe(true);
          expect(await rotate(store, retry, next)).toBe(true);
          expect(await store.getRefreshIndex(next.refreshToken)).toBe(next.accessToken);
        },
      );

      it.each([...[1, 2, 3, 4, 5].flatMap((step) => [[step, false], [step, true]] as const), [6, false] as const])(
        "every script from %i on fails (applied: %s): the refresh token waits for the lease, then works",
        async (step, applied) => {
          const outage = faultingStore((_script, count) => count >= step, applied);
          await expect(rotate(outage, old, lost)).rejects.toThrow("Connection is closed.");

          const now = Date.now();
          const clock = vi.spyOn(Date, "now");
          try {
            // Alive all the time: either usable, or pending so that the client is told to retry.
            const usable = (await store.getRefreshIndex(old.refreshToken)) === old.accessToken;
            expect(usable || (await store.isRefreshPending(old.refreshToken))).toBe(true);
            clock.mockReturnValue(now + 15_001);
            expect(await store.getRefreshIndex(old.refreshToken)).toBe(old.accessToken);
            expect(await rotate(store, old, retry)).toBe(true);
            expect(await rotate(store, retry, next)).toBe(true);
          } finally {
            clock.mockRestore();
          }
          expect(await store.getTokenRecord(lost.accessToken)).toBeUndefined();
          expect(await store.getRefreshIndex(next.refreshToken)).toBe(next.accessToken);
        },
      );

      it("a server dies at any script and the retry fails once at any script: the refresh token still works", async () => {
        const now = Date.now();
        const clock = vi.spyOn(Date, "now");
        const stranded: string[] = [];
        let retryFailures = 0;
        try {
          for (const applied of [false, true]) {
            // Not the last script with every answer lost from there on: see the next test.
            for (let dies = 1; dies <= (applied ? 5 : 6); dies++) {
              for (let fails = 1; fails <= 14; fails++) {
                const id = `two-${applied}-${dies}-${fails}`;
                const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => ({ ...record(`${id}-${name}`), grantId: id }));
                const swap = (using: RedisTokenStore, from: TokenRecord, to: TokenRecord) =>
                  using.rotateGrantAtomically(from.accessToken, from.refreshToken, id, to, 3600);
                clock.mockReturnValue(now);
                await store.setTokenRecord(a.accessToken, a, 3600);
                await store.setRefreshIndex(a.refreshToken, a.accessToken, 3600);
                const dead = faultingStore((_script, count) => count >= dies, applied);
                await expect(swap(dead, a, b)).rejects.toThrow("Connection is closed.");

                clock.mockReturnValue(now + 15_001);
                const flaky = faultingStore((_script, count) => count === fails, applied);
                const retried = await flaky
                  .getRefreshIndex(a.refreshToken)
                  .then(() => swap(flaky, a, c))
                  .catch(() => "failed" as const);
                if (retried === "failed") retryFailures++;

                clock.mockReturnValue(now + 30_002);
                const from = retried === true ? c : a;
                const ok = (await store.getRefreshIndex(from.refreshToken)) === from.accessToken && (await swap(store, from, d));
                if (!ok) stranded.push(`${id} retried=${retried}`);
              }
            }
          }
        } finally {
          clock.mockRestore();
        }
        expect(stranded).toEqual([]);
        expect(retryFailures).toBeGreaterThan(50);
      }, 30_000); // 154 rounds against a real Redis

      it("asks for a new sign-in when Redis retired the refresh token and every answer since was lost", async () => {
        const outage = faultingStore((_script, count) => count >= 6, true);
        await expect(rotate(outage, old, lost)).rejects.toThrow("Connection is closed.");
        // Nobody can tell this from a finished rotation. It must fail closed, and not as "retry later" forever.
        expect(await store.getRefreshIndex(old.refreshToken)).toBeUndefined();
        expect(await store.isRefreshPending(old.refreshToken)).toBe(false);
        expect(await store.getTokenRecord(lost.accessToken)).toBeUndefined();
      });

      it("does not call a revoked or finished refresh token pending", async () => {
        const outage = faultingStore((_script, count) => count >= 2, false);
        await expect(rotate(outage, old, lost)).rejects.toThrow("Connection is closed.");
        expect(await store.isRefreshPending(old.refreshToken)).toBe(true);
        await store.markGrantRevoked(grantId, 3600);
        expect(await store.isRefreshPending(old.refreshToken)).toBe(false);
        expect(await store.isRefreshPending("never-issued")).toBe(false);
      });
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

    it("deletes orphaned token:{newAccess} and recovers cleanly after crash between token:{newAccess} and refresh:{newRefresh} on real Redis", async () => {
      // 1. Crash AFTER writing token:{newAccess} (and vcache) but BEFORE writing refresh:{newRefresh}:
      // After lease expiry, orphan is deleted and grant recovers cleanly on retry.
      const grantId = "grant-family-mid-crash";
      const oldRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "mc-old-acc", refreshToken: "mc-old-ref" };
      const orphanRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "mc-orphan-acc", refreshToken: "mc-orphan-ref" };
      const recoveredRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "mc-ok-acc", refreshToken: "mc-ok-ref" };

      await store.setTokenRecord(oldRecord.accessToken, oldRecord, 3600);
      await store.setTokenRecord(orphanRecord.accessToken, orphanRecord, 3600);
      await store.setValidationCache(orphanRecord.accessToken, { checkedAt: Math.floor(Date.now() / 1000) }, 30);
      await cleanupRedis.set(
        `${TEST_PREFIX}refresh:${oldRecord.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "expired-mid-crash-claim",
          oldAccessToken: oldRecord.accessToken,
          newAccessToken: orphanRecord.accessToken,
          newRefreshToken: orphanRecord.refreshToken,
          grantId,
          clientId: oldRecord.clientId,
          leaseUntil: Date.now() - 1000,
        }),
        "EX",
        3600,
      );

      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBe(oldRecord.accessToken);
      expect(await store.getTokenRecord(orphanRecord.accessToken)).toBeUndefined();
      expect(await store.getValidationCache(orphanRecord.accessToken)).toBeUndefined();

      expect(
        await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, recoveredRecord, 3600),
      ).toBe(true);
      expect(await store.getTokenRecord(recoveredRecord.accessToken)).toEqual(recoveredRecord);
      expect(await store.getRefreshIndex(recoveredRecord.refreshToken)).toBe(recoveredRecord.accessToken);
      expect(await store.getRefreshIndex(oldRecord.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(oldRecord.accessToken)).toBeUndefined();

      // 2. Crash AFTER writing BOTH token:{newAccess} AND refresh:{newRefresh}, BEFORE finalize:
      // Because refresh:{old} still exists, the successor was never disclosed to the HTTP client;
      // after lease expiry, the undisclosed keys are rolled back and the retry succeeds cleanly.
      const doneGrantId = "grant-family-both-written";
      const doneOld: TokenRecord = { ...mockTokenRecord, grantId: doneGrantId, accessToken: "bw-old-acc", refreshToken: "bw-old-ref" };
      const doneNew: TokenRecord = { ...mockTokenRecord, grantId: doneGrantId, accessToken: "bw-new-acc", refreshToken: "bw-new-ref" };
      const doneRecovered: TokenRecord = { ...mockTokenRecord, grantId: doneGrantId, accessToken: "bw-rec-acc", refreshToken: "bw-rec-ref" };

      await store.setTokenRecord(doneOld.accessToken, doneOld, 3600);
      await store.setTokenRecord(doneNew.accessToken, doneNew, 3600);
      await store.setRefreshIndex(doneNew.refreshToken, doneNew.accessToken, 3600);
      await cleanupRedis.set(
        `${TEST_PREFIX}refresh:${doneOld.refreshToken}`,
        JSON.stringify({
          pending: true,
          claimId: "expired-both-written-claim",
          oldAccessToken: doneOld.accessToken,
          newAccessToken: doneNew.accessToken,
          newRefreshToken: doneNew.refreshToken,
          grantId: doneGrantId,
          clientId: doneOld.clientId,
          leaseUntil: Date.now() - 1000,
        }),
        "EX",
        3600,
      );

      expect(
        await store.rotateGrantAtomically(doneOld.accessToken, doneOld.refreshToken, doneGrantId, doneRecovered, 3600),
      ).toBe(true);
      expect(await store.getTokenRecord(doneNew.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(doneNew.refreshToken)).toBeUndefined();
      expect(await cleanupRedis.get(`${TEST_PREFIX}refresh:${doneOld.refreshToken}`)).toBeNull();
      expect(await store.getTokenRecord(doneOld.accessToken)).toBeUndefined();
      expect(await store.getTokenRecord(doneRecovered.accessToken)).toEqual(doneRecovered);
      expect(await store.getRefreshIndex(doneRecovered.refreshToken)).toBe(doneRecovered.accessToken);
    });

    it("enforces owner-UUID CAS on unlockRefresh and atomic grant-state tombstone guards on real Redis", async () => {
      const lockA = await store.lockRefresh("live-rt-cas", 60);
      expect(typeof lockA).toBe("string");
      await store.unlockRefresh("live-rt-cas", "wrong-owner");
      expect(await store.lockRefresh("live-rt-cas", 60)).toBeNull();
      await store.unlockRefresh("live-rt-cas", lockA!);
      const lockB = await store.lockRefresh("live-rt-cas", 60);
      expect(typeof lockB).toBe("string");
      await store.unlockRefresh("live-rt-cas", lockB!);

      const grantId = "grant-live-tombstone";
      const rec: TokenRecord = {
        ...mockTokenRecord,
        grantId,
        accessToken: "lt-acc-1",
        refreshToken: "lt-ref-1",
        platformRefreshToken: "lt-plat-rt-1",
      };
      await store.setTokenRecord(rec.accessToken, rec, 3600);
      const claimA = await store.beginInPlaceRenewal(grantId, 30);
      const claimB = await store.beginInPlaceRenewal(grantId, 30);
      expect(claimA).not.toBeNull();
      expect(claimB).not.toBeNull();
      expect(await store.isRenewedInPlace(grantId)).toBe(true);

      // Another active in-place renewal prevents tombstoning.
      expect(
        await store.markGrantRevokedIfUnrotated(grantId, rec.accessToken, 3600, Date.now(), "lt-plat-rt-1", claimB!),
      ).toBe(false);
      // Committing a renewed platform refresh token also prevents stale tombstoning.
      expect(
        await store.updateTokenRecordIfExists(
          rec.accessToken,
          { ...rec, platformToken: "lt-plat-at-2", platformRefreshToken: "lt-plat-rt-2" },
          3600,
          claimA!,
        ),
      ).toBe(true);
      expect(
        await store.markGrantRevokedIfUnrotated(grantId, rec.accessToken, 3600, Date.now(), "lt-plat-rt-1", claimB!),
      ).toBe(false);
      await store.endInPlaceRenewal(grantId, claimB!);
      expect(await store.isRenewedInPlace(grantId)).toBe(false);
      expect(
        await store.markGrantRevokedIfUnrotated(grantId, rec.accessToken, 3600, Date.now(), "lt-plat-rt-2"),
      ).toBe(true);
      expect(await store.isGrantRevoked(grantId)).toBe(true);
    });

    it("enforces stale-lease fencing on real Redis when slow worker A is reclaimed by worker B", async () => {
      const grantId = "grant-family-live-fence";
      const oldRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "lf-old-acc", refreshToken: "lf-old-ref" };
      const workerARecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "lf-a-acc", refreshToken: "lf-a-ref" };
      const workerBRecord: TokenRecord = { ...mockTokenRecord, grantId, accessToken: "lf-b-acc", refreshToken: "lf-b-ref" };

      await store.setTokenRecord(oldRecord.accessToken, oldRecord, 3600);
      await store.setRefreshIndex(oldRecord.refreshToken, oldRecord.accessToken, 3600);

      // Pause Worker A right before SET refresh:{rt-A} (after writing token:{at-A} and passing both fences).
      let releaseWorkerA!: () => void;
      let signalWorkerAPaused!: () => void;
      const workerAPaused = new Promise<void>((resolve) => {
        signalWorkerAPaused = resolve;
      });
      let pausedOnce = false;

      const stalledClientA: RedisClientLike = {
        get: (k) => cleanupRedis.get(k),
        set: (async (k: string, v: string | Buffer | number, ...rest: unknown[]) => {
          if (!pausedOnce && k === `${TEST_PREFIX}refresh:${workerARecord.refreshToken}`) {
            pausedOnce = true;
            signalWorkerAPaused();
            await new Promise<void>((resolve) => {
              releaseWorkerA = resolve;
            });
          }
          return (cleanupRedis.set as (...a: unknown[]) => Promise<"OK" | null>)(k, v, ...rest);
        }) as RedisClientLike["set"],
        del: ((...keys: string[]) => cleanupRedis.del(...keys)) as RedisClientLike["del"],
        exists: ((...keys: string[]) => cleanupRedis.exists(...keys)) as RedisClientLike["exists"],
        call: ((cmd: string, ...args: unknown[]) => cleanupRedis.call(cmd, ...(args as string[]))) as RedisClientLike["call"],
        ping: () => cleanupRedis.ping(),
        quit: () => Promise.resolve("OK" as const),
      };
      const storeA = new RedisTokenStore(stalledClientA);

      const workerAPromise = storeA.rotateGrantAtomically(
        oldRecord.accessToken,
        oldRecord.refreshToken,
        grantId,
        workerARecord,
        3600,
      );
      await workerAPaused;

      // Expire Worker A's pending claim lease in Redis so Worker B can reclaim it on real Redis.
      const rawPending = await cleanupRedis.get(`${TEST_PREFIX}refresh:${oldRecord.refreshToken}`);
      expect(rawPending).not.toBeNull();
      const pendingObj = JSON.parse(rawPending!) as Record<string, unknown>;
      pendingObj.leaseUntil = Date.now() - 1000;
      await cleanupRedis.set(`${TEST_PREFIX}refresh:${oldRecord.refreshToken}`, JSON.stringify(pendingObj), "EX", 3600);

      // Worker B reclaims (deleting orphaned token:{at-A}) and completes rotation.
      expect(
        await store.rotateGrantAtomically(oldRecord.accessToken, oldRecord.refreshToken, grantId, workerBRecord, 3600),
      ).toBe(true);
      expect(await store.getTokenRecord(workerBRecord.accessToken)).toEqual(workerBRecord);
      expect(await store.getRefreshIndex(workerBRecord.refreshToken)).toBe(workerBRecord.accessToken);

      // Release Worker A: it writes refresh:{rt-A}, immediately fails real FINALIZE_REFRESH_CLAIM_LUA,
      // purges ONLY (at-A, rt-A), and leaves Worker B's keys and lineage 100% intact.
      releaseWorkerA();
      expect(await workerAPromise).toBe(false);
      expect(await store.getTokenRecord(workerARecord.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(workerARecord.refreshToken)).toBeUndefined();
      expect(await store.getTokenRecord(workerBRecord.accessToken)).toEqual(workerBRecord);
      expect(await store.getRefreshIndex(workerBRecord.refreshToken)).toBe(workerBRecord.accessToken);

      // Verify Worker B's committed lineage was NOT clobbered by Worker A.
      expect(await store.revokeTokenAtomically(oldRecord.refreshToken, oldRecord.clientId, 3600)).toBe("refresh");
      expect(await store.isGrantRevoked(grantId)).toBe(true);
      expect(await store.getTokenRecord(workerBRecord.accessToken)).toBeUndefined();
      expect(await store.getRefreshIndex(workerBRecord.refreshToken)).toBeUndefined();
    });
  });

  describe("validation cache", () => {
    it("stores and retrieves a validation result", async () => {
      const entry = { checkedAt: Math.floor(Date.now() / 1000), userId: "42", scopes: ["tasks:read"] };
      await store.setValidationCache("access-vc-1", entry, 30);
      expect(await store.getValidationCache("access-vc-1")).toEqual(entry);
    });

    it.each(["1700000000", "null", "{}", "not json"])("ignores an entry that is not a validation result (%s)", async (raw) => {
      await cleanupRedis.set("elnora:mcp:vcache:access-vc-old", raw, "EX", 30);
      expect(await store.getValidationCache("access-vc-old")).toBeUndefined();
    });

    it("returns undefined for missing cache entry", async () => {
      const result = await store.getValidationCache("nonexistent");
      expect(result).toBeUndefined();
    });

    it("deletes a validation cache entry", async () => {
      await store.setValidationCache("access-vc-2", { checkedAt: Math.floor(Date.now() / 1000) }, 30);
      await store.deleteValidationCache("access-vc-2");
      const result = await store.getValidationCache("access-vc-2");
      expect(result).toBeUndefined();
    });
  });

  describe("API-key validation cache", () => {
    it("round-trips an API-key validation result", async () => {
      await store.setApiKeyValidation("key-hash-1", { userId: "42", scopes: ["tasks:read"] }, 60);
      const result = await store.getApiKeyValidation("key-hash-1");
      expect(result).toEqual({ userId: "42", scopes: ["tasks:read"] });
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
