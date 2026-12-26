/**
 * Per-tool scope enforcement delegated directly to the canonical capability registry
 * (`src/registry/catalog.ts`) — zero duplicate scope tables.
 *
 * CoSAI MCP-T2: Least privilege — every tool declares exact canonical platform scopes.
 */
export {
  TOOL_SCOPES,
  TOOL_ACTION_SCOPES,
  resolveRequiredScopes,
  resolveRequiredScopes as getRequiredScopesForCall,
  isToolVisibleForScopes,
  checkToolScopes,
  resolveMaxOutputChars,
} from "../registry/index.js";

/**
 * Legacy export kept empty for callers importing SIGN_IN_UNAVAILABLE_TOOLS —
 * OAuth and API keys share dynamic per-request scope filtering via `isToolVisibleForScopes`.
 */
export const SIGN_IN_UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set();
