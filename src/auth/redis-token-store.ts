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

/** Minimal Redis command surface used by RedisTokenStore (all operations touch at most one key). */
export type RedisClientLike = Pick<Redis, "get" | "set" | "del" | "exists" | "call" | "ping" | "quit">;

interface GrantLineageRecord {
  grantId: string;
  clientId: string;
  tokenType: "access" | "refresh";
  newAccessToken?: string;
  newRefreshToken?: string;
}

/** Maximum lineage hops followed during eager cleanup on revocation. */
const MAX_LINEAGE_HOPS = 16;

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
 * Single-key Lua script for atomic compare-and-delete on the old refresh index (cluster-safe: KEYS[1] only).
 * Guarantees at most one concurrent refresh rotation can claim a given refresh token.
 * KEYS[1] = refresh index key
 * ARGV[1] = expected oldAccessToken
 */
const CLAIM_REFRESH_INDEX_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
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
 * - elnora:mcp:refresh:{refreshToken}    → accessToken (30 day TTL)
 * - elnora:mcp:revoked-grant:{grantId}   → "1" revocation tombstone (30 day TTL)
 * - elnora:mcp:lineage:{oldToken}        → JSON { grantId, clientId, tokenType, newAccessToken?, newRefreshToken? } (30 day TTL)
 * - elnora:mcp:vcache:{accessToken}      → epoch seconds (30 sec TTL)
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
    if (await this.isGrantRevoked(grantId)) {
      await Promise.allSettled([
        this.deleteTokenRecord(accessToken),
        this.deleteValidationCache(accessToken),
      ]);
      return false;
    }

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
    // 1. Pre-check tombstone (single key).
    if (await this.isGrantRevoked(grantId)) {
      return false;
    }

    // 2. Verify the old access record and refresh index still match this grant family & client
    // before writing provisional lineage keys.
    const [existingRecord, indexedAccessToken] = await Promise.all([
      this.getTokenRecord(oldAccessToken),
      this.getRefreshIndex(oldRefreshToken),
    ]);
    if (
      !existingRecord ||
      indexedAccessToken !== oldAccessToken ||
      existingRecord.clientId !== newRecord.clientId ||
      (existingRecord.grantId || oldAccessToken) !== grantId
    ) {
      return false;
    }

    // 3. Record provisional grant lineage (NX, single key each) BEFORE consuming oldRefreshToken.
    // Using NX ensures a lagging losing concurrent rotation can never overwrite a winner's
    // replacement pointers, while still ensuring any concurrent revocation arriving right after
    // the refresh index is consumed always finds grantId and writes the tombstone.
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

    // 4. Atomically claim and consume oldRefreshToken via a single-key Lua script.
    // Exactly one concurrent rotation can win; revoked or already-rotated grants return 0.
    const claimed = await this.redis.call(
      "EVAL",
      CLAIM_REFRESH_INDEX_LUA,
      "1",
      `${PREFIX_REFRESH}${oldRefreshToken}`,
      oldAccessToken,
    );
    if (Number(claimed) !== 1) {
      return false;
    }

    // 5. Re-verify the grant was neither tombstoned nor deleted while claiming oldRefreshToken.
    const [revokedAfterClaim, oldAccessStillPresent] = await Promise.all([
      this.isGrantRevoked(grantId),
      this.redis.exists(`${PREFIX_TOKEN}${oldAccessToken}`),
    ]);
    if (revokedAfterClaim || oldAccessStillPresent !== 1) {
      return false;
    }

    // 6. Now that this call is the sole rotation winner, record replacement token pointers in lineage
    // BEFORE persisting the new tokens so any concurrent revocation observes them once tombstoned.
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
    await this.redis.set(`${PREFIX_LINEAGE}${oldAccessToken}`, JSON.stringify(committedAccessLineage), "EX", ttlSeconds);
    await this.redis.set(`${PREFIX_LINEAGE}${oldRefreshToken}`, JSON.stringify(committedRefreshLineage), "EX", ttlSeconds);

    // 7. Persist replacement token record and refresh index (single-key SETs).
    try {
      await this.redis.set(`${PREFIX_TOKEN}${newRecord.accessToken}`, JSON.stringify(newRecord), "EX", ttlSeconds);
      await this.redis.set(`${PREFIX_REFRESH}${newRecord.refreshToken}`, newRecord.accessToken, "EX", ttlSeconds);
    } catch (err) {
      await Promise.allSettled([
        this.deleteRefreshIndex(newRecord.refreshToken),
        this.deleteTokenRecord(newRecord.accessToken),
      ]);
      throw err;
    }

    // 8. Post-write fence: if revocation tombstoned the grant family during the swap window,
    // immediately purge the newly written replacement keys (single-key DELs) and fail closed.
    if (await this.isGrantRevoked(grantId)) {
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
      if (accessRecord.refreshToken) {
        await this.deleteRefreshIndex(accessRecord.refreshToken);
      }
      await this.deleteTokenRecord(token);
      await this.deleteValidationCache(token);

      // Eagerly purge any rotated replacements, then re-read lineage once more to catch any
      // rotation that committed while the tombstone was being written.
      const seeds = accessRecord.refreshToken ? [token, accessRecord.refreshToken] : [token];
      await this.purgeLineageReplacements(seeds, grantId);
      await this.purgeLineageReplacements(seeds, grantId);
      return "access";
    }

    // 2. Check active refresh token index (single key).
    const accessKey = await this.redis.get(`${PREFIX_REFRESH}${token}`);
    if (accessKey) {
      const refreshRecord = parseTokenRecord(await this.redis.get(`${PREFIX_TOKEN}${accessKey}`));
      if (refreshRecord) {
        if (refreshRecord.clientId !== clientId) {
          return null;
        }
        const grantId = refreshRecord.grantId || accessKey;
        // Tombstone FIRST, then delete active keys, then purge rotated replacements twice.
        await this.markGrantRevoked(grantId, tombstoneTtlSeconds);
        await this.deleteRefreshIndex(token);
        await this.deleteTokenRecord(accessKey);
        await this.deleteValidationCache(accessKey);

        const seeds = [token, accessKey];
        await this.purgeLineageReplacements(seeds, grantId);
        await this.purgeLineageReplacements(seeds, grantId);
        return "refresh";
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
