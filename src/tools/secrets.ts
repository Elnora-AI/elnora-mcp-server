import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { actionsOf } from "./scope-guard.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * Secrets metadata inspection tool (read-only, zero secret values ever returned).
 * Creating, rotating, deleting, checking, pausing, or resuming secrets is browser-only.
 */
export function registerSecretTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_secrets",
    {
      title: "elnora_secrets",
      description:
        "List saved secret metadata (IDs, providers, status — NEVER secret values). Actions: listOrg, listMine (secrets:read).",
      inputSchema: {
        action: z.enum(actionsOf("elnora_secrets")).default("listMine").describe("List org-level or personal secret metadata"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_secrets", getContext, async ({ action }) => {
      try {
        const path = action === "listOrg" ? "/org-secrets" : "/org-secrets/mine";
        const result = await getClient().get(path);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
