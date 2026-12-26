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
