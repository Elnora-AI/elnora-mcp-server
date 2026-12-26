import { Redis } from "ioredis";
import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord } from "../types.js";
import { TokenStore } from "./token-store.js";

// Redis key prefixes — tokens are base64url strings (already URL-safe, fixed-length)
const PREFIX_SESSION = "elnora:mcp:session:";
const PREFIX_TOKEN = "elnora:mcp:token:";
const PREFIX_REFRESH = "elnora:mcp:refresh:";
const PREFIX_VCACHE = "elnora:mcp:vcache:";
const PREFIX_APIKEY_VCACHE = "elnora:mcp:apikey-vcache:";
const PREFIX_REVOKED_GRANT = "elnora:mcp:revoked-grant:";
const PREFIX_LINEAGE = "elnora:mcp:lineage:";

/**
 * Lua script for atomic conditional token record update.
 * Refuses to update if the record was deleted or its grant family has been tombstoned as revoked.
 * KEYS[1] = token key, KEYS[2] = revoked-grant tombstone key
 * ARGV[1] = JSON TokenRecord, ARGV[2] = ttlSeconds
 */
const UPDATE_TOKEN_RECORD_IF_EXISTS_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
return 1
`;

/**
 * Lua script for atomic refresh handoff.
 * Verifies the grant family is not revoked and the old refresh/access grant is still current,
 * persists the replacement token record and refresh index, retires the old refresh index,
 * and records token lineage so a concurrent revocation of old tokens still tombstones the family.
 * Returns 1 if committed, 0 if aborted (no new tokens persisted).
 */
const ROTATE_GRANT_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if redis.call('EXISTS', KEYS[3]) == 0 then return 0 end
local ttl = tonumber(ARGV[4])
redis.call('SET', KEYS[4], ARGV[2], 'EX', ttl)
redis.call('SET', KEYS[5], ARGV[3], 'EX', ttl)
redis.call('DEL', KEYS[2])
redis.call('SET', KEYS[6], ARGV[5], 'EX', ttl)
redis.call('SET', KEYS[7], ARGV[6], 'EX', ttl)
return 1
`;

/**
 * Lua script for atomic token revocation across access tokens, refresh tokens, and recently rotated
 * lineage tokens. Tombstones the shared grant family before removing active keys so no concurrent
 * refresh handoff can leave replacement tokens alive.
 */
const REVOKE_TOKEN_LUA = `
local clientId = ARGV[1]
local ttl = tonumber(ARGV[2])
local token = ARGV[3]
local prefixToken = ARGV[4]
local prefixRefresh = ARGV[5]
local prefixVcache = ARGV[6]
local prefixRevoked = ARGV[7]

local raw = redis.call('GET', KEYS[1])
if raw then
  local rec = cjson.decode(raw)
  if rec.clientId == clientId then
    local grantId = (type(rec.grantId) == 'string' and rec.grantId ~= '') and rec.grantId or token
    redis.call('SET', prefixRevoked .. grantId, '1', 'EX', ttl)
    if type(rec.refreshToken) == 'string' and rec.refreshToken ~= '' then
      redis.call('DEL', prefixRefresh .. rec.refreshToken)
    end
    redis.call('DEL', KEYS[1])
    redis.call('DEL', prefixVcache .. token)
    return 'access'
  end
  return nil
end

local accessKey = redis.call('GET', KEYS[2])
if accessKey then
  local rawRec = redis.call('GET', prefixToken .. accessKey)
  if rawRec then
    local rec = cjson.decode(rawRec)
    if rec.clientId == clientId then
      local grantId = (type(rec.grantId) == 'string' and rec.grantId ~= '') and rec.grantId or accessKey
      redis.call('SET', prefixRevoked .. grantId, '1', 'EX', ttl)
      redis.call('DEL', KEYS[2])
      redis.call('DEL', prefixToken .. accessKey)
      redis.call('DEL', prefixVcache .. accessKey)
      return 'refresh'
    end
    return nil
  end
end

local rawLineage = redis.call('GET', KEYS[3])
if rawLineage then
  local lineage = cjson.decode(rawLineage)
  if lineage.clientId == clientId and type(lineage.grantId) == 'string' and lineage.grantId ~= '' then
    redis.call('SET', prefixRevoked .. lineage.grantId, '1', 'EX', ttl)
    redis.call('DEL', KEYS[3])
    return (type(lineage.tokenType) == 'string' and lineage.tokenType ~= '') and lineage.tokenType or 'refresh'
  end
end

return nil
`;

/**
 * Lua script for atomic session update (read-modify-write).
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

/**
 * Redis-backed TokenStore for production use.
 * Persists tokens across server restarts via Redis.
 *
 * Key layout:
 * - elnora:mcp:session:{authCode}        → JSON AuthorizationSession (5 min TTL)
 * - elnora:mcp:token:{accessToken}       → JSON TokenRecord (30 day TTL)
 * - elnora:mcp:refresh:{refreshToken}    → accessToken (30 day TTL)
 * - elnora:mcp:revoked-grant:{grantId}   → "1" revocation tombstone (30 day TTL)
 * - elnora:mcp:lineage:{oldToken}        → JSON { grantId, clientId, tokenType } (30 day TTL)
 * - elnora:mcp:vcache:{accessToken}      → epoch seconds (30 sec TTL)
 * - elnora:mcp:apikey-vcache:{keyHash}   → JSON validated identity/scopes (90 sec TTL)
 *
 * Tokens used as key suffixes are base64url-encoded crypto.randomBytes(32).
 * Redis is in a private VPC with TLS + password auth; key enumeration
 * requires the same access level as reading values.
 */
export class RedisTokenStore implements TokenStore {
  private redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      retryStrategy(times: number) {
        // Exponential backoff: 100ms, 200ms, 400ms, ... capped at 5s
        return Math.min(times * 100, 5000);
      },
      enableReadyCheck: true,
      lazyConnect: false,
    });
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
    // Redis server-side Lua script runs atomically — standard ioredis API
    // for atomic read-modify-write operations.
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
    return data ? JSON.parse(data) : undefined;
  }

  async setTokenRecord(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_TOKEN}${accessToken}`, JSON.stringify(record), "EX", ttlSeconds);
  }

  async updateTokenRecordIfExists(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<boolean> {
    const grantId = record.grantId ?? accessToken;
    const result = await this.redis.call(
      "EVAL",
      UPDATE_TOKEN_RECORD_IF_EXISTS_LUA,
      "2",
      `${PREFIX_TOKEN}${accessToken}`,
      `${PREFIX_REVOKED_GRANT}${grantId}`,
      JSON.stringify(record),
      String(ttlSeconds),
    );
    return Number(result) === 1;
  }

  async deleteTokenRecord(accessToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_TOKEN}${accessToken}`);
  }

  // --- Refresh index (refreshToken → accessToken mapping) ---
  async getRefreshIndex(refreshToken: string): Promise<string | undefined> {
    const data = await this.redis.get(`${PREFIX_REFRESH}${refreshToken}`);
    return data ?? undefined;
  }

  async setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_REFRESH}${refreshToken}`, accessToken, "EX", ttlSeconds);
  }

  async deleteRefreshIndex(refreshToken: string): Promise<void> {
    await this.redis.del(`${PREFIX_REFRESH}${refreshToken}`);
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
    const result = await this.redis.call(
      "EVAL",
      ROTATE_GRANT_LUA,
      "7",
      `${PREFIX_REVOKED_GRANT}${grantId}`,
      `${PREFIX_REFRESH}${oldRefreshToken}`,
      `${PREFIX_TOKEN}${oldAccessToken}`,
      `${PREFIX_TOKEN}${newRecord.accessToken}`,
      `${PREFIX_REFRESH}${newRecord.refreshToken}`,
      `${PREFIX_LINEAGE}${oldAccessToken}`,
      `${PREFIX_LINEAGE}${oldRefreshToken}`,
      oldAccessToken,
      JSON.stringify(newRecord),
      newRecord.accessToken,
      String(ttlSeconds),
      JSON.stringify({ grantId, clientId: newRecord.clientId, tokenType: "access" }),
      JSON.stringify({ grantId, clientId: newRecord.clientId, tokenType: "refresh" }),
    );
    return Number(result) === 1;
  }

  async revokeTokenAtomically(
    token: string,
    clientId: string,
    tombstoneTtlSeconds: number,
  ): Promise<"access" | "refresh" | null> {
    const result = await this.redis.call(
      "EVAL",
      REVOKE_TOKEN_LUA,
      "3",
      `${PREFIX_TOKEN}${token}`,
      `${PREFIX_REFRESH}${token}`,
      `${PREFIX_LINEAGE}${token}`,
      clientId,
      String(tombstoneTtlSeconds),
      token,
      PREFIX_TOKEN,
      PREFIX_REFRESH,
      PREFIX_VCACHE,
      PREFIX_REVOKED_GRANT,
    );
    if (result === "access" || result === "refresh") {
      return result;
    }
    return null;
  }

  // --- Validation cache ---
  async getValidationCache(accessToken: string): Promise<number | undefined> {
    const data = await this.redis.get(`${PREFIX_VCACHE}${accessToken}`);
    return data ? parseInt(data, 10) : undefined;
  }

  async setValidationCache(accessToken: string, epochSeconds: number, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_VCACHE}${accessToken}`, epochSeconds.toString(), "EX", ttlSeconds);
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
