import { describe, it, expect, vi } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import { TOOL_SCOPES } from "../../src/tools/scope-guard.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    getWithHeaders: vi.fn().mockResolvedValue({ data: [], headers: {} }),
    getFileContent: vi.fn().mockResolvedValue({ downloadUrl: "", versionId: "" }),
    sendMessage: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  } as unknown as ElnoraApiClient;
  const ctx: RequestContext = { client, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (server as unknown as {
    _registeredTools: Record<string, { description?: string; handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }>;
  })._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  return { client, invoke, tools };
}

const ORG_ID = "d1ff6d88-f3e6-465e-b1d6-89cd840b1dc5";
const VERSION_ID = "db025baa-3d6d-4c32-8e0b-b15bc1b827b7";
const FILE_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const TASK_ID = "c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f";
const TOKEN = "a-_".repeat(14) + "A";

describe("identifier schemas for Platform paths", () => {
  it.each([
    ["elnora_orgs_invitationInfo", "token", TOKEN],
    ["elnora_files_confirmUpload", "versionId", VERSION_ID],
    ["elnora_files_workingCopy", "taskId", TASK_ID],
  ])("%s requires a valid %s", (name, field, value) => {
    const server = createElnoraServer(() => { throw new Error("Context not needed for schema checks"); });
    const tools = (server as unknown as {
      _registeredTools: Record<string, { inputSchema: { shape: Record<string, { safeParse: (value: string) => { success: boolean } }> } }>;
    })._registeredTools;
    const schema = tools[name].inputSchema.shape[field];
    expect(schema.safeParse(value).success).toBe(true);
    expect(schema.safeParse("").success).toBe(false);
    expect(schema.safeParse("not an identifier").success).toBe(false);
  });
});

describe("route corrections & security removals", () => {
  it("elnora_orgs_setDefault → PUT /organizations/{id}/set-default", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_orgs_setDefault", { orgId: ORG_ID });
    expect(client.put).toHaveBeenCalledWith(`/organizations/${ORG_ID}/set-default`);
  });

  it("elnora_files_confirmUpload passes ?versionId= query param", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_confirmUpload", { fileId: FILE_ID, versionId: VERSION_ID });
    expect(client.post).toHaveBeenCalledWith(`/files/${FILE_ID}/upload/confirm`, undefined, { params: { versionId: VERSION_ID } });
  });

  it("elnora_files_workingCopy passes ?taskId= query param", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_workingCopy", { fileId: FILE_ID, taskId: TASK_ID });
    expect(client.post).toHaveBeenCalledWith(`/files/${FILE_ID}/working-copy`, undefined, { params: { taskId: TASK_ID } });
  });

  it.each([
    ["python", "Python"],
    ["PY", "Python"],
    ["r", "R"],
    ["bash", "Shell"],
    ["SH", "Shell"],
    ["shell", "Shell"],
  ])("elnora_files_run normalizes language %s → %s", async (input, expected) => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_run", { fileId: FILE_ID, taskId: TASK_ID, language: input });
    expect(client.post).toHaveBeenCalledWith(`/files/${FILE_ID}/run`, {
      taskId: TASK_ID,
      language: expected,
    });
  });

  it("elnora_connections(action='create') omits partnerId from schema and payload", async () => {
    const { client, invoke, tools } = makeServerWithSpyClient();
    const schemaShape = (tools["elnora_connections"] as unknown as {
      inputSchema: { shape: Record<string, unknown> };
    }).inputSchema.shape;
    expect(schemaShape).not.toHaveProperty("partnerId");

    await invoke("elnora_connections", {
      action: "create",
      scope: "user",
      name: "My MCP",
      url: "https://mcp.example.com/mcp",
    });
    expect(client.post).toHaveBeenCalledWith(
      "/mcp/connections",
      {
        name: "My MCP",
        url: "https://mcp.example.com/mcp",
        transport: "streamable_http",
      },
      { params: { scope: "user" } },
    );
  });

  it("excludes SystemAdmin and InteractiveUserOnly tools from registration", () => {
    const { tools } = makeServerWithSpyClient();
    const removed = [
      "elnora_account_delete",
      "elnora_account_users",
      "elnora_account_addLegalDoc",
      "elnora_account_updateLegalDoc",
      "elnora_account_deleteLegalDoc",
      "elnora_api-keys_create",
      "elnora_api-keys_revoke",
      "elnora_api-keys_setPolicy",
      "elnora_orgs_create",
      "elnora_orgs_delete",
      "elnora_orgs_listAll",
      "elnora_orgs_setStripe",
      "elnora_orgs_invite",
      "elnora_orgs_updateRole",
      "elnora_orgs_removeMember",
      "elnora_orgs_cancelInvite",
      "elnora_orgs_resendInvite",
      "elnora_orgs_acceptInvite",
      "elnora_flags_list",
      "elnora_flags_set",
    ];
    for (const name of removed) {
      expect(tools[name], `${name} must not be registered`).toBeUndefined();
      expect(TOOL_SCOPES, `${name} must not have a scope entry`).not.toHaveProperty(name);
    }
  });

  it("keeps read, settings, auto-tidy, and export organization tools registered", () => {
    const { tools } = makeServerWithSpyClient();
    const retained = [
      "elnora_orgs_list",
      "elnora_orgs_get",
      "elnora_orgs_update",
      "elnora_orgs_members",
      "elnora_orgs_directory",
      "elnora_orgs_billing",
      "elnora_orgs_setDefault",
      "elnora_orgs_invitations",
      "elnora_orgs_invitationInfo",
      "elnora_orgs_files",
      "elnora_orgs_setAutotidy",
      "elnora_orgs_sso",
      "elnora_orgs_export",
    ];
    for (const name of retained) {
      expect(tools[name], `${name} must remain registered`).toBeDefined();
    }
  });

  it("elnora_files_list preserves empty items: [] on empty /folders/files envelope under default compaction", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    vi.mocked(client.getWithHeaders).mockResolvedValueOnce({
      data: [],
      headers: { "x-total-count": "0", "x-truncated": "false" },
    });
    const res = await invoke("elnora_files_list", { page: 1, pageSize: 50 });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0].text)).toEqual({
      items: [],
      page: 1,
      pageSize: 50,
      totalCount: 0,
      truncated: false,
    });
  });

  it("elnora_files_content returns { downloadUrl, versionId } matching the Platform API contract", async () => {
    const { client, invoke, tools } = makeServerWithSpyClient();
    const expected = {
      downloadUrl: "https://storage.example.com/presigned/file?X-Amz-Signature=abc",
      versionId: VERSION_ID,
    };
    vi.mocked(client.getFileContent).mockResolvedValueOnce(expected);

    expect(tools["elnora_files_content"].description).toContain("downloadUrl");
    expect(tools["elnora_files_content"].description).toContain("versionId");

    const res = await invoke("elnora_files_content", { fileId: FILE_ID });
    expect(client.getFileContent).toHaveBeenCalledWith(FILE_ID);
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0].text)).toEqual(expected);
  });

  it("elnora_tasks_create scrubs bearer tokens, API keys, presigned URLs, and stack traces on partial-success error", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    vi.mocked(client.post).mockResolvedValueOnce({ id: TASK_ID });
    const fakeBearer = "Bearer super_secret_token_9876543210";
    const fakeKey = "elnora_live_secretKeyValue987654321";
    const fakePresigned = "https://bucket.s3.amazonaws.com/obj?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef";
    vi.mocked(client.sendMessage).mockRejectedValueOnce(
      new Error(`Upstream error with ${fakeBearer}, ${fakeKey}, and ${fakePresigned}\n    at internal (/app/dist/client.js:99:5)`),
    );

    const res = await invoke("elnora_tasks_create", { title: "Test", message: "Run protocol" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text) as { error: string; taskId: string };
    expect(body.taskId).toBe(TASK_ID);
    expect(body.error).toContain("Task created but initial message failed:");
    expect(body.error).toContain("Retry with elnora_tasks_send.");
    expect(body.error).toContain("[REDACTED]");
    expect(body.error).not.toContain("super_secret_token");
    expect(body.error).not.toContain(fakeKey);
    expect(body.error).not.toContain("X-Amz-Signature");
    expect(body.error).not.toContain("at internal");
  });

  it("elnora_tasks_create scrubs Axios error bodies on partial-success failure", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    vi.mocked(client.post).mockResolvedValueOnce({ id: TASK_ID });
    const headers = new AxiosHeaders();
    const axiosErr = new AxiosError("Request failed", undefined, undefined, undefined, {
      status: 500,
      statusText: "Internal Server Error",
      headers,
      config: { headers } as never,
      data: { message: "Auth header Bearer leaked_jwt_token_1234567890 failed at https://s3.amazonaws.com/x?X-Amz-Signature=abc" },
    });
    vi.mocked(client.sendMessage).mockRejectedValueOnce(axiosErr);

    const res = await invoke("elnora_tasks_create", { title: "Test", message: "Run protocol" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text) as { error: string; taskId: string };
    expect(body.taskId).toBe(TASK_ID);
    expect(body.error).toContain("API request failed (500)");
    expect(body.error).toContain("[REDACTED]");
    expect(body.error).not.toContain("leaked_jwt_token");
    expect(body.error).not.toContain("X-Amz-Signature");
  });

  it("elnora_protocols_generate scrubs credentials and URLs on partial-success failure", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    vi.mocked(client.post).mockResolvedValueOnce({ id: TASK_ID });
    vi.mocked(client.sendMessage).mockRejectedValueOnce(
      new Error("Failed with Bearer proto_secret_token_12345678 at https://storage.googleapis.com/b/k?X-Goog-Signature=sig123"),
    );

    const res = await invoke("elnora_protocols_generate", { description: "HEK 293 cell passage protocol" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text) as { error: string; taskId: string };
    expect(body.taskId).toBe(TASK_ID);
    expect(body.error).toContain("[REDACTED]");
    expect(body.error).not.toContain("proto_secret_token");
    expect(body.error).not.toContain("X-Goog-Signature");
  });
});
