import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

/**
 * Secrets metadata inspection tool (read-only, zero secret values ever returned).
 * Creating, rotating, deleting, checking, pausing, or resuming secrets is strictly InteractiveUserOnly.
 */
export function registerSecretTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(
    server,
    "elnora_secrets",
    getContext,
    async ({ action }: { action: "listOrg" | "listMine" }) => {
      try {
        const path = action === "listOrg" ? "/org-secrets" : "/org-secrets/mine";
        const result = await getClient().get(path);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
