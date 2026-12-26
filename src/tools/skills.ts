import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";

const slugSchema = z.string().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/);

/**
 * Consolidated Skills / Workflows tool — covers all 9 skills endpoints in 1 compact tool.
 */
export function registerSkillTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_skills",
    {
      title: "elnora_skills",
      description:
        "Manage personal and organization skills/workflows. Actions: list, get, members, memberGet (skills:read); update, restore, publish, memberPublish, delete (skills:write).",
      inputSchema: {
        action: z.enum([
          "list",
          "get",
          "update",
          "restore",
          "publish",
          "delete",
          "members",
          "memberGet",
          "memberPublish",
        ]).describe("Operation to perform"),
        scope: z.enum(["user", "org"]).default("user").describe("Skill scope: user or org (for list, get, update, restore, delete)"),
        slug: slugSchema.optional().describe("Skill slug (required for get, update, restore, publish, delete, memberGet, memberPublish)"),
        userId: z.number().int().positive().optional().describe("Member user ID (required for memberGet, memberPublish)"),
        name: z.string().max(64).optional().describe("Updated display name (update)"),
        description: z.string().max(250).optional().describe("Updated description (update)"),
        instructions: z.string().max(20_000).optional().describe("Updated markdown instructions (update)"),
        params: z.record(z.string(), z.unknown()).optional().describe("Parameter defaults map (update)"),
        checks: z.array(z.record(z.string(), z.unknown())).max(50).optional().describe("Quality checks array (update)"),
        version: z.number().int().min(1).max(100_000).optional().describe("Version number to restore (restore)"),
        note: z.string().max(200).optional().describe("Change note (update/restore)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_skills", getContext, async (p) => {
      try {
        const client = getClient();
        const needSlug = (): string => {
          if (!p.slug) throw new Error(`slug is required for action '${p.action}'.`);
          return encodeURIComponent(p.slug);
        };
        const needUser = (): number => {
          if (!p.userId) throw new Error(`userId is required for action '${p.action}'.`);
          return p.userId;
        };
        let result: unknown;
        switch (p.action) {
          case "list":
            result = await client.get("/skills", { scope: p.scope });
            break;
          case "get":
            result = await client.get(`/skills/${p.scope}/${needSlug()}`);
            break;
          case "update": {
            const body: Record<string, unknown> = {};
            if (p.name !== undefined) body.name = p.name;
            if (p.description !== undefined) body.description = p.description;
            if (p.instructions !== undefined) body.instructions = p.instructions;
            if (p.params !== undefined) body.params = p.params;
            if (p.checks !== undefined) body.checks = p.checks;
            if (p.note !== undefined) body.note = p.note;
            result = await client.patch(`/skills/${p.scope}/${needSlug()}`, body);
            break;
          }
          case "restore":
            if (p.version === undefined) {
              return { content: [{ type: "text" as const, text: "Error: version is required for action 'restore'." }], isError: true };
            }
            result = await client.post(`/skills/${p.scope}/${needSlug()}/restore`, { version: p.version, ...(p.note ? { note: p.note } : {}) });
            break;
          case "publish":
            result = await client.post(`/skills/user/${needSlug()}/publish`, {});
            break;
          case "delete":
            await client.del(`/skills/${p.scope}/${needSlug()}`);
            result = { deleted: true, scope: p.scope, slug: p.slug };
            break;
          case "members":
            result = await client.get("/skills/members");
            break;
          case "memberGet":
            result = await client.get(`/skills/members/${needUser()}/${needSlug()}`);
            break;
          case "memberPublish":
            result = await client.post(`/skills/members/${needUser()}/${needSlug()}/publish`, {});
            break;
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
