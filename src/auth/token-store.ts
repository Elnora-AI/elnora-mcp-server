import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord, TokenValidation } from "../types.js";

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
  /** Atomically replace an existing token record only if it has not been deleted/revoked. */
  updateTokenRecordIfExists(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<boolean>;
  deleteTokenRecord(accessToken: string): Promise<void>;

  // --- Refresh token index (refreshToken → accessToken mapping) ---
  /** The access token of the grant; undefined also while another request is rotating it. */
  getRefreshIndex(refreshToken: string): Promise<string | undefined>;
  setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void>;
  deleteRefreshIndex(refreshToken: string): Promise<void>;
  /** Reserve a refresh token for one refresh at a time; false while another request holds it. */
  lockRefresh(refreshToken: string, ttlSeconds: number): Promise<boolean>;
  unlockRefresh(refreshToken: string): Promise<void>;

  // --- Grant family revocation & atomic rotation ---
  /** Mark a grant family as revoked (tombstone) so concurrent or in-flight refreshes cannot keep rotated tokens alive. */
  markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void>;
  /** Check whether a grant family has been tombstoned as revoked. */
  isGrantRevoked(grantId: string): Promise<boolean>;
  /**
   * Hand off a refresh rotation: persist the replacement token record and refresh index, and retire the
   * old refresh index, which only one caller can do. Returns false, and keeps no new tokens, if the grant
   * was revoked or rotated concurrently.
   */
  rotateGrantAtomically(
    oldAccessToken: string,
    oldRefreshToken: string,
    grantId: string,
    newRecord: TokenRecord,
    ttlSeconds: number,
  ): Promise<boolean>;
  /**
   * Revoke an access or refresh token (including recently rotated lineage tokens) owned by `clientId`.
   * The tombstone of its grant family comes first and ends the whole family at once, whatever a concurrent
   * refresh still writes; then the active token state is deleted.
   */
  revokeTokenAtomically(
    token: string,
    clientId: string,
    tombstoneTtlSeconds: number,
  ): Promise<"access" | "refresh" | null>;

  // --- Validation cache (accessToken → the platform's last answer) ---
  getValidationCache(accessToken: string): Promise<TokenValidation | undefined>;
  setValidationCache(accessToken: string, validation: TokenValidation, ttlSeconds: number): Promise<void>;
  deleteValidationCache(accessToken: string): Promise<void>;

  // --- API-key validation cache (keyHash → validated identity/scopes, or null for explicitly invalid keys) ---
  // Separate from the OAuth validation cache above, which only remembers valid tokens: this one
  // also remembers invalid keys. Reads may encounter pre-scope cache entries.
  getApiKeyValidation(keyHash: string): Promise<CachedApiKeyValidationResult | null | undefined>;
  setApiKeyValidation(keyHash: string, data: ApiKeyValidationResult | null, ttlSeconds: number): Promise<void>;
  deleteApiKeyValidation(keyHash: string): Promise<void>;

  // --- Lifecycle ---
  ping(): Promise<void>;
  disconnect(): Promise<void>;
}
