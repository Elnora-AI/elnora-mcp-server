import axios from "axios";
import crypto from "node:crypto";
import type { ApiKeyValidationResult, ElnoraConfig } from "../types.js";
import type { TokenStore } from "./token-store.js";
import { logAuthEvent } from "../middleware/tool-logging.js";
import { isElnoraApiKey } from "./api-key-header.js";

const CACHE_TTL_SECONDS = 90;
const INVALID_CACHE_TTL_SECONDS = 30;

/**
 * Derives a deterministic, irreversible cache key from a credential string
 * using HMAC-SHA256 with a server-side secret.
 *
 * NOT a password hash. This is a keyed-hash for cache-key derivation, which
 * needs to be (1) deterministic so lookups hit, and (2) fast because it
 * runs on every inbound request. A slow password KDF (bcrypt/argon2) would
 * break both properties.
 *
 * Using HMAC instead of a bare hash namespaces cache keys to this
 * deployment (different MCP instances derive different keys for the same
 * input) and removes the raw credential from the persisted cache entry.
 */
function deriveCacheKey(credential: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(credential).digest("hex");
}

/**
 * Parse the platform's scope representation. OAuth scope strings are space-delimited, while newer
 * platform responses may already provide an array. Anything malformed becomes an empty list so
 * downstream scope enforcement fails closed rather than inheriting ambient authority.
 */
function parsePlatformScopes(value: unknown): string[] {
  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value
      .filter((scope): scope is string => typeof scope === "string")
      .map((scope) => scope.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Validate an API key against the Elnora platform.
 *
 * Uses a short-lived cache (TTL {@link CACHE_TTL_SECONDS}s) keyed by an
 * HMAC of the raw key so repeated validations within the window skip the
 * platform round-trip. The raw key is never persisted. Explicit invalid
 * responses are cached briefly; service errors are not cached.
 *
 * Cache errors (read or write) are logged but never block the request —
 * the function falls through to the direct validation path, matching
 * pre-cache behavior.
 */
export async function validateApiKey(
  token: string,
  config: ElnoraConfig,
  store: Pick<TokenStore, "getApiKeyValidation" | "setApiKeyValidation">,
): Promise<ApiKeyValidationResult | null> {
  if (!isElnoraApiKey(token)) return null;

  const keyHash = deriveCacheKey(token, config.mcpServiceKey);

  try {
    const cached = await store.getApiKeyValidation(keyHash);
    if (cached !== undefined) {
      // Backwards compatibility: entries written before scopes were cached only have userId.
      // They normalize to [], which intentionally fails closed until the cache entry expires.
      return cached === null ? null : { ...cached, scopes: parsePlatformScopes(cached.scopes) };
    }
  } catch (err) {
    logAuthEvent("api_key_cache_error", "unknown", {
      error: err instanceof Error ? err.message : "Unknown error",
      phase: "read",
    });
  }

  try {
    const validation = await axios.post(
      config.tokenValidationUrl,
      { token },
      { timeout: 10_000, headers: { "X-Service-Key": config.mcpServiceKey }, maxRedirects: 0 }, // never resend credentials to a redirect target
    );
    // Platform response may use camelCase (.NET default) or snake_case.
    const userId = validation.data.user_id ?? validation.data.userId;
    const organization = validation.data.organization_id ?? validation.data.organizationId;
    const organizationId = organization === undefined || organization === null || organization === "" ? undefined : String(organization);
    const result = validation.data.valid === true && userId
      ? {
          userId: String(userId),
          ...(organizationId ? { organizationId } : {}),
          scopes: parsePlatformScopes(validation.data.scopes),
        }
      : null;
    if (result || validation.data.valid === false) {
      try {
        await store.setApiKeyValidation(keyHash, result, result ? CACHE_TTL_SECONDS : INVALID_CACHE_TTL_SECONDS);
      } catch (err) {
        logAuthEvent("api_key_cache_error", "unknown", {
          error: err instanceof Error ? err.message : "Unknown error",
          phase: "write",
        });
      }
    }
    return result;
  } catch (err) {
    logAuthEvent("api_key_validation_error", "unknown", {
      error: err instanceof Error ? err.message : "Unknown error",
    });
    return null;
  }
}
