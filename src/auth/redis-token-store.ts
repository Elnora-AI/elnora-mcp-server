import { Redis } from "ioredis";
import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord, TokenValidation } from "../types.js";
import { TokenStore } from "./token-store.js";

// Redis key prefixes — tokens are base64url strings (already URL-safe, fixed-length)
const PREFIX_SESSION = "elnora:mcp:session:";
const PREFIX_TOKEN = "elnora:mcp:token:";
const PREFIX_REFRESH = "elnora:mcp:refresh:";
const PREFIX_VCACHE = "elnora:mcp:vcache:";
const PREFIX_APIKEY_VCACHE = "elnora:mcp:apikey-vcache:";
const PREFIX_REVOKED_GRANT = "elnora:mcp:revoked-grant:";
const PREFIX_LINEAGE = "elnora:mcp:lineage:";

/** The grant family of a token that a refresh has replaced. */
interface TokenLineage {
  grantId: string;
  clientId: string;
  tokenType: "access" | "refresh";
}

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
 * - elnora:mcp:vcache:{accessToken}      → JSON TokenValidation (30 sec TTL)
 * - elnora:mcp:apikey-vcache:{keyHash}   → JSON validated identity/scopes (90 sec TTL)
 *
 * Every command and script touches one key only: a Redis cluster refuses keys of different hash slots
 * in one command. So a grant changes in single-key steps, and their order keeps it safe.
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
    if (await this.isGrantRevoked(record.grantId ?? accessToken)) return false;
    const res = await this.redis.set(`${PREFIX_TOKEN}${accessToken}`, JSON.stringify(record), "EX", ttlSeconds, "XX");
    return res === "OK";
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
    if (await this.isGrantRevoked(grantId)) return false;

    const { accessToken, refreshToken, clientId } = newRecord;
    // The lineage is there before the old refresh token goes, so a revocation of an old token always finds the grant.
    await Promise.all([
      this.setTokenRecord(accessToken, newRecord, ttlSeconds),
      this.setRefreshIndex(refreshToken, accessToken, ttlSeconds),
      this.setLineage(oldAccessToken, { grantId, clientId, tokenType: "access" }, ttlSeconds),
      this.setLineage(oldRefreshToken, { grantId, clientId, tokenType: "refresh" }, ttlSeconds),
    ]);

    // Redis tells only one caller that it deleted the key: that one has rotated the grant.
    if ((await this.redis.del(`${PREFIX_REFRESH}${oldRefreshToken}`)) === 1) return true;

    // Revoked or rotated by another request meanwhile. Nobody has seen the new tokens.
    await Promise.all([this.deleteRefreshIndex(refreshToken), this.deleteTokenRecord(accessToken)]);
    return false;
  }

  async revokeTokenAtomically(
    token: string,
    clientId: string,
    tombstoneTtlSeconds: number,
  ): Promise<"access" | "refresh" | null> {
    const indexedAccessToken = await this.getRefreshIndex(token);
    const accessToken = indexedAccessToken ?? token;
    const record = await this.getTokenRecord(accessToken);
    if (record) {
      if (record.clientId !== clientId) return null;
      await this.markGrantRevoked(record.grantId ?? accessToken, tombstoneTtlSeconds);
      await Promise.all([
        this.deleteRefreshIndex(record.refreshToken),
        this.deleteTokenRecord(accessToken),
        this.deleteValidationCache(accessToken),
      ]);
      return indexedAccessToken ? "refresh" : "access";
    }

    const data = await this.redis.get(`${PREFIX_LINEAGE}${token}`);
    const lineage = data ? (JSON.parse(data) as TokenLineage) : undefined;
    if (lineage?.clientId !== clientId) return null;
    await this.markGrantRevoked(lineage.grantId, tombstoneTtlSeconds);
    return lineage.tokenType;
  }

  private async setLineage(oldToken: string, lineage: TokenLineage, ttlSeconds: number): Promise<void> {
    await this.redis.set(`${PREFIX_LINEAGE}${oldToken}`, JSON.stringify(lineage), "EX", ttlSeconds);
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
