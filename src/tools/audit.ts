import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

export function registerAuditTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(
    server,
    "elnora_audit_list",
    getContext,
    async ({ orgId, page, pageSize, action, userId }: {
      orgId: string;
      page?: number;
      pageSize?: number;
      action?: string;
      userId?: string;
    }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/audit-log`, {
          page, pageSize, action, userId,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
