/**
 * Structured auth event logger.
 * CoSAI MCP-T12: Log auth events for SIEM correlation.
 */
export function logAuthEvent(
  event: string,
  clientId: string,
  details?: Record<string, unknown>,
): void {
  const entry: Record<string, unknown> = {
    type: "auth_event",
    timestamp: new Date().toISOString(),
    event: sanitizeLogValue(event),
    clientId: sanitizeLogValue(clientId),
  };
  if (details) {
    const sanitized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(details)) {
      sanitized[k] = typeof v === "string" ? sanitizeLogValue(v) : v;
    }
    entry.details = sanitized;
  }
  console.error(JSON.stringify(entry));
}

/**
 * Tool invocation audit logger.
 * CoSAI MCP-T12: Log every tool call with tool name, parameters, user ID, timestamp.
 *
 * Logs are written to stderr (structured JSON) for collection by CloudWatch/Datadog/etc.
 */
export function logToolInvocation(
  toolName: string,
  params: Record<string, unknown>,
  clientId: string,
  result: { success: boolean; durationMs: number },
): void {
  const entry = {
    type: "tool_invocation",
    timestamp: new Date().toISOString(),
    tool: toolName,
    clientId,
    params: sanitizeParams(params),
    success: result.success,
    durationMs: result.durationMs,
  };

  console.error(JSON.stringify(entry));
}

/**
 * Sanitize a string for safe log output.
 * Strips control characters that could enable log injection / log forging.
 */
function sanitizeLogValue(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 500);
}

/**
 * Redact sensitive parameter values from logs.
 * Keep keys and value types visible for debugging, but mask actual content
 * for fields that might contain user data.
 */
const REDACT_CONTENT_KEYS = new Set([
  "content",
  "message",
  "description",
  "initialmessage",
  "query",
  "q",
  "data",
  "instructions",
  "queryspec",
  "params",
  "paramsjson",
  "checksjson",
  "note",
  "commandhint",
  "code",
]);
const REDACT_PII_KEYS = new Set([
  "email",
  "firstname",
  "lastname",
  "token",
  "platformtoken",
  "platformrefreshtoken",
  "refreshtoken",
  "clientsecret",
  "apikey",
  "headers",
  "headersjson",
  "secret",
  "secretid",
  "password",
  "authorization",
  "xservicekey",
  "servicekey",
  "link",
  "url",
  "reason",
]);
const REDACT_ARRAY_KEYS = new Set([
  "fileids",
  "contextfileids",
  "scopes",
  "edits",
  "items",
  "ids",
  "files",
  "filepaths",
  "allowedtools",
  "uploads",
  "ops",
  "checks",
  "unsharepairs",
]);

function sanitizeParams(params: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    const normalizedKey = key.toLowerCase().replaceAll("_", "");
    if (REDACT_CONTENT_KEYS.has(normalizedKey)) {
      sanitized[key] = typeof value === "string" ? `[${value.length} chars]` : Array.isArray(value) ? `[${value.length} items]` : typeof value;
    } else if (REDACT_PII_KEYS.has(normalizedKey)) {
      sanitized[key] = "[REDACTED]";
    } else if (REDACT_ARRAY_KEYS.has(normalizedKey)) {
      sanitized[key] = Array.isArray(value) ? `[${value.length} items]` : typeof value;
    } else if (typeof value === "string") {
      sanitized[key] = sanitizeLogValue(value);
    } else if (Array.isArray(value)) {
      sanitized[key] = `[${value.length} items]`;
    } else if (value !== null && typeof value === "object") {
      sanitized[key] = "[object]";
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}
