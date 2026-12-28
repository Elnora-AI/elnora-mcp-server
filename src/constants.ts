export const CHARACTER_LIMIT = 100_000;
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

/** Scopes the Elnora platform accepts for sign-ins and API keys. */
export const SUPPORTED_SCOPES = [
  "tasks:read",
  "tasks:write",
  "messages:read",
  "messages:write",
  "files:read",
  "files:write",
  "routines:read",
  "routines:write",
  "skills:read",
  "skills:write",
  "usage:read",
  "usage:write",
  "sources:read",
  "sources:write",
  "connections:read",
  "connections:write",
  "models:read",
  "design:read",
  "design:write",
  "secrets:read",
  "orgs:read",
  "orgs:write",
  "orgs:export",
  "audit:read",
  "api-keys:read",
  "account:read",
  "account:write",
  "feedback:write",
] as const;

export type SupportedScope = (typeof SUPPORTED_SCOPES)[number];
export const ALL_SCOPES: SupportedScope[] = [...SUPPORTED_SCOPES];

/** Scopes a sign-in must ask for by name: they reach organization-level or account-level data and changes. */
const ASK_BY_NAME_SCOPES: ReadonlySet<string> = new Set([
  "orgs:export",
  "orgs:write",
  "audit:read",
  "secrets:read",
  "api-keys:read",
  "account:write",
  "connections:write",
]);

/** Scopes offered to clients during discovery, and granted when a client names none. */
export const DEFAULT_SIGN_IN_SCOPES: readonly SupportedScope[] = SUPPORTED_SCOPES.filter((s) => !ASK_BY_NAME_SCOPES.has(s));

/**
 * Legacy MCP scope aliases accepted gracefully from older OAuth clients and mapped to their
 * canonical platform scope so existing client configs never break.
 */
export const LEGACY_SCOPE_ALIASES: Readonly<Record<string, SupportedScope[]>> = {
  "folders:read": ["files:read"],
  "folders:write": ["files:write"],
  "review:read": ["files:read"],
  "review:write": ["files:write"],
  "library:read": ["files:read"],
  "library:write": ["files:write"],
  "search:read": ["files:read", "tasks:read", "messages:read"],
};

/** Scope names earlier versions offered that no longer grant anything. Older clients still send them. */
export const RETIRED_SCOPES: ReadonlySet<string> = new Set(["projects:read", "projects:write", "api-keys:write"]);

export function normalizeScopes(rawScopes: readonly string[]): SupportedScope[] {
  const supported = new Set<string>(SUPPORTED_SCOPES);
  const out = new Set<SupportedScope>();
  for (const s of rawScopes) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (supported.has(trimmed)) {
      out.add(trimmed as SupportedScope);
    } else if (Object.hasOwn(LEGACY_SCOPE_ALIASES, trimmed)) {
      for (const mapped of LEGACY_SCOPE_ALIASES[trimmed]) out.add(mapped);
    }
  }
  return [...out];
}

/**
 * Human-readable descriptions shown on the consent screen, one per supported scope.
 */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  "tasks:read": "View your tasks, provenance, work records, and run status",
  "tasks:write": "Create, update, archive, and cancel your tasks",
  "messages:read": "Read messages and live streams in your tasks",
  "messages:write": "Send messages and run files in your tasks (uses credits)",
  "files:read": "View, search, and download your files, folders, library, and KB review queue",
  "files:write": "Upload, edit, organize, share, and review files and folders",
  "routines:read": "View your scheduled routines and versions",
  "routines:write": "Create, edit, run, and delete routines (approval & webhook secrets stay browser-only)",
  "skills:read": "View personal and organization skills & workflows",
  "skills:write": "Edit, publish, restore, and delete skills & workflows",
  "usage:read": "View credit balance, usage reports, saved views, and spend limits",
  "usage:write": "Create, edit, and delete saved usage views and budget requests",
  "sources:read": "View connected knowledge sources and sync items",
  "sources:write": "Create, sync, pause, stop, recover, and remove knowledge sources",
  "connections:read": "View providers, integration catalog, MCP connections, and Slack status",
  "connections:write": "Manage your personal connections for org-approved providers",
  "models:read": "View model catalogue, organization model policy, and ZDR preview",
  "design:read": "View organization design & brand profile",
  "design:write": "Update organization design profile and logo",
  "secrets:read": "View secret metadata inventory (never secret values)",
  "orgs:read": "View your organization, members, invitations, billing status, and SSO status",
  "orgs:write": "Manage organization settings (member and invitation changes stay browser-only)",
  "orgs:export": "Request and download full organization data exports",
  "audit:read": "View your organization audit log",
  "api-keys:read": "View API key metadata and creation policy (creating/revoking keys stays browser-only)",
  "account:read": "View your account profile and legal agreements",
  "account:write": "Update your profile (accepting legal agreements and account deletion stay browser-only)",
  "feedback:write": "Submit product feedback",
};

/**
 * Scopes that allow changes or read sensitive organization data (surfaced with a warning on consent screen).
 */
export const SENSITIVE_SCOPES: ReadonlySet<string> = new Set(
  SUPPORTED_SCOPES.filter((s) => s.endsWith(":write") || s === "orgs:export" || s === "audit:read" || s === "secrets:read"),
);

/**
 * Scopes a non-loopback (hosted) client may obtain today — explicit read-only allowlist excluding
 * security-sensitive inventories (audit log, API-key list, secrets metadata) and all mutations.
 */
export const HOSTED_CLIENT_ALLOWED_SCOPES: ReadonlySet<string> = new Set([
  "tasks:read",
  "messages:read",
  "files:read",
  "routines:read",
  "skills:read",
  "usage:read",
  "sources:read",
  "connections:read",
  "models:read",
  "design:read",
  "orgs:read",
  "account:read",
]);
