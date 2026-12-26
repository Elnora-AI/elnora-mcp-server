import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * API Key inspection tools (read-only).
 * Key creation, revocation, and policy changes require an interactive user session
 * so compromised machine credentials can never mint or alter keys.
 */
export function registerApiKeyTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_api-keys_list",
    {
      title: "elnora_api-keys_list",
      description: "List API key metadata and granted scopes for your account (never returns key secrets).",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_api-keys_list", getContext, async () => {
      try {
        const result = await getClient().get("/api-keys");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_api-keys_getPolicy",
    {
      title: "elnora_api-keys_getPolicy",
      description: "Get the organization's API key creation policy.",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_api-keys_getPolicy", getContext, async () => {
      try {
        const result = await getClient().get("/api-keys/policy");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
