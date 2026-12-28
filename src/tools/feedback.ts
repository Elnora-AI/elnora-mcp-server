import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

export function registerFeedbackTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_feedback_submit",
    {
      title: "elnora_feedback_submit",
      description: "Submit feedback",
      inputSchema: {
        title: z.string().min(1).max(100).describe("Feedback title"),
        description: z.string().min(1).max(5000).describe("Detailed description"),
        type: z.enum(["Bug", "Feature"]).default("Bug").describe("Kind of feedback: Bug or Feature"),

        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_feedback_submit", getContext, async ({ title, description, type }) => {
      try {
        const result = await getClient().post("/feedback", { title, description, type });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
