import crypto from "node:crypto";
import { AuthorizationSession, CachedApiKeyValidationResult, ApiKeyValidationResult, TokenRecord, TokenValidation } from "../types.js";
import { TokenStore } from "./token-store.js";

interface InMemoryGrantState {
  revoked?: boolean;
  activeClaimId?: string;
  activeClaimExpiresAt?: number;
  currentAccessToken?: string;
  platformRefreshHash?: string;
  inPlaceOwners?: Record<string, number>;
}

const IN_MEMORY_CLAIM_LEASE_MS = 15_000;

function hashPlatformRefreshToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  return crypto.createHash("sha256").update(token).digest("base64url");
}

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
  private refreshLocks = new Map<string, string>();
  private grantStates = new Map<string, InMemoryGrantState>();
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

  private setGrantState(grantId: string, state: InMemoryGrantState, ttlSeconds: number): void {
    this.grantStates.set(grantId, state);
    this.scheduleCleanup(() => {
      if (this.grantStates.get(grantId) === state) {
        this.grantStates.delete(grantId);
      }
    }, ttlSeconds);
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
    const grantId = record.grantId ?? accessToken;
    if (!this.grantStates.has(grantId)) {
      const platformRefreshHash = hashPlatformRefreshToken(record.platformRefreshToken);
      this.setGrantState(
        grantId,
        {
          currentAccessToken: accessToken,
          ...(platformRefreshHash ? { platformRefreshHash } : {}),
        },
        ttlSeconds,
      );
    }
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

  async updateTokenRecordIfExists(
    accessToken: string,
    record: TokenRecord,
    ttlSeconds: number,
    ownInPlaceClaimId?: string,
  ): Promise<boolean> {
    const grantId = record.grantId ?? accessToken;
    if (this.grantStates.get(grantId)?.revoked === true || !this.tokenRecords.has(accessToken)) {
      return false;
    }
    await this.setTokenRecord(accessToken, record, ttlSeconds);
    const currentState = this.grantStates.get(grantId);
    if (currentState?.revoked === true) {
      this.tokenRecords.delete(accessToken);
      this.validationCache.delete(accessToken);
      return false;
    }
    const platformRefreshHash = hashPlatformRefreshToken(record.platformRefreshToken);
    if (!currentState || !currentState.currentAccessToken || currentState.currentAccessToken === accessToken) {
      const nextState: InMemoryGrantState = {
        ...(currentState ?? {}),
        currentAccessToken: accessToken,
      };
      if (platformRefreshHash) {
        nextState.platformRefreshHash = platformRefreshHash;
      } else {
        delete nextState.platformRefreshHash;
      }
      if (ownInPlaceClaimId && nextState.inPlaceOwners) {
        const remaining = { ...nextState.inPlaceOwners };
        delete remaining[ownInPlaceClaimId];
        if (Object.keys(remaining).length === 0) {
          delete nextState.inPlaceOwners;
        } else {
          nextState.inPlaceOwners = remaining;
        }
      }
      this.setGrantState(grantId, nextState, ttlSeconds);
    }
    return true;
  }

  async deleteTokenRecord(accessToken: string): Promise<void> {
    this.tokenRecords.delete(accessToken);
  }

  // --- Refresh index ---
  async getRefreshIndex(refreshToken: string): Promise<string | undefined> {
    return this.refreshIndex.get(refreshToken);
  }

  async isRefreshPending(): Promise<boolean> {
    return false;
  }

  async setRefreshIndex(refreshToken: string, accessToken: string, ttlSeconds: number): Promise<void> {
    this.refreshIndex.set(refreshToken, accessToken);
    this.scheduleCleanup(() => this.refreshIndex.delete(refreshToken), ttlSeconds);
  }

  async deleteRefreshIndex(refreshToken: string): Promise<void> {
    this.refreshIndex.delete(refreshToken);
  }

  async lockRefresh(refreshToken: string, ttlSeconds: number): Promise<string | null> {
    if (this.refreshLocks.has(refreshToken)) return null;
    const lockId = crypto.randomUUID();
    this.refreshLocks.set(refreshToken, lockId);
    this.scheduleCleanup(() => {
      if (this.refreshLocks.get(refreshToken) === lockId) {
        this.refreshLocks.delete(refreshToken);
      }
    }, ttlSeconds);
    return lockId;
  }

  async unlockRefresh(refreshToken: string, lockId: string): Promise<void> {
    if (this.refreshLocks.get(refreshToken) === lockId) {
      this.refreshLocks.delete(refreshToken);
    }
  }

  async beginInPlaceRenewal(grantId: string, ttlSeconds: number): Promise<string | null> {
    const nowMs = Date.now();
    const state = this.grantStates.get(grantId);
    if (state?.revoked === true) {
      return null;
    }
    const claimId = crypto.randomUUID();
    const activeOwners: Record<string, number> = {};
    for (const [id, exp] of Object.entries(state?.inPlaceOwners ?? {})) {
      if (nowMs < exp) {
        activeOwners[id] = exp;
      }
    }
    activeOwners[claimId] = nowMs + ttlSeconds * 1000;
    const nextState: InMemoryGrantState = {
      ...(state ?? {}),
      inPlaceOwners: activeOwners,
    };
    this.setGrantState(grantId, nextState, Math.max(ttlSeconds, 86400));
    return claimId;
  }

  async endInPlaceRenewal(grantId: string, claimId: string): Promise<void> {
    const state = this.grantStates.get(grantId);
    if (!state || state.revoked === true || !state.inPlaceOwners || !(claimId in state.inPlaceOwners)) {
      return;
    }
    const remaining = { ...state.inPlaceOwners };
    delete remaining[claimId];
    const nextState: InMemoryGrantState = { ...state };
    if (Object.keys(remaining).length === 0) {
      delete nextState.inPlaceOwners;
    } else {
      nextState.inPlaceOwners = remaining;
    }
    if (Object.keys(nextState).length === 0) {
      this.grantStates.delete(grantId);
    } else {
      this.grantStates.set(grantId, nextState);
    }
  }

  async isRenewedInPlace(grantId: string): Promise<boolean> {
    return Object.values(this.grantStates.get(grantId)?.inPlaceOwners ?? {}).some((exp) => Date.now() < exp);
  }

  // --- Grant family revocation & atomic rotation ---
  async markGrantRevoked(grantId: string, ttlSeconds: number): Promise<void> {
    this.setGrantState(grantId, { revoked: true }, ttlSeconds);
  }

  async markGrantRevokedIfUnrotated(
    grantId: string,
    expectedOldAccessToken: string,
    ttlSeconds: number,
    nowMs = Date.now(),
    expectedPlatformRefreshToken?: string,
    ownInPlaceClaimId?: string,
  ): Promise<boolean> {
    const state = this.grantStates.get(grantId);
    if (state?.revoked === true) {
      this.setGrantState(grantId, { revoked: true }, ttlSeconds);
      return true;
    }
    if (state?.activeClaimId) {
      if (typeof state.activeClaimExpiresAt !== "number" || nowMs < state.activeClaimExpiresAt) {
        return false;
      }
    }
    for (const [id, exp] of Object.entries(state?.inPlaceOwners ?? {})) {
      if (id !== ownInPlaceClaimId && nowMs < exp) {
        return false;
      }
    }
    if (state?.currentAccessToken && state.currentAccessToken !== expectedOldAccessToken) {
      return false;
    }
    const expectedHash = hashPlatformRefreshToken(expectedPlatformRefreshToken);
    if (expectedHash && state?.platformRefreshHash && state.platformRefreshHash !== expectedHash) {
      return false;
    }
    this.setGrantState(grantId, { revoked: true }, ttlSeconds);
    return true;
  }

  async isGrantRevoked(grantId: string): Promise<boolean> {
    return this.grantStates.get(grantId)?.revoked === true;
  }

  async rotateGrantAtomically(
    oldAccessToken: string,
    oldRefreshToken: string,
    grantId: string,
    newRecord: TokenRecord,
    ttlSeconds: number,
  ): Promise<boolean> {
    const nowMs = Date.now();
    const state = this.grantStates.get(grantId);
    if (
      state?.revoked === true ||
      (state?.activeClaimId && (typeof state.activeClaimExpiresAt !== "number" || nowMs < state.activeClaimExpiresAt)) ||
      (state?.currentAccessToken && state.currentAccessToken !== oldAccessToken) ||
      this.refreshIndex.get(oldRefreshToken) !== oldAccessToken ||
      !this.tokenRecords.has(oldAccessToken)
    ) {
      return false;
    }

    const claimId = crypto.randomBytes(16).toString("base64url");
    const claimedState: InMemoryGrantState = {
      ...(state ?? {}),
      currentAccessToken: oldAccessToken,
      activeClaimId: claimId,
      activeClaimExpiresAt: nowMs + IN_MEMORY_CLAIM_LEASE_MS,
    };
    this.setGrantState(grantId, claimedState, ttlSeconds);

    try {
      await this.setTokenRecord(newRecord.accessToken, newRecord, ttlSeconds);
      await this.setRefreshIndex(newRecord.refreshToken, newRecord.accessToken, ttlSeconds);
    } catch (err) {
      this.tokenRecords.delete(newRecord.accessToken);
      this.refreshIndex.delete(newRecord.refreshToken);
      const current = this.grantStates.get(grantId);
      if (current && !current.revoked && current.activeClaimId === claimId) {
        const restored: InMemoryGrantState = { ...current };
        delete restored.activeClaimId;
        delete restored.activeClaimExpiresAt;
        this.setGrantState(grantId, restored, ttlSeconds);
      }
      throw err;
    }
    // Re-check synchronously after awaits: if a concurrent revocation or rotation intervened,
    // purge the newly written tokens and fail closed.
    const postState = this.grantStates.get(grantId);
    if (
      postState?.revoked === true ||
      postState?.activeClaimId !== claimId ||
      this.refreshIndex.get(oldRefreshToken) !== oldAccessToken ||
      !this.tokenRecords.has(oldAccessToken)
    ) {
      this.tokenRecords.delete(newRecord.accessToken);
      this.refreshIndex.delete(newRecord.refreshToken);
      if (postState && !postState.revoked && postState.activeClaimId === claimId) {
        const restored: InMemoryGrantState = { ...postState };
        delete restored.activeClaimId;
        delete restored.activeClaimExpiresAt;
        this.setGrantState(grantId, restored, ttlSeconds);
      }
      return false;
    }

    const nextPlatformRefreshHash = hashPlatformRefreshToken(newRecord.platformRefreshToken);
    this.setGrantState(
      grantId,
      {
        currentAccessToken: newRecord.accessToken,
        ...(nextPlatformRefreshHash ? { platformRefreshHash: nextPlatformRefreshHash } : {}),
      },
      ttlSeconds,
    );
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
      this.setGrantState(grantId, { revoked: true }, tombstoneTtlSeconds);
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
      this.setGrantState(grantId, { revoked: true }, tombstoneTtlSeconds);
      this.refreshIndex.delete(token);
      this.tokenRecords.delete(accessTokenKey);
      this.validationCache.delete(accessTokenKey);
      return "refresh";
    }

    const lineage = this.grantLineage.get(token);
    if (lineage && lineage.clientId === clientId) {
      this.setGrantState(lineage.grantId, { revoked: true }, tombstoneTtlSeconds);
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
