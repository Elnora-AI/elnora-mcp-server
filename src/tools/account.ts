import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

/**
 * Identity & Account tools — SystemAdmin-only routes and account deletion are excluded
 * (account deletion requires an interactive user session).
 */
export function registerAccountTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_whoami", getContext, async () => {
    try {
      const result = await getClient().get("/auth/whoami");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_account_get", getContext, async ({ userId }: { userId: number }) => {
    try {
      const result = await getClient().get(`/account/user/${userId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_account_update",
    getContext,
    async ({ userId, firstName, lastName }: { userId: number; firstName?: string; lastName?: string }) => {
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
    },
  );

  registerFromCatalog(server, "elnora_account_agreements", getContext, async () => {
    try {
      const result = await getClient().get("/userAgreement/userAgreements");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_account_acceptTerms",
    getContext,
    async ({ documentVersionId }: { documentVersionId: string }) => {
      try {
        const result = await getClient().post("/userAgreement/userAgreement", { documentVersionId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
