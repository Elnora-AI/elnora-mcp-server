import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface ModelParams {
  action:
    | "catalogue"
    | "policy"
    | "zdrPreview"
    | "ownKeyGaps"
    | "logos"
    | "notice"
    | "changes"
    | "requests"
    | "budgetRequests"
    | "createBudgetRequest";
  provider?: string;
  author?: string;
  q?: string;
  enabledOnly?: boolean;
  limit?: number;
  taskId?: string;
  planId?: string;
  compact?: boolean;
}

/**
 * Consolidated Models tool — covers all 10 machine-callable ModelSettingsController endpoints.
 * Org model policy, funding mode, and approval resolutions stay strictly InteractiveUserOnly.
 */
export function registerModelTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_models", getContext, async (p: ModelParams) => {
    try {
      const client = getClient();
      let result: unknown;
      switch (p.action) {
        case "catalogue": {
          const raw = await client.get<Record<string, unknown>>("/model-settings/catalogue");
          const models = Array.isArray(raw?.models) ? (raw.models as Record<string, unknown>[]) : null;
          if (!models) {
            result = raw;
            break;
          }
          const authorLower = p.author?.trim().toLowerCase();
          const qLower = p.q?.trim().toLowerCase();
          const filtered = models.filter((m) => {
            if (p.enabledOnly && !m.enabled) return false;
            if (authorLower && String(m.author ?? "").toLowerCase() !== authorLower) return false;
            if (qLower) {
              const hay = `${m.id ?? ""} ${m.name ?? ""} ${m.author ?? ""}`.toLowerCase();
              if (!hay.includes(qLower)) return false;
            }
            return true;
          });
          if (p.compact === false) {
            result = { ...raw, models: filtered, totalCount: models.length, shownCount: filtered.length };
          } else {
            result = {
              totalCount: models.length,
              shownCount: filtered.length,
              compact: true,
              models: filtered.map((m) => ({
                id: m.id,
                name: m.name,
                author: m.author,
                enabled: m.enabled,
                classes: m.classes,
                contextLength: m.context_length ?? m.contextLength,
                zdr: m.zdr,
                roads: m.roads,
                priceFrom: m.price_from ?? m.priceFrom,
                ...(Array.isArray(m.off_reasons) && m.off_reasons.length > 0 ? { offReasons: m.off_reasons } : {}),
              })),
            };
          }
          break;
        }
        case "policy": result = await client.get("/model-settings/policy"); break;
        case "zdrPreview": result = await client.get("/model-settings/policy/zdr-preview"); break;
        case "ownKeyGaps": result = await client.get("/model-settings/own-key-gaps", p.provider ? { provider: p.provider } : undefined); break;
        case "logos": {
          const raw = await client.get<Record<string, unknown>>("/model-settings/logos");
          if (p.compact === false || !raw || typeof raw !== "object") {
            result = raw;
          } else {
            const logoMap =
              raw.logos && typeof raw.logos === "object" && !Array.isArray(raw.logos)
                ? (raw.logos as Record<string, unknown>)
                : raw;
            const makers = Object.keys(logoMap);
            result = {
              makers,
              count: makers.length,
              compact: true,
              hint: "Pass compact=false to retrieve raw base64 data: URIs.",
            };
          }
          break;
        }
        case "notice": result = await client.get("/model-settings/notice"); break;
        case "changes": result = await client.get("/model-settings/changes", { limit: p.limit }); break;
        case "requests": result = await client.get("/model-settings/requests"); break;
        case "budgetRequests": result = await client.get("/model-settings/budget-requests"); break;
        case "createBudgetRequest":
          if (!p.taskId || !p.planId) {
            return { content: [{ type: "text" as const, text: "Error: taskId and planId are required for action 'createBudgetRequest'." }], isError: true };
          }
          result = await client.post("/model-settings/budget-requests", {
            taskId: p.taskId,
            planId: p.planId,
          });
          break;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });
}
