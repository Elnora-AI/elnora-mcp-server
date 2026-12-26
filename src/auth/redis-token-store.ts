import crypto from "node:crypto";
import { Redis } from "ioredis";
import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord, TokenValidation } from "../types.js";
import { TokenStore } from "./token-store.js";

// Redis key prefixes — tokens are base64url strings (already URL-safe, fixed-length)
const PREFIX_SESSION = "elnora:mcp:session:";
const PREFIX_TOKEN = "elnora:mcp:token:";
const PREFIX_REFRESH = "elnora:mcp:refresh:";
const PREFIX_REFRESH_LOCK = "elnora:mcp:refresh-lock:";
const PREFIX_VCACHE = "elnora:mcp:vcache:";
const PREFIX_APIKEY_VCACHE = "elnora:mcp:apikey-vcache:";
const PREFIX_REVOKED_GRANT = "elnora:mcp:revoked-grant:";
const PREFIX_LINEAGE = "elnora:mcp:lineage:";

/** Minimal Redis command surface used by RedisTokenStore (all operations touch at most one key). */
export type RedisClientLike = Pick<Redis, "get" | "set" | "del" | "exists" | "call" | "ping" | "quit">;

interface GrantLineageRecord {
  grantId: string;
  clientId: string;
  tokenType: "access" | "refresh";
  newAccessToken?: string;
  newRefreshToken?: string;
}

interface PendingRefreshClaim {
  pending: true;
  claimId: string;
  oldAccessToken: string;
  newAccessToken: string;
  leaseUntil: number;
  newRefreshToken?: string;
  grantId?: string;
  clientId?: string;
}

/** Maximum lineage hops followed during eager cleanup on revocation. */
const MAX_LINEAGE_HOPS = 16;

/** Lease duration (ms) for an in-flight refresh rotation claim before a retry may recover a crashed worker. */
const REFRESH_CLAIM_LEASE_MS = 15_000;

/**
 * Single-key Lua script for conditional token record update (cluster-safe: KEYS[1] only).
 * Refuses to resurrect a deleted record; paired with pre/post single-key tombstone checks.
 * KEYS[1] = token key
 * ARGV[1] = JSON TokenRecord, ARGV[2] = ttlSeconds
 */
const UPDATE_TOKEN_RECORD_IF_EXISTS_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
  return 1
else
  return 0
end
`;

/**
 * Single-key Lua script for atomic leased claim on the old refresh index (cluster-safe: KEYS[1] only).
 * Transitions refresh:{oldRefreshToken} in place from oldAccessToken (or an expired pending claim
 * matching expectedExpiredClaimId) to a new pending claim JSON while preserving remaining TTL.
 * Guarantees at most one concurrent refresh rotation (or post-crash recovery retry) can win.
 * Accepts our own claim too: the Redis client sends a command again when its reply was lost.
 * KEYS[1] = refresh index key
 * ARGV[1] = expected oldAccessToken
 * ARGV[2] = pending claim JSON
 * ARGV[3] = expected expired claimId ("" for normal claim)
 * ARGV[4] = current epoch ms
 */
const CLAIM_REFRESH_INDEX_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end

local canClaim = false
if current == ARGV[1] or current == ARGV[2] then
  canClaim = true
elseif ARGV[3] and ARGV[3] ~= '' then
  local nowMs = tonumber(ARGV[4])
  local ok, parsed = pcall(cjson.decode, current)
  if nowMs
     and ok
     and type(parsed) == 'table'
     and parsed.pending == true
     and parsed.oldAccessToken == ARGV[1]
     and parsed.claimId == ARGV[3]
     and type(parsed.leaseUntil) == 'number'
     and nowMs >= parsed.leaseUntil then
    canClaim = true
  end
end

if not canClaim then return 0 end

local pttl = redis.call('PTTL', KEYS[1])
if pttl == -1 then
  redis.call('SET', KEYS[1], ARGV[2])
elseif pttl > 0 then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', pttl)
else
  return 0
end
return 1
`;

/**
 * Single-key CAS Lua script to restore refresh:{oldRefreshToken} back to oldAccessToken on write
 * failure, only if the key still carries our exact claimId (preserving remaining key TTL).
 * KEYS[1] = refresh index key
 * ARGV[1] = expected claimId
 * ARGV[2] = oldAccessToken to restore
 */
const RESTORE_REFRESH_INDEX_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end
local ok, parsed = pcall(cjson.decode, current)
if not ok or type(parsed) ~= 'table' or parsed.pending ~= true or parsed.claimId ~= ARGV[1] then
  return 0
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl == -1 then
  redis.call('SET', KEYS[1], ARGV[2])
elseif pttl > 0 then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', pttl)
else
  return 0
end
return 1
`;

/**
 * Single-key CAS Lua script to delete refresh:{oldRefreshToken} once replacement tokens are
 * committed, only if the key still carries our exact claimId (and, when nowMs is provided,
 * the claim lease has not yet expired).
 * KEYS[1] = refresh index key
 * ARGV[1] = expected claimId
 * ARGV[2] = optional current epoch ms ("" to skip lease check during expired-claim cleanup)
 */
const FINALIZE_REFRESH_CLAIM_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end
local ok, parsed = pcall(cjson.decode, current)
if not ok or type(parsed) ~= 'table' or parsed.pending ~= true or parsed.claimId ~= ARGV[1] then
  return 0
end
if ARGV[2] and ARGV[2] ~= '' then
  local nowMs = tonumber(ARGV[2])
  if not nowMs or type(parsed.leaseUntil) ~= 'number' or nowMs >= parsed.leaseUntil then
    return 0
  end
end
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Single-key Lua script for atomic session update (read-modify-write, cluster-safe: KEYS[1] only).
 * Prevents race conditions on concurrent callbacks.
 * KEYS[1] = session key, ARGV[1] = JSON partial update
 * Returns 1 on success, 0 if key doesn't exist.
 */
const UPDATE_SESSION_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end
local session = cjson.decode(current)
local update = cjson.decode(ARGV[1])
for k, v in pairs(update) do
  session[k] = v
end
local ttl = redis.call('TTL', KEYS[1])
if ttl > 0 then
  redis.call('SET', KEYS[1], cjson.encode(session), 'EX', ttl)
else
  redis.call('SET', KEYS[1], cjson.encode(session))
end
return 1
`;

function parseTokenRecord(raw: string | null): TokenRecord | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as TokenRecord;
  } catch {
    return undefined;
  }
}

function parseLineage(raw: string | null): GrantLineageRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<GrantLineageRecord>;
    if (
      parsed &&
      typeof parsed.grantId === "string" &&
      parsed.grantId !== "" &&
      typeof parsed.clientId === "string"
    ) {
      return {
        grantId: parsed.grantId,
        clientId: parsed.clientId,
        tokenType: parsed.tokenType === "access" ? "access" : "refresh",
        ...(typeof parsed.newAccessToken === "string" && parsed.newAccessToken
          ? { newAccessToken: parsed.newAccessToken }
          : {}),
        ...(typeof parsed.newRefreshToken === "string" && parsed.newRefreshToken
          ? { newRefreshToken: parsed.newRefreshToken }
          : {}),
      };
    }
  } catch {
    // Ignore malformed lineage entries.
  }
  return undefined;
}

function parsePendingRefreshClaim(raw: string | null): PendingRefreshClaim | undefined {
  if (!raw || !raw.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingRefreshClaim>;
    if (
      parsed &&
      parsed.pending === true &&
      typeof parsed.claimId === "string" &&
      parsed.claimId !== "" &&
      typeof parsed.oldAccessToken === "string" &&
      parsed.oldAccessToken !== "" &&
      typeof parsed.newAccessToken === "string" &&
      parsed.newAccessToken !== "" &&
      typeof parsed.leaseUntil === "number" &&
      Number.isFinite(parsed.leaseUntil)
    ) {
      return {
        pending: true,
        claimId: parsed.claimId,
        oldAccessToken: parsed.oldAccessToken,
        newAccessToken: parsed.newAccessToken,
        leaseUntil: parsed.leaseUntil,
        ...(typeof parsed.newRefreshToken === "string" && parsed.newRefreshToken
          ? { newRefreshToken: parsed.newRefreshToken }
          : {}),
        ...(typeof parsed.grantId === "string" && parsed.grantId
          ? { grantId: parsed.grantId }
          : {}),
        ...(typeof parsed.clientId === "string" && parsed.clientId
          ? { clientId: parsed.clientId }
          : {}),
      };
    }
  } catch {
    // Ignore malformed pending claim entries.
  }
  return undefined;
}

/**
 * Redis-backed TokenStore for production use.
 * Persists tokens across server restarts via standalone or cluster-mode Redis/Valkey.
 *
 * Every Redis command and Lua script touches at most one key so all operations are
 * free of CROSSSLOT errors across any Redis Cluster or Valkey Cluster topology.
 *
 * Key layout:
 * - elnora:mcp:session:{authCode}        → JSON AuthorizationSession (5 min TTL)
 * - elnora:mcp:token:{accessToken}       → JSON TokenRecord (30 day TTL)
 * - elnora:mcp:refresh:{refreshToken}    → accessToken or leased pending rotation claim JSON (30 day TTL)
 * - elnora:mcp:revoked-grant:{grantId}   → "1" revocation tombstone (30 day TTL)
 * - elnora:mcp:lineage:{oldToken}        → JSON { grantId, clientId, tokenType, newAccessToken?, newRefreshToken? } (30 day TTL)
 * - elnora:mcp:vcache:{accessToken}      → JSON TokenValidation (30 sec TTL)
 * - elnora:mcp:apikey-vcache:{keyHash}   → JSON validated identity/scopes (90 sec TTL)
 *
 * Tokens used as key suffixes are base64url-encoded crypto.randomBytes(32).
 * Redis is in a private VPC with TLS + password auth; key enumeration
 * requires the same access level as reading values.
 */
export class RedisTokenStore implements TokenStore {
  private redis: RedisClientLike;

  constructor(redisUrlOrClient: string | RedisClientLike) {
    this.redis =
      typeof redisUrlOrClient === "string"
        ? new Redis(redisUrlOrClient, {
            maxRetriesPerRequest: 3,
            retryStrategy(times: number) {
              // Exponential backoff: 100ms, 200ms, 400ms, ... capped at 5s
              return Math.min(times * 100, 5000);
            },
            enableReadyCheck: true,
            lazyConnect: false,
          })
        : redisUrlOrClient;
  }

  // --- Sessions ---
  async getSession(authCode: string): Promise<AuthorizationSession | undefined> {
    const data = await this.redis.get(`${PREFIX_SESSION}${authCode}`);
    return data ? JSON.parse(data) : undefined;
  }

  async setSession(authCode: string, session: AuthorizationSession, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_SESSION}${authCode}`, JSON.stringify(session), "EX", ttlSeconds);
  }

  async deleteSession(authCode: string): Promise<void> {
    await this.redis.del(`${PREFIX_SESSION}${authCode}`);
  }

  async updateSession(authCode: string, update: Partial<AuthorizationSession>): Promise<void> {
    // Single-key server-side Lua script runs atomically and is cluster-safe.
    const result = await this.redis.call(
      "EVAL",
      UPDATE_SESSION_LUA,
      "1",
      `${PREFIX_SESSION}${authCode}`,
      JSON.stringify(update),
    );
    // result === 0 means key didn't exist; silently ignore (matches InMemoryTokenStore behavior)
    void result;
  }

  // --- Token records ---
  async getTokenRecord(accessToken: string): Promise<TokenRecord | undefined> {
    const data = await this.redis.get(`${PREFIX_TOKEN}${accessToken}`);
    return parseTokenRecord(data);
  }

  async setTokenRecord(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_TOKEN}${accessToken}`, JSON.stringify(record), "EX", ttlSeconds);
  }

  async updateTokenRecordIfExists(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<boolean> {
    const grantId = record.grantId || accessToken;
    const result = await this.redis.call(
      "EVAL",
      UPDATE_TOKEN_RECORD_IF_EXISTS_LUA,
      "1",
      `${PREFIX_TOKEN}${accessToken}`,
      JSON.stringify(record),
      String(ttlSeconds),
    );
    if (Number(result) !== 1) {
      return false;
    }

    // Post-write fence: if revocation tombstoned this grant family while the update ran,
    // immediately purge the token record and fail closed.
    if (await this.isGrantRevoked(grantId)) {
      await Promise.allSettled([
        this.deleteTokenRecord(accessToken),
        this.deleteValidationCache(accessToken),
      ]);
      return false;
    }

    return true;
  }

  async deleteTokenRecord(accessToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_TOKEN}${accessToken}`);
  }

  // --- Refresh index (refreshToken → accessToken mapping or leased pending rotation claim) ---
  async getRefreshIndex(refreshToken: string): Promise<string | undefined> {
    const raw = await this.redis.get(`${PREFIX_REFRESH}${refreshToken}`);
    if (!raw) return undefined;

    const pending = parsePendingRefreshClaim(raw);
    if (!pending) {
      return raw.startsWith("{") ? undefined : raw;
    }

    // Active in-flight rotation claim: reject concurrent readers until the lease expires.
    if (Date.now() < pending.leaseUntil) {
      return undefined;
    }

    // Expired pending claim (previous worker likely crashed mid-rotation):
    if (pending.grantId && (await this.isGrantRevoked(pending.grantId))) {
      return undefined;
    }

    const outcome = await this.inspectExpiredPendingClaim(refreshToken, pending);
    if (outcome === "completed") {
      return undefined;
    }

    return pending.oldAccessToken;
  }

  async setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_REFRESH}${refreshToken}`, accessToken, "EX", ttlSeconds);
  }

  async deleteRefreshIndex(refreshToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_REFRESH}${refreshToken}`);
  }

  async lockRefresh(refreshToken: string, ttlSeconds: number): Promise<boolean> {
    const key = `${PREFIX_REFRESH_LOCK}${refreshToken}`;
    const id = crypto.randomUUID();
    // The Redis client sends the SET again when its reply was lost: then the lock it finds is our own.
    return (await this.redis.set(key, id, "EX", ttlSeconds, "NX")) === "OK" || (await this.redis.get(key)) === id;
  }

  async unlockRefresh(refreshToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_REFRESH_LOCK}${refreshToken}`);
  }

  private async restoreRefreshClaim(refreshToken: string, claimId: string, oldAccessToken: string): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      RESTORE_REFRESH_INDEX_LUA,
      "1",
      `${PREFIX_REFRESH}${refreshToken}`,
      claimId,
      oldAccessToken,
    );
    return Number(result) === 1;
  }

  private async finalizeRefreshClaim(refreshToken: string, claimId: string, nowMs?: number): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      FINALIZE_REFRESH_CLAIM_LUA,
      "1",
      `${PREFIX_REFRESH}${refreshToken}`,
      claimId,
      nowMs !== undefined ? String(nowMs) : "",
    );
    return Number(result) === 1;
  }

  /**
   * Stale-lease fence: verify our claimId still owns refresh:{oldRefreshToken} and the lease
   * has not expired before writing a replacement key. Single-key GET (cluster-safe).
   */
  private async ownsActiveRefreshClaim(
    refreshToken: string,
    claimId: string,
    leaseUntil: number,
  ): Promise<boolean> {
    if (Date.now() >= leaseUntil) {
      return false;
    }
    const raw = await this.redis.get(`${PREFIX_REFRESH}${refreshToken}`);
    const pending = parsePendingRefreshClaim(raw);
    if (!pending || pending.claimId !== claimId) {
      return false;
    }
    return Date.now() < pending.leaseUntil;
  }

  /**
   * Inspect an expired pending rotation claim (Date.now() >= pending.leaseUntil).
   *
   * Because the client never receives replacement tokens until token:{newAccess},
   * refresh:{newRefresh}, and FINALIZE_REFRESH_CLAIM_LUA all succeed:
   * - If BOTH token:{newAccess} and refresh:{newRefresh} exist, the prior rotation finished
   *   persisting both keys; clean up the stale pending claim and oldAccessToken and reject as
   *   already rotated (never mint a second successor).
   * - If token:{newAccess} exists WITHOUT refresh:{newRefresh} (worker crashed between the
   *   two writes), delete the orphaned token:{newAccess} (and its validation cache) so the
   *   expired pending claim can be cleanly reclaimed via expectedExpiredClaimId CAS.
   * - If neither exists (or only a dangling refresh:{newRefresh} exists without token:{newAccess}),
   *   clean up any orphan and allow reclaim.
   */
  private async inspectExpiredPendingClaim(
    refreshToken: string,
    pending: PendingRefreshClaim,
  ): Promise<"completed" | "reclaimable"> {
    const tokenExists = (await this.redis.exists(`${PREFIX_TOKEN}${pending.newAccessToken}`)) === 1;

    let newRefreshToken = pending.newRefreshToken;
    if (!newRefreshToken && tokenExists) {
      const successor = await this.getTokenRecord(pending.newAccessToken);
      newRefreshToken = successor?.refreshToken;
    }

    const newRefreshExists = newRefreshToken
      ? (await this.redis.exists(`${PREFIX_REFRESH}${newRefreshToken}`)) === 1
      : false;

    if (tokenExists && newRefreshExists) {
      const finalized = await this.finalizeRefreshClaim(refreshToken, pending.claimId);
      if (finalized) {
        await Promise.allSettled([
          this.deleteTokenRecord(pending.oldAccessToken),
          this.deleteValidationCache(pending.oldAccessToken),
        ]);
      }
      return "completed";
    }

    if (tokenExists) {
      await Promise.allSettled([
        this.deleteTokenRecord(pending.newAccessToken),
        this.deleteValidationCache(pending.newAccessToken),
      ]);
    }

    if (newRefreshExists && newRefreshToken) {
      await Promise.allSettled([this.deleteRefreshIndex(newRefreshToken)]);
    }

    return "reclaimable";
  }

  // --- Grant family revocation & atomic rotation ---
  async markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_REVOKED_GRANT}${grantId}`, "1", "EX", ttlSeconds);
  }

  async isGrantRevoked(grantId: string): Promise<boolean> {
    const exists = await this.redis.exists(`${PREFIX_REVOKED_GRANT}${grantId}`);
    return exists === 1;
  }

  async rotateGrantAtomically(
    oldAccessToken: string,
    oldRefreshToken: string,
    grantId: string,
    newRecord: TokenRecord,
    ttlSeconds: number,
  ): Promise<boolean> {
    // 1. Pre-check tombstone (single key).
    if (await this.isGrantRevoked(grantId)) {
      return false;
    }

    // 2. Verify the old access record and raw refresh index still match this grant family & client
    // before writing provisional lineage keys or attempting a claim.
    const [existingRecord, rawRefreshIndex] = await Promise.all([
      this.getTokenRecord(oldAccessToken),
      this.redis.get(`${PREFIX_REFRESH}${oldRefreshToken}`),
    ]);
    if (
      !existingRecord ||
      !rawRefreshIndex ||
      existingRecord.clientId !== newRecord.clientId ||
      (existingRecord.grantId || oldAccessToken) !== grantId
    ) {
      return false;
    }

    let expectedExpiredClaimId = "";
    if (rawRefreshIndex !== oldAccessToken) {
      const pending = parsePendingRefreshClaim(rawRefreshIndex);
      if (!pending || pending.oldAccessToken !== oldAccessToken) {
        return false;
      }
      // Active lease held by another in-flight worker — never mint two successors.
      if (Date.now() < pending.leaseUntil) {
        return false;
      }
      // Expired pending claim from a crashed worker: reject only if BOTH successor keys exist;
      // otherwise delete any orphaned partial key and reclaim via expectedExpiredClaimId CAS.
      const outcome = await this.inspectExpiredPendingClaim(oldRefreshToken, pending);
      if (outcome === "completed") {
        return false;
      }
      expectedExpiredClaimId = pending.claimId;
    }

    // 3. Record provisional grant lineage (NX, single key each) BEFORE claiming oldRefreshToken.
    // Using NX ensures a lagging losing concurrent rotation can never overwrite a winner's
    // replacement pointers, while still ensuring any concurrent revocation always finds grantId
    // and writes the tombstone.
    const provisionalAccessLineage: GrantLineageRecord = {
      grantId,
      clientId: newRecord.clientId,
      tokenType: "access",
    };
    const provisionalRefreshLineage: GrantLineageRecord = {
      grantId,
      clientId: newRecord.clientId,
      tokenType: "refresh",
    };
    await this.redis.set(`${PREFIX_LINEAGE}${oldAccessToken}`, JSON.stringify(provisionalAccessLineage), "EX", ttlSeconds, "NX");
    await this.redis.set(`${PREFIX_LINEAGE}${oldRefreshToken}`, JSON.stringify(provisionalRefreshLineage), "EX", ttlSeconds, "NX");

    // 4. Atomically transition refresh:{oldRefreshToken} in place to a leased pending claim via
    // a single-key Lua script (preserving remaining TTL). Exactly one concurrent rotation
    // (or post-crash recovery retry) can win.
    const claimNowMs = Date.now();
    const claimId = crypto.randomBytes(16).toString("base64url");
    const pendingClaim: PendingRefreshClaim = {
      pending: true,
      claimId,
      oldAccessToken,
      newAccessToken: newRecord.accessToken,
      newRefreshToken: newRecord.refreshToken,
      grantId,
      clientId: newRecord.clientId,
      leaseUntil: claimNowMs + REFRESH_CLAIM_LEASE_MS,
    };
    const claimed = await this.redis.call(
      "EVAL",
      CLAIM_REFRESH_INDEX_LUA,
      "1",
      `${PREFIX_REFRESH}${oldRefreshToken}`,
      oldAccessToken,
      JSON.stringify(pendingClaim),
      expectedExpiredClaimId,
      String(claimNowMs),
    );
    if (Number(claimed) !== 1) {
      return false;
    }

    // 5-8. Verify grant liveness, fence lease ownership before each replacement write, persist
    // replacement tokens, and retire the old refresh index. On any synchronous write error, clean up
    // partial new keys and CAS-restore refresh:{oldRefreshToken} back to oldAccessToken (if still
    // carrying our claimId and not revoked) so an interrupted rotation never strands a valid grant.
    let finalized: boolean;
    try {
      // 5. Re-verify the grant was neither tombstoned nor deleted while claiming oldRefreshToken.
      const [revokedAfterClaim, oldAccessStillPresent] = await Promise.all([
        this.isGrantRevoked(grantId),
        this.redis.exists(`${PREFIX_TOKEN}${oldAccessToken}`),
      ]);
      if (revokedAfterClaim || oldAccessStillPresent !== 1) {
        await Promise.allSettled([this.finalizeRefreshClaim(oldRefreshToken, claimId)]);
        return false;
      }

      // 6. Stale-lease fence before writing token:{newAccessToken}: verify our claimId still owns
      // refresh:{oldRefreshToken} and the lease is unexpired.
      if (!(await this.ownsActiveRefreshClaim(oldRefreshToken, claimId, pendingClaim.leaseUntil))) {
        return false;
      }

      // 7a. Persist replacement token record (single-key SET).
      await this.redis.set(`${PREFIX_TOKEN}${newRecord.accessToken}`, JSON.stringify(newRecord), "EX", ttlSeconds);

      // 7b. Stale-lease fence before writing refresh:{newRefreshToken}: verify our claimId still owns
      // refresh:{oldRefreshToken} and the lease is unexpired. If ownership or lease was lost, purge
      // ONLY our partial token:{newAccessToken} and abort cleanly.
      if (!(await this.ownsActiveRefreshClaim(oldRefreshToken, claimId, pendingClaim.leaseUntil))) {
        await Promise.allSettled([
          this.deleteTokenRecord(newRecord.accessToken),
          this.deleteValidationCache(newRecord.accessToken),
        ]);
        return false;
      }

      // 7c. Persist replacement refresh index (single-key SET).
      await this.redis.set(`${PREFIX_REFRESH}${newRecord.refreshToken}`, newRecord.accessToken, "EX", ttlSeconds);

      // 8. IMMEDIATELY retire refresh:{oldRefreshToken} via single-key CAS Lua (only if still our
      // claimId and lease is unexpired), BEFORE deleting oldAccessToken or writing non-provisional
      // lineage.
      // The Redis client sends the script again when its reply was lost: then the index is already gone. A worker
      // that took over the claim, or a revocation, would have deleted token:{newAccessToken} as well.
      finalized =
        (await this.finalizeRefreshClaim(oldRefreshToken, claimId, Date.now())) ||
        ((await this.redis.exists(`${PREFIX_REFRESH}${oldRefreshToken}`)) === 0 &&
          (await this.redis.exists(`${PREFIX_TOKEN}${newRecord.accessToken}`)) === 1 &&
          Date.now() < pendingClaim.leaseUntil);
    } catch (err) {
      const cleanupResults = await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
        this.deleteValidationCache(newRecord.accessToken),
      ]);
      const newKeysCleaned =
        cleanupResults[0].status === "fulfilled" && cleanupResults[1].status === "fulfilled";
      if (newKeysCleaned) {
        const revokedCheck = await Promise.allSettled([this.isGrantRevoked(grantId)]);
        if (revokedCheck[0].status === "fulfilled") {
          if (revokedCheck[0].value) {
            await Promise.allSettled([this.finalizeRefreshClaim(oldRefreshToken, claimId)]);
          } else {
            await Promise.allSettled([this.restoreRefreshClaim(oldRefreshToken, claimId, oldAccessToken)]);
          }
        }
      }
      throw err;
    }

    // If our claim or lease was lost (revoked or reclaimed after lease expiry), purge ONLY
    // our own (newAccessToken, newRefreshToken) and fail closed — never touching oldAccessToken or
    // a reclaiming worker's keys.
    if (!finalized) {
      await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
        this.deleteValidationCache(newRecord.accessToken),
      ]);
      return false;
    }

    // 9. Post-finalize tombstone fence: if revocation tombstoned the grant family during the swap
    // window, immediately purge our replacement keys (single-key DELs) and fail closed.
    // The old refresh token is gone now, so from here on a failed read or write must not cost the
    // client its new tokens: every use of them checks the tombstone again.
    if (await this.isGrantRevoked(grantId).catch(() => false)) {
      await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
        this.deleteValidationCache(newRecord.accessToken),
      ]);
      return false;
    }

    // 10. Now that this call has exclusively finalized refresh:{oldRefreshToken}, record committed
    // replacement token pointers in lineage so subsequent revocations of ancestor tokens can eagerly
    // purge the new tokens. Without them the provisional lineage still leads to the tombstone.
    const committedAccessLineage: GrantLineageRecord = {
      grantId,
      clientId: newRecord.clientId,
      tokenType: "access",
      newAccessToken: newRecord.accessToken,
      newRefreshToken: newRecord.refreshToken,
    };
    const committedRefreshLineage: GrantLineageRecord = {
      grantId,
      clientId: newRecord.clientId,
      tokenType: "refresh",
      newAccessToken: newRecord.accessToken,
      newRefreshToken: newRecord.refreshToken,
    };
    await this.redis.set(`${PREFIX_LINEAGE}${oldAccessToken}`, JSON.stringify(committedAccessLineage), "EX", ttlSeconds).catch(() => null);
    await this.redis.set(`${PREFIX_LINEAGE}${oldRefreshToken}`, JSON.stringify(committedRefreshLineage), "EX", ttlSeconds).catch(() => null);

    // 11. Best-effort cleanup of old access token now that both replacement keys are live
    // and the old refresh index has been retired.
    await Promise.allSettled([this.deleteTokenRecord(oldAccessToken)]);

    // 12. Final fence in case revocation landed between Step 9 and Step 11.
    if (await this.isGrantRevoked(grantId).catch(() => false)) {
      await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
        this.deleteValidationCache(newRecord.accessToken),
      ]);
      return false;
    }

    return true;
  }

  /**
   * Follow single-key lineage pointers starting at `seedTokens` and eagerly delete any
   * replacement tokens belonging to `expectedGrantId`.
   */
  private async purgeLineageReplacements(seedTokens: string[], expectedGrantId: string): Promise<void> {
    const visited = new Set<string>();
    const queue = [...seedTokens];

    while (queue.length > 0 && visited.size < MAX_LINEAGE_HOPS) {
      const current = queue.shift()!;
      if (!current || visited.has(current)) continue;
      visited.add(current);

      const lineage = parseLineage(await this.redis.get(`${PREFIX_LINEAGE}${current}`));
      if (!lineage || lineage.grantId !== expectedGrantId) continue;

      if (lineage.newRefreshToken) {
        await this.deleteRefreshIndex(lineage.newRefreshToken);
        if (!visited.has(lineage.newRefreshToken)) {
          queue.push(lineage.newRefreshToken);
        }
      }
      if (lineage.newAccessToken) {
        await this.deleteTokenRecord(lineage.newAccessToken);
        await this.deleteValidationCache(lineage.newAccessToken);
        if (!visited.has(lineage.newAccessToken)) {
          queue.push(lineage.newAccessToken);
        }
      }
    }
  }

  async revokeTokenAtomically(
    token: string,
    clientId: string,
    tombstoneTtlSeconds: number,
  ): Promise<"access" | "refresh" | null> {
    // 1. Check active access token record (single key).
    const accessRecord = parseTokenRecord(await this.redis.get(`${PREFIX_TOKEN}${token}`));
    if (accessRecord) {
      if (accessRecord.clientId !== clientId) {
        return null;
      }
      const grantId = accessRecord.grantId || token;
      // Write tombstone FIRST so no concurrent or future refresh/read on this grantId can survive.
      await this.markGrantRevoked(grantId, tombstoneTtlSeconds);
      const seeds = [token];
      if (accessRecord.refreshToken) {
        seeds.push(accessRecord.refreshToken);
        const rawRefresh = await this.redis.get(`${PREFIX_REFRESH}${accessRecord.refreshToken}`);
        const pending = parsePendingRefreshClaim(rawRefresh);
        await this.deleteRefreshIndex(accessRecord.refreshToken);
        if (pending) {
          const newRecord = await this.getTokenRecord(pending.newAccessToken);
          await this.deleteTokenRecord(pending.newAccessToken);
          await this.deleteValidationCache(pending.newAccessToken);
          seeds.push(pending.newAccessToken);
          const newRefreshTokens = new Set<string>(
            [pending.newRefreshToken, newRecord?.refreshToken].filter((v): v is string => Boolean(v)),
          );
          for (const newRef of newRefreshTokens) {
            await this.deleteRefreshIndex(newRef);
            seeds.push(newRef);
          }
        }
      }
      await this.deleteTokenRecord(token);
      await this.deleteValidationCache(token);

      // Eagerly purge any rotated replacements, then re-read lineage once more to catch any
      // rotation that committed while the tombstone was being written.
      await this.purgeLineageReplacements(seeds, grantId);
      await this.purgeLineageReplacements(seeds, grantId);
      return "access";
    }

    // 2. Check active refresh token index (single key) — either a plain accessToken or a pending rotation claim.
    const rawRefresh = await this.redis.get(`${PREFIX_REFRESH}${token}`);
    if (rawRefresh) {
      const pending = parsePendingRefreshClaim(rawRefresh);
      if (pending) {
        const [oldRecord, newRecord] = await Promise.all([
          this.getTokenRecord(pending.oldAccessToken),
          this.getTokenRecord(pending.newAccessToken),
        ]);
        let grantId: string | undefined;
        const authoritativeRecord = oldRecord ?? newRecord;
        if (authoritativeRecord) {
          if (authoritativeRecord.clientId !== clientId) {
            return null;
          }
          grantId = authoritativeRecord.grantId || pending.grantId || pending.oldAccessToken;
        } else if (pending.clientId) {
          if (pending.clientId !== clientId) {
            return null;
          }
          grantId = pending.grantId || pending.oldAccessToken;
        } else {
          const lineage = parseLineage(await this.redis.get(`${PREFIX_LINEAGE}${token}`));
          if (!lineage || lineage.clientId !== clientId) {
            return null;
          }
          grantId = lineage.grantId;
        }

        // Tombstone FIRST, then purge refresh:{token}, oldAccessToken, newAccessToken, and newRefreshToken.
        await this.markGrantRevoked(grantId, tombstoneTtlSeconds);
        await this.deleteRefreshIndex(token);
        await this.deleteTokenRecord(pending.oldAccessToken);
        await this.deleteValidationCache(pending.oldAccessToken);
        await this.deleteTokenRecord(pending.newAccessToken);
        await this.deleteValidationCache(pending.newAccessToken);

        const seeds = [token, pending.oldAccessToken, pending.newAccessToken];
        const newRefreshTokens = new Set<string>(
          [pending.newRefreshToken, newRecord?.refreshToken].filter((v): v is string => Boolean(v)),
        );
        for (const newRef of newRefreshTokens) {
          await this.deleteRefreshIndex(newRef);
          seeds.push(newRef);
        }

        await this.purgeLineageReplacements(seeds, grantId);
        await this.purgeLineageReplacements(seeds, grantId);
        return "refresh";
      }

      if (!rawRefresh.startsWith("{")) {
        const refreshRecord = parseTokenRecord(await this.redis.get(`${PREFIX_TOKEN}${rawRefresh}`));
        if (refreshRecord) {
          if (refreshRecord.clientId !== clientId) {
            return null;
          }
          const grantId = refreshRecord.grantId || rawRefresh;
          // Tombstone FIRST, then delete active keys, then purge rotated replacements twice.
          await this.markGrantRevoked(grantId, tombstoneTtlSeconds);
          await this.deleteRefreshIndex(token);
          await this.deleteTokenRecord(rawRefresh);
          await this.deleteValidationCache(rawRefresh);

          const seeds = [token, rawRefresh];
          await this.purgeLineageReplacements(seeds, grantId);
          await this.purgeLineageReplacements(seeds, grantId);
          return "refresh";
        }
      }
      // If the access record disappeared mid-rotation, fall through to lineage lookup below.
    }

    // 3. Check recently rotated token lineage (single key).
    const lineage = parseLineage(await this.redis.get(`${PREFIX_LINEAGE}${token}`));
    if (lineage && lineage.clientId === clientId) {
      // Tombstone FIRST before purging replacement tokens or removing this lineage entry.
      await this.markGrantRevoked(lineage.grantId, tombstoneTtlSeconds);
      await this.purgeLineageReplacements([token], lineage.grantId);
      // Re-read lineage once more to catch a rotation that landed during the tombstone write.
      await this.purgeLineageReplacements([token], lineage.grantId);
      await this.redis.del(`${PREFIX_LINEAGE}${token}`);
      return lineage.tokenType;
    }

    return null;
  }

  // --- Validation cache ---
  async getValidationCache(accessToken: string): Promise<TokenValidation | undefined> {
    const data = await this.redis.get(`${PREFIX_VCACHE}${accessToken}`);
    if (!data) return undefined;
    try {
      const entry = JSON.parse(data) as TokenValidation | number | null;
      // Earlier versions stored a plain number: ignore it and force re-validation.
      return typeof entry === "object" && typeof entry?.checkedAt === "number" ? entry : undefined;
    } catch {
      return undefined;
    }
  }

  async setValidationCache(accessToken: string, validation: TokenValidation, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_VCACHE}${accessToken}`, JSON.stringify(validation), "EX", ttlSeconds);
  }

  async deleteValidationCache(accessToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_VCACHE}${accessToken}`);
  }

  // --- API-key validation cache ---
  async getApiKeyValidation(keyHash: string): Promise<CachedApiKeyValidationResult | null | undefined> {
    const data = await this.redis.get(`${PREFIX_APIKEY_VCACHE}${keyHash}`);
    if (!data) return undefined;
    try {
      return JSON.parse(data) as CachedApiKeyValidationResult | null;
    } catch {
      // Malformed cache entry — ignore and force re-validation.
      return undefined;
    }
  }

  async setApiKeyValidation(keyHash: string, data: ApiKeyValidationResult | null, ttlSeconds: number): Promise<void> {
    await this.redis.set(
      `${PREFIX_APIKEY_VCACHE}${keyHash}`,
      JSON.stringify(data),
      "EX",
      ttlSeconds,
    );
  }

  async deleteApiKeyValidation(keyHash: string): Promise<void> {
    await this.redis.del(`${PREFIX_APIKEY_VCACHE}${keyHash}`);
  }

  // --- Lifecycle ---
  async ping(): Promise<void> {
    const result = await this.redis.ping();
    if (result !== "PONG") {
      throw new Error(`Redis ping failed: ${result}`);
    }
  }

  async disconnect(): Promise<void> {
    await this.redis.quit();
  }
}
