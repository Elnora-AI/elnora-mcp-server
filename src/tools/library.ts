import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

export function registerLibraryTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(
    server,
    "elnora_library_files",
    getContext,
    async ({ orgId, page, pageSize }: { orgId: string; page?: number; pageSize?: number }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/library/files`, { page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_library_folders", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().get(`/organizations/${orgId}/library/folders`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_library_createFolder",
    getContext,
    async ({ orgId, name, parent }: { orgId: string; name: string; parent?: string }) => {
      try {
        const body: Record<string, string> = { name };
        if (parent) body.parentId = parent;
        const result = await getClient().post(`/organizations/${orgId}/library/folders`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_library_renameFolder",
    getContext,
    async ({ orgId, folderId, name }: { orgId: string; folderId: string; name: string }) => {
      try {
        const result = await getClient().put(`/organizations/${orgId}/library/folders/${folderId}`, { name });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_library_deleteFolder",
    getContext,
    async ({ orgId, folderId }: { orgId: string; folderId: string }) => {
      try {
        await getClient().del(`/organizations/${orgId}/library/folders/${folderId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ deleted: true, folderId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
