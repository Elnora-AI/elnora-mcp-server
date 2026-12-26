import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

/**
 * Identity & Account tools — SystemAdmin-only routes and account deletion are excluded
 * (DeleteMyAccount is InteractiveUserOnly per ELN-6447/ELN-6577).
 */
export function registerAccountTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_whoami",
    {
      title: "elnora_whoami",
      description: "Inspect the active credential's identity: user ID, email, bound organization, role, auth type, and granted scopes (ELN-2810).",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_whoami", getContext, async () => {
      try {
        const result = await getClient().get("/auth/whoami");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_account_get",
    {
      title: "elnora_account_get",
      description: "Get account details for your user.",
      inputSchema: {
        userId: z.number().int().describe("User numeric ID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_account_get", getContext, async ({ userId }) => {
      try {
        const result = await getClient().get(`/account/user/${userId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_account_update",
    {
      title: "elnora_account_update",
      description: "Update firstName or lastName on your account.",
      inputSchema: {
        userId: z.number().int().describe("User numeric ID"),
        firstName: z.string().max(100).optional().describe("First name"),
        lastName: z.string().max(100).optional().describe("Last name"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_account_update", getContext, async ({ userId, firstName, lastName }) => {
      try {
        const body: Record<string, string> = {};
        if (firstName !== undefined) body.firstName = firstName;
        if (lastName !== undefined) body.lastName = lastName;
        if (Object.keys(body).length === 0) {
          return { content: [{ type: "text" as const, text: "Error: At least one of firstName or lastName must be provided." }], isError: true };
        }
        const result = await getClient().put(`/account/user/${userId}`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_account_agreements",
    {
      title: "elnora_account_agreements",
      description: "List user legal agreements and acceptance status.",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_account_agreements", getContext, async () => {
      try {
        const result = await getClient().get("/userAgreement/userAgreements");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_account_acceptTerms",
    {
      title: "elnora_account_acceptTerms",
      description: "Accept a user agreement / terms of service document version.",
      inputSchema: {
        documentVersionId: z.string().min(1).max(255).describe("Document version ID to accept"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_account_acceptTerms", getContext, async ({ documentVersionId }) => {
      try {
        const result = await getClient().post("/userAgreement/userAgreement", { documentVersionId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
