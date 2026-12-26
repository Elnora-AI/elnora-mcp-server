import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface RoutineParams {
  action:
    | "list"
    | "get"
    | "create"
    | "update"
    | "delete"
    | "runNow"
    | "versions"
    | "orgList"
    | "orgSetEnabled"
    | "takeOver";
  routineId?: string;
  name?: string;
  instructions?: string;
  triggerKind?: "time" | "command";
  cronExpression?: string;
  timezone?: string;
  status?: string;
  commandName?: string;
  commandHint?: string;
  enabled?: boolean;
  version?: number;
  page?: number;
  pageSize?: number;
}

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
  registerFromCatalog(server, "elnora_routines", getContext, async (p: RoutineParams) => {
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
  });
}
