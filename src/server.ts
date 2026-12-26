import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createRequire } from "node:module";
import type { ElnoraApiClient } from "./services/elnora-api-client.js";
import { registerTaskTools } from "./tools/tasks.js";
import { registerFileTools } from "./tools/files.js";
import { registerProtocolTools } from "./tools/protocols.js";
import { registerOrgTools } from "./tools/orgs.js";
import { registerFolderTools } from "./tools/folders.js";
import { registerReviewTools } from "./tools/review.js";
import { registerLibraryTools } from "./tools/library.js";
import { registerSearchTools } from "./tools/search.js";
import { registerApiKeyTools } from "./tools/api-keys.js";
import { registerAuditTools } from "./tools/audit.js";
import { registerAccountTools } from "./tools/account.js";
import { registerFeedbackTools } from "./tools/feedback.js";
import { registerHealthTools } from "./tools/health.js";
import { registerRoutineTools } from "./tools/routines.js";
import { registerSkillTools } from "./tools/skills.js";
import { registerCreditsUsageTools } from "./tools/credits-usage.js";
import { registerSourceTools } from "./tools/sources.js";
import { registerConnectionTools } from "./tools/connections.js";
import { registerModelTools } from "./tools/models.js";
import { registerDesignTools } from "./tools/design.js";
import { registerSecretTools } from "./tools/secrets.js";
import { registerBulkTools } from "./tools/bulk.js";
import { CallToolRequestSchema, type CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import { isToolVisibleForScopes } from "./tools/scope-guard.js";
import { refuseHiddenTool } from "./tools/with-guard.js";

// Hoist to module scope — runs once at import time, not per-request
const _require = createRequire(import.meta.url);
const { version } = _require("../package.json") as { version: string };

export interface RequestContext {
  client: ElnoraApiClient;
  clientId: string;
  scopes: string[];
}

export interface ServerOptions {
  /** Whether the request came from an OAuth sign-in session (kept for backwards compatibility). */
  signIn?: boolean;
  /** Explicit scopes override for dynamic tools/list filtering (defaults to getContext().scopes). */
  scopes?: string[];
  /** Set false only in unit tests that want every tool visible regardless of scopes. */
  filterByScope?: boolean;
}

export function createElnoraServer(
  getContext: () => RequestContext,
  options: ServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: "elnora-mcp-server",
    version,
  });

  // Dynamic per-request scope filtering for BOTH OAuth and API keys:
  // tools/list only advertises tools the caller's real platform scopes can actually execute,
  // dramatically reducing token overhead while keeping least-privilege enforced at discovery time.
  if (options.filterByScope !== false) {
    let activeScopes = options.scopes;
    if (activeScopes === undefined) {
      try {
        const ctx = getContext();
        if (ctx && Array.isArray(ctx.scopes)) {
          activeScopes = ctx.scopes;
        }
      } catch {
        // Lazy test harness whose getContext() isn't ready until invocation — leave unfiltered.
      }
    }
    if (activeScopes !== undefined) {
      filterToolsByScopes(server, activeScopes, getContext);
    }
  }

  const getClient = () => getContext().client;

  // Core workspace & agent runtime
  registerTaskTools(server, getClient, getContext);
  registerFileTools(server, getClient, getContext);
  registerFolderTools(server, getClient, getContext);
  registerProtocolTools(server, getClient, getContext);
  registerReviewTools(server, getClient, getContext);
  registerLibraryTools(server, getClient, getContext);
  registerSearchTools(server, getClient, getContext);

  // Platform parity domain tools (consolidated action tools for maximum token efficiency)
  registerRoutineTools(server, getClient, getContext);
  registerSkillTools(server, getClient, getContext);
  registerCreditsUsageTools(server, getClient, getContext);
  registerSourceTools(server, getClient, getContext);
  registerConnectionTools(server, getClient, getContext);
  registerModelTools(server, getClient, getContext);
  registerDesignTools(server, getClient, getContext);
  registerSecretTools(server, getClient, getContext);
  registerBulkTools(server, getClient, getContext);

  // Org, account, audit, feedback, utility
  registerOrgTools(server, getClient, getContext);
  registerApiKeyTools(server, getClient, getContext);
  registerAuditTools(server, getClient, getContext);
  registerAccountTools(server, getClient, getContext);
  registerFeedbackTools(server, getClient, getContext);
  registerHealthTools(server, getClient, getContext);

  return server;
}

/**
 * Intercept tool registration and immediately remove any tool whose scopes are not satisfied
 * by the active credential. Keeps every tool definition schema-checked while ensuring tools/list
 * only sends authorized tools. A call of a hidden tool answers which scope is missing.
 */
function filterToolsByScopes(server: McpServer, grantedScopes: readonly string[], getContext: () => RequestContext): void {
  const hidden = new Set<string>();
  // McpServer sets its handlers at the first tool registration, so this comes before it.
  const setRequestHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = ((schema: unknown, handler: (request: CallToolRequest, extra: unknown) => unknown) =>
    setRequestHandler(schema as typeof CallToolRequestSchema, ((request: CallToolRequest, extra: unknown) =>
      schema === CallToolRequestSchema && hidden.has(request.params.name)
        ? refuseHiddenTool(request.params.name, request.params.arguments ?? {}, getContext())
        : handler(request, extra)) as never)) as typeof server.server.setRequestHandler;

  const registerTool = server.registerTool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    const tool = registerTool(name, ...rest);
    if (!isToolVisibleForScopes(name, grantedScopes)) {
      tool.remove();
      hidden.add(name);
    }
    return tool;
  }) as typeof server.registerTool;
}
