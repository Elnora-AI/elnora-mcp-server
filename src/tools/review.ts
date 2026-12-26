import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

export function registerReviewTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(
    server,
    "elnora_review_list",
    getContext,
    async ({ status }: { status?: "pending" | "applied" | "rejected" | "all" }) => {
      try {
        // The backend lists every state when status is empty; "all" maps to that.
        const result = await getClient().get(`/kb-review-items`, { status: status === "all" ? "" : status });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_review_approve", getContext, async ({ itemId }: { itemId: string }) => {
    try {
      const result = await getClient().post(`/kb-review-items/${itemId}/approve`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_review_reject", getContext, async ({ itemId }: { itemId: string }) => {
    try {
      const result = await getClient().post(`/kb-review-items/${itemId}/reject`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });
}
