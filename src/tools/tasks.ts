import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * Tasks tools — full platform parity (messages, attachments, provenance, work record,
 * queued-message withdrawal, rendered file uploads, and live AI-server runtime controls).
 */
export function registerTaskTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_tasks_list",
    {
      title: "elnora_tasks_list",
      description: "List tasks in your active organization, optionally filtered by status or explicit task IDs.",
      inputSchema: {
        status: z.enum(["active", "archived", "all"]).optional().describe("Lifecycle filter: active (default), archived, or all"),
        ids: z.array(z.string().uuid()).max(50).optional().describe("Optional list of specific task UUIDs to fetch"),
        page: z.number().int().min(1).default(1).describe("Page number"),
        pageSize: z.number().int().min(1).max(100).default(25).describe("Results per page"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_list", getContext, async ({ status, ids, page, pageSize }) => {
      try {
        const params: Record<string, string | number | undefined> = { page, pageSize, status };
        if (ids && ids.length > 0) params.ids = ids.join(",");
        const result = await getClient().get("/tasks", params);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_get",
    {
      title: "elnora_tasks_get",
      description: "Get details of a specific task (including running status; omits messages unless caller has messages:read and includeMessages is true).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        includeMessages: z.boolean().default(false).describe("Include embedded messages (requires messages:read; default false to save tokens)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_get", getContext, async ({ taskId, includeMessages }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}`, { includeMessages: String(includeMessages) });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_create",
    {
      title: "elnora_tasks_create",
      description:
        "Create a new task. If `message` is supplied (requires both tasks:write and messages:write), it is queued asynchronously; poll elnora_tasks_get (isRunning) and elnora_tasks_messages until the assistant reply completes.",
      inputSchema: {
        title: z.string().max(200).optional().describe("Task title"),
        message: z.string().max(100_000).optional().describe("Optional initial message (requires messages:write)"),
        fileRefs: z.array(z.string().uuid()).max(50).optional().describe("Optional workspace file UUIDs to attach to the initial message"),
        clientTimeZone: z.string().max(64).optional().describe("Optional IANA timezone (e.g. America/Denver)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_tasks_create", getContext, async ({ title, message, fileRefs, clientTimeZone }) => {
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
            const detail = handleApiError(msgError).replace(/^Error:\s*/, "").replace(/\.$/, "");
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({
                  error: `Task created but initial message failed: ${detail}. Retry with elnora_tasks_send.`,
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
    }),
  );

  server.registerTool(
    "elnora_tasks_send",
    {
      title: "elnora_tasks_send",
      description:
        "Send a message to an active task. Agent runs asynchronously; poll elnora_tasks_get and elnora_tasks_messages until completion.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        message: z.string().min(1).max(100_000).describe("Message content (markdown supported)"),
        fileRefs: z.array(z.string().uuid()).max(50).optional().describe("Workspace file UUIDs to attach"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_tasks_send", getContext, async ({ taskId, message, fileRefs }) => {
      try {
        const response = await getClient().sendMessage(taskId, message, fileRefs);
        return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_messages",
    {
      title: "elnora_tasks_messages",
      description: "List messages for a task (cursor-paginated).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max messages"),
        cursor: z.string().optional().describe("Cursor for pagination"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_messages", getContext, async ({ taskId, limit, cursor }) => {
      try {
        const params: Record<string, string | number | undefined> = { limit };
        if (cursor) params.cursor = cursor;
        const result = await getClient().get(`/tasks/${taskId}/messages`, params);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_update",
    {
      title: "elnora_tasks_update",
      description: "Update a task's title or status.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        title: z.string().max(200).optional().describe("New title"),
        status: z.string().optional().describe("New status"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_update", getContext, async ({ taskId, title, status }) => {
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
    }),
  );

  server.registerTool(
    "elnora_tasks_archive",
    {
      title: "elnora_tasks_archive",
      description: "Archive a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_archive", getContext, async ({ taskId }) => {
      try {
        await getClient().del(`/tasks/${taskId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, taskId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_unarchive",
    {
      title: "elnora_tasks_unarchive",
      description: "Unarchive a task so it returns to active tasks.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_unarchive", getContext, async ({ taskId }) => {
      try {
        await getClient().post(`/tasks/${taskId}/unarchive`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify({ unarchived: true, taskId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_withdrawQueued",
    {
      title: "elnora_tasks_withdrawQueued",
      description: "Withdraw a queued follow-up message before the agent processes it.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        queuedId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).describe("Queued message ID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_withdrawQueued", getContext, async ({ taskId, queuedId }) => {
      try {
        await getClient().del(`/tasks/${taskId}/queued-messages/${encodeURIComponent(queuedId)}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ withdrawn: true, taskId, queuedId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_attachments",
    {
      title: "elnora_tasks_attachments",
      description: "List files attached to or referenced by a task (merges legacy attachments and KB file references).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_attachments", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/attachments`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_attachmentContent",
    {
      title: "elnora_tasks_attachmentContent",
      description: "Get a presigned download URL ({ downloadUrl }) for a file attached to a task (requires tasks:read and files:read).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        attachmentId: z.string().uuid().describe("Attachment or referenced file UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_attachmentContent", getContext, async ({ taskId, attachmentId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/attachments/${attachmentId}/content`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_deleteAttachment",
    {
      title: "elnora_tasks_deleteAttachment",
      description: "Remove an attachment from a task (requires tasks:write and files:write).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        attachmentId: z.string().uuid().describe("Attachment UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_deleteAttachment", getContext, async ({ taskId, attachmentId }) => {
      try {
        await getClient().del(`/tasks/${taskId}/attachments/${attachmentId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ deleted: true, taskId, attachmentId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_modelCalls",
    {
      title: "elnora_tasks_modelCalls",
      description: "Inspect served-model call ledger for a task (exact models, providers, tokens, costs — benchmark provenance).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        limit: z.number().int().min(1).max(100).default(100).describe("Max rows (1-100)"),
        cursor: z.string().optional().describe("Pagination cursor"),
        ids: z.array(z.string().uuid()).max(50).optional().describe("Filter by specific call UUIDs"),
        used: z.boolean().default(false).describe("Include compact summary of models used"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_modelCalls", getContext, async ({ taskId, limit, cursor, ids, used }) => {
      try {
        const params: Record<string, string | number | undefined> = { limit, used: used ? "true" : "false" };
        if (cursor) params.cursor = cursor;
        if (ids && ids.length > 0) params.ids = ids.join(",");
        const result = await getClient().get(`/tasks/${taskId}/model-calls`, params);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_usage",
    {
      title: "elnora_tasks_usage",
      description: "Get aggregated token, model, and credit usage for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_usage", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/usage`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_workRecord",
    {
      title: "elnora_tasks_workRecord",
      description: "Get the structured execution work record (tool calls, steps, artifacts, subagents) for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_workRecord", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/work-record`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  // --- Runtime controls (proxied through platform backend to AI server) ---

  server.registerTool(
    "elnora_tasks_cancel",
    {
      title: "elnora_tasks_cancel",
      description: "Cancel the active agent run for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_cancel", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().post(`/tasks/${taskId}/cancel`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { cancelled: true, taskId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_agents",
    {
      title: "elnora_tasks_agents",
      description: "List active or recent subagents running inside a task (requires tasks:read and messages:read).",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_agents", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/agents`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_stopAgents",
    {
      title: "elnora_tasks_stopAgents",
      description: "Stop running subagent(s) inside a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        agentId: z.string().max(128).optional().describe("Specific subagent ID (omit to stop all running subagents)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_stopAgents", getContext, async ({ taskId, agentId }) => {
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
    }),
  );

  server.registerTool(
    "elnora_tasks_jobs",
    {
      title: "elnora_tasks_jobs",
      description: "List background compute/GPU jobs running for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_jobs", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/jobs`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_cancelJobs",
    {
      title: "elnora_tasks_cancelJobs",
      description: "Cancel running background compute/GPU job(s) for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        jobId: z.string().max(128).optional().describe("Specific job ID (omit to cancel all jobs)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_cancelJobs", getContext, async ({ taskId, jobId }) => {
      try {
        const body = jobId ? { ids: [jobId] } : {};
        const result = await getClient().post(`/tasks/${taskId}/jobs/cancel`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { cancelled: true, taskId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_runLimits",
    {
      title: "elnora_tasks_runLimits",
      description: "Inspect live run limits, budget remaining, and active big-job plans for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_runLimits", getContext, async ({ taskId }) => {
      try {
        const result = await getClient().get(`/tasks/${taskId}/run-limits`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_tasks_renderedUpload",
    {
      title: "elnora_tasks_renderedUpload",
      description: "Initiate upload of a rendered deliverable file (PDF/DOCX/PNG/etc.) linked to a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        fileName: z.string().min(1).max(255).describe("Deliverable filename"),
        contentType: z.string().max(100).optional().describe("MIME content type"),
        sizeBytes: z.number().int().min(1).max(104_857_600).optional().describe("File size in bytes"),
        sourceFileId: z.string().uuid().optional().describe("Source markdown file UUID"),
        sourceVersionId: z.string().uuid().optional().describe("Source markdown version UUID"),
        folderId: z.string().uuid().optional().describe("Target workspace folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_tasks_renderedUpload", getContext, async ({ taskId, fileName, contentType, sizeBytes, sourceFileId, sourceVersionId, folderId }) => {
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
    }),
  );

  server.registerTool(
    "elnora_tasks_renderedConfirm",
    {
      title: "elnora_tasks_renderedConfirm",
      description: "Confirm upload of a rendered deliverable file for a task.",
      inputSchema: {
        taskId: z.string().uuid().describe("Task UUID"),
        fileId: z.string().uuid().describe("Rendered file UUID"),
        versionId: z.string().uuid().describe("Version UUID returned by initiate"),
        extract: z.boolean().optional().describe("Optional override for text extraction queueing"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_tasks_renderedConfirm", getContext, async ({ taskId, fileId, versionId, extract }) => {
      try {
        const body: Record<string, unknown> = { versionId };
        if (extract !== undefined) body.extract = extract;
        const result = await getClient().post(`/tasks/${taskId}/files/rendered/${fileId}/confirm`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
