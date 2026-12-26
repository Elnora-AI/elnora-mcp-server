import {
  ALL_SCOPES as REGISTRY_ALL_SCOPES,
  CORE_SCOPES,
  DEFAULT_MAX_OUTPUT_CHARS,
  HOSTED_CLIENT_ALLOWED_SCOPES as REGISTRY_HOSTED_CLIENT_ALLOWED_SCOPES,
  LEGACY_SCOPE_ALIASES,
  normalizeScopes,
  SCOPE_DESCRIPTIONS as REGISTRY_SCOPE_DESCRIPTIONS,
  SENSITIVE_SCOPES as REGISTRY_SENSITIVE_SCOPES,
  type SupportedScope,
} from "./registry/index.js";

export const CHARACTER_LIMIT = DEFAULT_MAX_OUTPUT_CHARS;
export const REQUEST_TIMEOUT_MS = 30_000;
export const LONG_REQUEST_TIMEOUT_MS = 120_000;

// Auth constants
export const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
// An access token expires this long before the platform token it carries, so a request made with a
// still-valid access token never reaches the platform with an expired platform token.
export const PLATFORM_TOKEN_EXPIRY_MARGIN_SECONDS = 300; // 5 minutes
export const AUTH_CODE_TTL_SECONDS = 300; // 5 minutes
export const CONSENT_SESSION_TTL_SECONDS = 600; // 10 minutes
export const CLIENT_SECRET_TTL_SECONDS = 90 * 24 * 3600; // 90 days

/**
 * Canonical platform OAuth & API-key scopes (single source of truth in `src/registry/scopes.ts`).
 */
export const SUPPORTED_SCOPES = REGISTRY_ALL_SCOPES;
export type { SupportedScope };
export const ALL_SCOPES: SupportedScope[] = [...REGISTRY_ALL_SCOPES];
export { CORE_SCOPES, LEGACY_SCOPE_ALIASES, normalizeScopes };

/**
 * Human-readable descriptions shown on the consent screen, one per supported scope.
 */
export const SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = REGISTRY_SCOPE_DESCRIPTIONS;

/**
 * Scopes that grant mutation, bulk export, or security-sensitive inventory access.
 */
export const SENSITIVE_SCOPES: ReadonlySet<string> = REGISTRY_SENSITIVE_SCOPES;

/**
 * Scopes a non-loopback (hosted) client may obtain today — explicit read-only allowlist excluding
 * security-sensitive inventories (audit log, API-key list, secrets metadata) and all mutations.
 */
export const HOSTED_CLIENT_ALLOWED_SCOPES: ReadonlySet<string> = REGISTRY_HOSTED_CLIENT_ALLOWED_SCOPES;
