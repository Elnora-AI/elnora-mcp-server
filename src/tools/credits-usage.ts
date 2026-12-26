import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

const USAGE_FILTERS = [
  "range", "from", "to", "tz", "granularity", "by", "groupBy", "metric",
  "model", "provider", "category", "userId", "cursor", "limit",
] as const;

/** The only filters these actions apply. The platform drops any other one without a word. */
const FILTERS_BY_ACTION: Record<string, readonly (typeof USAGE_FILTERS)[number][] | undefined> = {
  summary: ["from", "to", "granularity", "groupBy", "tz"],
  events: ["from", "to", "cursor", "limit"],
  eventsCsv: ["from", "to"],
};

/** These return groups or a whole window. The platform drops cursor and limit without a word. */
const NO_PAGING = ["query", "queryCsv", "activityCsv", "myQuery", "myQueryCsv", "myActivityCsv"];

/** Only these return groups. The platform ignores top in the other ones. */
const GROUPED = ["query", "queryCsv", "myQuery", "myQueryCsv"];

/**
 * Consolidated Credits, Usage Ledger, Saved Views & Limits tool — covers all 26 machine-callable
 * credit, usage and limit endpoints in 1 compact tool.
 * Money, card, auto-top-up and limit changes are browser-only.
 */
export function registerCreditsUsageTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_credits_usage",
    {
      title: "elnora_credits_usage",
      description:
        "Inspect credits, billing status, spend limits, usage ledger/activity/CSV exports (usage:read) and manage saved usage views (usage:write). In limits and myLimits, a limit that is left out means no limit.",
      inputSchema: {
        action: z.enum([
          "balance",
          "notice",
          "orders",
          "topUpOptions",
          "billingDetails",
          "autoTopUp",
          "summary",
          "events",
          "eventsCsv",
          "query",
          "queryCsv",
          "activity",
          "activityCsv",
          "activityRow",
          "myQuery",
          "myQueryCsv",
          "myActivity",
          "myActivityCsv",
          "myActivityRow",
          "money",
          "views",
          "createView",
          "updateView",
          "deleteView",
          "limits",
          "myLimits",
        ]).describe("Operation to perform"),
        id: z.string().uuid().optional().describe("Activity row UUID or saved view UUID"),
        range: z.string().max(40).optional().describe("Preset window (today, last_7_days, last_30_days, this_month, etc.)"),
        from: z.string().max(40).optional().describe("ISO-8601 start date/time"),
        to: z.string().max(40).optional().describe("ISO-8601 end date/time"),
        tz: z.string().max(64).optional().describe("IANA time zone name for days and presets, e.g. Europe/Tallinn"),
        granularity: z.string().max(20).optional().describe("Bucket granularity (auto/hour/day/week/month/none)"),
        by: z.string().max(60).optional().describe("Grouping for query/activity: section, group, item, model, provider, route, role, member, task, paid_by, paid_from or outcome"),
        groupBy: z.string().max(60).optional().describe("Grouping for summary: category, kind, biller, item, member or task. In other actions an alias for 'by'"),
        metric: z.string().max(40).optional().describe("Ranking metric (credits_used/calls/input_tokens/output_tokens/etc.)"),
        model: z.string().max(120).optional().describe("Filter by model ID"),
        provider: z.string().max(60).optional().describe("Filter by provider"),
        category: z.string().max(60).optional().describe("Filter by usage category"),
        userId: z.number().int().positive().optional().describe("Filter by user ID"),
        cursor: z.string().max(200).optional().describe("Pagination cursor"),
        limit: z.number().int().min(1).max(200).optional().describe("Max rows (activity, myActivity, events, orders)"),
        top: z.number().int().min(1).max(50).optional().describe("Number of groups in query, queryCsv, myQuery and myQueryCsv (default 10)"),
        name: z.string().max(120).optional().describe("Saved view name (createView/updateView)"),
        querySpec: z.record(z.string(), z.unknown()).optional().describe("Saved view UsageQueryRequest JSON (keys: range, from, to, tz, granularity, metric, by, thenBy, top, compare, model, category). Filters such as category, provider, item and member take a list: {\"range\":\"this_month\",\"by\":\"model\",\"category\":[\"research\"]}"),
        shared: z.boolean().optional().describe("Share saved view with org (createView/updateView)"),
        position: z.number().int().optional().describe("Display order (createView/updateView)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_credits_usage", getContext, async (p) => {
      try {
        const client = getClient();
        const ownFilters = FILTERS_BY_ACTION[p.action];
        const dropped = ownFilters && USAGE_FILTERS.find((name) => p[name] !== undefined && !ownFilters.includes(name));
        if (dropped) {
          return {
            content: [{
              type: "text" as const,
              text: `Error: '${dropped}' does not work with action '${p.action}'. Use action 'query' for totals or 'activity' for rows.`,
            }],
            isError: true,
          };
        }
        if (NO_PAGING.includes(p.action) && (p.limit !== undefined || p.cursor !== undefined)) {
          return {
            content: [{ type: "text" as const, text: `Error: 'limit' and 'cursor' do not work with action '${p.action}'. Use 'top' for the number of groups in a query, or a shorter window.` }],
            isError: true,
          };
        }
        if (p.top !== undefined && !GROUPED.includes(p.action)) {
          return {
            content: [{ type: "text" as const, text: `Error: 'top' does not work with action '${p.action}', only with ${GROUPED.join(", ")}.` }],
            isError: true,
          };
        }
        const qParams: Record<string, string | number | undefined> = ownFilters
          ? Object.fromEntries(ownFilters.map((name) => [name, p[name]]))
          : {
              range: p.range,
              from: p.from,
              to: p.to,
              tz: p.tz,
              granularity: p.granularity,
              by: p.by ?? p.groupBy,
              groupBy: p.groupBy,
              metric: p.metric,
              model: p.model,
              provider: p.provider,
              category: p.category,
              member: p.userId,
              top: p.top,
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
    }),
  );
}
