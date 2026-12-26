import { RequestContext } from "../server.js";
import {
  checkToolScopes,
  resolveMaxOutputChars,
  resolveRequiredScopes,
  TOOL_SCOPES,
} from "../registry/index.js";
import { logToolInvocation } from "../middleware/tool-logging.js";
import { handleApiError } from "../services/error-handler.js";
import { formatToolResult } from "../services/response-formatter.js";

/**
 * Wraps a tool handler with scope enforcement, invocation logging, and
 * token-efficient response formatting (default compact=true + fields projection + JSON-valid truncation).
 *
 * CoSAI MCP-T2 (scope enforcement) + MCP-T12 (audit logging).
 */
export function withGuard<T extends Record<string, unknown>>(
  toolName: string,
  getContext: () => RequestContext,
  handler: (params: T) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>,
): (params: T) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  return async (params: T) => {
    // Deny-by-default: reject unregistered tools before touching auth context
    if (!Object.hasOwn(TOOL_SCOPES, toolName)) {
      logToolInvocation(toolName, params, "unknown", { success: false, durationMs: 0 });
      return {
        content: [{
          type: "text" as const,
          text: `Error: Insufficient scope. Missing: tool_not_registered:${toolName}. Re-authenticate with the required scopes.`,
        }],
        isError: true,
      };
    }

    const requiredScopes = resolveRequiredScopes(toolName, params);
    const isPublic = requiredScopes !== undefined && requiredScopes.length === 0;

    // Resolve canonical output character ceiling (8 MB for binary/archive/CSV downloads, 100K default)
    const maxChars = resolveMaxOutputChars(toolName, params);

    // Token-efficient by default: compact=true unless caller explicitly sets compact=false
    const outputOptions = {
      compact: params.compact !== false,
      fields: typeof params.fields === "string" ? params.fields : undefined,
      maxChars,
    };

    const ctx = getContext();
    const start = Date.now();

    // Scope enforcement (supports per-action and conditional parameter scopes)
    const missing = isPublic ? [] : checkToolScopes(toolName, ctx.scopes, params);
    if (missing.length > 0) {
      logToolInvocation(toolName, params, ctx.clientId, { success: false, durationMs: Date.now() - start });
      return {
        content: [{
          type: "text" as const,
          text: `Error: Insufficient scope. Missing: ${missing.join(", ")}. Re-authenticate with the required scopes.`,
        }],
        isError: true,
      };
    }

    // Execute handler
    try {
      const result = await handler(params);
      logToolInvocation(toolName, params, ctx.clientId, {
        success: !result.isError,
        durationMs: Date.now() - start,
      });
      return applyOutputOptions(result, outputOptions);
    } catch (error) {
      logToolInvocation(toolName, params, ctx.clientId, {
        success: false,
        durationMs: Date.now() - start,
      });
      return {
        content: [{
          type: "text" as const,
          text: handleApiError(error),
        }],
        isError: true,
      };
    }
  };
}

/**
 * Apply compact/fields post-processing and JSON-valid smart truncation to a successful tool result.
 * Error responses are never modified (they're human-readable strings).
 */
function applyOutputOptions(
  result: { content: { type: "text"; text: string }[]; isError?: boolean },
  options: { compact: boolean; fields?: string; maxChars?: number },
): { content: { type: "text"; text: string }[]; isError?: boolean } {
  if (result.isError) {
    return result;
  }

  return {
    ...result,
    content: result.content.map((c) => ({
      ...c,
      text: formatToolResult(c.text, options),
    })),
  };
}
