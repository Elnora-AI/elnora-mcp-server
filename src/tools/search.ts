import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface SearchParams {
  query: string;
  page?: number;
  pageSize?: number;
}

export function registerSearchTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_search_tasks", getContext, async ({ query, page, pageSize }: SearchParams) => {
    try {
      const result = await getClient().get("/search/tasks", { q: query, page, pageSize });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_search_files", getContext, async ({ query, page, pageSize }: SearchParams) => {
    try {
      const result = await getClient().get("/search/files", { q: query, page, pageSize });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_search_all", getContext, async ({ query, page, pageSize }: SearchParams) => {
    try {
      const result = await getClient().get("/search", { q: query, page, pageSize });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_search_fileContent",
    getContext,
    async ({ query, page, pageSize }: SearchParams) => {
      try {
        const result = await getClient().get("/search/file-content", { q: query, page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
