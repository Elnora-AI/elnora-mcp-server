import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

// Retired project tools are fully removed to eliminate token bloat and dead surfaces.

function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    getWithHeaders: vi.fn().mockResolvedValue({ data: [], headers: { "x-total-count": "0", "x-truncated": "false" } }),
    sendMessage: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  } as unknown as ElnoraApiClient;
  const ctx: RequestContext = { client, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (
    server as unknown as {
      _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> }; handler: (args: unknown, extra: unknown) => Promise<unknown> }>;
    }
  )._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  return { client, invoke, tools };
}

describe("retired project tools are removed", () => {
  const RETIRED_TOOLS = [
    "elnora_projects_list",
    "elnora_projects_get",
    "elnora_projects_create",
    "elnora_projects_update",
    "elnora_projects_archive",
    "elnora_projects_members",
    "elnora_projects_addMember",
    "elnora_projects_updateRole",
    "elnora_projects_removeMember",
    "elnora_projects_leave",
    "elnora_folders_list",
  ];

  it("does not register retired project or legacy folder-list tools", () => {
    const { tools } = makeServerWithSpyClient();
    for (const name of RETIRED_TOOLS) {
      expect(tools[name], `Retired tool ${name} must not be registered`).toBeUndefined();
    }
  });

  it("omits retired projectId/project parameters from search and protocol generation tools", async () => {
    const { client, invoke, tools } = makeServerWithSpyClient();

    expect(tools["elnora_search_fileContent"].inputSchema?.shape).not.toHaveProperty("projectId");
    await invoke("elnora_search_fileContent", { query: "PCR buffer", page: 1, pageSize: 25 });
    expect(client.get).toHaveBeenCalledWith("/search/file-content", { q: "PCR buffer", page: 1, pageSize: 25 });

    expect(tools["elnora_protocols_generate"].inputSchema?.shape).not.toHaveProperty("project");
    expect(tools["elnora_protocols_generate"].inputSchema?.shape).not.toHaveProperty("projectId");
    vi.mocked(client.post).mockResolvedValueOnce({ id: "task-123" });
    await invoke("elnora_protocols_generate", { description: "HEK 293 cell passage protocol", title: "HEK 293" });
    expect(client.post).toHaveBeenCalledWith("/tasks", { title: "HEK 293" });
  });
});

describe("workspace list tools call live KB/task endpoints directly", () => {
  it("elnora_tasks_list calls GET /tasks", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_tasks_list", { page: 1, pageSize: 25 });
    expect(client.get).toHaveBeenCalledWith("/tasks", { page: 1, pageSize: 25, status: undefined });
  });

  it("elnora_files_list calls GET /folders/files with pagination", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_list", { page: 1, pageSize: 25 });
    expect(client.getWithHeaders).toHaveBeenCalledWith("/folders/files", { page: 1, pageSize: 25 });
  });
});
