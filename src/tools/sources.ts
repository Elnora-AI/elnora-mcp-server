import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * Consolidated Knowledge Sources tool (SharePoint / OneDrive / Google Drive KB sync) —
 * covers all 8 KnowledgeSourcesController endpoints in 1 compact tool.
 */
export function registerSourceTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_sources",
    {
      title: "elnora_sources",
      description:
        "Manage external Knowledge Sources (SharePoint, OneDrive, Google Drive sync). Actions: list, items (sources:read); create, update, sync, stop, recover, delete (sources:write).",
      inputSchema: {
        action: z.enum(["list", "items", "create", "update", "sync", "stop", "recover", "delete"]).describe("Operation to perform"),
        sourceId: z.string().uuid().optional().describe("Knowledge source UUID (for items, update, sync, stop, recover, delete)"),
        connectionId: z.string().max(128).optional().describe("Connected storage connection ID (create)"),
        link: z.string().max(2000).optional().describe("Folder/library share URL (create)"),
        ownDrive: z.boolean().optional().describe("Connect caller's own drive instead of a pasted link (create)"),
        scope: z.enum(["user", "org"]).optional().describe("Source visibility scope: user or org (create)"),
        enabled: z.boolean().optional().describe("Enable or pause sync (update)"),
        status: z.string().max(40).optional().describe("Item status filter (items)"),
        limit: z.number().int().min(1).max(200).default(100).describe("Max items (items)"),
        offset: z.number().int().min(0).default(0).describe("Offset (items)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_sources", getContext, async (p) => {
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
    }),
  );
}
