import crypto from "node:crypto";
import { Response } from "express";
import axios from "axios";
import { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidScopeError, InvalidTokenError, OAuthError, ServerError, TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { TokenStore } from "./token-store.js";
import { ElnoraConfig, TokenRecord, TokenValidation, AuthorizationSession } from "../types.js";
import { logAuthEvent } from "../middleware/tool-logging.js";
import { authzBindingCookieName, newBindingValue, bindingCookieOptions, safeBindingEqual } from "./authz-binding.js";
import { renderConsentPage, CONSENT_CSP } from "./consent-page.js";
import { parsePlatformScopes } from "./validate-api-key.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  PLATFORM_TOKEN_EXPIRY_MARGIN_SECONDS,
  CONSENT_SESSION_TTL_SECONDS,
  REQUEST_TIMEOUT_MS,
  SUPPORTED_SCOPES,
  DEFAULT_SIGN_IN_SCOPES,
  RETIRED_SCOPES,
  HOSTED_CLIENT_ALLOWED_SCOPES,
  normalizeScopes,
} from "../constants.js";

/**
 * OAuth 2.1 provider that proxies to the Elnora platform auth system.
 *
 * Flow:
 * 1. MCP client calls /authorize → provider redirects to Elnora platform login
 * 2. User authenticates on platform → platform redirects back with platform auth code
 * 3. MCP server exchanges platform code for platform token
 * 4. MCP server issues its own access + refresh tokens, mapped to the platform token
 * 5. On token validation, the provider checks its own token store and validates
 *    the underlying platform token hasn't been revoked
 *
 * CoSAI controls:
 * - MCP-T1: PKCE S256 mandatory (handled by SDK)
 * - MCP-T1: No token passthrough — MCP tokens are separate from platform tokens
 * - MCP-T7: Short-lived access tokens (1h), refresh token rotation
 * - MCP-T9: Audience binding via resource parameter
 * - MCP-T12: Auth event logging
 */
/** TTL for platform token validation cache (seconds) */
const VALIDATION_CACHE_TTL_SECONDS = 30;

/** Extract a safe error message from Axios errors without leaking request body (which contains secrets). */
function safeErrorMessage(error: unknown): string {
  if (axios.isAxiosError(error)) {
    return `${error.response?.status ?? "network"}: ${error.message}`;
  }
  return error instanceof Error ? error.message : "Unknown error";
}

/** The store failed during a sign-in, which says nothing about the sign-in: the same request can work later. */
function signInStoreUnavailable(error: unknown): never {
  logAuthEvent("sign_in_store_unavailable", "unknown", { error: safeErrorMessage(error) });
  throw new TemporarilyUnavailableError("Sign-in unavailable, please retry");
}

/** Result of renewing the platform token pair with the platform refresh token. */
type PlatformRenewal =
  | { kind: "renewed"; accessToken: string; refreshToken?: string; expiresIn?: number }
  | { kind: "rejected"; reason: string }
  | { kind: "unavailable"; clientIdMismatch?: boolean };

/**
 * How long to wait, after the platform reports the platform refresh token as already used (or refuses it with an
 * answer that has no known reason), for the request that used it to store its result before treating the grant as dead.
 */
const CONCURRENT_RENEWAL_GRACE_MS = 1000;

/** How long a refresh may hold its token: longer than the platform call can take. */
const REFRESH_LOCK_SECONDS = 60;

/**
 * Log labels for the platform's invalid_grant answers. They only name the reason: an invalid_grant answer means the
 * authorization code or refresh token itself is no longer accepted, so every one except PLATFORM_CLIENT_ID_MISMATCH (below)
 * ends the grant or the pending sign-in, listed here or not. Every other failure may come from a fault on the platform or in
 * this server's configuration, and must not sign the user out.
 */
const PLATFORM_INVALID_GRANT_REASONS = new Map([
  ["Invalid refresh token.", "unknown_token"],
  ["Refresh token has been revoked.", "revoked"],
  ["Refresh token has expired.", "expired"],
  ["Invalid authorization code.", "unknown_code"],
  ["Authorization code has already been used.", "code_used"],
  ["Authorization code has expired.", "code_expired"],
  ["Access to this organization has ended.", "access_ended"],
]);

/**
 * Caused by this server's platform client id setting, not by the grant, so the grant stays. A grant issued under a former
 * id never works again: its refresh answers server_error, which makes the MCP client library open a new sign-in.
 */
const PLATFORM_CLIENT_ID_MISMATCH = "Client ID mismatch.";

/** Classify a failed platform token call (either grant), with details (including a `reason`) for the auth log. */
function classifyPlatformTokenFailure(error: unknown): { kind: "rejected" | "unavailable"; details: { reason: string } & Record<string, unknown> } {
  if (!axios.isAxiosError(error) || !error.response) {
    return { kind: "unavailable", details: { reason: "no_response", error: safeErrorMessage(error) } };
  }
  const { status, data } = error.response;
  const description = typeof data?.error_description === "string" ? data.error_description : undefined;
  const rejected = status === 400 && data?.error === "invalid_grant" && description !== PLATFORM_CLIENT_ID_MISMATCH;
  const label = rejected && description !== undefined ? PLATFORM_INVALID_GRANT_REASONS.get(description) : undefined;
  if (label) {
    return { kind: "rejected", details: { reason: label } };
  }
  const details: { reason: string } & Record<string, unknown> = rejected
    ? { reason: "invalid_grant" }
    : { reason: status === 429 ? "rate_limited" : "http_error", status };
  if (description !== undefined) {
    details.platformError = description.slice(0, 100);
  }
  return { kind: rejected ? "rejected" : "unavailable", details };
}

/**
 * Lifetime of an access token carrying a platform token that was requested at `requestedAtMs` and lives
 * `expiresIn` seconds: it ends PLATFORM_TOKEN_EXPIRY_MARGIN_SECONDS before the platform token does (and is
 * never shorter than a minute).
 */
function accessTokenTtl(requestedAtMs: number, expiresIn: number | undefined): number {
  const platformExpiresAt = Math.floor(requestedAtMs / 1000) + (expiresIn ?? ACCESS_TOKEN_TTL_SECONDS);
  const ttl = platformExpiresAt - PLATFORM_TOKEN_EXPIRY_MARGIN_SECONDS - Math.floor(Date.now() / 1000);
  return Math.min(ACCESS_TOKEN_TTL_SECONDS, Math.max(60, ttl));
}

/**
 * A redirect URI is honoured only when it targets a loopback host (localhost / 127.0.0.1 / [::1]).
 * Aligns the authorization flow with the registration hardening so that a client registered before
 * that restriction cannot receive an authorization code at a non-loopback host.
 */
function isLoopbackRedirectUri(uri: string | undefined): boolean {
  if (!uri) return false;
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(uri).hostname);
  } catch {
    return false;
  }
}

/**
 * Strip control characters and cap length before an untrusted value (a client-supplied redirect URI)
 * is placed in a log line, matching the callback error path in app.ts. Prevents log injection.
 */
function sanitizeForLog(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
}

/** Host of a redirect URI for logging — URL.host is ASCII (punycode) and cannot carry control chars. */
function redirectHostForLog(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return "invalid";
  }
}

export class ElnoraOAuthProvider implements OAuthServerProvider {
  private _clientsStore: OAuthRegisteredClientsStore;
  private store: TokenStore;
  private config: ElnoraConfig;
  /** In-place platform renewals in progress, by access token */
  private renewalsInFlight = new Map<string, Promise<AuthInfo>>();

  constructor(config: ElnoraConfig, store: TokenStore, clientsStore: OAuthRegisteredClientsStore) {
    this.config = config;
    this.store = store;
    this._clientsStore = clientsStore;
  }

  /** Headers required by the platform's token validation endpoint */
  private get validationHeaders() {
    return { "X-Service-Key": this.config.mcpServiceKey };
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  /**
   * Redirect the user to the Elnora platform login page.
   * After authentication, the platform redirects back to our callback,
   * which completes the OAuth flow back to the MCP client.
   */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const authCode = crypto.randomBytes(32).toString("base64url");

    // PKCE is mandatory — reject if code_challenge is missing (CoSAI MCP-T1)
    if (!params.codeChallenge) {
      throw new Error("PKCE code_challenge is required");
    }

    // Validate requested scopes against supported scopes, accepting documented legacy aliases and
    // normalizing them to the canonical platform scopes actually granted downstream. Retired names are
    // ignored, so a client that registered with an earlier version can still sign in.
    // When a client omits `scope`, explicitly use the default sign-in scopes (limited to the
    // client's registered scopes when they overlap) so the consent screen always shows
    // the exact granted scopes and Platform never receives an empty `scope=` parameter.
    const requestedScopes = params.scopes || [];
    const supportedSet = new Set<string>(SUPPORTED_SCOPES);
    const unsupported = requestedScopes.filter(
      (scope) => !supportedSet.has(scope) && !RETIRED_SCOPES.has(scope) && normalizeScopes([scope]).length === 0,
    );
    if (unsupported.length > 0) {
      throw new InvalidScopeError(`Unsupported scopes requested: ${unsupported.join(", ")}`);
    }
    let canonicalRequestedScopes = normalizeScopes(requestedScopes);

    if (canonicalRequestedScopes.length === 0) {
      if (requestedScopes.length > 0) {
        logAuthEvent("authorize_scope_rejected", client.client_id, { reason: "empty_scope" });
        throw new InvalidScopeError("At least one supported scope must be requested");
      }
      const registeredScopes = new Set(normalizeScopes((client.scope ?? "").split(/\s+/)));
      const registeredDefaults = DEFAULT_SIGN_IN_SCOPES.filter((s) => registeredScopes.has(s));
      canonicalRequestedScopes = registeredDefaults.length > 0 ? registeredDefaults : [...DEFAULT_SIGN_IN_SCOPES];
    }

    // Generate a random state token for the platform callback (CSRF protection)
    const platformState = crypto.randomBytes(16).toString("base64url");

    // One-time value bound to the initiating user agent (RFC 9700): stored on the session and
    // set as a host-locked cookie; the callback must present a cookie that matches it.
    const browserBinding = newBindingValue();

    const loopback = isLoopbackRedirectUri(params.redirectUri);
    let grantedScopes = canonicalRequestedScopes;

    // Non-loopback (hosted) clients stay feature-flagged and scope-capped. Every client, loopback
    // included, then goes through the same server-rendered consent gate before platform login.
    if (!loopback) {
      if (!this.config.allowHostedClients) {
        logAuthEvent("redirect_uri_rejected_non_loopback", client.client_id, { redirectUri: sanitizeForLog(params.redirectUri) });
        throw new Error("redirect_uri must be a loopback address");
      }

      // A hosted client may only receive read-only scopes today. Downscope to the allowed subset
      // (standard OAuth: an authorization server MAY grant fewer scopes than requested).
      grantedScopes = canonicalRequestedScopes.filter((s) => HOSTED_CLIENT_ALLOWED_SCOPES.has(s));
      if (grantedScopes.length === 0) {
        logAuthEvent("hosted_scopes_rejected", client.client_id);
        throw new Error("None of the requested scopes are available to hosted clients");
      }
    }

    // Session starts unconsented for every dynamically registered client — the callback refuses to
    // deliver a code until Allow flips this. The consent screen names the client, redirect target,
    // and exact scopes being granted, including for loopback CLI/IDE clients.
    await this.store.setSession(authCode, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      scopes: grantedScopes,
      state: params.state,
      resource: params.resource?.toString(),
      platformState,
      browserBinding,
      consented: false,
      createdAt: Date.now(),
    }, CONSENT_SESSION_TTL_SECONDS);

    // Build the (pure) HTML string first: a failure here is caught by the SDK and turned into a
    // clean error redirect before any header is written. Only then mutate the response — set the
    // binding cookie + CSP and send the body as the final statements (no further await/throw).
    const html = renderConsentPage({
      clientName: client.client_name,
      redirectUri: params.redirectUri,
      scopes: grantedScopes,
      mcpCode: authCode,
    });
    res.cookie(authzBindingCookieName(this.config.publicUrl), browserBinding, bindingCookieOptions(this.config.publicUrl));
    res.setHeader("Content-Security-Policy", CONSENT_CSP);
    logAuthEvent("authorize_redirect", client.client_id);
    logAuthEvent("consent_screen_shown", client.client_id, { redirectHost: redirectHostForLog(params.redirectUri) });
    res.type("html").send(html);
  }

  /** Build the Elnora platform login URL that carries the MCP code forward (shared by both paths). */
  private buildPlatformLoginUrl(authCode: string, platformState: string, grantedScopes: string[]): string {
    const loginUrl = new URL(this.config.loginUrl);
    loginUrl.searchParams.set("mcp_code", authCode);
    loginUrl.searchParams.set("redirect_uri", `${this.config.publicUrl}/oauth/callback`);
    loginUrl.searchParams.set("client_id", this.config.platformClientId);
    loginUrl.searchParams.set("state", platformState);
    loginUrl.searchParams.set("scope", grantedScopes.join(" "));
    return loginUrl.toString();
  }

  /**
   * Load a pending consent session and verify the one-time browser binding (the same user agent that
   * began /authorize). Fails closed on an absent, duplicate (null), or mismatched cookie. Shared by the
   * Allow and Deny handlers so both enforce the identical same-user-agent gate.
   */
  private async loadConsentSession(mcpCode: string, browserBinding?: string | null): Promise<AuthorizationSession> {
    const session = await this.store.getSession(mcpCode).catch(signInStoreUnavailable);
    if (!session) {
      throw new Error("Invalid or expired authorization session");
    }
    if (!safeBindingEqual(browserBinding, session.browserBinding)) {
      logAuthEvent("consent_binding_failed", session.clientId);
      throw new Error("Authorization session could not be verified");
    }
    return session;
  }

  /**
   * Record consent (Allow) for a pending non-loopback authorization and return the platform login URL.
   * Requires the one-time browser binding set at /authorize (same user agent) and rejects a replayed
   * or already-completed flow. Throws on any failure; the HTTP layer renders a generic error page.
   * The binding cookie is NOT cleared here — it is still required when the callback lands.
   */
  async grantConsent(mcpCode: string, browserBinding?: string | null): Promise<string> {
    const session = await this.loadConsentSession(mcpCode, browserBinding);
    // platformCode is only ever set on the callback; its presence means this flow already completed.
    if (session.platformCode !== undefined) {
      throw new Error("Authorization already processed");
    }
    await this.store.updateSession(mcpCode, { consented: true }).catch(signInStoreUnavailable);
    logAuthEvent("consent_granted", session.clientId, { redirectHost: redirectHostForLog(session.redirectUri) });
    return this.buildPlatformLoginUrl(mcpCode, session.platformState, session.scopes);
  }

  /**
   * Record a denial (Deny) and return the client's registered redirect URI carrying an OAuth
   * access_denied error. Requires the browser binding so an attacker cannot abort someone else's flow.
   * The session is consumed. The redirect URI is the one validated at /authorize, so it is safe.
   */
  async denyConsent(mcpCode: string, browserBinding?: string | null): Promise<string> {
    const session = await this.loadConsentSession(mcpCode, browserBinding);
    // A completed flow has already delivered its code — nothing left to deny (parity with grantConsent).
    if (session.platformCode !== undefined) {
      throw new Error("Authorization already processed");
    }
    const redirectUrl = new URL(session.redirectUri);
    redirectUrl.searchParams.set("error", "access_denied");
    redirectUrl.searchParams.set("error_description", "The user denied the authorization request");
    if (session.state) {
      redirectUrl.searchParams.set("state", session.state);
    }
    await this.store.deleteSession(mcpCode).catch(signInStoreUnavailable);
    logAuthEvent("consent_denied", session.clientId, { redirectHost: redirectHostForLog(session.redirectUri) });
    return redirectUrl.toString();
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const session = await this.store.getSession(authorizationCode);
    if (!session) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return session.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const session = await this.store.getSession(authorizationCode);
    if (!session) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }

    if (session.clientId !== client.client_id) {
      await this.store.deleteSession(authorizationCode);
      logAuthEvent("authorization_code_rejected", client.client_id, { reason: "client_mismatch", ownerClientId: session.clientId });
      throw new InvalidGrantError("Authorization code was not issued to this client");
    }

    // Validate redirect_uri matches the one from the authorization request (RFC 6749 §4.1.3)
    // When redirect_uri was included in the authorization request, it MUST be included
    // in the token request and MUST match exactly.
    if (session.redirectUri) {
      if (!redirectUri || redirectUri !== session.redirectUri) {
        logAuthEvent("redirect_uri_mismatch", client.client_id);
        throw new InvalidGrantError("redirect_uri does not match the authorization request");
      }
    }

    if (!session.platformCode) {
      throw new InvalidGrantError("Platform authentication not completed; user must authenticate on the platform first");
    }

    // Exchange with Elnora platform for a platform token BEFORE deleting the session.
    // If the platform exchange fails transiently, the session survives so the user
    // can retry without restarting the full auth flow.
    let platformToken: string;
    let platformRefreshToken: string | undefined;
    let platformExpiresIn: number | undefined;
    let platformGrantedScope: string | undefined;
    const requestedAt = Date.now();
    try {
      const response = await axios.post<{ access_token: string; refresh_token?: string; expires_in?: number; scope?: string }>(
        this.config.tokenExchangeUrl,
        {
          grant_type: "authorization_code",
          code: session.platformCode,
          client_id: this.config.platformClientId,
          client_secret: this.config.platformClientSecret,
        },
        { timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0 }, // never resend credentials to a redirect target
      );
      platformToken = response.data.access_token;
      platformRefreshToken = response.data.refresh_token;
      platformExpiresIn = response.data.expires_in;
      platformGrantedScope = typeof response.data.scope === "string" ? response.data.scope.trim() : undefined;
    } catch (error) {
      const failure = classifyPlatformTokenFailure(error);
      logAuthEvent("platform_token_exchange_failed", client.client_id, { outcome: failure.kind, ...failure.details });
      if (failure.kind === "rejected") {
        // The platform code is used up or was never valid, so a retry cannot succeed: the client must sign in again.
        await this.store.deleteSession(authorizationCode);
        throw new InvalidGrantError("Authorization code is no longer valid");
      }
      throw new Error("Failed to exchange authorization code with platform");
    }

    // Auth code is single-use per RFC 6749 — delete after exchange succeeds
    await this.store.deleteSession(authorizationCode);

    // Intersect consented session scopes with the scopes Platform actually granted (defense-in-depth
    // across rolling deploys: never widen beyond session.scopes, and narrow if Platform granted fewer).
    let effectiveScopes = session.scopes;
    if (platformGrantedScope) {
      const platformSet = new Set<string>(normalizeScopes(platformGrantedScope.split(/\s+/)));
      effectiveScopes = session.scopes.filter((s) => platformSet.has(s));
      if (effectiveScopes.length === 0) {
        throw new InvalidScopeError("Platform granted none of the consented scopes");
      }
    }

    // Issue MCP tokens (separate from platform token — CoSAI MCP-T1)
    return this.issueTokens(
      client.client_id,
      effectiveScopes,
      platformToken,
      resource?.toString(),
      platformRefreshToken,
      accessTokenTtl(requestedAt, platformExpiresIn),
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    let lockId: string | null = null;
    try {
      // One refresh of a token at a time: a second one would spend the platform refresh token the first hands out.
      lockId = await this.store.lockRefresh(refreshToken, REFRESH_LOCK_SECONDS);
      if (!lockId) {
        logAuthEvent("refresh_already_in_progress", client.client_id);
        // Not a ServerError: the MCP client library answers that one with a new browser sign-in.
        throw new TemporarilyUnavailableError("Token refresh already in progress, please retry");
      }
      return await this.refreshGrant(client, refreshToken, scopes, resource);
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      // The store failed, which says nothing about the grant.
      logAuthEvent("refresh_store_unavailable", client.client_id, { error: safeErrorMessage(error) });
      throw new TemporarilyUnavailableError("Token refresh unavailable, please retry");
    } finally {
      if (lockId) await this.store.unlockRefresh(refreshToken, lockId).catch(() => undefined);
    }
  }

  private async refreshGrant(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const accessTokenKey = await this.store.getRefreshIndex(refreshToken);
    if (!accessTokenKey) {
      if (await this.store.isRefreshPending(refreshToken)) {
        logAuthEvent("refresh_already_in_progress", client.client_id);
        throw new TemporarilyUnavailableError("Token refresh already in progress, please retry");
      }
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "unknown_refresh_token" });
      throw new InvalidGrantError("Invalid refresh token");
    }

    // A tool call may be renewing this grant in place right now: wait for it, so the record read below holds
    // the platform refresh token that renewal produced.
    await this.renewalsInFlight.get(accessTokenKey)?.catch(() => undefined);

    const record = await this.store.getTokenRecord(accessTokenKey);
    if (!record) {
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "missing_token_record" });
      throw new InvalidGrantError("Invalid refresh token");
    }
    if (record.clientId !== client.client_id) {
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "client_mismatch", ownerClientId: record.clientId });
      throw new InvalidGrantError("Invalid refresh token");
    }

    const grantId = record.grantId ?? accessTokenKey;
    if (await this.store.isGrantRevoked(grantId)) {
      await this.deleteGrant(accessTokenKey, refreshToken);
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "grant_revoked" });
      throw new InvalidGrantError("Refresh token is no longer valid");
    }

    // Validate scope subset constraint (OAuth 2.1: refresh MUST NOT escalate scopes). A client may keep
    // sending the names it first asked for: retired ones are ignored, legacy ones count as what they map to.
    let refreshedScopes = record.scopes;
    if (scopes !== undefined) {
      if (scopes.length === 0) {
        throw new InvalidScopeError("Scopes array must not be empty; omit the field to keep original scopes");
      }
      const named = scopes.filter((s) => !RETIRED_SCOPES.has(s));
      if (named.length === 0) {
        logAuthEvent("refresh_token_rejected", client.client_id, { reason: "empty_scope" });
        throw new InvalidScopeError("At least one supported scope must be requested");
      }
      const granted = new Set(normalizeScopes(record.scopes));
      const isGranted = (scope: string) => {
        const mapped = normalizeScopes([scope]);
        return record.scopes.includes(scope) || (mapped.length > 0 && mapped.every((s) => granted.has(s)));
      };
      if (!named.every(isGranted)) {
        logAuthEvent("refresh_token_rejected", client.client_id, { reason: "scope_escalation" });
        throw new InvalidScopeError("Scope escalation not allowed. Requested scope exceeds the original grant");
      }
      refreshedScopes = normalizeScopes(named);
    }

    // Renew the platform token pair on every refresh (CoSAI MCP-T7). The platform refresh grant is
    // authoritative for whether the session is still alive, and the new platform token outlives the new
    // access token, so requests never reach the platform with an expired token.
    if (!record.platformRefreshToken) {
      await this.revokeRejectedGrant(accessTokenKey, refreshToken, grantId, client.client_id);
      logAuthEvent("refresh_platform_token_revoked", client.client_id, { path: "refresh", reason: "no_platform_refresh_token" });
      throw new InvalidGrantError("Refresh token is no longer valid");
    }

    const requestedAt = Date.now();
    const renewal = await this.renewPlatformTokens(record.platformRefreshToken, client.client_id, "refresh");
    if (renewal.kind === "unavailable") {
      if (renewal.clientIdMismatch) throw new ServerError("Platform token refresh unavailable, please sign in again");
      throw new TemporarilyUnavailableError("Platform token refresh unavailable, please retry");
    }
    if (renewal.kind === "rejected") {
      // Another request (e.g. on another server instance) may have renewed this grant meanwhile with the same
      // single-use token. Then the grant is alive and a retry will succeed.
      if (await this.renewedConcurrently(accessTokenKey, record.platformRefreshToken, renewal.reason)) {
        logAuthEvent("platform_token_renewed_concurrently", client.client_id, { path: "refresh" });
        throw new TemporarilyUnavailableError("Platform token refresh unavailable, please retry");
      }
      await this.revokeRejectedGrant(
        accessTokenKey,
        refreshToken,
        grantId,
        client.client_id,
        record.platformRefreshToken,
      );
      // A tool call on another server instance spent the token and has not stored its result yet: the grant is alive.
      if (await this.store.isRenewedInPlace(grantId)) {
        logAuthEvent("refresh_already_in_progress", client.client_id);
        throw new TemporarilyUnavailableError("Token refresh already in progress, please retry");
      }
      logAuthEvent("refresh_platform_token_revoked", client.client_id, { path: "refresh", reason: renewal.reason });
      throw new InvalidGrantError("Refresh token is no longer valid");
    }

    // The platform has consumed the old platform refresh token, so atomically update the current
    // grant ONLY if it still exists and its family is not revoked — never resurrect a revoked grant.
    const updated = await this.store.updateTokenRecordIfExists(
      accessTokenKey,
      { ...record, grantId, platformToken: renewal.accessToken, platformRefreshToken: renewal.refreshToken },
      REFRESH_TOKEN_TTL_SECONDS,
    );

    if (!updated || !(await this.grantStillCurrent(accessTokenKey, refreshToken, grantId))) {
      // Only delete the old access record if the grant was actually revoked — never delete it out
      // from under a concurrent in-flight or crashed-and-recoverable refresh rotation.
      if (await this.store.isGrantRevoked(grantId)) {
        await Promise.allSettled([
          this.store.deleteTokenRecord(accessTokenKey),
          this.store.deleteValidationCache(accessTokenKey),
        ]);
      }
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "revoked_during_platform_refresh" });
      throw new InvalidGrantError("Refresh token is no longer valid");
    }

    const { record: newRecord, tokens } = this.createTokenRecord(
      client.client_id,
      refreshedScopes,
      renewal.accessToken,
      resource?.toString() || record.resource,
      renewal.refreshToken,
      accessTokenTtl(requestedAt, renewal.expiresIn),
      grantId,
    );

    // Write the new tokens and retire the old refresh token, unless the grant was revoked or rotated meanwhile.
    const rotated = await this.store.rotateGrantAtomically(
      accessTokenKey,
      refreshToken,
      grantId,
      newRecord,
      REFRESH_TOKEN_TTL_SECONDS,
    );
    if (!rotated) {
      // Only delete the old access record if the grant was actually revoked — never delete it out
      // from under a concurrent in-flight or crashed-and-recoverable refresh rotation.
      if (await this.store.isGrantRevoked(grantId)) {
        await Promise.allSettled([
          this.store.deleteTokenRecord(accessTokenKey),
          this.store.deleteValidationCache(accessTokenKey),
        ]);
      } else if (await this.grantStillCurrent(accessTokenKey, refreshToken, grantId)) {
        // A slow store outlived this request's claim, and nobody else took the grant: it is alive, so a retry succeeds.
        logAuthEvent("refresh_handoff_incomplete", client.client_id);
        throw new TemporarilyUnavailableError("Token refresh unavailable, please retry");
      }
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "revoked_during_refresh_handoff" });
      throw new InvalidGrantError("Refresh token is no longer valid");
    }

    // Retire old access record & validation cache; cleanup errors must not cost the client its new tokens.
    const cleanup = await Promise.allSettled([
      this.store.deleteTokenRecord(accessTokenKey),
      this.store.deleteValidationCache(accessTokenKey),
    ]);
    if (cleanup.some((result) => result.status === "rejected")) {
      logAuthEvent("refresh_cleanup_failed", client.client_id);
    }

    // Final fence: if a concurrent revocation tombstoned the shared grant family during handoff, purge the
    // replacement tokens. A failed read must not cost the client its new tokens: each use of them checks again.
    if (await this.store.isGrantRevoked(grantId).catch(() => false)) {
      await this.deleteGrant(newRecord.accessToken, newRecord.refreshToken);
      logAuthEvent("refresh_token_rejected", client.client_id, { reason: "revoked_during_refresh_handoff" });
      throw new InvalidGrantError("Refresh token is no longer valid");
    }

    logAuthEvent("tokens_issued", client.client_id, { expiresAt: new Date(newRecord.expiresAt * 1000).toISOString() });
    logAuthEvent("refresh_token_rotation", client.client_id, {
      previousScopes: record.scopes,
      requestedScopes: scopes || record.scopes,
    });

    return tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = await this.store.getTokenRecord(token);
    if (!record) {
      throw new InvalidTokenError("Invalid access token");
    }

    const grantId = record.grantId ?? token;
    if (await this.store.isGrantRevoked(grantId)) {
      await this.deleteGrant(token, record.refreshToken);
      throw new InvalidTokenError("Access token has been revoked");
    }

    // An expired access token is refused, but its grant is kept: the client's refresh token stays valid
    if (record.expiresAt < Math.floor(Date.now() / 1000)) {
      throw new InvalidTokenError("Access token expired");
    }

    // Check validation cache — skip platform round-trip if recently validated
    const now = Math.floor(Date.now() / 1000);
    const cached = await this.store.getValidationCache(token);
    if (cached && (now - cached.checkedAt) < VALIDATION_CACHE_TTL_SECONDS) {
      return this.authInfo(token, record, cached);
    }

    // Validate platform token is still valid
    let valid: boolean;
    let userId: unknown;
    let platformScopes: unknown;
    try {
      const validation = await axios.post(
        this.config.tokenValidationUrl,
        { token: record.platformToken },
        { timeout: REQUEST_TIMEOUT_MS, headers: this.validationHeaders, maxRedirects: 0 }, // never resend credentials to a redirect target
      );
      valid = Boolean(validation.data.valid);
      userId = validation.data.user_id ?? validation.data.userId;
      platformScopes = validation.data.scopes;
    } catch (error) {
      // No answer (network error, platform error, or the platform refusing this server's own credentials)
      // says nothing about the user's token — fail closed for security (SOC 2 / pharma revocation
      // requirements) without touching the grant, and let the client retry.
      logAuthEvent("platform_validation_network_error", record.clientId, { error: safeErrorMessage(error) });
      throw new ServerError("Platform token validation unavailable, please retry");
    }
    if (!valid) {
      return this.renewInPlace(token, record);
    }
    if (await this.store.isGrantRevoked(grantId)) {
      await this.deleteGrant(token, record.refreshToken);
      throw new InvalidTokenError("Access token has been revoked");
    }

    // Cache successful validation. The user id stays out of the token record: writing the record back here
    // could undo a renewal that another request stored meanwhile.
    const validated: TokenValidation = {
      checkedAt: Math.floor(Date.now() / 1000),
      ...(userId ? { userId: String(userId) } : {}),
      ...(platformScopes ? { scopes: parsePlatformScopes(platformScopes) } : {}),
    };
    await this.store.setValidationCache(token, validated, VALIDATION_CACHE_TTL_SECONDS);

    return this.authInfo(token, record, validated);
  }

  /**
   * The auth context of a request, from its grant and, when there is one, the platform's validation of it.
   * A platform token can hold fewer scopes than the grant (an older sign-in): then only those count.
   * The platform token itself never goes in here.
   */
  private authInfo(token: string, record: TokenRecord, validation?: TokenValidation): AuthInfo {
    const platformScopes = validation?.scopes && new Set(normalizeScopes(validation.scopes));
    const extra = {
      ...(validation?.userId ? { userId: validation.userId } : {}),
      ...(record.grantId ? { grantId: record.grantId } : {}),
    };
    return {
      token,
      clientId: record.clientId,
      scopes: normalizeScopes(record.scopes).filter((s) => !platformScopes || platformScopes.has(s)),
      expiresAt: record.expiresAt,
      resource: record.resource ? new URL(record.resource) : undefined,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
  }

  /**
   * Retrieve the platform token for a validated MCP access token.
   * Used by index.ts to construct the API client — keeps platform tokens
   * out of AuthInfo.extra (CoSAI MCP-T1: no token passthrough).
   */
  async getPlatformToken(accessToken: string): Promise<string | undefined> {
    const record = await this.store.getTokenRecord(accessToken);
    if (!record) return undefined;
    const grantId = record.grantId ?? accessToken;
    if (await this.store.isGrantRevoked(grantId)) {
      await this.deleteGrant(accessToken, record.refreshToken);
      return undefined;
    }
    return record.platformToken;
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const revokedKind = await this.store.revokeTokenAtomically(
      request.token,
      client.client_id,
      REFRESH_TOKEN_TTL_SECONDS,
    );
    if (revokedKind === "access") {
      logAuthEvent("access_token_revoked", client.client_id);
    } else if (revokedKind === "refresh") {
      logAuthEvent("refresh_token_revoked", client.client_id);
    }
  }

  /**
   * Handle the callback from the Elnora platform login and return the
   * client redirect URL atomically (single session lookup, no race window).
   * Verifies platformState to prevent CSRF / code substitution attacks.
   */
  async handlePlatformCallback(
    mcpCode: string,
    platformCode: string,
    platformState: string,
    browserBinding?: string | null,
  ): Promise<string> {
    const session = await this.store.getSession(mcpCode).catch(signInStoreUnavailable);
    if (!session) {
      throw new Error("Invalid or expired MCP authorization code");
    }

    // Verify state parameter matches what we sent to prevent CSRF (CoSAI MCP-T7)
    if (!platformState || platformState !== session.platformState) {
      logAuthEvent("platform_callback_state_mismatch", session.clientId);
      throw new Error("State parameter mismatch — possible CSRF attack");
    }

    // Bind the callback to the user agent that initiated /authorize (RFC 9700): the one-time binding
    // cookie proves same-user-agent (the platform state above is known to the initiator, so it does
    // not). The constant-time comparison is the single authoritative gate — it returns false for an
    // absent, ambiguous (duplicate cookie → null), or mismatched binding alike, so the flow fails
    // closed. The reason below only labels the telemetry event; it does not decide the rejection.
    if (!safeBindingEqual(browserBinding, session.browserBinding)) {
      const reason =
        browserBinding === null
          ? "authz_browser_binding_duplicate"
          : !browserBinding
            ? "authz_browser_binding_absent"
            : "authz_browser_binding_mismatch";
      logAuthEvent(reason, session.clientId);
      throw new Error("Authorization session could not be verified");
    }

    // Prevent callback replay — each callback can only be processed once
    // Use strict undefined check: empty string is also invalid (defense-in-depth)
    if (session.platformCode !== undefined) {
      throw new Error("Authorization callback already processed");
    }

    // Validate platformCode is non-empty
    if (!platformCode) {
      throw new Error("Platform authorization code is empty");
    }

    // Validate redirect_uri against registered client before redirecting (prevents open redirect).
    // Supports RFC 8252 §7.3 ephemeral ports for loopback redirect URIs (matching the MCP SDK).
    const clientRecord = await this._clientsStore.getClient(session.clientId);
    const matchesRegisteredRedirect = (registered: string, actual: string): boolean => {
      if (registered === actual) return true;
      try {
        const regUrl = new URL(registered);
        const actUrl = new URL(actual);
        if (
          isLoopbackRedirectUri(registered) &&
          isLoopbackRedirectUri(actual) &&
          regUrl.protocol === actUrl.protocol &&
          regUrl.hostname === actUrl.hostname &&
          regUrl.pathname === actUrl.pathname &&
          regUrl.search === actUrl.search
        ) {
          return true;
        }
      } catch {
        return false;
      }
      return false;
    };
    if (!clientRecord?.redirect_uris?.some((u) => matchesRegisteredRedirect(u, session.redirectUri))) {
      logAuthEvent("redirect_uri_not_registered", session.clientId, { redirectUri: session.redirectUri });
      throw new Error("Redirect URI not registered for client");
    }

    // Every client — loopback and hosted alike — must have passed the consent screen. Hosted
    // clients additionally remain behind their deployment flag, which also fails closed for any
    // non-loopback session created during an "allow hosted" window whose callback lands after the
    // flag has been turned off.
    if (session.consented !== true) {
      logAuthEvent("platform_callback_not_consented", session.clientId);
      throw new Error("Authorization was not consented");
    }
    if (!isLoopbackRedirectUri(session.redirectUri) && !this.config.allowHostedClients) {
      logAuthEvent("redirect_uri_rejected_non_loopback", session.clientId, { redirectUri: sanitizeForLog(session.redirectUri) });
      throw new Error("Redirect URI not permitted");
    }

    // All validations passed — bind the platform code to the session (single mutation, performed last).
    await this.store.updateSession(mcpCode, { platformCode }).catch(signInStoreUnavailable);

    logAuthEvent("platform_callback_completed", session.clientId);

    // Build redirect URL in the same call — no second lookup needed
    const redirectUrl = new URL(session.redirectUri);
    redirectUrl.searchParams.set("code", mcpCode);
    if (session.state) {
      redirectUrl.searchParams.set("state", session.state);
    }
    return redirectUrl.toString();
  }

  /**
   * Renew the platform token of a grant in place, so its access token keeps working; revoke the grant if
   * the platform no longer accepts it. Concurrent requests with the same access token share one renewal,
   * because the platform refresh token is single-use.
   */
  private renewInPlace(token: string, record: TokenRecord): Promise<AuthInfo> {
    let renewal = this.renewalsInFlight.get(token);
    if (!renewal) {
      renewal = this.doRenewInPlace(token, record).finally(() => this.renewalsInFlight.delete(token));
      this.renewalsInFlight.set(token, renewal);
    }
    return renewal;
  }

  private async doRenewInPlace(token: string, record: TokenRecord): Promise<AuthInfo> {
    const grantId = record.grantId ?? token;
    // Record an active in-place renewal lease on grant-state:{grantId} so a losing concurrent
    // instance cannot tombstone the grant family before our update persists. A store that is down stops the
    // renewal here, before it spends the single-use platform refresh token.
    const inPlaceClaimId = await this.store.beginInPlaceRenewal(grantId, REFRESH_LOCK_SECONDS);
    try {
      if (record.platformRefreshToken) {
        const renewal = await this.renewPlatformTokens(record.platformRefreshToken, record.clientId, "in_place");
        if (renewal.kind === "unavailable") {
          throw new ServerError("Platform token refresh unavailable, please retry");
        }
        if (renewal.kind === "renewed") {
          const updatedRecord: TokenRecord = {
            ...record,
            grantId,
            platformToken: renewal.accessToken,
            platformRefreshToken: renewal.refreshToken,
          };
          const persisted = await this.store.updateTokenRecordIfExists(
            token,
            updatedRecord,
            REFRESH_TOKEN_TTL_SECONDS,
            inPlaceClaimId ?? undefined,
          );
          if (!persisted || (record.refreshToken && !(await this.grantStillCurrent(token, record.refreshToken, grantId)))) {
            if (await this.store.isGrantRevoked(grantId)) {
              await Promise.allSettled([
                this.store.deleteTokenRecord(token),
                this.store.deleteValidationCache(token),
              ]);
            }
            logAuthEvent("platform_token_refresh_discarded_revoked", record.clientId);
            throw new InvalidTokenError("Access token has been revoked");
          }
          logAuthEvent("platform_token_refreshed", record.clientId);
          // Not cached: a renewal does not name the user or scopes, so the next request validates the new token.
          return this.authInfo(token, updatedRecord);
        }
        // A refresh of this grant may have renewed it meanwhile with the same single-use token
        const current = await this.renewedConcurrently(token, record.platformRefreshToken, renewal.reason);
        if (current) {
          logAuthEvent("platform_token_renewed_concurrently", record.clientId, { path: "in_place" });
          return this.authInfo(token, current);
        }
      }
      // A refresh that still runs may have spent the platform refresh token: then the grant is alive.
      const lockId = await this.store.lockRefresh(record.refreshToken, REFRESH_LOCK_SECONDS);
      if (!lockId) {
        throw new InvalidTokenError("Access token is being refreshed");
      }
      try {
        await this.revokeRejectedGrant(
          token,
          record.refreshToken,
          grantId,
          record.clientId,
          record.platformRefreshToken,
          inPlaceClaimId ?? undefined,
        );
      } finally {
        await this.store.unlockRefresh(record.refreshToken, lockId).catch(() => undefined);
      }
      logAuthEvent("refresh_platform_token_revoked", record.clientId, { path: "in_place" });
      throw new InvalidTokenError("Underlying platform token revoked");
    } finally {
      if (inPlaceClaimId) {
        await this.store.endInPlaceRenewal(grantId, inPlaceClaimId).catch(() => undefined);
      }
    }
  }

  /**
   * Renew the platform token pair with the platform refresh token. The platform refresh token is
   * single-use: once the platform has renewed, only the returned pair is valid.
   */
  private async renewPlatformTokens(
    platformRefreshToken: string,
    clientId: string,
    path: "refresh" | "in_place",
  ): Promise<PlatformRenewal> {
    try {
      const response = await axios.post<{ access_token?: string; refresh_token?: string; expires_in?: number }>(
        this.config.tokenExchangeUrl,
        {
          grant_type: "refresh_token",
          refresh_token: platformRefreshToken,
          client_id: this.config.platformClientId,
          client_secret: this.config.platformClientSecret,
        },
        { timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0 }, // never resend credentials to a redirect target
      );
      const data = response.data ?? {};
      if (typeof data.access_token !== "string" || !data.access_token) {
        logAuthEvent("platform_token_refresh_failed", clientId, { path, outcome: "unavailable", reason: "no_access_token" });
        return { kind: "unavailable" };
      }
      const refreshToken = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : undefined;
      if (!refreshToken) {
        logAuthEvent("platform_refresh_token_missing", clientId, { path });
      }
      return {
        kind: "renewed",
        accessToken: data.access_token,
        refreshToken,
        expiresIn: typeof data.expires_in === "number" ? data.expires_in : undefined,
      };
    } catch (error) {
      const failure = classifyPlatformTokenFailure(error);
      logAuthEvent("platform_token_refresh_failed", clientId, { path, outcome: failure.kind, ...failure.details });
      return failure.kind === "rejected"
        ? { kind: "rejected", reason: failure.details.reason }
        : { kind: "unavailable", clientIdMismatch: failure.details.platformError === PLATFORM_CLIENT_ID_MISMATCH };
    }
  }

  /**
   * After the platform rejected `presented`, the grant's record as renewed by a concurrent request that used
   * the same single-use token, if there is one. "Already used", or a refusal with no known reason, is waited out
   * briefly, because the request that used it may not have stored its result yet.
   */
  private async renewedConcurrently(accessToken: string, presented: string, reason: string): Promise<TokenRecord | undefined> {
    let current = await this.store.getTokenRecord(accessToken);
    if (current?.platformRefreshToken === presented && (reason === "revoked" || reason === "invalid_grant")) {
      await new Promise((resolve) => setTimeout(resolve, CONCURRENT_RENEWAL_GRACE_MS));
      current = await this.store.getTokenRecord(accessToken);
    }
    return current && current.platformRefreshToken !== presented ? current : undefined;
  }

  /** Delete a grant: its refresh index first (that is what allows reuse), then its record and cache. */
  private async deleteGrant(accessToken: string, refreshToken: string): Promise<void> {
    await this.store.deleteRefreshIndex(refreshToken);
    await this.store.deleteTokenRecord(accessToken);
    await this.store.deleteValidationCache(accessToken);
  }

  /**
   * Tombstone and atomically revoke a grant after permanent upstream refresh rejection (or an
   * unrenewable grant without a platform refresh token). Only tombstones the shared grant family
   * when this exact token record is still the live unrotated grant (so a losing concurrent refresh
   * whose single-use platform token was already consumed by a winning rotation never tombstones
   * the winner's replacement grant).
   */
  private async revokeRejectedGrant(
    accessToken: string,
    refreshToken: string,
    grantId: string,
    clientId: string,
    presentedPlatformRefreshToken?: string,
    ownInPlaceClaimId?: string,
  ): Promise<void> {
    const currentRecord = await this.store.getTokenRecord(accessToken);
    const stillSameLiveGrant =
      currentRecord !== undefined &&
      (presentedPlatformRefreshToken === undefined ||
        currentRecord.platformRefreshToken === presentedPlatformRefreshToken);

    if (!stillSameLiveGrant) {
      return;
    }

    // Atomically tombstone the grant family ONLY if no live rotation claim is active, no other
    // instance's in-place renewal lease is active, and neither the access token nor the platform
    // refresh token has advanced since we read the record.
    const tombstoned = await this.store.markGrantRevokedIfUnrotated(
      grantId,
      accessToken,
      REFRESH_TOKEN_TTL_SECONDS,
      Date.now(),
      presentedPlatformRefreshToken,
      ownInPlaceClaimId,
    );
    if (!tombstoned) {
      return;
    }

    await this.store.revokeTokenAtomically(accessToken, clientId, REFRESH_TOKEN_TTL_SECONDS);
    await this.deleteGrant(accessToken, refreshToken);
  }

  /** Whether the exact grant being refreshed is still live and unrevoked in the shared store. */
  private async grantStillCurrent(accessToken: string, refreshToken: string, grantId: string): Promise<boolean> {
    const [revoked, indexedAccessToken, record] = await Promise.all([
      this.store.isGrantRevoked(grantId),
      this.store.getRefreshIndex(refreshToken),
      this.store.getTokenRecord(accessToken),
    ]);
    return !revoked && indexedAccessToken === accessToken && record?.refreshToken === refreshToken;
  }

  private createTokenRecord(
    clientId: string,
    scopes: string[],
    platformToken: string,
    resource: string | undefined,
    platformRefreshToken: string | undefined,
    accessTtlSeconds: number,
    grantId: string,
  ): { record: TokenRecord; tokens: OAuthTokens } {
    const accessToken = crypto.randomBytes(32).toString("base64url");
    const refreshToken = crypto.randomBytes(32).toString("base64url");
    const now = Math.floor(Date.now() / 1000);

    const record: TokenRecord = {
      grantId,
      accessToken,
      refreshToken,
      platformToken,
      platformRefreshToken,
      clientId,
      scopes,
      resource,
      expiresAt: now + accessTtlSeconds,
      createdAt: now,
    };

    return {
      record,
      tokens: {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: accessTtlSeconds,
        refresh_token: refreshToken,
        scope: normalizeScopes(scopes).join(" "),
      },
    };
  }

  private async issueTokens(
    clientId: string,
    scopes: string[],
    platformToken: string,
    resource: string | undefined,
    platformRefreshToken: string | undefined,
    accessTtlSeconds: number,
  ): Promise<OAuthTokens> {
    const { record, tokens } = this.createTokenRecord(
      clientId,
      scopes,
      platformToken,
      resource,
      platformRefreshToken,
      accessTtlSeconds,
      crypto.randomBytes(16).toString("base64url"),
    );

    await this.store.setTokenRecord(record.accessToken, record, REFRESH_TOKEN_TTL_SECONDS);
    await this.store.setRefreshIndex(record.refreshToken, record.accessToken, REFRESH_TOKEN_TTL_SECONDS);

    logAuthEvent("tokens_issued", clientId, { expiresAt: new Date(record.expiresAt * 1000).toISOString() });

    return tokens;
  }
}
