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
  /**
   * Atomically replace an existing token record only if it has not been deleted/revoked.
   * When `ownInPlaceClaimId` is provided, also clears that in-place renewal lease atomically.
   */
  updateTokenRecordIfExists(
    accessToken: string,
    record: TokenRecord,
    ttlSeconds: number,
    ownInPlaceClaimId?: string,
  ): Promise<boolean>;
  deleteTokenRecord(accessToken: string): Promise<void>;

  // --- Refresh token index (refreshToken → accessToken mapping) ---
  /** The access token of the grant; undefined also while another request is rotating it. */
  getRefreshIndex(refreshToken: string): Promise<string | undefined>;
  /** Whether a rotation (also an interrupted one) holds this refresh token: its grant is alive, so a retry can succeed. */
  isRefreshPending(refreshToken: string): Promise<boolean>;
  setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void>;
  deleteRefreshIndex(refreshToken: string): Promise<void>;
  /** Reserve a refresh token for one refresh at a time; returns a lock owner token, or null while held. */
  lockRefresh(refreshToken: string, ttlSeconds: number): Promise<string | null>;
  /** Release a refresh lock only when it is still owned by `lockId`. */
  unlockRefresh(refreshToken: string, lockId: string): Promise<void>;
  /**
   * Record an active in-place platform token renewal lease on `grantId` so another instance cannot
   * tombstone the grant before this renewal persists. Returns the claim ID if acquired, or null.
   */
  beginInPlaceRenewal(grantId: string, ttlSeconds: number): Promise<string | null>;
  /** Release an in-place renewal lease on `grantId` only if still owned by `claimId`. */
  endInPlaceRenewal(grantId: string, claimId: string): Promise<void>;
  /** Whether an in-place renewal of `grantId` is running, on any instance. */
  isRenewedInPlace(grantId: string): Promise<boolean>;

  // --- Grant family revocation & atomic rotation ---
  /** Mark a grant family as revoked (tombstone) so concurrent or in-flight refreshes cannot keep rotated tokens alive. */
  markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void>;
  /**
   * Atomically tombstone a grant family ONLY if no live rotation claim is active, no other worker's
   * in-place renewal lease is active, no committed successor has replaced `expectedOldAccessToken`,
   * and (when supplied) the grant's platform refresh token has not been renewed in place.
   */
  markGrantRevokedIfUnrotated(
    grantId: string,
    expectedOldAccessToken: string,
    ttlSeconds: number,
    nowMs?: number,
    expectedPlatformRefreshToken?: string,
    ownInPlaceClaimId?: string,
  ): Promise<boolean>;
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
