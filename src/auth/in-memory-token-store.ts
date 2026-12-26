import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord, TokenValidation } from "../types.js";
import { TokenStore } from "./token-store.js";

/**
 * In-memory TokenStore backed by Maps with setTimeout-based TTL.
 * Used by tests (no Redis dependency) and as a development fallback.
 */
export class InMemoryTokenStore implements TokenStore {
  private sessions = new Map<string, AuthorizationSession>();
  private tokenRecords = new Map<string, TokenRecord>();
  private refreshIndex = new Map<string, string>();
  private validationCache = new Map<string, TokenValidation>();
  private apiKeyValidations = new Map<string, CachedApiKeyValidationResult | null>();
  private refreshLocks = new Set<string>();
  private revokedGrants = new Set<string>();
  private grantLineage = new Map<string, { grantId: string; clientId: string; tokenType: "access" | "refresh" }>();

  /** Schedule a TTL cleanup safely even when ttlSeconds exceeds the 32-bit setTimeout cap (~24.8 days). */
  private scheduleCleanup(cleanup: () => void, ttlSeconds: number): void {
    const totalMs = ttlSeconds * 1000;
    const MAX_TIMEOUT = 2_147_483_647; // 2^31 - 1
    if (totalMs <= MAX_TIMEOUT) {
      setTimeout(cleanup, totalMs).unref();
    } else {
      setTimeout(() => {
        setTimeout(cleanup, totalMs - MAX_TIMEOUT).unref();
      }, MAX_TIMEOUT).unref();
    }
  }

  // --- Sessions ---
  async getSession(authCode: string): Promise<AuthorizationSession | undefined> {
    return this.sessions.get(authCode);
  }

  async setSession(authCode: string, session: AuthorizationSession, ttlSeconds: number): Promise<void> {
    this.sessions.set(authCode, session);
    setTimeout(() => this.sessions.delete(authCode), ttlSeconds * 1000).unref();
  }

  async deleteSession(authCode: string): Promise<void> {
    this.sessions.delete(authCode);
  }

  async updateSession(authCode: string, update: Partial<AuthorizationSession>): Promise<void> {
    const session = this.sessions.get(authCode);
    if (session) {
      Object.assign(session, update);
    }
  }

  // --- Token records ---
  async getTokenRecord(accessToken: string): Promise<TokenRecord | undefined> {
    return this.tokenRecords.get(accessToken);
  }

  async setTokenRecord(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<void> {
    this.tokenRecords.set(accessToken, record);
    // 30-day TTL (2,592,000,000 ms) exceeds the 32-bit setTimeout limit (~24.8 days).
    // Chain two timers: first fires at the safe max, second fires for the remainder.
    const totalMs = ttlSeconds * 1000;
    const MAX_TIMEOUT = 2_147_483_647; // 2^31 - 1
    const cleanup = () => this.tokenRecords.delete(accessToken);
    if (totalMs <= MAX_TIMEOUT) {
      setTimeout(cleanup, totalMs).unref();
    } else {
      setTimeout(() => {
        setTimeout(cleanup, totalMs - MAX_TIMEOUT).unref();
      }, MAX_TIMEOUT).unref();
    }
  }

  async updateTokenRecordIfExists(accessToken: string, record: TokenRecord, ttlSeconds: number): Promise<boolean> {
    const grantId = record.grantId ?? accessToken;
    if (this.revokedGrants.has(grantId) || !this.tokenRecords.has(accessToken)) {
      return false;
    }
    await this.setTokenRecord(accessToken, record, ttlSeconds);
    return true;
  }

  async deleteTokenRecord(accessToken: string): Promise<void> {
    this.tokenRecords.delete(accessToken);
  }

  // --- Refresh index ---
  async getRefreshIndex(refreshToken: string): Promise<string | undefined> {
    return this.refreshIndex.get(refreshToken);
  }

  async setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void> {
    this.refreshIndex.set(refreshToken, accessToken);
    this.scheduleCleanup(() => this.refreshIndex.delete(refreshToken), ttlSeconds);
  }

  async deleteRefreshIndex(refreshToken: string): Promise<void> {
    this.refreshIndex.delete(refreshToken);
  }

  async lockRefresh(refreshToken: string, ttlSeconds: number): Promise<boolean> {
    if (this.refreshLocks.has(refreshToken)) return false;
    this.refreshLocks.add(refreshToken);
    this.scheduleCleanup(() => this.refreshLocks.delete(refreshToken), ttlSeconds);
    return true;
  }

  async unlockRefresh(refreshToken: string): Promise<void> {
    this.refreshLocks.delete(refreshToken);
  }

  // --- Grant family revocation & atomic rotation ---
  async markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void> {
    this.revokedGrants.add(grantId);
    this.scheduleCleanup(() => this.revokedGrants.delete(grantId), ttlSeconds);
  }

  async isGrantRevoked(grantId: string): Promise<boolean> {
    return this.revokedGrants.has(grantId);
  }

  async rotateGrantAtomically(
    oldAccessToken: string,
    oldRefreshToken: string,
    grantId: string,
    newRecord: TokenRecord,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (
      this.revokedGrants.has(grantId) ||
      this.refreshIndex.get(oldRefreshToken) !== oldAccessToken ||
      !this.tokenRecords.has(oldAccessToken)
    ) {
      return false;
    }
    try {
      await this.setTokenRecord(newRecord.accessToken, newRecord, ttlSeconds);
      await this.setRefreshIndex(newRecord.refreshToken, newRecord.accessToken, ttlSeconds);
    } catch (err) {
      this.tokenRecords.delete(newRecord.accessToken);
      this.refreshIndex.delete(newRecord.refreshToken);
      throw err;
    }
    // Re-check synchronously after awaits: if a concurrent revocation or rotation intervened,
    // purge the newly written tokens and fail closed.
    if (
      this.revokedGrants.has(grantId) ||
      this.refreshIndex.get(oldRefreshToken) !== oldAccessToken ||
      !this.tokenRecords.has(oldAccessToken)
    ) {
      this.tokenRecords.delete(newRecord.accessToken);
      this.refreshIndex.delete(newRecord.refreshToken);
      return false;
    }
    this.refreshIndex.delete(oldRefreshToken);
    this.grantLineage.set(oldAccessToken, { grantId, clientId: newRecord.clientId, tokenType: "access" });
    this.scheduleCleanup(() => this.grantLineage.delete(oldAccessToken), ttlSeconds);
    this.grantLineage.set(oldRefreshToken, { grantId, clientId: newRecord.clientId, tokenType: "refresh" });
    this.scheduleCleanup(() => this.grantLineage.delete(oldRefreshToken), ttlSeconds);
    return true;
  }

  async revokeTokenAtomically(
    token: string,
    clientId: string,
    tombstoneTtlSeconds: number,
  ): Promise<"access" | "refresh" | null> {
    const record = this.tokenRecords.get(token);
    if (record) {
      if (record.clientId !== clientId) return null;
      const grantId = record.grantId ?? token;
      this.revokedGrants.add(grantId);
      this.scheduleCleanup(() => this.revokedGrants.delete(grantId), tombstoneTtlSeconds);
      this.refreshIndex.delete(record.refreshToken);
      this.tokenRecords.delete(token);
      this.validationCache.delete(token);
      return "access";
    }

    const accessTokenKey = this.refreshIndex.get(token);
    if (accessTokenKey) {
      const rec = this.tokenRecords.get(accessTokenKey);
      if (!rec || rec.clientId !== clientId) return null;
      const grantId = rec.grantId ?? accessTokenKey;
      this.revokedGrants.add(grantId);
      this.scheduleCleanup(() => this.revokedGrants.delete(grantId), tombstoneTtlSeconds);
      this.refreshIndex.delete(token);
      this.tokenRecords.delete(accessTokenKey);
      this.validationCache.delete(accessTokenKey);
      return "refresh";
    }

    const lineage = this.grantLineage.get(token);
    if (lineage && lineage.clientId === clientId) {
      this.revokedGrants.add(lineage.grantId);
      this.scheduleCleanup(() => this.revokedGrants.delete(lineage.grantId), tombstoneTtlSeconds);
      this.grantLineage.delete(token);
      return lineage.tokenType;
    }

    return null;
  }

  // --- Validation cache ---
  async getValidationCache(accessToken: string): Promise<TokenValidation | undefined> {
    return this.validationCache.get(accessToken);
  }

  async setValidationCache(accessToken: string, validation: TokenValidation, ttlSeconds: number): Promise<void> {
    this.validationCache.set(accessToken, validation);
    setTimeout(() => this.validationCache.delete(accessToken), ttlSeconds * 1000).unref();
  }

  async deleteValidationCache(accessToken: string): Promise<void> {
    this.validationCache.delete(accessToken);
  }

  // --- API-key validation cache ---
  async getApiKeyValidation(keyHash: string): Promise<CachedApiKeyValidationResult | null | undefined> {
    return this.apiKeyValidations.get(keyHash);
  }

  async setApiKeyValidation(keyHash: string, data: ApiKeyValidationResult | null, ttlSeconds: number): Promise<void> {
    this.apiKeyValidations.set(keyHash, data);
    setTimeout(() => this.apiKeyValidations.delete(keyHash), ttlSeconds * 1000).unref();
  }

  async deleteApiKeyValidation(keyHash: string): Promise<void> {
    this.apiKeyValidations.delete(keyHash);
  }

  // --- Lifecycle ---
  async ping(): Promise<void> {
    // No-op for in-memory store
  }

  async disconnect(): Promise<void> {
    // No-op for in-memory store
  }
}
