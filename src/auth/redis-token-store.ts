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
const PREFIX_GRANT_STATE = "elnora:mcp:grant-state:";
const PREFIX_LINEAGE = "elnora:mcp:lineage:";

/** Minimal Redis command surface used by RedisTokenStore (all operations touch at most one key). */
export type RedisClientLike = Pick<Redis, "get" | "set" | "del" | "exists" | "call" | "ping" | "quit">;

interface GrantLineageRecord {
  grantId: string;
  clientId: string;
  tokenType: "access" | "refresh";
  newAccessToken?: string;
  newRefreshToken?: string;
  claimId?: string;
  claimLeaseUntil?: number;
}

interface GrantStateRecord {
  revoked?: boolean;
  activeClaimId?: string;
  activeClaimExpiresAt?: number;
  currentAccessToken?: string;
  platformRefreshHash?: string;
  lastCommittedClaimId?: string;
  inPlaceOwners?: Record<string, number>;
}

function hashPlatformRefreshToken(token: string | undefined): string {
  if (!token) return "";
  return crypto.createHash("sha256").update(token).digest("base64url");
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
 * Single-key CAS Lua script to release a refresh lock only if still owned by ARGV[1] (cluster-safe).
 * KEYS[1] = refresh-lock key
 * ARGV[1] = expected owner lockId
 */
const UNLOCK_REFRESH_LUA = `
-- unlock_refresh
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

/**
 * Single-key Lua script to record an active rotation claim on grant-state:{grantId} (cluster-safe).
 * Idempotent for our own claimId (lost-reply retry), refuses if revoked, rotated, or held by another
 * unexpired claim.
 * KEYS[1] = grant-state key
 * ARGV[1] = expected oldAccessToken
 * ARGV[2] = claimId
 * ARGV[3] = leaseUntil (epoch ms)
 * ARGV[4] = ttlSeconds
 * ARGV[5] = nowMs (epoch ms)
 * ARGV[6] = expectedExpiredClaimId ("" if none)
 */
const CLAIM_GRANT_STATE_LUA = `
-- claim_grant_state
local raw = redis.call('GET', KEYS[1])
local state = {}
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  if ok and type(parsed) == 'table' then
    state = parsed
  end
end
if state.revoked == true then
  return 0
end
if state.activeClaimId == ARGV[2] and state.currentAccessToken == ARGV[1] then
  return 1
end
if type(state.currentAccessToken) == 'string' and state.currentAccessToken ~= '' and state.currentAccessToken ~= ARGV[1] then
  return 0
end
local nowMs = tonumber(ARGV[5])
local leaseUntil = tonumber(ARGV[3])
if not nowMs or not leaseUntil then
  return 0
end
if type(state.activeClaimId) == 'string' and state.activeClaimId ~= '' then
  local matchesExpectedExpired = ARGV[6] and ARGV[6] ~= '' and state.activeClaimId == ARGV[6]
  if not matchesExpectedExpired then
    if type(state.activeClaimExpiresAt) ~= 'number' or nowMs < state.activeClaimExpiresAt then
      return 0
    end
  end
end
state.currentAccessToken = ARGV[1]
state.activeClaimId = ARGV[2]
state.activeClaimExpiresAt = leaseUntil
redis.call('SET', KEYS[1], cjson.encode(state), 'EX', tonumber(ARGV[4]))
return 1
`;

/**
 * Single-key Lua script to commit a rotation on grant-state:{grantId} (cluster-safe).
 * Idempotent if already committed by this exact claimId (lost-reply retry).
 * KEYS[1] = grant-state key
 * ARGV[1] = claimId
 * ARGV[2] = newAccessToken
 * ARGV[3] = newPlatformRefreshHash ("" if none)
 * ARGV[4] = ttlSeconds
 */
const COMMIT_GRANT_STATE_LUA = `
-- commit_grant_state
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, state = pcall(cjson.decode, raw)
if not ok or type(state) ~= 'table' then return 0 end
if state.revoked == true then return 0 end
if state.lastCommittedClaimId == ARGV[1] and state.currentAccessToken == ARGV[2] then
  return 1
end
if state.activeClaimId ~= ARGV[1] then return 0 end
state.activeClaimId = nil
state.activeClaimExpiresAt = nil
state.inPlaceOwners = nil
state.lastCommittedClaimId = ARGV[1]
state.currentAccessToken = ARGV[2]
if ARGV[3] and ARGV[3] ~= '' then
  state.platformRefreshHash = ARGV[3]
else
  state.platformRefreshHash = nil
end
redis.call('SET', KEYS[1], cjson.encode(state), 'EX', tonumber(ARGV[4]))
return 1
`;

/**
 * Single-key CAS Lua script to undo our rotation on grant-state:{grantId}, whether it only claimed the
 * grant or already committed, so the old access token is the current one again.
 * KEYS[1] = grant-state key
 * ARGV[1] = claimId
 * ARGV[2] = newAccessToken
 * ARGV[3] = oldAccessToken
 */
const RELEASE_GRANT_STATE_CLAIM_LUA = `
-- release_grant_state_claim
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, state = pcall(cjson.decode, raw)
if not ok or type(state) ~= 'table' then return 0 end
local committed = state.lastCommittedClaimId == ARGV[1] and state.currentAccessToken == ARGV[2]
if state.revoked == true or (state.activeClaimId ~= ARGV[1] and not committed) then
  return 0
end
if committed then
  state.currentAccessToken = ARGV[3]
  state.lastCommittedClaimId = nil
end
state.activeClaimId = nil
state.activeClaimExpiresAt = nil
if next(state) == nil then
  redis.call('DEL', KEYS[1])
  return 1
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl == -1 then
  redis.call('SET', KEYS[1], cjson.encode(state))
elseif pttl > 0 then
  redis.call('SET', KEYS[1], cjson.encode(state), 'PX', pttl)
else
  return 0
end
return 1
`;

/**
 * Single-key Lua script to record an in-place platform token renewal lease on grant-state:{grantId}.
 * KEYS[1] = grant-state key
 * ARGV[1] = claimId
 * ARGV[2] = expiresAtMs
 * ARGV[3] = nowMs
 * ARGV[4] = fallbackTtlSeconds (only used if key did not already exist)
 */
const BEGIN_IN_PLACE_RENEWAL_LUA = `
-- begin_in_place_renewal
local raw = redis.call('GET', KEYS[1])
local state = {}
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  if ok and type(parsed) == 'table' then
    state = parsed
  end
end
if state.revoked == true then return 0 end
local nowMs = tonumber(ARGV[3])
local expiresAtMs = tonumber(ARGV[2])
if not nowMs or not expiresAtMs then return 0 end
local owners = {}
if type(state.inPlaceOwners) == 'table' then
  for id, exp in pairs(state.inPlaceOwners) do
    if type(exp) == 'number' and nowMs < exp then
      owners[id] = exp
    end
  end
end
owners[ARGV[1]] = expiresAtMs
state.inPlaceOwners = owners
local pttl = redis.call('PTTL', KEYS[1])
if pttl > 0 then
  redis.call('SET', KEYS[1], cjson.encode(state), 'PX', pttl)
elseif pttl == -1 then
  redis.call('SET', KEYS[1], cjson.encode(state))
else
  redis.call('SET', KEYS[1], cjson.encode(state), 'EX', tonumber(ARGV[4]))
end
return 1
`;

/**
 * Single-key CAS Lua script to release an in-place renewal lease on grant-state:{grantId}.
 * KEYS[1] = grant-state key
 * ARGV[1] = claimId
 */
const END_IN_PLACE_RENEWAL_LUA = `
-- end_in_place_renewal
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, state = pcall(cjson.decode, raw)
if not ok or type(state) ~= 'table' then return 0 end
if state.revoked == true or type(state.inPlaceOwners) ~= 'table' or state.inPlaceOwners[ARGV[1]] == nil then
  return 0
end
state.inPlaceOwners[ARGV[1]] = nil
if next(state.inPlaceOwners) == nil then
  state.inPlaceOwners = nil
end
if next(state) == nil then
  redis.call('DEL', KEYS[1])
  return 1
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl == -1 then
  redis.call('SET', KEYS[1], cjson.encode(state))
elseif pttl > 0 then
  redis.call('SET', KEYS[1], cjson.encode(state), 'PX', pttl)
else
  return 0
end
return 1
`;

/**
 * Single-key Lua script to verify grant liveness, sync platformRefreshHash, and optionally clear our
 * own in-place renewal lease atomically on grant-state:{grantId}.
 * KEYS[1] = grant-state key
 * ARGV[1] = accessToken
 * ARGV[2] = platformRefreshHash ("" if none)
 * ARGV[3] = ttlSeconds
 * ARGV[4] = optional ownInPlaceClaimId ("" if none)
 */
const SYNC_GRANT_STATE_ON_UPDATE_LUA = `
-- sync_grant_state_on_update
local raw = redis.call('GET', KEYS[1])
local state = {}
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  if ok and type(parsed) == 'table' then
    state = parsed
  end
end
if state.revoked == true then
  return 0
end
if type(state.currentAccessToken) ~= 'string' or state.currentAccessToken == '' then
  state.currentAccessToken = ARGV[1]
end
if state.currentAccessToken == ARGV[1] then
  if ARGV[2] and ARGV[2] ~= '' then
    state.platformRefreshHash = ARGV[2]
  else
    state.platformRefreshHash = nil
  end
  if ARGV[4] and ARGV[4] ~= '' and type(state.inPlaceOwners) == 'table' then
    state.inPlaceOwners[ARGV[4]] = nil
    if next(state.inPlaceOwners) == nil then
      state.inPlaceOwners = nil
    end
  end
  redis.call('SET', KEYS[1], cjson.encode(state), 'EX', tonumber(ARGV[3]))
end
return 1
`;

/**
 * Single-key Lua script to conditionally tombstone grant-state:{grantId} ONLY when no live
 * rotation claim is active, no other worker's unexpired in-place renewal lease is active,
 * no committed successor has replaced expectedOldAccessToken, and (when supplied) the grant's
 * platformRefreshHash has not been renewed in place.
 * KEYS[1] = grant-state key
 * ARGV[1] = expectedOldAccessToken
 * ARGV[2] = ttlSeconds
 * ARGV[3] = nowMs (epoch ms)
 * ARGV[4] = expectedPlatformRefreshHash ("" if not supplied)
 * ARGV[5] = optional ownInPlaceClaimId ("" if none)
 */
const MARK_GRANT_REVOKED_IF_UNROTATED_LUA = `
-- mark_grant_revoked_if_unrotated
local raw = redis.call('GET', KEYS[1])
local state = {}
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  if ok and type(parsed) == 'table' then
    state = parsed
  end
end
if state.revoked == true then
  redis.call('SET', KEYS[1], cjson.encode({ revoked = true }), 'EX', tonumber(ARGV[2]))
  return 1
end
local nowMs = tonumber(ARGV[3])
if not nowMs then return 0 end
if type(state.activeClaimId) == 'string' and state.activeClaimId ~= '' then
  if type(state.activeClaimExpiresAt) ~= 'number' or nowMs < state.activeClaimExpiresAt then
    return 0
  end
end
if type(state.inPlaceOwners) == 'table' then
  for id, exp in pairs(state.inPlaceOwners) do
    if id ~= ARGV[5] and (type(exp) ~= 'number' or nowMs < exp) then
      return 0
    end
  end
end
if type(state.currentAccessToken) == 'string' and state.currentAccessToken ~= '' and state.currentAccessToken ~= ARGV[1] then
  return 0
end
if ARGV[4] and ARGV[4] ~= '' then
  if type(state.platformRefreshHash) == 'string' and state.platformRefreshHash ~= '' and state.platformRefreshHash ~= ARGV[4] then
    return 0
  end
end
redis.call('SET', KEYS[1], cjson.encode({ revoked = true }), 'EX', tonumber(ARGV[2]))
return 1
`;

/**
 * Single-key CAS Lua script to write pre-finalize lineage pointers for a rotation claim without
 * allowing a stalled older claim to clobber a reclaiming worker's newer lineage entry.
 * KEYS[1] = lineage key
 * ARGV[1] = JSON GrantLineageRecord
 * ARGV[2] = claimId
 * ARGV[3] = claimLeaseUntil (epoch ms)
 * ARGV[4] = ttlSeconds
 */
const SET_LINEAGE_FOR_CLAIM_LUA = `
-- set_lineage_for_claim
local leaseUntil = tonumber(ARGV[3])
if not leaseUntil then return 0 end
local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  if ok and type(parsed) == 'table' then
    if type(parsed.claimId) == 'string' and parsed.claimId ~= '' and parsed.claimId ~= ARGV[2] then
      if type(parsed.claimLeaseUntil) == 'number' and parsed.claimLeaseUntil > leaseUntil then
        return 0
      end
    end
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[4]))
return 1
`;

/**
 * Single-key CAS Lua script to strip stale replacement pointers from lineage:{oldToken} back to
 * provisional { grantId, clientId, tokenType } when rolling back an undisclosed successor, only
 * if the entry still points to expectedNewAccessToken or expectedClaimId.
 * KEYS[1] = lineage key
 * ARGV[1] = expectedNewAccessToken
 * ARGV[2] = expectedClaimId
 */
const CLEAR_STALE_LINEAGE_LUA = `
-- clear_stale_lineage
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, parsed = pcall(cjson.decode, raw)
if not ok or type(parsed) ~= 'table' then return 0 end
local matchesAccess = ARGV[1] ~= '' and parsed.newAccessToken == ARGV[1]
local matchesClaim = ARGV[2] ~= '' and parsed.claimId == ARGV[2]
if not matchesAccess and not matchesClaim then
  return 0
end
local provisional = {
  grantId = parsed.grantId,
  clientId = parsed.clientId,
  tokenType = parsed.tokenType,
}
local pttl = redis.call('PTTL', KEYS[1])
if pttl == -1 then
  redis.call('SET', KEYS[1], cjson.encode(provisional))
elseif pttl > 0 then
  redis.call('SET', KEYS[1], cjson.encode(provisional), 'PX', pttl)
else
  return 0
end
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

function parseGrantState(raw: string | null): GrantStateRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<GrantStateRecord>;
    if (parsed && typeof parsed === "object") {
      return parsed;
    }
  } catch {
    // Ignore malformed grant-state entries.
  }
  return undefined;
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
 * - elnora:mcp:grant-state:{grantId}     → JSON per-grant family state { revoked?, activeClaimId?, currentAccessToken?, platformRefreshHash?, inPlaceOwner? } (30 day TTL)
 * - elnora:mcp:lineage:{oldToken}        → JSON { grantId, clientId, tokenType, newAccessToken?, newRefreshToken?, claimId?, claimLeaseUntil? } (30 day TTL)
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
    // Initialize grant-state only if absent (NX): never resurrects a revoked grant or overwrites
    // an active rotation claim or committed successor.
    const grantId = record.grantId || accessToken;
    const platformRefreshHash = hashPlatformRefreshToken(record.platformRefreshToken);
    const initialState: GrantStateRecord = {
      currentAccessToken: accessToken,
      ...(platformRefreshHash ? { platformRefreshHash } : {}),
    };
    await this.redis.set(
      `${PREFIX_GRANT_STATE}${grantId}`,
      JSON.stringify(initialState),
      "EX",
      ttlSeconds,
      "NX",
    );
  }

  async updateTokenRecordIfExists(
    accessToken: string,
    record: TokenRecord,
    ttlSeconds: number,
    ownInPlaceClaimId?: string,
  ): Promise<boolean> {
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

    // Post-write fence + grant-state sync: atomically refuse if revoked while the update ran,
    // record the renewed platform refresh hash, and release our in-place renewal lease. Tried twice: the
    // record already holds the new platform token, and a stale hash would block a later revocation.
    const sync = () => this.redis.call(
      "EVAL",
      SYNC_GRANT_STATE_ON_UPDATE_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      accessToken,
      hashPlatformRefreshToken(record.platformRefreshToken),
      String(ttlSeconds),
      ownInPlaceClaimId ?? "",
    );
    const synced = await sync().catch(sync);
    if (Number(synced) !== 1) {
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

    // Expired pending claim (previous worker crashed before finalizing refresh:{oldRefreshToken}):
    if (pending.grantId && (await this.isGrantRevoked(pending.grantId))) {
      return undefined;
    }

    await this.inspectExpiredPendingClaim(refreshToken, pending);
    return pending.oldAccessToken;
  }

  async isRefreshPending(refreshToken: string): Promise<boolean> {
    const pending = parsePendingRefreshClaim(await this.redis.get(`${PREFIX_REFRESH}${refreshToken}`));
    return pending !== undefined && !(pending.grantId && (await this.isGrantRevoked(pending.grantId)));
  }

  async setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_REFRESH}${refreshToken}`, accessToken, "EX", ttlSeconds);
  }

  async deleteRefreshIndex(refreshToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_REFRESH}${refreshToken}`);
  }

  async lockRefresh(refreshToken: string, ttlSeconds: number): Promise<string | null> {
    const key = `${PREFIX_REFRESH_LOCK}${refreshToken}`;
    const id = crypto.randomUUID();
    // The Redis client sends the SET again when its reply was lost: then the lock it finds is our own.
    const acquired =
      (await this.redis.set(key, id, "EX", ttlSeconds, "NX")) === "OK" ||
      (await this.redis.get(key)) === id;
    return acquired ? id : null;
  }

  async unlockRefresh(refreshToken: string, lockId: string): Promise<void> {
    await this.redis.call(
      "EVAL",
      UNLOCK_REFRESH_LUA,
      "1",
      `${PREFIX_REFRESH_LOCK}${refreshToken}`,
      lockId,
    );
  }

  async beginInPlaceRenewal(grantId: string, ttlSeconds: number): Promise<string | null> {
    const claimId = crypto.randomUUID();
    const nowMs = Date.now();
    const result = await this.redis.call(
      "EVAL",
      BEGIN_IN_PLACE_RENEWAL_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      claimId,
      String(nowMs + ttlSeconds * 1000),
      String(nowMs),
      String(Math.max(ttlSeconds, 86400)),
    );
    return Number(result) === 1 ? claimId : null;
  }

  async endInPlaceRenewal(grantId: string, claimId: string): Promise<void> {
    await this.redis.call(
      "EVAL",
      END_IN_PLACE_RENEWAL_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      claimId,
    );
  }

  async isRenewedInPlace(grantId: string): Promise<boolean> {
    const state = parseGrantState(await this.redis.get(`${PREFIX_GRANT_STATE}${grantId}`));
    return Object.values(state?.inPlaceOwners ?? {}).some((exp) => Date.now() < exp);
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

  private async claimGrantState(
    grantId: string,
    oldAccessToken: string,
    claimId: string,
    leaseUntil: number,
    ttlSeconds: number,
    nowMs: number,
    expectedExpiredClaimId: string,
  ): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      CLAIM_GRANT_STATE_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      oldAccessToken,
      claimId,
      String(leaseUntil),
      String(ttlSeconds),
      String(nowMs),
      expectedExpiredClaimId,
    );
    return Number(result) === 1;
  }

  private async commitGrantState(
    grantId: string,
    claimId: string,
    newAccessToken: string,
    newPlatformRefreshToken: string | undefined,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      COMMIT_GRANT_STATE_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      claimId,
      newAccessToken,
      hashPlatformRefreshToken(newPlatformRefreshToken),
      String(ttlSeconds),
    );
    return Number(result) === 1;
  }

  private async releaseGrantStateClaim(
    grantId: string,
    claimId: string,
    newAccessToken: string,
    oldAccessToken: string,
  ): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      RELEASE_GRANT_STATE_CLAIM_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      claimId,
      newAccessToken,
      oldAccessToken,
    );
    return Number(result) === 1;
  }

  private async setLineageForClaim(
    oldToken: string,
    lineage: GrantLineageRecord,
    claimId: string,
    claimLeaseUntil: number,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      SET_LINEAGE_FOR_CLAIM_LUA,
      "1",
      `${PREFIX_LINEAGE}${oldToken}`,
      JSON.stringify(lineage),
      claimId,
      String(claimLeaseUntil),
      String(ttlSeconds),
    );
    return Number(result) === 1;
  }

  private async clearStaleLineage(
    oldToken: string,
    expectedNewAccessToken: string,
    expectedClaimId: string,
  ): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      CLEAR_STALE_LINEAGE_LUA,
      "1",
      `${PREFIX_LINEAGE}${oldToken}`,
      expectedNewAccessToken,
      expectedClaimId,
    );
    return Number(result) === 1;
  }

  /**
   * Roll back an expired pending rotation claim (Date.now() >= pending.leaseUntil).
   *
   * Because FINALIZE_REFRESH_CLAIM_LUA deletes refresh:{oldRefreshToken} as the last step BEFORE
   * rotateGrantAtomically can ever return true to the caller, whenever an expired pending
   * claim still exists in refresh:{oldRefreshToken}, its replacement tokens (even if both
   * token:{newAccess} and refresh:{newRefresh} were written) were NEVER disclosed to any
   * HTTP client. Always delete any undisclosed replacement keys and clear stale lineage
   * pointers referencing them so a retry cleanly reclaims refresh:{oldRefreshToken} with
   * zero stranded grants and zero duplicate disclosed successors. Also undo its claim or commit on
   * grant-state:{grantId}.
   */
  private async inspectExpiredPendingClaim(
    refreshToken: string,
    pending: PendingRefreshClaim,
  ): Promise<"reclaimable"> {
    const tokenExists = (await this.redis.exists(`${PREFIX_TOKEN}${pending.newAccessToken}`)) === 1;

    let newRefreshToken = pending.newRefreshToken;
    if (!newRefreshToken && tokenExists) {
      const successor = await this.getTokenRecord(pending.newAccessToken);
      newRefreshToken = successor?.refreshToken;
    }

    if (tokenExists) {
      await Promise.allSettled([
        this.deleteTokenRecord(pending.newAccessToken),
        this.deleteValidationCache(pending.newAccessToken),
      ]);
    } else {
      await Promise.allSettled([this.deleteValidationCache(pending.newAccessToken)]);
    }

    if (newRefreshToken) {
      await Promise.allSettled([this.deleteRefreshIndex(newRefreshToken)]);
    }

    await Promise.allSettled([
      this.clearStaleLineage(pending.oldAccessToken, pending.newAccessToken, pending.claimId),
      this.clearStaleLineage(refreshToken, pending.newAccessToken, pending.claimId),
    ]);

    // Must succeed before anyone claims refresh:{oldRefreshToken}: that overwrites the only record of this
    // claim, and a commit nobody can undo would refuse the old access token for good.
    await this.releaseGrantStateClaim(
      pending.grantId ?? pending.oldAccessToken,
      pending.claimId,
      pending.newAccessToken,
      pending.oldAccessToken,
    );

    return "reclaimable";
  }

  // --- Grant family revocation & atomic rotation ---
  async markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_GRANT_STATE}${grantId}`, JSON.stringify({ revoked: true }), "EX", ttlSeconds);
  }

  async markGrantRevokedIfUnrotated(
    grantId: string,
    expectedOldAccessToken: string,
    ttlSeconds: number,
    nowMs = Date.now(),
    expectedPlatformRefreshToken?: string,
    ownInPlaceClaimId?: string,
  ): Promise<boolean> {
    const result = await this.redis.call(
      "EVAL",
      MARK_GRANT_REVOKED_IF_UNROTATED_LUA,
      "1",
      `${PREFIX_GRANT_STATE}${grantId}`,
      expectedOldAccessToken,
      String(ttlSeconds),
      String(nowMs),
      hashPlatformRefreshToken(expectedPlatformRefreshToken),
      ownInPlaceClaimId ?? "",
    );
    return Number(result) === 1;
  }

  async isGrantRevoked(grantId: string): Promise<boolean> {
    const state = parseGrantState(await this.redis.get(`${PREFIX_GRANT_STATE}${grantId}`));
    return state?.revoked === true;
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
      // Expired pending claim from a crashed worker: roll back any undisclosed replacement keys
      // and stale lineage pointers, then reclaim via expectedExpiredClaimId CAS.
      await this.inspectExpiredPendingClaim(oldRefreshToken, pending);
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
    const releaseClaim = () =>
      this.releaseGrantStateClaim(grantId, claimId, newRecord.accessToken, oldAccessToken);

    // 4-9. Claim, verify grant liveness, fence lease ownership before each replacement write, persist
    // replacement tokens + pre-finalize lineage pointers, commit, and retire the old refresh index.
    // Any of these commands can fail after Redis ran it. On an error, clean up partial new keys, clear
    // stale lineage, undo our claim or commit on grant-state, and CAS-restore refresh:{oldRefreshToken}
    // back to oldAccessToken.
    let finalized = false;
    try {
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

      // 4b. Atomically record our active claim on grant-state:{grantId} (refusing if revoked or
      // already rotated), so a losing concurrent refresh cannot tombstone this grant family while
      // rotation is in flight and a lost-reply finalize can prove exclusive ownership unambiguously.
      const stateClaimed = await this.claimGrantState(
        grantId,
        oldAccessToken,
        claimId,
        pendingClaim.leaseUntil,
        ttlSeconds,
        claimNowMs,
        expectedExpiredClaimId,
      );
      if (!stateClaimed) {
        if (await this.isGrantRevoked(grantId)) {
          await Promise.allSettled([this.finalizeRefreshClaim(oldRefreshToken, claimId)]);
        } else {
          await Promise.allSettled([this.restoreRefreshClaim(oldRefreshToken, claimId, oldAccessToken)]);
        }
        return false;
      }

      // 5. Re-verify the grant was neither tombstoned nor deleted while claiming oldRefreshToken.
      const [revokedAfterClaim, oldAccessStillPresent] = await Promise.all([
        this.isGrantRevoked(grantId),
        this.redis.exists(`${PREFIX_TOKEN}${oldAccessToken}`),
      ]);
      if (revokedAfterClaim || oldAccessStillPresent !== 1) {
        await Promise.allSettled([
          this.finalizeRefreshClaim(oldRefreshToken, claimId),
          releaseClaim(),
        ]);
        return false;
      }

      // 6. Stale-lease fence before writing token:{newAccessToken}: verify our claimId still owns
      // refresh:{oldRefreshToken} and the lease is unexpired.
      if (!(await this.ownsActiveRefreshClaim(oldRefreshToken, claimId, pendingClaim.leaseUntil))) {
        await Promise.allSettled([releaseClaim()]);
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
          releaseClaim(),
        ]);
        return false;
      }

      // 7c. Persist replacement refresh index (single-key SET).
      await this.redis.set(`${PREFIX_REFRESH}${newRecord.refreshToken}`, newRecord.accessToken, "EX", ttlSeconds);

      // 7d. Stale-lease fence before writing pre-finalize lineage pointers so a stalled older
      // worker can never clobber a reclaiming worker's newer lineage, and a concurrent revocation
      // immediately finds our replacement keys.
      if (!(await this.ownsActiveRefreshClaim(oldRefreshToken, claimId, pendingClaim.leaseUntil))) {
        await Promise.allSettled([
          this.deleteRefreshIndex(newRecord.refreshToken),
          this.deleteTokenRecord(newRecord.accessToken),
          this.deleteValidationCache(newRecord.accessToken),
          releaseClaim(),
        ]);
        return false;
      }

      const preFinalizeAccessLineage: GrantLineageRecord = {
        grantId,
        clientId: newRecord.clientId,
        tokenType: "access",
        newAccessToken: newRecord.accessToken,
        newRefreshToken: newRecord.refreshToken,
        claimId,
        claimLeaseUntil: pendingClaim.leaseUntil,
      };
      const preFinalizeRefreshLineage: GrantLineageRecord = {
        grantId,
        clientId: newRecord.clientId,
        tokenType: "refresh",
        newAccessToken: newRecord.accessToken,
        newRefreshToken: newRecord.refreshToken,
        claimId,
        claimLeaseUntil: pendingClaim.leaseUntil,
      };
      const accessLineageSet = await this.setLineageForClaim(
        oldAccessToken,
        preFinalizeAccessLineage,
        claimId,
        pendingClaim.leaseUntil,
        ttlSeconds,
      );
      const refreshLineageSet = accessLineageSet
        ? await this.setLineageForClaim(
            oldRefreshToken,
            preFinalizeRefreshLineage,
            claimId,
            pendingClaim.leaseUntil,
            ttlSeconds,
          )
        : false;
      if (!accessLineageSet || !refreshLineageSet) {
        await Promise.allSettled([
          this.deleteRefreshIndex(newRecord.refreshToken),
          this.deleteTokenRecord(newRecord.accessToken),
          this.deleteValidationCache(newRecord.accessToken),
          this.clearStaleLineage(oldAccessToken, newRecord.accessToken, claimId),
          this.clearStaleLineage(oldRefreshToken, newRecord.accessToken, claimId),
          releaseClaim(),
        ]);
        return false;
      }

      // 8. Commit grant-state:{grantId}: advance currentAccessToken and platformRefreshHash, refusing if
      // revoked or reclaimed meanwhile. This comes BEFORE retiring refresh:{oldRefreshToken}: the client
      // still holds only the old refresh token, and as long as that stands, every failure can be undone
      // (below, or by the retry that reclaims the expired claim).
      const committed = await this.commitGrantState(
        grantId,
        claimId,
        newRecord.accessToken,
        newRecord.platformRefreshToken,
        ttlSeconds,
      );

      // 9. Retire refresh:{oldRefreshToken} via single-key CAS Lua (only if still our claimId and lease is
      // unexpired). If the Redis client re-sent the script after a lost reply, refresh:{old} is already gone
      // while grant-state:{grantId} STILL names our commit (neither revoked nor reclaimed by another worker)
      // and both replacement keys exist.
      finalized = committed && (await this.finalizeRefreshClaim(oldRefreshToken, claimId, Date.now()));
      if (committed && !finalized) {
        const [oldRefreshExists, newTokenExists, newRefreshExists, rawState] = await Promise.all([
          this.redis.exists(`${PREFIX_REFRESH}${oldRefreshToken}`),
          this.redis.exists(`${PREFIX_TOKEN}${newRecord.accessToken}`),
          this.redis.exists(`${PREFIX_REFRESH}${newRecord.refreshToken}`),
          this.redis.get(`${PREFIX_GRANT_STATE}${grantId}`),
        ]);
        const state = parseGrantState(rawState);
        finalized =
          oldRefreshExists === 0 &&
          newTokenExists === 1 &&
          newRefreshExists === 1 &&
          state?.revoked !== true &&
          state?.lastCommittedClaimId === claimId &&
          state.currentAccessToken === newRecord.accessToken;
      }
    } catch (err) {
      const cleanupResults = await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
        this.deleteValidationCache(newRecord.accessToken),
        this.clearStaleLineage(oldAccessToken, newRecord.accessToken, claimId),
        this.clearStaleLineage(oldRefreshToken, newRecord.accessToken, claimId),
      ]);
      const newKeysCleaned =
        cleanupResults[0].status === "fulfilled" && cleanupResults[1].status === "fulfilled";
      if (newKeysCleaned) {
        const revokedCheck = await Promise.allSettled([this.isGrantRevoked(grantId)]);
        if (revokedCheck[0].status === "fulfilled") {
          if (revokedCheck[0].value) {
            await Promise.allSettled([this.finalizeRefreshClaim(oldRefreshToken, claimId)]);
          } else {
            // Grant-state first: if that fails, refresh:{old} must keep naming our claim, so that the retry
            // after the lease can undo it (inspectExpiredPendingClaim).
            try {
              const undone = await releaseClaim();
              const restored = await this.restoreRefreshClaim(oldRefreshToken, claimId, oldAccessToken);
              // We held the grant, so only our own step 9 can have retired refresh:{old}, with its answer lost.
              if (undone && !restored) {
                await this.redis.set(`${PREFIX_REFRESH}${oldRefreshToken}`, oldAccessToken, "EX", ttlSeconds, "NX");
              }
            } catch {
              // The lease ends by itself.
            }
          }
        }
      }
      throw err;
    }

    // If our claim or lease was lost (revoked or reclaimed after lease expiry), purge ONLY
    // our own (newAccessToken, newRefreshToken) and stale lineage, release our claim if still ours,
    // and fail closed — never touching oldAccessToken or a reclaiming worker's keys.
    if (!finalized) {
      await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
        this.deleteValidationCache(newRecord.accessToken),
        this.clearStaleLineage(oldAccessToken, newRecord.accessToken, claimId),
        this.clearStaleLineage(oldRefreshToken, newRecord.accessToken, claimId),
        releaseClaim(),
      ]);
      return false;
    }

    // 10. Best-effort cleanup of old access token now that both replacement keys are live,
    // lineage is recorded, the old refresh index is retired, and grant-state is committed.
    await Promise.allSettled([this.deleteTokenRecord(oldAccessToken)]);

    // 11. Final fence in case revocation landed between Step 8 and Step 10.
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
