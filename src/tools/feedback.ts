import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

export function registerFeedbackTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(
    server,
    "elnora_feedback_submit",
    getContext,
    async ({ title, description }: { title: string; description: string }) => {
      try {
        const result = await getClient().post("/feedback", { title, description });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
