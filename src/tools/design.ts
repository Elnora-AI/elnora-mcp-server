import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * Consolidated Organization Design Profile & Brand Logo tool (5 DesignProfileController endpoints).
 */
export function registerDesignTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_design",
    {
      title: "elnora_design",
      description:
        "Manage the organization's brand design profile and deliverable logo. Actions: get (design:read); update, reset, uploadLogo, deleteLogo (design:write).",
      inputSchema: {
        action: z.enum(["get", "update", "reset", "uploadLogo", "deleteLogo"]).describe("Operation to perform"),
        content: z.string().max(50_000).optional().describe("Markdown design profile content (update)"),
        mime: z.enum(["image/png", "image/jpeg", "image/webp"]).optional().describe("Logo MIME type (uploadLogo)"),
        data: z.string().max(1_400_000).optional().describe("Base64-encoded logo image, under 1 MB (uploadLogo)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_design", getContext, async (p) => {
      try {
        const client = getClient();
        let result: unknown;
        switch (p.action) {
          case "get":
            result = await client.get("/design-profile");
            break;
          case "update":
            if (!p.content) {
              return { content: [{ type: "text" as const, text: "Error: content is required for action 'update'." }], isError: true };
            }
            result = await client.put("/design-profile", { content: p.content });
            break;
          case "reset":
            await client.del("/design-profile");
            result = { reset: true };
            break;
          case "uploadLogo":
            if (!p.mime || !p.data) {
              return { content: [{ type: "text" as const, text: "Error: mime and data (base64) are required for action 'uploadLogo'." }], isError: true };
            }
            result = await client.put("/design-profile/logo", { mime: p.mime, data: p.data });
            break;
          case "deleteLogo":
            await client.del("/design-profile/logo");
            result = { deletedLogo: true };
            break;
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
