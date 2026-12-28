import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface RegisteredTool {
  description: string;
  annotations: { destructiveHint?: boolean };
  inputSchema: {
    shape: Record<string, { description?: string }>;
    safeParse: (args: unknown) => { success: boolean; data?: Record<string, unknown> };
  };
  handler: (args: unknown, extra: unknown) => Promise<ToolResult>;
}

const CSV = { data: Buffer.from("a,b\n"), contentType: "text/csv", exceededLimit: false, sizeBytes: 4 };

// Calls the handler directly, so zod defaults do not apply.
function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
    getBytes: vi.fn().mockResolvedValue(CSV),
  };
  const ctx: RequestContext = { client: client as unknown as ElnoraApiClient, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  const expectNoCall = () => {
    for (const method of Object.values(client)) expect(method).not.toHaveBeenCalled();
  };
  return { client, tools, invoke, expectNoCall };
}

const ORG_ID = "d1ff6d88-f3e6-465e-b1d6-89cd840b1dc5";
const ROUTINE_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const FOLDER_ID = "c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f";
const SAVE_ROUTINE = "It waits until its owner clicks Save routine in Elnora under Settings > Routines.";

describe("elnora_credits_usage filters", () => {
  it.each([
    ["summary with a model filter", { action: "summary", model: "gpt" }, "model"],
    ["summary with a preset window", { action: "summary", range: "today" }, "range"],
    ["summary with a member filter", { action: "summary", userId: 12 }, "userId"],
    ["events with a time zone", { action: "events", tz: "Europe/Tallinn" }, "tz"],
    ["events with a category filter", { action: "events", category: "models" }, "category"],
    ["eventsCsv with a row limit", { action: "eventsCsv", limit: 5 }, "limit"],
  ])("%s is refused, not ignored", async (_title, args, name) => {
    const { invoke, expectNoCall } = makeServerWithSpyClient();
    const result = await invoke("elnora_credits_usage", args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      `Error: '${name}' does not work with action '${args.action}'. Use action 'query' for totals or 'activity' for rows.`,
    );
    expectNoCall();
  });

  it("summary sends only its own parameters", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const own = { from: "2026-01-01", to: "2026-02-01", granularity: "day", groupBy: "kind", tz: "Europe/Tallinn" };
    await invoke("elnora_credits_usage", { action: "summary", ...own });
    expect(client.get).toHaveBeenCalledWith("/usage/summary", own);
  });

  it("events sends only its own parameters", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const window = { from: "2026-01-01", to: "2026-02-01" };
    await invoke("elnora_credits_usage", { action: "events", ...window, cursor: "abc", limit: 50 });
    expect(client.get).toHaveBeenCalledWith("/usage/events", { ...window, cursor: "abc", limit: 50 });
    await invoke("elnora_credits_usage", { action: "eventsCsv", ...window });
    expect(client.getBytes).toHaveBeenCalledWith("/usage/events.csv", window, expect.any(Number));
  });

  it.each([
    ["query", "/usage/query"],
    ["activity", "/usage/activity"],
    ["myQuery", "/usage/me/query"],
    ["myActivity", "/usage/me/activity"],
  ])("tz reaches %s", async (action, path) => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_credits_usage", { action, tz: "Europe/Tallinn", userId: 12 });
    expect(client.get).toHaveBeenCalledWith(path, { tz: "Europe/Tallinn", member: 12 });
  });

  it.each([
    ["queryCsv", "/usage/query.csv"],
    ["activityCsv", "/usage/activity.csv"],
    ["myQueryCsv", "/usage/me/query.csv"],
    ["myActivityCsv", "/usage/me/activity.csv"],
  ])("tz reaches %s", async (action, path) => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_credits_usage", { action, tz: "Europe/Tallinn" });
    expect(client.getBytes).toHaveBeenCalledWith(path, { tz: "Europe/Tallinn" }, expect.any(Number));
  });

  it("names the groupings that exist, and says what a missing limit means", () => {
    const { tools } = makeServerWithSpyClient();
    const { description, inputSchema } = tools["elnora_credits_usage"];
    expect(inputSchema.shape.by.description).toContain("paid_by, paid_from or outcome");
    expect(inputSchema.shape.by.description).not.toContain("service");
    expect(inputSchema.shape.groupBy.description).toContain("category, kind, biller, item, member or task");
    expect(description).toContain("a limit that is left out means no limit");
  });
});

describe("elnora_routines edits", () => {
  it.each([
    ["name", { commandName: "daily" }],
    ["hint", { commandHint: "Runs the report" }],
  ])("update with a command %s is refused before any call", async (_field, args) => {
    const { invoke, expectNoCall } = makeServerWithSpyClient();
    const result = await invoke("elnora_routines", { action: "update", routineId: ROUTINE_ID, name: "Daily", ...args });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Error: commandName and commandHint can only be set on create. Change them in the Elnora web app.",
    );
    expectNoCall();
  });

  it("create says that the owner must save the routine", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValue({ id: ROUTINE_ID, status: "draft", approvedVersion: null, latestVersion: 1 });
    const body = { name: "Report", instructions: "Write it", triggerKind: "command", commandName: "report", commandHint: "Writes it" };
    const result = await invoke("elnora_routines", { action: "create", ...body });
    expect(client.post).toHaveBeenCalledWith("/routines", body);
    expect(JSON.parse(result.content[0].text)).toEqual({
      id: ROUTINE_ID,
      status: "draft",
      latestVersion: 1,
      pendingApproval: SAVE_ROUTINE,
    });
  });

  it("update and get say that a newer version waits", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const routine = { id: ROUTINE_ID, status: "active", approvedVersion: 1, latestVersion: 2 };
    client.patch.mockResolvedValue(routine);
    client.get.mockResolvedValue(routine);
    for (const args of [{ action: "update", name: "Daily" }, { action: "get" }]) {
      const result = await invoke("elnora_routines", { routineId: ROUTINE_ID, ...args });
      expect(JSON.parse(result.content[0].text)).toEqual({ ...routine, pendingApproval: SAVE_ROUTINE });
    }
  });

  it.each([
    ["whose newest version runs", { id: ROUTINE_ID, approvedVersion: 2, latestVersion: 2 }],
    ["without saved versions", { id: ROUTINE_ID, approvedVersion: null, latestVersion: 0 }],
    ["without version fields", { id: ROUTINE_ID }],
  ])("adds no note to a routine %s", async (_title, routine) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue(routine);
    const result = await invoke("elnora_routines", { action: "get", routineId: ROUTINE_ID });
    expect(result.content[0].text).not.toContain("pendingApproval");
  });

  it.each([true, false])("orgSetEnabled answers with the new value: %s", async (enabled) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.put.mockResolvedValue(null);
    const result = await invoke("elnora_routines", { action: "orgSetEnabled", enabled });
    expect(client.put).toHaveBeenCalledWith("/routines/organization", { enabled });
    expect(JSON.parse(result.content[0].text)).toEqual({ enabled });
  });

  it("the description says that edits wait and that runNow uses credits", () => {
    const { tools } = makeServerWithSpyClient();
    const { description, inputSchema } = tools["elnora_routines"];
    expect(description).toContain(SAVE_ROUTINE);
    expect(description).toContain("runNow uses credits");
    expect(inputSchema.shape.commandName.description).toContain("(create only)");
    expect(inputSchema.shape.commandHint.description).toContain("(create only)");
  });
});

describe("elnora_design logo", () => {
  it("refuses a logo that cannot fit in a request", () => {
    const { tools } = makeServerWithSpyClient();
    const accepts = (length: number) =>
      tools["elnora_design"].inputSchema.safeParse({ action: "uploadLogo", mime: "image/png", data: "A".repeat(length) }).success;
    expect(accepts(1_000_000)).toBe(true);
    expect(accepts(1_000_001)).toBe(false);
  });
});

describe("organization tools", () => {
  it.each([
    ["no term", {}],
    ["one letter", { query: "a" }],
    ["one letter and spaces", { q: "  a " }],
  ])("directory asks for a search term instead of returning an empty list: %s", async (_title, args) => {
    const { invoke, expectNoCall } = makeServerWithSpyClient();
    const result = await invoke("elnora_orgs_directory", { orgId: ORG_ID, ...args });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Error: Give at least 2 characters of a name or e-mail. To list members use elnora_orgs_members (not every role may).",
    );
    expectNoCall();
  });

  it("directory searches with query or q", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    for (const args of [{ query: "ada" }, { q: " ada " }]) {
      await invoke("elnora_orgs_directory", { orgId: ORG_ID, ...args });
      expect(client.get).toHaveBeenLastCalledWith(`/organizations/${ORG_ID}/members/directory`, { q: "ada" });
    }
  });

  it("setDefault confirms the change", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.put.mockResolvedValue(null); // the platform answers without a body
    const result = await invoke("elnora_orgs_setDefault", { orgId: ORG_ID });
    expect(JSON.parse(result.content[0].text)).toEqual({ defaultSet: true, orgId: ORG_ID });
  });

  it("orgs_update has no description field and needs a name", async () => {
    const { client, tools, invoke } = makeServerWithSpyClient();
    const { inputSchema, description } = tools["elnora_orgs_update"];
    expect(inputSchema.shape).not.toHaveProperty("description");
    expect(description).not.toContain("description");
    expect(inputSchema.safeParse({ orgId: ORG_ID }).success).toBe(false);
    await invoke("elnora_orgs_update", { orgId: ORG_ID, name: "New name" });
    expect(client.put).toHaveBeenCalledWith(`/organizations/${ORG_ID}`, { name: "New name" });
  });

  it("orgs_export says who gets an e-mail", () => {
    const { tools } = makeServerWithSpyClient();
    expect(tools["elnora_orgs_export"].description).toContain("A request e-mails every Owner of the organization.");
  });
});

describe("library, feedback and search inputs", () => {
  it("a library folder is created inside its parent", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_library_createFolder", { orgId: ORG_ID, name: "Assays", parent: FOLDER_ID });
    expect(client.post).toHaveBeenCalledWith(`/organizations/${ORG_ID}/library/folders`, {
      name: "Assays",
      parentFolderId: FOLDER_ID,
    });
  });

  it.each([
    ["elnora_library_createFolder", { orgId: ORG_ID }],
    ["elnora_library_renameFolder", { orgId: ORG_ID, folderId: FOLDER_ID }],
  ])("%s takes names up to 100 characters", (name, args) => {
    const { tools } = makeServerWithSpyClient();
    const accepts = (length: number) => tools[name].inputSchema.safeParse({ ...args, name: "a".repeat(length) }).success;
    expect(accepts(100)).toBe(true);
    expect(accepts(101)).toBe(false);
  });

  it("feedback sends its type", async () => {
    const { client, tools, invoke } = makeServerWithSpyClient();
    const feedback = { title: "Dark mode", description: "Please add it" };
    await invoke("elnora_feedback_submit", { ...feedback, type: "Feature" });
    expect(client.post).toHaveBeenCalledWith("/feedback", { ...feedback, type: "Feature" });

    const { inputSchema } = tools["elnora_feedback_submit"];
    expect(inputSchema.safeParse(feedback).data).toEqual({ ...feedback, type: "Bug" });
    expect(inputSchema.safeParse({ ...feedback, type: "Praise" }).success).toBe(false);
    expect(inputSchema.safeParse({ ...feedback, title: "a".repeat(101) }).success).toBe(false);
  });

  it("file-content search offers no project filter", async () => {
    const { client, tools, invoke } = makeServerWithSpyClient();
    expect(tools["elnora_search_fileContent"].inputSchema.shape).not.toHaveProperty("projectId");
    await invoke("elnora_search_fileContent", { query: "buffer", page: 1, pageSize: 25 });
    expect(client.get).toHaveBeenCalledWith("/search/file-content", { q: "buffer", page: 1, pageSize: 25 });
  });
});

describe("elnora_connections", () => {
  const update = { action: "update", scope: "user", connectionId: "conn-1" };

  it("a new address on an existing connection is refused before any call", async () => {
    const { invoke, expectNoCall } = makeServerWithSpyClient();
    const result = await invoke("elnora_connections", { ...update, url: "https://mcp.example.com/mcp" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Error: The address of a connection cannot be changed. Create a new connection for the new address.",
    );
    expectNoCall();
  });

  it("rest is not offered as a transport", () => {
    const { tools } = makeServerWithSpyClient();
    const accepts = (transport: string) =>
      tools["elnora_connections"].inputSchema.safeParse({ action: "create", transport }).success;
    expect(["streamable_http", "http", "sse"].every(accepts)).toBe(true);
    expect(accepts("rest")).toBe(false);
  });

  it.each(["name", "secretId"])("%s is at most 64 characters, like on the platform", (field) => {
    const { tools } = makeServerWithSpyClient();
    const accepts = (length: number) =>
      tools["elnora_connections"].inputSchema.safeParse({ ...update, [field]: "a".repeat(length) }).success;
    expect(accepts(64)).toBe(true);
    expect(accepts(65)).toBe(false);
  });

  it("secretId is refused on create", async () => {
    const { invoke, expectNoCall } = makeServerWithSpyClient();
    const result = await invoke("elnora_connections", {
      action: "create",
      scope: "user",
      name: "My MCP",
      url: "https://mcp.example.com/mcp",
      secretId: "saved-1",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Error: secretId can only be set with action 'update', after the connection exists.",
    );
    expectNoCall();
  });

  it.each([
    ["name", { name: "New name" }],
    ["transport", { transport: "sse" }],
    ["headers", { headers: { "X-Team": "assays" } }],
    ["allowedTools", { allowedTools: ["search"] }],
  ])("secretId is refused next to %s", async (_field, change) => {
    const { invoke, expectNoCall } = makeServerWithSpyClient();
    const result = await invoke("elnora_connections", { ...update, secretId: "saved-1", ...change });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error: Send secretId alone, without other changes.");
    expectNoCall();
  });

  it.each(["saved-1", ""])("secretId alone is sent: '%s'", async (secretId) => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_connections", { ...update, secretId });
    expect(client.patch).toHaveBeenCalledWith("/mcp/connections/conn-1", { secretId }, { params: { scope: "user" } });
  });
});

describe("hints of the combined tools", () => {
  it.each([
    "elnora_credits_usage",
    "elnora_routines",
    "elnora_design",
    "elnora_skills",
    "elnora_sources",
    "elnora_connections",
  ])("combined tools that can delete say so: %s", (name) => {
    const { tools } = makeServerWithSpyClient();
    expect(tools[name].annotations.destructiveHint).toBe(true);
  });

  it("elnora_models says who gets an e-mail", () => {
    const { tools } = makeServerWithSpyClient();
    expect(tools["elnora_models"].description).toContain("createBudgetRequest e-mails the approvers.");
  });
});
