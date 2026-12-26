import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord } from "../types.js";

/**
 * Async storage interface for OAuth token state.
 *
 * Two implementations:
 * - InMemoryTokenStore: for tests (no Redis dependency)
 * - RedisTokenStore: for production (persistence across restarts)
 */
export interface TokenStore {
  // --- Authorization sessions (short-lived, 5 min TTL) ---
  getSession(authCode: string): Promise<AuthorizationSession | undefined>;
  setSession(authCode: string, session: AuthorizationSession, ttlSeconds: number): Promise<void>;
  deleteSession(authCode: string): Promise<void>;
  /** Atomic read-modify-write on a session field (e.g. setting platformCode) */
  updateSession(authCode: string, update: Partial<AuthorizationSession>): Promise<void>;

  // --- Token records (long-lived, 30 day TTL) ---
  getTokenRecord(accessToken: string): Promise<TokenRecord | undefined>;
  setTokenRecord(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<void>;
  /** Atomically replace an existing token record only if it has not been deleted/revoked (Redis SET XX). */
  updateTokenRecordIfExists(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<boolean>;
  deleteTokenRecord(accessToken: string): Promise<void>;

  // --- Refresh token index (refreshToken → accessToken mapping) ---
  getRefreshIndex(refreshToken: string): Promise<string | undefined>;
  setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void>;
  deleteRefreshIndex(refreshToken: string): Promise<void>;

  // --- Grant family revocation & atomic rotation ---
  /** Mark a grant family as revoked (tombstone) so concurrent or in-flight refreshes cannot keep rotated tokens alive. */
  markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void>;
  /** Check whether a grant family has been tombstoned as revoked. */
  isGrantRevoked(grantId: string): Promise<boolean>;
  /**
   * Atomically hand off a refresh rotation: verify the old grant is still live and its family is not
   * revoked, persist the replacement token record and refresh index, and retire the old refresh index.
   * Returns false without persisting new tokens if the grant was revoked or rotated concurrently.
   */
  rotateGrantAtomically(
    oldAccessToken: string,
    oldRefreshToken: string,
    grantId: string,
    newRecord: TokenRecord,
    ttlSeconds: number,
  ): Promise<boolean>;
  /**
   * Atomically revoke an access or refresh token (including recently rotated lineage tokens) owned by
   * `clientId`, tombstoning its grant family and deleting active token state.
   */
  revokeTokenAtomically(
    token: string,
    clientId: string,
    tombstoneTtlSeconds: number,
  ): Promise<"access" | "refresh" | null>;

  // --- Validation cache (accessToken → epoch seconds) ---
  getValidationCache(accessToken: string): Promise<number | undefined>;
  setValidationCache(accessToken: string, epochSeconds: number, ttlSeconds: number): Promise<void>;
  deleteValidationCache(accessToken: string): Promise<void>;

  // --- API-key validation cache (keyHash → validated identity/scopes, or null for explicitly invalid keys) ---
  // Separate from the OAuth validation cache above: OAuth caches "last
  // validated at", this caches the full result so the caller can skip
  // the validation round-trip entirely. Reads may encounter pre-scope cache entries.
  getApiKeyValidation(keyHash: string): Promise<CachedApiKeyValidationResult | null | undefined>;
  setApiKeyValidation(keyHash: string, data: ApiKeyValidationResult | null, ttlSeconds: number): Promise<void>;
  deleteApiKeyValidation(keyHash: string): Promise<void>;

  // --- Lifecycle ---
  ping(): Promise<void>;
  disconnect(): Promise<void>;
}
