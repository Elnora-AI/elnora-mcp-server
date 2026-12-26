import { RequestContext } from "../server.js";
import { checkToolScopes, getRequiredScopesForCall, TOOL_SCOPES } from "./scope-guard.js";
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
    const baseRequired = TOOL_SCOPES[toolName];

    // Deny-by-default: reject unregistered tools before touching auth context
    if (baseRequired === undefined) {
      logToolInvocation(toolName, params, "unknown", { success: false, durationMs: 0 });
      return {
        content: [{
          type: "text" as const,
          text: `Error: Insufficient scope. Missing: tool_not_registered:${toolName}.`,
        }],
        isError: true,
      };
    }

    const requiredScopes = getRequiredScopesForCall(toolName, params) ?? baseRequired;
    const isPublic = requiredScopes.length === 0;

    // Content and CSV download tools already enforce strict bounded stream caps (2-5 MB);
    // give them a matching character ceiling so valid base64/CSV payloads are never sliced mid-encoding.
    const action = typeof params.action === "string" ? params.action : "";
    const isBoundedPayloadTool =
      toolName === "elnora_files_download" ||
      toolName === "elnora_files_content" ||
      toolName === "elnora_files_versionContent" ||
      toolName === "elnora_tasks_attachmentContent" ||
      (toolName === "elnora_orgs_export" && action === "download") ||
      (toolName === "elnora_credits_usage" && action.endsWith("Csv"));

    // Token-efficient by default: compact=true unless caller explicitly sets compact=false
    const outputOptions = {
      compact: params.compact !== false,
      fields: typeof params.fields === "string" ? params.fields : undefined,
      ...(isBoundedPayloadTool ? { maxChars: 8 * 1024 * 1024 } : {}),
    };

    const ctx = getContext();
    const start = Date.now();

    // Scope enforcement (supports per-action and conditional parameter scopes)
    const missing = isPublic ? [] : checkToolScopes(toolName, ctx.scopes, params);
    if (missing.length > 0) {
      logToolInvocation(toolName, params, ctx.clientId, { success: false, durationMs: Date.now() - start });
      return insufficientScope(missing);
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

function insufficientScope(missing: readonly string[]) {
  return {
    content: [{
      type: "text" as const,
      text:
        `Error: Insufficient scope. This connection does not have ${missing.join(", ")}. ` +
        "API key: create a key with that scope in the Elnora web app. " +
        "Hosted (web) connectors are read-only: use an API key or a local client. " +
        "Otherwise sign in again and allow it.",
    }],
    isError: true,
  };
}

/** Log and answer a call of a tool that the scopes of the connection hide from its tool list. */
export function refuseHiddenTool(toolName: string, params: Record<string, unknown>, ctx: RequestContext) {
  // Nothing has checked these arguments against the tool's schema, so they stay out of the log.
  logToolInvocation(toolName, {}, ctx.clientId, { success: false, durationMs: 0 });
  const knownCall = getRequiredScopesForCall(toolName, params) !== undefined;
  const missing = checkToolScopes(toolName, ctx.scopes, params);
  return insufficientScope(knownCall ? missing : (TOOL_SCOPES[toolName] ?? missing));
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
