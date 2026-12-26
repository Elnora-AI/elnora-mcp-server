import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface ConnectionParams {
  action:
    | "providers"
    | "registry"
    | "inventory"
    | "list"
    | "slack"
    | "create"
    | "update"
    | "setEnabled"
    | "setDefault"
    | "probe"
    | "delete";
  connectionId?: string;
  scope?: "all" | "user" | "org";
  includeArchived?: boolean;
  q?: string;
  category?: string;
  name?: string;
  url?: string;
  transport?: string;
  headers?: Record<string, string>;
  allowedTools?: string[];
  secretId?: string;
  enabled?: boolean;
  connect?: boolean;
  compact?: boolean;
}

/**
 * Consolidated Connections, Provider Catalog & Slack Status tool — covers all 11 machine-callable
 * endpoints across McpConnectionsController, ProvidersController, and SlackIntegrationController.
 * Org-wide connection mutations, registry policy edits, third-party A2A agents, OAuth browser
 * starts, and Slack unlinking remain strictly InteractiveUserOnly on the platform backend.
 */
export function registerConnectionTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_connections", getContext, async (p: ConnectionParams) => {
    try {
      const client = getClient();
      const scope = p.scope ?? "user";
      const writeScope = scope === "all" ? "user" : scope;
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
          result = await client.get("/mcp/connections", { scope, includeArchived: String(p.includeArchived ?? false) });
          break;
        case "slack":
          result = await client.get("/integrations/slack");
          break;
        case "create":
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
            { params: { scope: writeScope } },
          );
          break;
        case "update": {
          const body: Record<string, unknown> = {};
          if (p.name !== undefined) body.name = p.name;
          if (p.url !== undefined) body.url = p.url;
          if (p.transport !== undefined) body.transport = p.transport;
          if (p.headers !== undefined) body.headers = p.headers;
          if (p.allowedTools !== undefined) body.allowedTools = p.allowedTools;
          if (p.secretId !== undefined) body.secretId = p.secretId;
          result = await client.patch(`/mcp/connections/${needId()}`, body, { params: { scope: writeScope } });
          break;
        }
        case "setEnabled":
          if (p.enabled === undefined) {
            return { content: [{ type: "text" as const, text: "Error: enabled (boolean) is required for action 'setEnabled'." }], isError: true };
          }
          result = await client.post(
            `/mcp/connections/${needId()}/enabled`,
            { enabled: p.enabled },
            { params: { scope: writeScope } },
          );
          break;
        case "setDefault":
          result = await client.post(`/mcp/connections/${needId()}/default`, {}, { params: { scope: writeScope } });
          break;
        case "probe":
          result = await client.post(`/mcp/connections/${needId()}/probe`, {}, { params: { scope: writeScope } });
          break;
        case "delete":
          await client.del(`/mcp/connections/${needId()}`, { params: { scope: writeScope } });
          result = { archived: true, connectionId: p.connectionId };
          break;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });
}
