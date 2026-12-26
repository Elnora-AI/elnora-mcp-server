import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { registerFromCatalog } from "./registry-mount.js";

interface SkillParams {
  action:
    | "list"
    | "get"
    | "update"
    | "restore"
    | "publish"
    | "delete"
    | "members"
    | "memberGet"
    | "memberPublish";
  scope?: "user" | "org";
  slug?: string;
  userId?: number;
  name?: string;
  description?: string;
  instructions?: string;
  params?: Record<string, unknown>;
  checks?: Record<string, unknown>[];
  version?: number;
  note?: string;
}

/**
 * Consolidated Skills / Workflows tool — covers all 9 skills endpoints in 1 compact tool.
 */
export function registerSkillTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  registerFromCatalog(server, "elnora_skills", getContext, async (p: SkillParams) => {
    try {
      const client = getClient();
      const scope = p.scope ?? "user";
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
          result = await client.get("/skills", { scope });
          break;
        case "get":
          result = await client.get(`/skills/${scope}/${needSlug()}`);
          break;
        case "update": {
          const body: Record<string, unknown> = {};
          if (p.name !== undefined) body.name = p.name;
          if (p.description !== undefined) body.description = p.description;
          if (p.instructions !== undefined) body.instructions = p.instructions;
          if (p.params !== undefined) body.params = p.params;
          if (p.checks !== undefined) body.checks = p.checks;
          if (p.note !== undefined) body.note = p.note;
          result = await client.patch(`/skills/${scope}/${needSlug()}`, body);
          break;
        }
        case "restore":
          if (p.version === undefined) {
            return { content: [{ type: "text" as const, text: "Error: version is required for action 'restore'." }], isError: true };
          }
          result = await client.post(`/skills/${scope}/${needSlug()}/restore`, { version: p.version, ...(p.note ? { note: p.note } : {}) });
          break;
        case "publish":
          result = await client.post(`/skills/user/${needSlug()}/publish`, {});
          break;
        case "delete":
          await client.del(`/skills/${scope}/${needSlug()}`);
          result = { deleted: true, scope, slug: p.slug };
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
  });
}
