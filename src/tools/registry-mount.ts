import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getMcpToolDescriptor } from "../registry/index.js";
import type { RequestContext } from "../server.js";
import { withGuard } from "./with-guard.js";

export type ToolHandlerResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/**
 * Register a single MCP tool from the canonical capability catalog (`src/registry/`).
 *
 * - Looks up `getMcpToolDescriptor(toolName)` and throws loudly at startup if missing.
 * - Passes the catalog's canonical `title`, `description`, flat `inputSchema.shape`, and
 *   `annotations` directly to `server.registerTool(...)` wrapped with `withGuard(...)`.
 * - For consolidated domain action tools (`descriptor.actionSchemas`), validates `params`
 *   against `descriptor.actionSchemas[params.action]` before invoking the handler so
 *   missing or invalid per-action fields return crisp validation errors.
 */
export function registerFromCatalog<TParams extends object = Record<string, unknown>>(
  server: McpServer,
  toolName: string,
  getContext: () => RequestContext,
  handler: (params: TParams) => Promise<ToolHandlerResult>,
): RegisteredTool {
  const descriptor = getMcpToolDescriptor(toolName);
  if (!descriptor) {
    throw new Error(
      `Tool "${toolName}" is not registered in the canonical capability catalog (src/registry/).`,
    );
  }

  const actionSchemas = descriptor.actionSchemas;
  const wrappedHandler = actionSchemas
    ? async (params: Record<string, unknown>): Promise<ToolHandlerResult> => {
        const action = typeof params.action === "string" ? params.action : "";
        const actionSchema = Object.hasOwn(actionSchemas, action) ? actionSchemas[action] : undefined;
        if (!actionSchema) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: Unknown action '${action}' for ${toolName}. Expected one of: ${Object.keys(actionSchemas).join(", ")}.`,
            }],
            isError: true,
          };
        }
        const parsed = actionSchema.safeParse(params);
        if (!parsed.success) {
          const issues = parsed.error.issues
            .map((issue) => {
              const path = issue.path.length > 0 ? issue.path.join(".") : "input";
              return `${path}: ${issue.message}`;
            })
            .join("; ");
          return {
            content: [{
              type: "text" as const,
              text: `Error: Invalid parameters for ${toolName} action '${action}': ${issues}`,
            }],
            isError: true,
          };
        }
        return handler(parsed.data as TParams);
      }
    : (handler as (params: Record<string, unknown>) => Promise<ToolHandlerResult>);

  return server.registerTool(
    toolName,
    {
      title: descriptor.title,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema.shape,
      annotations: descriptor.annotations,
    },
    withGuard(toolName, getContext, wrappedHandler) as never,
  );
}
