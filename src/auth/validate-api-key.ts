import axios from "axios";
import crypto from "node:crypto";
import type { MemoryStore } from "express-rate-limit";
import type { ApiKeyValidationResult, ElnoraConfig } from "../types.js";
import type { TokenStore } from "./token-store.js";
import { logAuthEvent } from "../middleware/tool-logging.js";
import { isElnoraApiKey } from "./api-key-header.js";

const CACHE_TTL_SECONDS = 90;
const INVALID_CACHE_TTL_SECONDS = 30;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 120;
/** Uncached key checks that one client address can use up per window of its counter. */
const MAX_KEY_CHECKS_PER_ADDRESS = 20;

/** Counts uncached key checks under `key`, the client's address. */
export interface KeyCheckCounter {
  store: Pick<MemoryStore, "increment" | "decrement">;
  key: string;
}

/** The key could not be checked right now. This says nothing about the key itself. */
export class KeyCheckUnavailableError extends Error {
  constructor(
    readonly reason: "platform_unavailable" | "too_many_checks",
    readonly retryAfterSeconds: number,
  ) {
    super(`API key check unavailable: ${reason}`);
    this.name = "KeyCheckUnavailableError";
  }
}

/** The platform's Retry-After when it is a short whole number of seconds, else a default. */
function retryAfterSeconds(headers: Record<string, unknown> | undefined): number {
  const value = String(headers?.["retry-after"] ?? "");
  const seconds = /^\d+$/.test(value) ? Number(value) : 0;
  return seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : DEFAULT_RETRY_AFTER_SECONDS;
}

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
export function parsePlatformScopes(value: unknown): string[] {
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
 * Checks that are under way, by key hash and client address, so that a refusal of one address
 * never reaches another.
 */
const checksUnderWay = new Map<string, Promise<ApiKeyValidationResult | null>>();

/**
 * Validate an API key against the Elnora platform.
 *
 * Uses a short-lived cache (TTL {@link CACHE_TTL_SECONDS}s) keyed by an
 * HMAC of the raw key so repeated validations within the window skip the
 * platform round-trip. The raw key is never persisted. Explicit invalid
 * responses are cached briefly; service errors are not cached.
 *
 * Returns null for a malformed key or one the platform does not accept, and throws
 * {@link KeyCheckUnavailableError} when the platform gave no answer about the key, or
 * when `counter` is given and its address has used up its checks. A valid key and a
 * failure on the platform's side give the check back; only keys the platform does not
 * accept, and its own request to slow down, use one up. Calls that arrive while the same
 * key is being checked for the same address wait for that check.
 *
 * Cache errors (read or write) are logged but never block the request —
 * the function falls through to the direct validation path, matching
 * pre-cache behavior.
 */
export async function validateApiKey(
  token: string,
  config: ElnoraConfig,
  store: Pick<TokenStore, "getApiKeyValidation" | "setApiKeyValidation">,
  counter?: KeyCheckCounter,
): Promise<ApiKeyValidationResult | null> {
  if (!isElnoraApiKey(token)) return null;

  const keyHash = deriveCacheKey(token, config.mcpServiceKey);
  const checkId = `${keyHash} ${counter?.key}`;

  let check = checksUnderWay.get(checkId);
  if (!check) {
    check = checkApiKey(token, keyHash, config, store, counter).finally(() => checksUnderWay.delete(checkId));
    checksUnderWay.set(checkId, check);
  }
  return check;
}

async function checkApiKey(
  token: string,
  keyHash: string,
  config: ElnoraConfig,
  store: Pick<TokenStore, "getApiKeyValidation" | "setApiKeyValidation">,
  counter?: KeyCheckCounter,
): Promise<ApiKeyValidationResult | null> {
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

  if (counter) {
    const { totalHits, resetTime } = await counter.store.increment(counter.key);
    if (totalHits > MAX_KEY_CHECKS_PER_ADDRESS) {
      await counter.store.decrement(counter.key);
      const secondsLeft = Math.ceil(((resetTime?.getTime() ?? 0) - Date.now()) / 1000);
      throw new KeyCheckUnavailableError("too_many_checks", Math.max(1, secondsLeft));
    }
  }

  let data;
  try {
    const validation = await axios.post(
      config.tokenValidationUrl,
      { token },
      { timeout: 10_000, headers: { "X-Service-Key": config.mcpServiceKey }, maxRedirects: 0 }, // never resend credentials to a redirect target
    );
    data = validation.data ?? {};
  } catch (err) {
    logAuthEvent("api_key_validation_error", "unknown", {
      error: err instanceof Error ? err.message : "Unknown error",
    });
    const response = (err as { response?: { status?: number; headers?: Record<string, unknown> } } | undefined)?.response;
    if (response?.status !== 429) await counter?.store.decrement(counter.key);
    throw new KeyCheckUnavailableError("platform_unavailable", retryAfterSeconds(response?.headers));
  }

  // Platform response may use camelCase (.NET default) or snake_case.
  const userId = data.user_id ?? data.userId;
  const result = data.valid === true && userId
    ? { userId: String(userId), scopes: parsePlatformScopes(data.scopes) }
    : null;
  if (result) await counter?.store.decrement(counter.key);
  if (result || data.valid === false) {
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
}
