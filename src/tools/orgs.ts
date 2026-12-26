import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

const invitationTokenSchema = z.string().length(43).regex(/^[A-Za-z0-9_-]+$/).describe("Invitation token");

/**
 * Organization tools — SystemAdmin-only routes (create/delete/listAll/setStripe) removed;
 * adds SSO read (`orgs_sso`) and org export lifecycle (`orgs_export`).
 */
export function registerOrgTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_orgs_list",
    {
      title: "elnora_orgs_list",
      description: "List organization(s) visible to the active credential (scoped strictly to the active organization for machine credentials, ELN-6483).",
      inputSchema: { ...OUTPUT_OPTIONS_SCHEMA },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_list", getContext, async () => {
      try {
        const result = await getClient().get("/organizations");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_get",
    {
      title: "elnora_orgs_get",
      description: "Get details of an organization.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_get", getContext, async ({ orgId }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_update",
    {
      title: "elnora_orgs_update",
      description: "Update an organization's name or description.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        name: z.string().min(1).max(200).optional().describe("New name"),
        description: z.string().max(2000).optional().describe("New description"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_update", getContext, async ({ orgId, name, description }) => {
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
    }),
  );

  server.registerTool(
    "elnora_orgs_members",
    {
      title: "elnora_orgs_members",
      description: "List members of an organization.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_members", getContext, async ({ orgId }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/members`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_directory",
    {
      title: "elnora_orgs_directory",
      description: "Search the member directory of an organization (for sharing files/folders).",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        query: z.string().max(200).optional().describe("Optional name/email search filter"),
        q: z.string().max(200).optional().describe("Alias for query"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_directory", getContext, async ({ orgId, query, q }) => {
      try {
        const term = query ?? q;
        const result = await getClient().get(`/organizations/${orgId}/members/directory`, term ? { q: term } : undefined);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_updateRole",
    {
      title: "elnora_orgs_updateRole",
      description: "Update an organization member's role.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        membershipId: z.string().uuid().describe("Membership UUID"),
        role: z.string().min(1).max(100).describe("New role"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_updateRole", getContext, async ({ orgId, membershipId, role }) => {
      try {
        const result = await getClient().put(`/organizations/${orgId}/members/${membershipId}/role`, { role });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_removeMember",
    {
      title: "elnora_orgs_removeMember",
      description: "Remove a member from an organization.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        membershipId: z.string().uuid().describe("Membership UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_removeMember", getContext, async ({ orgId, membershipId }) => {
      try {
        await getClient().del(`/organizations/${orgId}/members/${membershipId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ removed: true, membershipId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_billing",
    {
      title: "elnora_orgs_billing",
      description: "Get billing status for an organization.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_billing", getContext, async ({ orgId }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/billing-status`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_setDefault",
    {
      title: "elnora_orgs_setDefault",
      description: "Set an organization as your default.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_setDefault", getContext, async ({ orgId }) => {
      try {
        const result = await getClient().put(`/organizations/${orgId}/set-default`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_invite",
    {
      title: "elnora_orgs_invite",
      description: "Invite a user to an organization by email.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        email: z.string().email().describe("Email to invite"),
        role: z.string().optional().describe("Role for invitee"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_orgs_invite", getContext, async ({ orgId, email, role }) => {
      try {
        const result = await getClient().post(`/organizations/${orgId}/invitations`, { email, role });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_invitations",
    {
      title: "elnora_orgs_invitations",
      description: "List pending invitations for an organization.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_invitations", getContext, async ({ orgId }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/invitations`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_cancelInvite",
    {
      title: "elnora_orgs_cancelInvite",
      description: "Cancel a pending organization invitation.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        invitationId: z.string().uuid().describe("Invitation UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_cancelInvite", getContext, async ({ orgId, invitationId }) => {
      try {
        await getClient().del(`/organizations/${orgId}/invitations/${invitationId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ cancelled: true, invitationId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_resendInvite",
    {
      title: "elnora_orgs_resendInvite",
      description: "Resend an organization invitation email (regenerates token and extends expiry).",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        invitationId: z.string().uuid().describe("Invitation UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_orgs_resendInvite", getContext, async ({ orgId, invitationId }) => {
      try {
        const result = await getClient().post(`/organizations/${orgId}/invitations/${invitationId}/resend`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_invitationInfo",
    {
      title: "elnora_orgs_invitationInfo",
      description: "Inspect a pending organization invitation by token.",
      inputSchema: {
        token: invitationTokenSchema,
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_invitationInfo", getContext, async ({ token }) => {
      try {
        const result = await getClient().get(`/invitations/${encodeURIComponent(token)}`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_acceptInvite",
    {
      title: "elnora_orgs_acceptInvite",
      description: "Accept an organization invitation by token.",
      inputSchema: {
        token: invitationTokenSchema,
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_orgs_acceptInvite", getContext, async ({ token }) => {
      try {
        const result = await getClient().post(`/invitations/${encodeURIComponent(token)}/accept`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_files",
    {
      title: "elnora_orgs_files",
      description: "List organization-wide files (admin view).",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        page: z.number().int().min(1).default(1).describe("Page number"),
        pageSize: z.number().int().min(1).max(100).default(25).describe("Results per page"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_files", getContext, async ({ orgId, page, pageSize }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/files`, { page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_setAutotidy",
    {
      title: "elnora_orgs_setAutotidy",
      description: "Configure Knowledge Base auto-tidy settings for an organization.",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        enabled: z.boolean().describe("Enable or disable KB auto-tidy"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_setAutotidy", getContext, async ({ orgId, enabled }) => {
      try {
        const result = await getClient().patch(`/organizations/${orgId}/kb-autotidy`, { enabled });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_sso",
    {
      title: "elnora_orgs_sso",
      description: "Read SSO configuration status for an organization (mutations require a signed-in human browser session).",
      inputSchema: {
        orgId: z.string().uuid().describe("Organization UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_orgs_sso", getContext, async ({ orgId }) => {
      try {
        const result = await getClient().get(`/organizations/${orgId}/sso`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_orgs_export",
    {
      title: "elnora_orgs_export",
      description: "Request, check status, or download a compliance data export for an organization (requires orgs:export).",
      inputSchema: {
        action: z.enum(["request", "status", "download"]).describe("Export action"),
        orgId: z.string().uuid().describe("Organization UUID"),
        jobId: z.string().uuid().optional().describe("Export job UUID (required for status and download)"),
        reason: z.string().max(500).optional().describe("Audit reason for requesting/downloading the export"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_orgs_export", getContext, async ({ action, orgId, jobId, reason }) => {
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
    }),
  );
}
