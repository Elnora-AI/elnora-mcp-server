import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

/**
 * Organization tools — SystemAdmin-only routes (create/delete/listAll/setStripe) and
 * membership/invitation mutations (invite/updateRole/removeMember/cancelInvite/resendInvite/acceptInvite)
 * are excluded so organization membership changes require an interactive browser session.
 * Includes SSO read (`orgs_sso`) and org export lifecycle (`orgs_export`).
 */
export function registerOrgTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_orgs_list", getContext, async () => {
    try {
      const result = await getClient().get("/organizations");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_orgs_get", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().get(`/organizations/${orgId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_orgs_update",
    getContext,
    async ({ orgId, name, description }: { orgId: string; name?: string; description?: string }) => {
      try {
        const body: Record<string, string> = {};
        if (name !== undefined) body.name = name;
        if (description !== undefined) body.description = description;
        if (Object.keys(body).length === 0) {
          return { content: [{ type: "text" as const, text: "Error: At least one field (name or description) must be provided." }], isError: true };
        }
        const result = await getClient().put(`/organizations/${orgId}`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_orgs_members", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().get(`/organizations/${orgId}/members`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_orgs_directory",
    getContext,
    async ({ orgId, query, q }: { orgId: string; query?: string; q?: string }) => {
      try {
        const term = query ?? q;
        const result = await getClient().get(`/organizations/${orgId}/members/directory`, term ? { q: term } : undefined);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_orgs_billing", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().get(`/organizations/${orgId}/billing-status`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_orgs_setDefault", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().put(`/organizations/${orgId}/set-default`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_orgs_invitations", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().get(`/organizations/${orgId}/invitations`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_orgs_invitationInfo", getContext, async ({ token }: { token: string }) => {
    try {
      const result = await getClient().get(`/invitations/${encodeURIComponent(token)}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_orgs_files",
    getContext,
    async ({ orgId, page, pageSize }: { orgId: string; page?: number; pageSize?: number }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/files`, { page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_orgs_setAutotidy",
    getContext,
    async ({ orgId, enabled }: { orgId: string; enabled: boolean }) => {
      try {
        const result = await getClient().patch(`/organizations/${orgId}/kb-autotidy`, { enabled });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_orgs_sso", getContext, async ({ orgId }: { orgId: string }) => {
    try {
      const result = await getClient().get(`/organizations/${orgId}/sso`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_orgs_export",
    getContext,
    async ({ action, orgId, jobId, reason }: {
      action: "request" | "status" | "download";
      orgId: string;
      jobId?: string;
      reason?: string;
    }) => {
      try {
        const client = getClient();
        if (action === "request") {
          const result = await client.post(`/organizations/${orgId}/exports`, {}, reason ? { params: { reason } } : undefined);
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        }
        if (!jobId) {
          return { content: [{ type: "text" as const, text: `Error: jobId is required for action '${action}'.` }], isError: true };
        }
        if (action === "status") {
          const result = await client.get(`/organizations/${orgId}/exports/${jobId}`);
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        }
        const maxInline = 2 * 1024 * 1024;
        const { data: bytes, contentType, exceededLimit, sizeBytes } = await client.getBytesFollowingTrustedStorageRedirect(
          `/organizations/${orgId}/exports/${jobId}/download`,
          reason ? { reason } : undefined,
          maxInline,
        );
        if (exceededLimit || bytes.byteLength > maxInline) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                orgId,
                jobId,
                contentType,
                sizeBytes,
                truncated: true,
                hint: "Export exceeds 2 MB inline MCP cap; download via CLI 'elnora orgs export-download --output-file <path>'.",
              }),
            }],
          };
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              orgId,
              jobId,
              contentType,
              sizeBytes: bytes.byteLength,
              sha256,
              encoding: "base64",
              content: bytes.toString("base64"),
            }),
          }],
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
