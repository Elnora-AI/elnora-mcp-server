import axios from "axios";

/**
 * Patterns that match API keys, presigned/signed URLs, and long token-like strings.
 * Scrubbed from all error output to prevent credential leaks.
 */
const CREDENTIAL_PATTERNS = [
  /elnora_live_[A-Za-z0-9_-]{10,}/g,
  /ELNORA_API_KEY=[^\s&]+/gi,
  /ELNORA_MCP_API_KEY=[^\s&]+/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /X-API-Key:\s*[^\s]+/gi,
  // Presigned storage / credential-bearing query URLs (AWS S3, GCS, Azure SAS, generic token query params)
  /https?:\/\/[^\s"'<>]*[?&](?:X-Amz-[A-Za-z-]+|X-Goog-[A-Za-z-]+|Signature|AWSAccessKeyId|sig|token|access_token|api_key)=[^\s"'<>]+/gi,
  // Catch generic hex token-like strings (40+ hex chars, e.g. SHA tokens)
  /\b[0-9a-f]{40,}\b/gi,
];

/**
 * Scrub potential credentials, presigned URLs, and stack-trace lines from error messages.
 * Replaces API keys, bearer tokens, presigned URLs, and long token-like strings with [REDACTED].
 */
export function scrubCredentials(message: string): string {
  // Drop stack trace frames if appended to a raw message
  let scrubbed = message.replace(/\r?\n\s+at\s+[\s\S]*/, "");
  for (const pattern of CREDENTIAL_PATTERNS) {
    // Reset lastIndex for global regexes
    pattern.lastIndex = 0;
    scrubbed = scrubbed.replace(pattern, "[REDACTED]");
  }
  return scrubbed;
}

const MAX_ERROR_DETAIL_CHARS = 400;

/** Bare codes that some platform routes answer with in `error` or `code`. */
const ERROR_CODE_TEXTS = new Map([
  ["run_elsewhere", "The run cannot be reached at this moment. Try again in a second."],
  ["owner_unavailable", "The run could not be checked at this moment. Try again in a second."],
  ["run_state_unavailable", "The run could not be checked at this moment. Try again in a second."],
  ["not_enabled", "This feature is not switched on for this organization or server."],
]);

/** `{ Field: ["text"] }` of a validation answer as "Field: text; Field: text". */
function joinFieldErrors(errors: unknown): string {
  if (errors === null || typeof errors !== "object") return "";
  return Object.entries(errors)
    .flatMap(([field, texts]) =>
      (Array.isArray(texts) ? texts : [])
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => (field ? `${field}: ${t.trim()}` : t.trim())),
    )
    .join("; ");
}

/**
 * Extract a client-facing error detail from common backend response shapes
 * (`messages[]`, `errors{}`, `message`, `detail`, `error`, or plain-string bodies), scrubbed of
 * credentials and bounded in length. `title` is not read: it only repeats the status.
 */
function extractErrorDetail(data: unknown): string {
  let raw = "";
  if (typeof data === "string") {
    raw = data.trim();
  } else if (data !== null && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.messages)) {
      raw = obj.messages
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim())
        .join(", ");
    }
    if (!raw) raw = joinFieldErrors(obj.errors);
    if (!raw && typeof obj.message === "string" && obj.message.trim().length > 0) {
      raw = obj.message.trim();
    }
    if (!raw && typeof obj.detail === "string" && obj.detail.trim().length > 0) {
      raw = obj.detail.trim();
    }
    if (!raw && typeof obj.error === "string" && obj.error.trim().length > 0) {
      const code = obj.error.trim();
      raw = ERROR_CODE_TEXTS.get(code) ?? code;
    }
    if (!raw && typeof obj.code === "string") raw = ERROR_CODE_TEXTS.get(obj.code) ?? "";
  }
  if (!raw) return "";
  const scrubbed = scrubCredentials(raw);
  if (scrubbed.length > MAX_ERROR_DETAIL_CHARS) {
    return `${scrubbed.slice(0, MAX_ERROR_DETAIL_CHARS - 3)}...`;
  }
  return scrubbed;
}

export function isRateLimited(error: unknown): boolean {
  return axios.isAxiosError(error) && error.response?.status === 429;
}

export function handleApiError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    if (error.response) {
      const status = error.response.status;
      const detail = extractErrorDetail(error.response.data);

      switch (status) {
        case 400:
          return `Error: Invalid request. ${detail || "Check your parameters."}`;
        case 401:
          return "Error: Authentication failed. Your token may have expired — re-authenticate.";
        case 403:
          return detail
            ? `Error: Permission denied. ${detail}`
            : "Error: Permission denied. You don't have access to this resource.";
        case 404:
          return `Error: Resource not found. ${detail || "Check the ID is correct."}`;
        case 409:
          return detail
            ? `Error: Conflict. ${detail}`
            : "Error: Conflict. The resource state prevented this operation.";
        case 422:
          return detail
            ? `Error: Unprocessable request (422). ${detail}`
            : "Error: Unprocessable request (422). Check your parameters.";
        case 429:
          return "Error: Rate limit exceeded. Please wait before making more requests.";
        default:
          return detail
            ? `Error: API request failed (${status}). ${detail}`
            : `Error: API request failed (${status}).`;
      }
    } else if (error.code === "ECONNABORTED") {
      return "Error: Request timed out. The operation may still be in progress.";
    } else if (error.code === "ECONNREFUSED") {
      return "Error: Service temporarily unavailable. Please try again later.";
    } else if (error.code === "ECONNRESET") {
      return "Error: Connection was reset. The server may have dropped the connection — try again.";
    }
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const scrubbed = scrubCredentials(rawMessage.trim());
  const bounded = scrubbed.length > MAX_ERROR_DETAIL_CHARS
    ? `${scrubbed.slice(0, MAX_ERROR_DETAIL_CHARS - 3)}...`
    : scrubbed;
  return `Error: Unexpected error: ${bounded}`;
}

/** Codes that say the request never left: there was no connection. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * What to say after a message could not be sent. Without an answer, or with a gateway's 5xx, the platform may
 * have taken it and started a paid run. A 503 is the platform's own "not taken".
 */
export function handleSendError(error: unknown, otherwise = "Retry with elnora_tasks_send."): string {
  const detail = handleApiError(error).replace(/( — try again)?\.$/, "");
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  const lost = axios.isAxiosError(error) &&
    (status === undefined ? !NEVER_SENT.has(error.code ?? "") : status >= 500 && status !== 503);
  return lost
    ? `${detail}. The message may have been delivered: check elnora_tasks_get (isRunning) and elnora_tasks_messages before you send it again.`
    : `${detail}. ${otherwise}`.trimEnd();
}
