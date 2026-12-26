import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";
import { isHazardFilename, guessMimeType, extractExtension } from "../lib/formats.generated.js";

/**
 * Knowledge Base folder tools — full platform parity (tree walk, CRUD, copy, archive/restore,
 * ACL inheritance/cascade/drift, folder upload/batch, and system-folder ensure helpers).
 */
export function registerFolderTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_folders_roots",
    {
      title: "elnora_folders_roots",
      description: "List the top-level Knowledge Base folders you can access.",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_roots", getContext, async () => {
      try {
        const result = await getClient().get("/folders/roots");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_children",
    {
      title: "elnora_folders_children",
      description: "List child folders of a Knowledge Base folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_children", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/children`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_tree",
    {
      title: "elnora_folders_tree",
      description: "Walk the Knowledge Base folder hierarchy up to maxDepth (bounded for token efficiency).",
      inputSchema: {
        rootFolderId: z.string().uuid().optional().describe("Start from this folder UUID (omit for all roots)"),
        maxDepth: z.number().int().min(1).max(6).default(3).describe("Maximum recursion depth (1-6, default 3)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_tree", getContext, async ({ rootFolderId, maxDepth }) => {
      try {
        const client = getClient();
        const MAX_NODES = 200;
        const CONCURRENCY = 6;
        let visited = 0;

        type FolderNode = { id: string; name?: string; kind?: string; children?: FolderNode[] };

        const mapConcurrent = async <T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> => {
          const results = new Array<R>(items.length);
          let next = 0;
          const worker = async () => {
            while (true) {
              const i = next++;
              if (i >= items.length) return;
              results[i] = await fn(items[i]);
            }
          };
          await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
          return results;
        };

        const walk = async (folderId: string, depth: number): Promise<FolderNode[]> => {
          if (depth >= maxDepth || visited >= MAX_NODES) return [];
          const children = (await client.get<FolderNode[]>(`/folders/${folderId}/children`)) || [];
          const remaining = Math.max(0, MAX_NODES - visited);
          const slice = children.slice(0, remaining);
          visited += slice.length;
          return mapConcurrent(slice, async (child) => {
            const sub = depth + 1 < maxDepth && visited < MAX_NODES ? await walk(child.id, depth + 1) : [];
            return { id: child.id, name: child.name, kind: child.kind, ...(sub.length > 0 ? { children: sub } : {}) };
          });
        };

        if (rootFolderId) {
          const root = await client.get<FolderNode>(`/folders/${rootFolderId}`);
          const children = await walk(rootFolderId, 0);
          return { content: [{ type: "text" as const, text: JSON.stringify({ ...root, children, truncated: visited >= MAX_NODES }) }] };
        }

        const roots = (await client.get<FolderNode[]>("/folders/roots")) || [];
        const rootSlice = roots.slice(0, MAX_NODES);
        visited += rootSlice.length;
        const tree = await mapConcurrent(rootSlice, async (r) => {
          const children = visited < MAX_NODES ? await walk(r.id, 0) : [];
          return { id: r.id, name: r.name, kind: r.kind, ...(children.length > 0 ? { children } : {}) };
        });
        return { content: [{ type: "text" as const, text: JSON.stringify({ roots: tree, truncated: visited >= MAX_NODES }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_get",
    {
      title: "elnora_folders_get",
      description: "Get a Knowledge Base folder's details and breadcrumb path.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_get", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_files",
    {
      title: "elnora_folders_files",
      description: "List files placed directly in a Knowledge Base folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        page: z.number().int().min(1).default(1).describe("Page number"),
        pageSize: z.number().int().min(1).max(100).default(50).describe("Results per page"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_files", getContext, async ({ folderId, page, pageSize }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/files`, { page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_fileCount",
    {
      title: "elnora_folders_fileCount",
      description: "Count files inside a folder subtree.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_fileCount", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/file-count`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_archived",
    {
      title: "elnora_folders_archived",
      description: "List archived Knowledge Base folders.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50).describe("Max archived folders"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_archived", getContext, async ({ limit }) => {
      try {
        const result = await getClient().get("/folders/archived", { limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_create",
    {
      title: "elnora_folders_create",
      description: "Create a Knowledge Base folder.",
      inputSchema: {
        name: z.string().min(1).max(255).describe("Folder name"),
        parentId: z.string().uuid().optional().describe("Parent folder UUID for nesting"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_folders_create", getContext, async ({ name, parentId }) => {
      try {
        const body: Record<string, unknown> = { name };
        if (parentId) body.parentFolderId = parentId;
        const result = await getClient().post("/folders", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_rename",
    {
      title: "elnora_folders_rename",
      description: "Rename a folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        name: z.string().min(1).max(255).describe("New name"),
        legacy: z.boolean().default(false).describe("Rename a legacy folder (PUT) instead of KB folder (PATCH)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_rename", getContext, async ({ folderId, name, legacy }) => {
      try {
        const result = legacy
          ? await getClient().put(`/folders/${folderId}`, { name })
          : await getClient().patch(`/folders/${folderId}`, { name });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_move",
    {
      title: "elnora_folders_move",
      description: "Move a folder to a new parent (or to root).",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        parentId: z.string().uuid().optional().describe("New parent folder UUID (omit for root)"),
        legacy: z.boolean().default(false).describe("Move a legacy folder instead of KB folder"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_move", getContext, async ({ folderId, parentId, legacy }) => {
      try {
        let result;
        if (legacy) {
          result = await getClient().put(`/folders/${folderId}/move`, { newParentFolderId: parentId ?? null });
        } else if (parentId) {
          result = await getClient().patch(`/folders/${folderId}/move`, { parentFolderId: parentId });
        } else {
          result = await getClient().patch(`/folders/${folderId}`, { moveToRoot: true });
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_copy",
    {
      title: "elnora_folders_copy",
      description: "Copy a folder and its contents into a destination folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Source folder UUID"),
        destinationFolderId: z.string().uuid().describe("Destination folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_folders_copy", getContext, async ({ folderId, destinationFolderId }) => {
      try {
        const result = await getClient().post(`/folders/${folderId}/copy`, { destinationFolderId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_archive",
    {
      title: "elnora_folders_archive",
      description: "Archive a Knowledge Base folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_archive", getContext, async ({ folderId }) => {
      try {
        await getClient().post(`/folders/${folderId}/archive`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, folderId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_restore",
    {
      title: "elnora_folders_restore",
      description: "Restore an archived Knowledge Base folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_restore", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().post(`/folders/${folderId}/restore`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { restored: true, folderId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_delete",
    {
      title: "elnora_folders_delete",
      description: "Remove a folder (archives KB folders; hard-deletes only when legacy=true).",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        legacy: z.boolean().default(false).describe("Hard-delete a legacy folder instead of archiving a KB folder"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_delete", getContext, async ({ folderId, legacy }) => {
      try {
        if (legacy) {
          await getClient().del(`/folders/${folderId}`);
          return { content: [{ type: "text" as const, text: JSON.stringify({ deleted: true, folderId }) }] };
        }
        await getClient().post(`/folders/${folderId}/archive`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, folderId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_share",
    {
      title: "elnora_folders_share",
      description: "Share a folder with a user or the whole organization (default role: editor).",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        userId: z.number().int().positive().optional().describe("User ID (omit when using orgWide)"),
        orgWide: z.boolean().default(false).describe("Share with everyone in the organization"),
        role: z.enum(["viewer", "editor", "admin"]).default("editor").describe("Access role"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_folders_share", getContext, async ({ folderId, userId, orgWide, role }) => {
      if (orgWide === (userId !== undefined)) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "Specify exactly one recipient: either userId or orgWide." }) }], isError: true };
      }
      try {
        const body = orgWide ? { isOrgWide: true, role } : { userId, role };
        const result = await getClient().post(`/folders/${folderId}/share`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_unshare",
    {
      title: "elnora_folders_unshare",
      description: "Revoke a folder share by its ACE ID.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        aceId: z.string().uuid().describe("Share ACE UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_unshare", getContext, async ({ folderId, aceId }) => {
      try {
        await getClient().del(`/folders/${folderId}/share/${aceId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ revoked: true, folderId, aceId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_shares",
    {
      title: "elnora_folders_shares",
      description: "List shares directly granted on a folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_shares", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/shares`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_access",
    {
      title: "elnora_folders_access",
      description: "Inspect effective ACL / permissions on a folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_access", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/access`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_breakInheritance",
    {
      title: "elnora_folders_breakInheritance",
      description: "Break ACL inheritance on a folder so it is governed only by explicit grants.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_breakInheritance", getContext, async ({ folderId }) => {
      try {
        const result = await getClient().post(`/folders/${folderId}/break-inheritance`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { inheritanceBroken: true, folderId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_containedOverrides",
    {
      title: "elnora_folders_containedOverrides",
      description: "Inspect files inside a folder that have direct share overrides wider than the folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        narrowTo: z.enum(["private", "people"]).optional().describe("Optional planned narrowing mode"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_containedOverrides", getContext, async ({ folderId, narrowTo }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/contained-overrides`, narrowTo ? { narrowTo } : undefined);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_narrowCascade",
    {
      title: "elnora_folders_narrowCascade",
      description: "Cascade a folder sharing narrowing to listed contained files.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        fileIds: z.array(z.string().uuid()).min(1).max(200).describe("Contained file UUIDs to narrow"),
        narrowTo: z.enum(["private", "people"]).optional().describe("Target narrowing mode"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_narrowCascade", getContext, async ({ folderId, fileIds, narrowTo }) => {
      try {
        const body: Record<string, unknown> = { fileIds };
        if (narrowTo) body.narrowTo = narrowTo;
        const result = await getClient().post(`/folders/${folderId}/narrow-cascade`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_sharingDrift",
    {
      title: "elnora_folders_sharingDrift",
      description: "Check Knowledge Base sharing drift across your organization.",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_sharingDrift", getContext, async () => {
      try {
        const result = await getClient().get("/folders/sharing-drift");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_upload",
    {
      title: "elnora_folders_upload",
      description: "Initiate a presigned upload directly into a specific KB folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        fileName: z.string().min(1).max(255).describe("Filename"),
        fileSizeBytes: z.number().int().min(1).max(104_857_600).describe("File size in bytes"),
        contentType: z.string().max(100).optional().describe("MIME type (auto-detected if omitted)"),
        taskId: z.string().uuid().optional().describe("Optional task UUID to link"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_folders_upload", getContext, async ({ folderId, fileName, fileSizeBytes, contentType, taskId }) => {
      if (isHazardFilename(fileName)) {
        return { content: [{ type: "text" as const, text: `Error: Blocked hazard extension '${extractExtension(fileName)}'.` }], isError: true };
      }
      try {
        const body: Record<string, unknown> = {
          fileName,
          fileSizeBytes,
          contentType: contentType ?? guessMimeType(fileName),
        };
        if (taskId) body.taskId = taskId;
        const result = await getClient().post(`/folders/${folderId}/files/upload`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_uploadBatch",
    {
      title: "elnora_folders_uploadBatch",
      description: "Batch-initiate presigned uploads (up to 50 files) directly into a KB folder.",
      inputSchema: {
        folderId: z.string().uuid().describe("Folder UUID"),
        items: z.array(z.object({
          fileName: z.string().min(1).max(255),
          fileSizeBytes: z.number().int().min(1).max(104_857_600),
          contentType: z.string().max(100).optional(),
          taskId: z.string().uuid().optional(),
        })).min(1).max(50).describe("Files to initiate uploads for"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_folders_uploadBatch", getContext, async ({ folderId, items }) => {
      for (const item of items) {
        if (isHazardFilename(item.fileName)) {
          return { content: [{ type: "text" as const, text: `Error: File '${item.fileName}' has blocked hazard extension.` }], isError: true };
        }
      }
      try {
        const prepared = items.map((i) => ({
          fileName: i.fileName,
          fileSizeBytes: i.fileSizeBytes,
          contentType: i.contentType ?? guessMimeType(i.fileName),
          ...(i.taskId ? { taskId: i.taskId } : {}),
        }));
        const result = await getClient().post(`/folders/${folderId}/files/upload/batch`, { items: prepared });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_ensureDrafts",
    {
      title: "elnora_folders_ensureDrafts",
      description: "Ensure the caller's personal drafts folder exists and return its ID.",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_ensureDrafts", getContext, async () => {
      try {
        const result = await getClient().post("/folders/drafts-user", {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_ensureKb",
    {
      title: "elnora_folders_ensureKb",
      description: "Ensure the caller's personal Knowledge Base landing folder exists and return its ID.",
      inputSchema: {
        displayName: z.string().max(120).optional().describe("Optional display name for the personal KB folder"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_ensureKb", getContext, async ({ displayName }) => {
      try {
        const result = await getClient().post("/folders/ensure-user-kb-folder", displayName ? { displayName } : {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_folders_ensureTaskUploads",
    {
      title: "elnora_folders_ensureTaskUploads",
      description: "Ensure the uploads folder for a specific task exists and return its ID.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_folders_ensureTaskUploads", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().post(`/folders/uploads-task/${taskId}`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
