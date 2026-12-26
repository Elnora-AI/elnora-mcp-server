import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { isHazardFilename, guessMimeType, extractExtension } from "../lib/formats.generated.js";
import { registerFromCatalog } from "./registry-mount.js";

/**
 * Knowledge Base folder tools — full platform parity (tree walk, CRUD, copy, archive/restore,
 * ACL inheritance/cascade/drift, folder upload/batch, and system-folder ensure helpers).
 */
export function registerFolderTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_folders_roots", getContext, async () => {
    try {
      const result = await getClient().get("/folders/roots");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_folders_children", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      const result = await getClient().get(`/folders/${folderId}/children`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_tree",
    getContext,
    async ({ rootFolderId, maxDepth }: { rootFolderId?: string; maxDepth?: number }) => {
      try {
        const client = getClient();
        const depthLimit = maxDepth ?? 3;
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
          if (depth >= depthLimit || visited >= MAX_NODES) return [];
          const children = (await client.get<FolderNode[]>(`/folders/${folderId}/children`)) || [];
          const remaining = Math.max(0, MAX_NODES - visited);
          const slice = children.slice(0, remaining);
          visited += slice.length;
          return mapConcurrent(slice, async (child) => {
            const sub = depth + 1 < depthLimit && visited < MAX_NODES ? await walk(child.id, depth + 1) : [];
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
    },
  );

  registerFromCatalog(server, "elnora_folders_get", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      const result = await getClient().get(`/folders/${folderId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_files",
    getContext,
    async ({ folderId, page, pageSize }: { folderId: string; page?: number; pageSize?: number }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/files`, { page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_folders_fileCount", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      const result = await getClient().get(`/folders/${folderId}/file-count`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_folders_archived", getContext, async ({ limit }: { limit?: number }) => {
    try {
      const result = await getClient().get("/folders/archived", { limit });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_create",
    getContext,
    async ({ name, parentId }: { name: string; parentId?: string }) => {
      try {
        const body: Record<string, unknown> = { name };
        if (parentId) body.parentFolderId = parentId;
        const result = await getClient().post("/folders", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_rename",
    getContext,
    async ({ folderId, name, legacy }: { folderId: string; name: string; legacy?: boolean }) => {
      try {
        const result = legacy
          ? await getClient().put(`/folders/${folderId}`, { name })
          : await getClient().patch(`/folders/${folderId}`, { name });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_move",
    getContext,
    async ({ folderId, parentId, legacy }: { folderId: string; parentId?: string; legacy?: boolean }) => {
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_copy",
    getContext,
    async ({ folderId, destinationFolderId }: { folderId: string; destinationFolderId: string }) => {
      try {
        const result = await getClient().post(`/folders/${folderId}/copy`, { destinationFolderId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_folders_archive", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      await getClient().post(`/folders/${folderId}/archive`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, folderId }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_folders_restore", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      const result = await getClient().post(`/folders/${folderId}/restore`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { restored: true, folderId }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_delete",
    getContext,
    async ({ folderId, legacy }: { folderId: string; legacy?: boolean }) => {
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_share",
    getContext,
    async ({ folderId, userId, orgWide, role }: {
      folderId: string;
      userId?: number;
      orgWide?: boolean;
      role?: "viewer" | "editor" | "admin";
    }) => {
      const isOrgWide = Boolean(orgWide);
      const effectiveRole = role ?? "editor";
      if (isOrgWide === (userId !== undefined)) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "Specify exactly one recipient: either userId or orgWide." }) }], isError: true };
      }
      try {
        const body = isOrgWide ? { isOrgWide: true, role: effectiveRole } : { userId, role: effectiveRole };
        const result = await getClient().post(`/folders/${folderId}/share`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_unshare",
    getContext,
    async ({ folderId, aceId }: { folderId: string; aceId: string }) => {
      try {
        await getClient().del(`/folders/${folderId}/share/${aceId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ revoked: true, folderId, aceId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_folders_shares", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      const result = await getClient().get(`/folders/${folderId}/shares`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_folders_access", getContext, async ({ folderId }: { folderId: string }) => {
    try {
      const result = await getClient().get(`/folders/${folderId}/access`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_breakInheritance",
    getContext,
    async ({ folderId }: { folderId: string }) => {
      try {
        const result = await getClient().post(`/folders/${folderId}/break-inheritance`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { inheritanceBroken: true, folderId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_containedOverrides",
    getContext,
    async ({ folderId, narrowTo }: { folderId: string; narrowTo?: "private" | "people" }) => {
      try {
        const result = await getClient().get(`/folders/${folderId}/contained-overrides`, narrowTo ? { narrowTo } : undefined);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_narrowCascade",
    getContext,
    async ({ folderId, fileIds, narrowTo }: { folderId: string; fileIds: string[]; narrowTo?: "private" | "people" }) => {
      try {
        const body: Record<string, unknown> = { fileIds };
        if (narrowTo) body.narrowTo = narrowTo;
        const result = await getClient().post(`/folders/${folderId}/narrow-cascade`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_folders_sharingDrift", getContext, async () => {
    try {
      const result = await getClient().get("/folders/sharing-drift");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_upload",
    getContext,
    async ({ folderId, fileName, fileSizeBytes, contentType, taskId }: {
      folderId: string;
      fileName: string;
      fileSizeBytes: number;
      contentType?: string;
      taskId?: string;
    }) => {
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_uploadBatch",
    getContext,
    async ({ folderId, items }: {
      folderId: string;
      items: { fileName: string; fileSizeBytes: number; contentType?: string; taskId?: string }[];
    }) => {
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
    },
  );

  registerFromCatalog(server, "elnora_folders_ensureDrafts", getContext, async () => {
    try {
      const result = await getClient().post("/folders/drafts-user", {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_folders_ensureKb",
    getContext,
    async ({ displayName }: { displayName?: string }) => {
      try {
        const result = await getClient().post("/folders/ensure-user-kb-folder", displayName ? { displayName } : {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_folders_ensureTaskUploads",
    getContext,
    async ({ taskId }: { taskId: string }) => {
      try {
        const result = await getClient().post(`/folders/uploads-task/${taskId}`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
