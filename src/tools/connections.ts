import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

const connIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);

/**
 * Consolidated Connections, Provider Catalog & Slack Status tool — covers all 11 machine-callable
 * connection, provider and Slack endpoints in 1 compact tool.
 * Org-wide connection mutations, registry policy edits, third-party A2A agents, OAuth browser
 * starts, and Slack unlinking are browser-only.
 */
export function registerConnectionTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_connections",
    {
      title: "elnora_connections",
      description:
        "Inspect provider catalog, MCP connections, and Slack status (connections:read) or manage your personal (scope='user') MCP connections (connections:write).",
      inputSchema: {
        action: z.enum([
          "providers",
          "registry",
          "inventory",
          "list",
          "slack",
          "create",
          "update",
          "setEnabled",
          "setDefault",
          "probe",
          "delete",
        ]).describe("Operation to perform"),
        connectionId: connIdSchema.optional().describe("Connection ID (update, setEnabled, setDefault, probe, delete)"),
        scope: z.enum(["all", "user", "org"]).default("user").describe("Scope: all/user/org for list; machine writes are restricted to 'user'"),
        includeArchived: z.boolean().default(false).describe("Include archived connections (list)"),
        q: z.string().max(120).optional().describe("Optional case-insensitive filter on provider id/name/description (registry)"),
        category: z.string().max(80).optional().describe("Optional category filter (registry)"),
        name: z.string().max(64).optional().describe("Connection display name (create/update)"),
        url: z.string().max(2000).optional().describe("HTTPS MCP endpoint URL (create)"),
        transport: z.enum(["streamable_http", "http", "sse"]).optional().describe("Transport (default streamable_http)"),
        headers: z.record(z.string(), z.string()).optional().describe("Non-secret custom headers (create/update)"),
        allowedTools: z.array(z.string().max(120)).max(200).optional().describe("Optional allowlist of MCP tool names"),
        secretId: z.string().max(64).optional().describe("Saved secret ID (update, sent alone; empty text stops using one). Never a raw secret value"),
        enabled: z.boolean().optional().describe("Enable/disable flag (create/setEnabled)"),
        connect: z.boolean().optional().describe("Probe immediately on create"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_connections", getContext, async (p) => {
      try {
        const client = getClient();
        const needId = (): string => {
          if (!p.connectionId) throw new Error(`connectionId is required for action '${p.action}'.`);
          return encodeURIComponent(p.connectionId);
        };
        let result: unknown;
        switch (p.action) {
          case "providers":
            result = await client.get("/providers");
            break;
          case "registry": {
            const raw = await client.get<Record<string, unknown>>("/connections/registry");
            const providers = Array.isArray(raw?.providers) ? (raw.providers as Record<string, unknown>[]) : null;
            if (!providers) {
              result = raw;
              break;
            }
            const qLower = p.q?.trim().toLowerCase();
            const catLower = p.category?.trim().toLowerCase();
            const filtered = providers.filter((item) => {
              if (catLower && String(item.category ?? "").toLowerCase() !== catLower) return false;
              if (qLower) {
                const hay = `${item.id ?? ""} ${item.display_name ?? item.name ?? ""} ${item.description ?? ""}`.toLowerCase();
                if (!hay.includes(qLower)) return false;
              }
              return true;
            });
            if (p.compact === false) {
              result = { ...raw, providers: filtered, totalCount: providers.length, shownCount: filtered.length };
            } else {
              result = {
                schema_version: raw.schema_version,
                policy: raw.policy,
                totalCount: providers.length,
                shownCount: filtered.length,
                compact: true,
                providers: filtered.map((item) => {
                  const desc = typeof item.description === "string" ? item.description : undefined;
                  return {
                    id: item.id,
                    name: item.display_name ?? item.name,
                    category: item.category,
                    authMode: item.auth_mode ?? item.authMode,
                    effectiveStatus: item.effective_status ?? item.effectiveStatus,
                    ...(desc ? { description: desc.length > 160 ? `${desc.slice(0, 157)}...` : desc } : {}),
                  };
                }),
              };
            }
            break;
          }
          case "inventory":
            result = await client.get("/mcp/connections/inventory");
            break;
          case "list":
            result = await client.get("/mcp/connections", { scope: p.scope, includeArchived: String(p.includeArchived) });
            break;
          case "slack":
            result = await client.get("/integrations/slack");
            break;
          case "create":
            if (p.secretId !== undefined) {
              return { content: [{ type: "text" as const, text: "Error: secretId can only be set with action 'update', after the connection exists." }], isError: true };
            }
            result = await client.post(
              "/mcp/connections",
              {
                name: p.name ?? "",
                url: p.url ?? "",
                transport: p.transport ?? "streamable_http",
                ...(p.headers ? { headers: p.headers } : {}),
                ...(p.allowedTools ? { allowedTools: p.allowedTools } : {}),
                ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
                ...(p.connect !== undefined ? { connect: p.connect } : {}),
              },
              { params: { scope: p.scope === "all" ? "user" : p.scope } },
            );
            break;
          case "update": {
            if (p.url !== undefined) {
              return { content: [{ type: "text" as const, text: "Error: The address of a connection cannot be changed. Create a new connection for the new address." }], isError: true };
            }
            const body: Record<string, unknown> = {};
            if (p.name !== undefined) body.name = p.name;
            if (p.transport !== undefined) body.transport = p.transport;
            if (p.headers !== undefined) body.headers = p.headers;
            if (p.allowedTools !== undefined) body.allowedTools = p.allowedTools;
            if (p.secretId !== undefined) {
              if (Object.keys(body).length > 0) {
                return { content: [{ type: "text" as const, text: "Error: Send secretId alone, without other changes." }], isError: true };
              }
              body.secretId = p.secretId;
            }
            result = await client.patch(`/mcp/connections/${needId()}`, body, { params: { scope: p.scope === "all" ? "user" : p.scope } });
            break;
          }
          case "setEnabled":
            if (p.enabled === undefined) {
              return { content: [{ type: "text" as const, text: "Error: enabled (boolean) is required for action 'setEnabled'." }], isError: true };
            }
            result = await client.post(
              `/mcp/connections/${needId()}/enabled`,
              { enabled: p.enabled },
              { params: { scope: p.scope === "all" ? "user" : p.scope } },
            );
            break;
          case "setDefault":
            result = await client.post(`/mcp/connections/${needId()}/default`, {}, { params: { scope: p.scope === "all" ? "user" : p.scope } });
            break;
          case "probe":
            result = await client.post(`/mcp/connections/${needId()}/probe`, {}, { params: { scope: p.scope === "all" ? "user" : p.scope } });
            break;
          case "delete":
            await client.del(`/mcp/connections/${needId()}`, { params: { scope: p.scope === "all" ? "user" : p.scope } });
            result = { archived: true, connectionId: p.connectionId };
            break;
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
