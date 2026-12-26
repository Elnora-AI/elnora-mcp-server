import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

/**
 * Tasks tools — full platform parity (messages, attachments, provenance, work record,
 * queued-message withdrawal, rendered file uploads, and live AI-server runtime controls).
 */
export function registerTaskTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(
    server,
    "elnora_tasks_list",
    getContext,
    async ({ status, ids, page, pageSize }: {
      status?: "active" | "archived" | "all";
      ids?: string[];
      page?: number;
      pageSize?: number;
    }) => {
      try {
        const params: Record<string, string | number | undefined> = { page, pageSize, status };
        if (ids && ids.length > 0) params.ids = ids.join(",");
        const result = await getClient().get("/tasks", params);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_get",
    getContext,
    async ({ taskId, includeMessages }: { taskId: string; includeMessages?: boolean }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}`, { includeMessages: String(includeMessages ?? false) });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_create",
    getContext,
    async ({ title, message, fileRefs, clientTimeZone }: {
      title?: string;
      message?: string;
      fileRefs?: string[];
      clientTimeZone?: string;
    }) => {
      try {
        const client = getClient();
        const body: Record<string, unknown> = { title: title || "New Task" };
        if (clientTimeZone) body.clientTimeZone = clientTimeZone;
        const task = await client.post<{ id: string }>("/tasks", body);

        const trimmedMessage = message?.trim();
        if (trimmedMessage && task?.id) {
          try {
            const response = await client.sendMessage(task.id, trimmedMessage, fileRefs);
            return { content: [{ type: "text" as const, text: JSON.stringify({ ...task, initialResponse: response }) }] };
          } catch (msgError) {
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({
                  error: `Task created but initial message failed: ${msgError instanceof Error ? msgError.message : String(msgError)}. Retry with elnora_tasks_send.`,
                  taskId: task.id,
                }),
              }],
              isError: true,
            };
          }
        }

        return { content: [{ type: "text" as const, text: JSON.stringify(task) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_send",
    getContext,
    async ({ taskId, message, fileRefs }: { taskId: string; message: string; fileRefs?: string[] }) => {
      try {
        const response = await getClient().sendMessage(taskId, message, fileRefs);
        return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_messages",
    getContext,
    async ({ taskId, limit, cursor }: { taskId: string; limit?: number; cursor?: string }) => {
      try {
        const params: Record<string, string | number | undefined> = { limit };
        if (cursor) params.cursor = cursor;
        const result = await getClient().get(`/tasks/${taskId}/messages`, params);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_update",
    getContext,
    async ({ taskId, title, status }: { taskId: string; title?: string; status?: string }) => {
      try {
        const body: Record<string, string> = {};
        if (title !== undefined) body.title = title;
        if (status !== undefined) body.status = status;
        if (Object.keys(body).length === 0) {
          return { content: [{ type: "text" as const, text: "Error: At least one field (title or status) must be provided." }], isError: true };
        }
        const result = await getClient().put(`/tasks/${taskId}`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_tasks_archive", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      await getClient().del(`/tasks/${taskId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, taskId }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_tasks_unarchive", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      await getClient().post(`/tasks/${taskId}/unarchive`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify({ unarchived: true, taskId }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_tasks_withdrawQueued",
    getContext,
    async ({ taskId, queuedId }: { taskId: string; queuedId: string }) => {
      try {
        await getClient().del(`/tasks/${taskId}/queued-messages/${encodeURIComponent(queuedId)}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ withdrawn: true, taskId, queuedId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_tasks_attachments", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().get(`/tasks/${taskId}/attachments`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_tasks_attachmentContent",
    getContext,
    async ({ taskId, attachmentId }: { taskId: string; attachmentId: string }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/attachments/${attachmentId}/content`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_deleteAttachment",
    getContext,
    async ({ taskId, attachmentId }: { taskId: string; attachmentId: string }) => {
      try {
        await getClient().del(`/tasks/${taskId}/attachments/${attachmentId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ deleted: true, taskId, attachmentId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_modelCalls",
    getContext,
    async ({ taskId, limit, cursor, ids, used }: {
      taskId: string;
      limit?: number;
      cursor?: string;
      ids?: string[];
      used?: boolean;
    }) => {
      try {
        const params: Record<string, string | number | undefined> = { limit, used: used ? "true" : "false" };
        if (cursor) params.cursor = cursor;
        if (ids && ids.length > 0) params.ids = ids.join(",");
        const result = await getClient().get(`/tasks/${taskId}/model-calls`, params);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_tasks_usage", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().get(`/tasks/${taskId}/usage`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_tasks_workRecord", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().get(`/tasks/${taskId}/work-record`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  // --- Runtime controls (proxied through platform backend to AI server) ---

  registerFromCatalog(server, "elnora_tasks_cancel", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().post(`/tasks/${taskId}/cancel`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { cancelled: true, taskId }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_tasks_agents", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().get(`/tasks/${taskId}/agents`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_tasks_stopAgents",
    getContext,
    async ({ taskId, agentId }: { taskId: string; agentId?: string }) => {
      try {
        const client = getClient();
        if (agentId) {
          const result = await client.post(`/tasks/${taskId}/agents/stop`, { address: agentId });
          return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { stopped: true, taskId, address: agentId }) }] };
        }
        const listing = await client.get<Record<string, unknown>>(`/tasks/${taskId}/agents`);
        const agents = Array.isArray(listing?.agents) ? (listing.agents as Record<string, unknown>[]) : [];
        const targets = agents
          .filter((a) => {
            const addr = String(a.address ?? "");
            if (!addr || addr === "main") return false;
            if (typeof a.stoppable === "boolean") return a.stoppable;
            return a.status === undefined || a.status === "busy";
          })
          .map((a) => String(a.address));
        const stopped: unknown[] = [];
        for (const address of targets) {
          try {
            const res = await client.post(`/tasks/${taskId}/agents/stop`, { address });
            stopped.push({ address, result: res });
          } catch (stopErr) {
            const status = (stopErr as { response?: { status?: number } })?.response?.status;
            if (status !== 404) throw stopErr;
          }
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ taskId, stoppedCount: stopped.length, stopped }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_tasks_jobs", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().get(`/tasks/${taskId}/jobs`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_tasks_cancelJobs",
    getContext,
    async ({ taskId, jobId }: { taskId: string; jobId?: string }) => {
      try {
        const body = jobId ? { ids: [jobId] } : {};
        const result = await getClient().post(`/tasks/${taskId}/jobs/cancel`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { cancelled: true, taskId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_tasks_runLimits", getContext, async ({ taskId }: { taskId: string }) => {
    try {
      const result = await getClient().get(`/tasks/${taskId}/run-limits`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_tasks_renderedUpload",
    getContext,
    async ({ taskId, fileName, contentType, sizeBytes, sourceFileId, sourceVersionId, folderId }: {
      taskId: string;
      fileName: string;
      contentType?: string;
      sizeBytes?: number;
      sourceFileId?: string;
      sourceVersionId?: string;
      folderId?: string;
    }) => {
      try {
        const body: Record<string, unknown> = { fileName };
        if (contentType) body.contentType = contentType;
        if (sizeBytes !== undefined) body.sizeBytes = sizeBytes;
        if (sourceFileId) body.sourceFileId = sourceFileId;
        if (sourceVersionId) body.sourceVersionId = sourceVersionId;
        if (folderId) body.folderId = folderId;
        const result = await getClient().post(`/tasks/${taskId}/files/rendered`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_tasks_renderedConfirm",
    getContext,
    async ({ taskId, fileId, versionId, extract }: {
      taskId: string;
      fileId: string;
      versionId: string;
      extract?: boolean;
    }) => {
      try {
        const body: Record<string, unknown> = { versionId };
        if (extract !== undefined) body.extract = extract;
        const result = await getClient().post(`/tasks/${taskId}/files/rendered/${fileId}/confirm`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
