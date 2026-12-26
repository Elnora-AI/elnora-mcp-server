import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError, handleSendError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";
import { logToolInvocation } from "../middleware/tool-logging.js";

/**
 * Aggregate tool — creates a task and sends the description in one call.
 * Mirrors the `protocols.generate` CLI command so both surfaces stay aligned.
 */
export function registerProtocolTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_protocols_generate",
    {
      title: "elnora_protocols_generate",
      description:
        "Generate a bioprotocol — creates a task and sends the description in one call. Starts a paid agent run (uses credits). Returns the task and the queued user message, NOT the AI response; the agent processes asynchronously. Poll elnora_tasks_get with the returned task id every 5-10s until isRunning is false, then read the last assistant message with elnora_tasks_messages. Its metadata.status says how the run ended: 'completed' = the run ended and the protocol is ready, unless metadata also has partial, stop_reason or run_pause (then the run was cut short or paused), 'awaiting_input' = Elnora asks a question (answer with elnora_tasks_send), 'awaiting_approval' = a person must approve in the web app, 'error' = the run failed. A run can take 30 minutes or more.",
      inputSchema: {
        description: z.string().min(10).max(5000).describe("Protocol description"),
        title: z.string().max(100).optional().describe("Task title (defaults to first 100 chars of description)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_protocols_generate", getContext, async ({ description, title }) => {
      try {
        const client = getClient();
        const ctx = getContext();
        const task = await client.post<{ id: string }>("/tasks", { title: title || description.slice(0, 100) });
        if (!task?.id) {
          return { content: [{ type: "text" as const, text: "Error: Task creation returned no ID." }], isError: true };
        }
        const msgStart = Date.now();
        let response: unknown;
        try {
          response = await client.sendMessage(task.id, description);
        } catch (msgError) {
          logToolInvocation("elnora_protocols_generate:send_message", { taskId: task.id }, ctx.clientId, {
            success: false,
            durationMs: Date.now() - msgStart,
          });
          return {
            content: [{ type: "text" as const, text: JSON.stringify({
              error: `Task created but message failed: ${handleSendError(msgError).replace(/^Error:\s*/, "")}`,
              taskId: task.id,
            }) }],
            isError: true,
          };
        }
        logToolInvocation("elnora_protocols_generate:send_message", { taskId: task.id }, ctx.clientId, {
          success: true,
          durationMs: Date.now() - msgStart,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ taskId: task.id, response }) }],
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
