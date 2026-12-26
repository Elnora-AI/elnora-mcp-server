import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface CreditsUsageParams {
  action:
    | "balance"
    | "notice"
    | "orders"
    | "topUpOptions"
    | "billingDetails"
    | "autoTopUp"
    | "summary"
    | "events"
    | "eventsCsv"
    | "query"
    | "queryCsv"
    | "activity"
    | "activityCsv"
    | "activityRow"
    | "myQuery"
    | "myQueryCsv"
    | "myActivity"
    | "myActivityCsv"
    | "myActivityRow"
    | "money"
    | "views"
    | "createView"
    | "updateView"
    | "deleteView"
    | "limits"
    | "myLimits";
  id?: string;
  range?: string;
  from?: string;
  to?: string;
  granularity?: string;
  by?: string;
  groupBy?: string;
  metric?: string;
  model?: string;
  provider?: string;
  category?: string;
  userId?: number;
  cursor?: string;
  limit?: number;
  name?: string;
  querySpec?: Record<string, unknown>;
  shared?: boolean;
  position?: number;
}

/**
 * Consolidated Credits, Usage Ledger, Saved Views & Limits tool — covers all 26 machine-callable
 * endpoints across CreditsController, UsageController, and LimitsController in 1 compact tool.
 * Money/card/auto-top-up/limits mutations remain InteractiveUserOnly on the platform backend.
 */
export function registerCreditsUsageTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_credits_usage", getContext, async (p: CreditsUsageParams) => {
    try {
      const client = getClient();
      const qParams: Record<string, string | number | undefined> = {
        range: p.range,
        from: p.from,
        to: p.to,
        granularity: p.granularity,
        by: p.by ?? p.groupBy,
        groupBy: p.groupBy,
        metric: p.metric,
        model: p.model,
        provider: p.provider,
        category: p.category,
        member: p.userId,
        cursor: p.cursor,
        limit: p.limit,
      };
      const needId = (): string => {
        if (!p.id) throw new Error(`id is required for action '${p.action}'.`);
        return p.id;
      };
      const maxInlineCsvBytes = 2 * 1024 * 1024;
      const readCsv = async (path: string) => {
        const { data: bytes, contentType, exceededLimit, sizeBytes } = await client.getBytes(path, qParams, maxInlineCsvBytes);
        if (exceededLimit || bytes.byteLength > maxInlineCsvBytes) {
          return {
            contentType,
            sizeBytes,
            truncated: true,
            hint: "CSV export exceeds 2 MB inline MCP cap; narrow the date range or export via CLI with --output-file.",
          };
        }
        return { contentType, sizeBytes: bytes.byteLength, csv: bytes.toString("utf8") };
      };

      let result: unknown;
      switch (p.action) {
        case "balance": result = await client.get("/credits/balance"); break;
        case "notice": result = await client.get("/credits/notice"); break;
        case "orders": result = await client.get("/credits/orders", { limit: p.limit ?? 25 }); break;
        case "topUpOptions": result = await client.get("/credits/top-up-options"); break;
        case "billingDetails": result = await client.get("/credits/billing-details"); break;
        case "autoTopUp": result = await client.get("/credits/auto-top-up"); break;
        case "summary": result = await client.get("/usage/summary", qParams); break;
        case "events": result = await client.get("/usage/events", qParams); break;
        case "eventsCsv": result = await readCsv("/usage/events.csv"); break;
        case "query": result = await client.get("/usage/query", qParams); break;
        case "queryCsv": result = await readCsv("/usage/query.csv"); break;
        case "activity": result = await client.get("/usage/activity", qParams); break;
        case "activityCsv": result = await readCsv("/usage/activity.csv"); break;
        case "activityRow": result = await client.get(`/usage/activity/${needId()}`); break;
        case "myQuery": result = await client.get("/usage/me/query", qParams); break;
        case "myQueryCsv": result = await readCsv("/usage/me/query.csv"); break;
        case "myActivity": result = await client.get("/usage/me/activity", qParams); break;
        case "myActivityCsv": result = await readCsv("/usage/me/activity.csv"); break;
        case "myActivityRow": result = await client.get(`/usage/me/activity/${needId()}`); break;
        case "money": result = await client.get("/usage/money"); break;
        case "views": result = await client.get("/usage/views"); break;
        case "createView":
          result = await client.post("/usage/views", {
            name: p.name,
            query: p.querySpec,
            shared: p.shared,
            position: p.position,
          });
          break;
        case "updateView":
          result = await client.put(`/usage/views/${needId()}`, {
            ...(p.name !== undefined ? { name: p.name } : {}),
            ...(p.querySpec !== undefined ? { query: p.querySpec } : {}),
            ...(p.shared !== undefined ? { shared: p.shared } : {}),
            ...(p.position !== undefined ? { position: p.position } : {}),
          });
          break;
        case "deleteView":
          await client.del(`/usage/views/${needId()}`);
          result = { deleted: true, id: p.id };
          break;
        case "limits": result = await client.get("/limits"); break;
        case "myLimits": result = await client.get("/limits/me"); break;
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });
}
