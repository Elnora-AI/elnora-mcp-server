import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * Consolidated Routines tool — covers all 10 machine-callable routine endpoints in 1 compact tool.
 * Human-in-the-loop approval (`POST /routines/{id}/approve`) and webhook secret (`GET /routines/{id}/webhook`)
 * remain strictly InteractiveUserOnly on the platform backend.
 */
export function registerRoutineTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_routines",
    {
      title: "elnora_routines",
      description:
        "Manage scheduled and command routines. Actions: list, get, versions, orgList (routines:read); create, update, delete, runNow, orgSetEnabled, takeOver (routines:write).",
      inputSchema: {
        action: z.enum([
          "list",
          "get",
          "create",
          "update",
          "delete",
          "runNow",
          "versions",
          "orgList",
          "orgSetEnabled",
          "takeOver",
        ]).describe("Operation to perform"),
        routineId: z.string().uuid().optional().describe("Routine UUID (for get, update, delete, runNow, versions, takeOver)"),
        name: z.string().min(1).max(120).optional().describe("Routine name (create/update)"),
        instructions: z.string().min(1).max(4000).optional().describe("Routine instructions / prompt (create/update)"),
        triggerKind: z.enum(["time", "command"]).optional().describe("Trigger kind: time (default) or command (create)"),
        cronExpression: z.string().max(100).optional().describe("5-field cron expression for time routines (create/update)"),
        timezone: z.string().max(64).optional().describe("IANA timezone identifier (create/update)"),
        status: z.string().max(40).optional().describe("Status (update, e.g. active/paused)"),
        commandName: z.string().max(64).optional().describe("Slash command name for command routines"),
        commandHint: z.string().max(100).optional().describe("Short command hint"),
        enabled: z.boolean().optional().describe("Enable/disable org routines (orgSetEnabled)"),
        version: z.number().int().min(1).optional().describe("Specific version number (versions)"),
        page: z.number().int().min(1).default(1).describe("Page number (list/orgList)"),
        pageSize: z.number().int().min(1).max(100).default(25).describe("Page size (list/orgList)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_routines", getContext, async (p) => {
      try {
        const client = getClient();
        const needId = (): string => {
          if (!p.routineId) throw new Error(`routineId is required for action '${p.action}'.`);
          return p.routineId;
        };
        let result: unknown;
        switch (p.action) {
          case "list":
            result = await client.get("/routines", { page: p.page, pageSize: p.pageSize });
            break;
          case "orgList":
            result = await client.get("/routines/organization", { page: p.page, pageSize: p.pageSize });
            break;
          case "get":
            result = await client.get(`/routines/${needId()}`);
            break;
          case "versions":
            result = await client.get(`/routines/${needId()}/versions`, p.version !== undefined ? { version: p.version } : undefined);
            break;
          case "create": {
            if (!p.name || !p.instructions) {
              return { content: [{ type: "text" as const, text: "Error: name and instructions are required for action 'create'." }], isError: true };
            }
            const body: Record<string, unknown> = { name: p.name, instructions: p.instructions };
            if (p.triggerKind) body.triggerKind = p.triggerKind;
            if (p.cronExpression !== undefined) body.cronExpression = p.cronExpression;
            if (p.timezone) body.timezone = p.timezone;
            if (p.commandName) body.commandName = p.commandName;
            if (p.commandHint) body.commandHint = p.commandHint;
            result = await client.post("/routines", body);
            break;
          }
          case "update": {
            const body: Record<string, unknown> = {};
            if (p.name !== undefined) body.name = p.name;
            if (p.instructions !== undefined) body.instructions = p.instructions;
            if (p.cronExpression !== undefined) body.cronExpression = p.cronExpression;
            if (p.timezone !== undefined) body.timezone = p.timezone;
            if (p.status !== undefined) body.status = p.status;
            if (p.commandName !== undefined) body.commandName = p.commandName;
            if (p.commandHint !== undefined) body.commandHint = p.commandHint;
            result = await client.patch(`/routines/${needId()}`, body);
            break;
          }
          case "delete":
            await client.del(`/routines/${needId()}`);
            result = { deleted: true, routineId: p.routineId };
            break;
          case "runNow":
            result = await client.post(`/routines/${needId()}/run-now`, {});
            break;
          case "orgSetEnabled":
            if (p.enabled === undefined) {
              return { content: [{ type: "text" as const, text: "Error: enabled (boolean) is required for action 'orgSetEnabled'." }], isError: true };
            }
            result = await client.put("/routines/organization", { enabled: p.enabled });
            break;
          case "takeOver":
            result = await client.post(`/routines/${needId()}/take-over`, {});
            break;
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
