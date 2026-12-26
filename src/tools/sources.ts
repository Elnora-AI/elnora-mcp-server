import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface SourceParams {
  action: "list" | "items" | "create" | "update" | "sync" | "stop" | "recover" | "delete";
  sourceId?: string;
  connectionId?: string;
  link?: string;
  ownDrive?: boolean;
  scope?: "user" | "org";
  enabled?: boolean;
  status?: string;
  limit?: number;
  offset?: number;
}

/**
 * Consolidated Knowledge Sources tool (SharePoint / OneDrive / Google Drive KB sync) —
 * covers all 8 KnowledgeSourcesController endpoints in 1 compact tool.
 */
export function registerSourceTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_sources", getContext, async (p: SourceParams) => {
    try {
      const client = getClient();
      const needId = (): string => {
        if (!p.sourceId) throw new Error(`sourceId is required for action '${p.action}'.`);
        return p.sourceId;
      };
      let result: unknown;
      switch (p.action) {
        case "list":
          result = await client.get("/knowledge-sources");
          break;
        case "items":
          result = await client.get(`/knowledge-sources/${needId()}/items`, { status: p.status, limit: p.limit, offset: p.offset });
          break;
        case "create":
          if (!p.connectionId) {
            return { content: [{ type: "text" as const, text: "Error: connectionId is required for action 'create'." }], isError: true };
          }
          result = await client.post("/knowledge-sources", {
            connectionId: p.connectionId,
            ...(p.link ? { link: p.link } : {}),
            ...(p.ownDrive !== undefined ? { ownDrive: p.ownDrive } : {}),
            ...(p.scope ? { scope: p.scope } : {}),
          });
          break;
        case "update":
          result = await client.patch(`/knowledge-sources/${needId()}`, { enabled: p.enabled });
          break;
        case "sync":
          result = await client.post(`/knowledge-sources/${needId()}/sync`, {});
          break;
        case "stop":
          result = await client.post(`/knowledge-sources/${needId()}/stop`, {});
          break;
        case "recover":
          result = await client.post(`/knowledge-sources/${needId()}/recover`, {});
          break;
        case "delete":
          await client.del(`/knowledge-sources/${needId()}`);
          result = { deleted: true, sourceId: p.sourceId };
          break;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });
}
