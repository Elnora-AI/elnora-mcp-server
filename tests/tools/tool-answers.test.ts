import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

type ToolResult = { content: { text: string }[]; isError?: boolean };
type Registered = {
  description: string;
  annotations: { destructiveHint?: boolean };
  inputSchema: { shape: Record<string, { description?: string }>; safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } };
  handler: (args: unknown, extra: unknown) => Promise<ToolResult>;
};
function make() {
  const client = {
    get: vi.fn().mockResolvedValue({}), post: vi.fn().mockResolvedValue({}), put: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}), getWithHeaders: vi.fn(), getBytes: vi.fn(), getPresignedBytes: vi.fn(),
    getBytesFollowingTrustedStorageRedirect: vi.fn(),
    putPresignedBytes: vi.fn().mockResolvedValue(undefined), sendMessage: vi.fn().mockResolvedValue({}), stopOnRateLimit: vi.fn(),
  };
  const ctx: RequestContext = { client: client as unknown as ElnoraApiClient, clientId: "t", scopes: ALL_SCOPES };
  const tools = (createElnoraServer(() => ctx) as unknown as { _registeredTools: Record<string, Registered> })._registeredTools;
  return { client, tools, invoke: (name: string, args: Record<string, unknown>) => tools[name].handler(args, {}) };
}
const json = (r: ToolResult) => JSON.parse(r.content[0].text);
const ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", V = "db025baa-3d6d-4c32-8e0b-b15bc1b827b7";
const axiosError = (status?: number, code?: string, data: unknown = {}) =>
  Object.assign(new Error(`failed ${status ?? code}`), { isAxiosError: true, code, ...(status ? { response: { status, headers: {}, data } } : {}) });

describe("presigned uploads name the Content-Type the link was signed for", () => {
  const init = { fileId: ID, versionId: V, uploadUrl: "https://files.s3.amazonaws.com/x" };
  it.each([
    ["elnora_files_upload", { fileName: "reads.fastq.gz", fileSizeBytes: 900000 }],
    ["elnora_folders_upload", { folderId: ID, fileName: "reads.fastq.gz", fileSizeBytes: 900000 }],
    ["elnora_tasks_renderedUpload", { taskId: ID, fileName: "reads.fastq.gz" }],
  ])("%s", async (name, args) => {
    const { client, tools, invoke } = make();
    client.post.mockResolvedValue(init);
    const answer = json(await invoke(name, args));
    expect(answer.contentType).toBeTruthy();
    expect(answer.contentType).toBe(client.post.mock.calls[0][1].contentType);
    expect(tools[name].description).toContain("Content-Type");
  });
  it("tasks_renderedUpload says that a new version takes the type that is sent", () => {
    expect(make().tools["elnora_tasks_renderedUpload"].inputSchema.shape.contentType.description).toContain("new version of an existing file");
  });
  it.each([["elnora_files_uploadBatch", {}], ["elnora_folders_uploadBatch", { folderId: ID }]])("%s", async (name, extra) => {
    const { client, tools, invoke } = make();
    const failed = { status: "failed", fileName: "c.txt", error: "no" };
    client.post.mockResolvedValue({ items: [{ status: "success", data: init }, { status: "success", data: init }, failed] });
    const items = ["a.pdf", "b.csv", "c.txt"].map((fileName) => ({ fileName, fileSizeBytes: 9 }));
    const started = [
      { status: "success", data: { ...init, contentType: "application/pdf" } },
      { status: "success", data: { ...init, contentType: "text/csv" } },
      failed,
    ];
    expect(json(await invoke(name, { ...extra, items })).items).toEqual(started);
    // The names of the inner fields do not cost the ids and links of uploads that were started.
    expect(json(await invoke(name, { ...extra, items, fields: "fileId,versionId,uploadUrl,contentType" })).result.items).toEqual(started);
    expect(tools[name].description).toContain("Content-Type");
  });
});

describe("a lost answer is not a reason to send again", () => {
  const cases: [string, unknown, boolean][] = [
    ["timeout", axiosError(undefined, "ECONNABORTED"), true],
    ["reset", axiosError(undefined, "ECONNRESET"), true],
    ["500", axiosError(500), true],
    ["502", axiosError(502), true],
    ["504", axiosError(504), true],
    ["no connection", axiosError(undefined, "ECONNREFUSED"), false],
    ["409 run in progress", axiosError(409, undefined, { messages: ["busy"] }), false],
    ["503 not taken", axiosError(503, undefined, { errorCode: "AGENT_UNAVAILABLE", messages: ["Elnora is restarting."] }), false],
  ];
  it.each(cases)("%s", async (_n, error, unknown) => {
    for (const [name, args] of [
      ["elnora_tasks_create", { title: "t", message: "hello there" }],
      ["elnora_protocols_generate", { description: "a protocol for cells" }],
      ["elnora_tasks_send", { taskId: ID, message: "hello" }],
    ] as const) {
      const { client, invoke } = make();
      client.post.mockResolvedValue({ id: ID });
      client.sendMessage.mockRejectedValue(error);
      const text = (await invoke(name, args)).content[0].text;
      expect(/may have been delivered/.test(text)).toBe(unknown);
      if (unknown) expect(text).not.toMatch(/Retry with elnora_tasks_send|try again/);
      // The send tool itself has nothing to add to a clear refusal.
      if (name === "elnora_tasks_send") expect(text).not.toContain("Retry with elnora_tasks_send");
    }
  });
});

it("generate names every way a run ends", () => {
  const { tools } = make();
  expect(tools["elnora_protocols_generate"].description).toMatch(/isRunning.*partial, stop_reason or run_pause.*awaiting_input.*awaiting_approval.*error/s);
});

it("files_list says when older files were not looked at", async () => {
  const { client, tools, invoke } = make();
  client.getWithHeaders.mockResolvedValue({ data: [{ id: "1" }, { id: "2" }, { id: "3" }], headers: { "x-total-count": "3", "x-truncated": "true" } });
  const answer = json(await invoke("elnora_files_list", { page: 1, pageSize: 50 }));
  expect(answer.totalCount).toBeUndefined();
  expect(answer.hint).toContain("not all files");
  expect(tools["elnora_files_list"].description).toContain("most recently changed");
  client.getWithHeaders.mockResolvedValue({ data: [{ id: "1" }], headers: { "x-total-count": "3", "x-truncated": "true" } });
  expect(json(await invoke("elnora_files_list", { page: 1, pageSize: 1 }))).toMatchObject({ totalCount: 3, truncated: true });
});

it("tasks_create sends the time zone with the message", async () => {
  const { client, invoke } = make();
  client.post.mockResolvedValue({ id: ID });
  await invoke("elnora_tasks_create", { title: "t", message: "plan it", clientTimeZone: "Europe/Tallinn" });
  expect(client.sendMessage).toHaveBeenCalledWith(ID, "plan it", undefined, "Europe/Tallinn");
});

it("tasks_attachments points at fileReferences", () => {
  const { tools } = make();
  expect(tools["elnora_tasks_attachments"].description).toMatch(/elnora_tasks_get.*fileReferences/);
  expect(tools["elnora_tasks_attachments"].description).not.toContain("referenced by");
});

describe("base64 content is checked", () => {
  const pdf = Buffer.from("%PDF-1.4 test");
  it.each([
    "This is not base64, it is text!", "abc=def", "JVBERi0xLjQ*",
    "hello world this is my protocol",
    Buffer.from([1, 2, 3, 0xfb, 0xef, 0xbe, 1, 2, 3]).toString("base64").replace(/\+/g, " "),
  ])("refuses %s", async (content) => {
    for (const [name, args] of [
      ["elnora_files_uploadContent", { fileName: "a.pdf", content, encoding: "base64" }],
      ["elnora_bulk", { action: "filesUploadContent", concurrency: 1, uploads: [{ fileName: "a.pdf", content, encoding: "base64" }] }],
    ] as const) {
      const { client, invoke } = make();
      const r = await invoke(name, args);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("not valid base64");
      expect(client.post).not.toHaveBeenCalled();
    }
  });
  it.each([
    ["a data: URI", `data:application/pdf;base64,${pdf.toString("base64")}`],
    ["line breaks", pdf.toString("base64").replace(/(.{8})/g, "$1\n")],
    ["indented lines", `\n  ${pdf.toString("base64").replace(/(.{8})/g, "$1 \r\n  ")}\n`],
    ["URL-safe, no padding", pdf.toString("base64url")],
  ])("takes %s", async (_n, content) => {
    const { client, invoke } = make();
    client.post.mockResolvedValue({ fileId: ID, versionId: V, uploadUrl: "u" });
    await invoke("elnora_files_uploadContent", { fileName: "a.pdf", content, encoding: "base64" });
    expect(client.putPresignedBytes).toHaveBeenCalledWith("u", pdf, "application/pdf");
  });
});

it.each([
  [503, {}],
  [403, { messages: ["Connect your account to save here."] }],
])("a failed confirm (%s) keeps the ids and does not claim that the bytes are stored", async (status, data) => {
  const { client, invoke } = make();
  client.post.mockResolvedValueOnce({ fileId: ID, versionId: V, uploadUrl: "u" }).mockRejectedValueOnce(axiosError(status, undefined, data));
  const r = await invoke("elnora_files_uploadContent", { fileName: "a.md", content: "x", encoding: "utf8" });
  expect(r.isError).toBe(true);
  expect(json(r)).toMatchObject({ fileId: ID, versionId: V, error: expect.stringContaining("elnora_files_confirmUpload") });
  expect(json(r).error).toContain("upload again");
  expect(json(r).error).not.toContain("are stored");
});

it("the short catalogue keeps the main rates and the unit prices, and a long one stays whole", async () => {
  const { client, invoke } = make();
  client.get.mockResolvedValue({ models: [{ id: "m", name: "M", enabled: true, price_from: true, rates: { input: 3, output: 15, web_search: 0.01 }, unit_prices: ["$0.04/image"], host_prices: [{}] }] });
  const answer = json(await invoke("elnora_models", { action: "catalogue" }));
  // web_search has another unit than the hint names.
  expect(answer.models[0].rates).toEqual({ input: 3, output: 15 });
  expect(answer.models[0].unitPrices).toEqual(["$0.04/image"]);
  expect(answer.hint).toContain("compact=false");

  const model = {
    id: "some-maker/model-12.5-preview", name: "Some Maker: Model 12.5", author: "some-maker", enabled: false,
    classes: ["chat", "reasoning", "vision_in"], context_length: 1000000, zdr: false, roads: ["direct", "openrouter"], price_from: false,
    off_reasons: ["zdr"], unit_prices: [],
    rates: { input: "10", output: "50", cache_read: "0.25", cache_write: "12.5", cache_write_1h: "20", web_search: "0.01" },
  };
  client.get.mockResolvedValue({ models: Array.from({ length: 315 }, () => model) });
  const long = json(await invoke("elnora_models", { action: "catalogue" }));
  expect(long.models).toHaveLength(315);
  expect(long.hint).toContain("compact=false");
});

it.each([
  ["elnora_files_content", { fileId: ID }],
  ["elnora_files_versionContent", { fileId: ID, versionId: V }],
  ["elnora_files_download", { fileId: ID }],
  ["elnora_tasks_attachmentContent", { taskId: ID, attachmentId: V }],
  ["elnora_orgs_export", { action: "download", orgId: ID, jobId: V }],
  ["elnora_credits_usage", { action: "queryCsv" }],
])("%s does not cut the file in its answer", async (name, args) => {
  const { client, invoke } = make();
  const file = { data: Buffer.alloc(150_000, "a"), contentType: "text/csv", headers: {}, exceededLimit: false, sizeBytes: 150_000 };
  client.get.mockResolvedValue({ downloadUrl: "https://storage.example/file" });
  for (const read of [client.getBytes, client.getPresignedBytes, client.getBytesFollowingTrustedStorageRedirect]) read.mockResolvedValue(file);

  const answer = json(await invoke(name, args));

  expect(answer.truncated).toBeUndefined();
  expect((answer.content ?? answer.csv).length).toBeGreaterThanOrEqual(150_000);
});

describe("usage: limit and cursor", () => {
  it.each(["query", "queryCsv", "activityCsv", "myQuery", "myQueryCsv", "myActivityCsv"])("%s refuses limit and cursor", async (action) => {
    for (const extra of [{ limit: 3 }, { cursor: "c" }]) {
      const { client, invoke } = make();
      const r = await invoke("elnora_credits_usage", { action, ...extra });
      expect(r.isError).toBe(true);
      expect(client.get).not.toHaveBeenCalled();
      expect(client.getBytes).not.toHaveBeenCalled();
    }
  });
  it("query takes top, and still maps member and by", async () => {
    const { client, tools, invoke } = make();
    expect(tools["elnora_credits_usage"].inputSchema.safeParse({ action: "query", top: 3 }).data).toMatchObject({ top: 3 });
    await invoke("elnora_credits_usage", { action: "query", groupBy: "model", userId: 7, top: 3 });
    expect(client.get).toHaveBeenCalledWith("/usage/query", { by: "model", groupBy: "model", member: 7, top: 3 });
  });
});

describe("usage: top", () => {
  it.each(["summary", "events", "eventsCsv", "activity", "activityCsv", "myActivity", "myActivityCsv"])("%s refuses top", async (action) => {
    const { client, invoke } = make();
    const r = await invoke("elnora_credits_usage", { action, top: 3 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("'top' does not work");
    expect(client.get).not.toHaveBeenCalled();
    expect(client.getBytes).not.toHaveBeenCalled();
  });
});

it("a saved view's filters are described as lists", () => {
  const { tools } = make();
  expect(tools["elnora_credits_usage"].inputSchema.shape.querySpec.description).toContain('"category":["research"]');
});

it("no paging or limits that the platform ignores", () => {
  const { tools } = make();
  expect(Object.keys(tools["elnora_files_versions"].inputSchema.shape)).not.toContain("page");
  expect(tools["elnora_files_search"].inputSchema.safeParse({ limit: 51 }).success).toBe(false);
  expect(tools["elnora_files_searchAttachments"].inputSchema.safeParse({ limit: 51 }).success).toBe(false);
});

it("tasks_update takes only real statuses and warns", () => {
  const { tools } = make();
  const t = tools["elnora_tasks_update"];
  expect(t.inputSchema.safeParse({ taskId: ID, status: "done" }).success).toBe(false);
  expect(t.inputSchema.safeParse({ taskId: ID, status: "completed" }).success).toBe(true);
  expect(t.annotations.destructiveHint).toBe(true);
});

it("an empty file says so", async () => {
  const { client, invoke } = make();
  client.get.mockResolvedValue({ downloadUrl: "https://files.s3.amazonaws.com/x" });
  client.getPresignedBytes.mockResolvedValue({ data: Buffer.alloc(0), contentType: "text/plain", headers: {}, exceededLimit: false, sizeBytes: 0 });
  expect(json(await invoke("elnora_files_content", { fileId: ID })).hint).toBe("The file is empty.");
});

it("files_run says that it uses credits", () => {
  expect(make().tools["elnora_files_run"].description).toContain("credits");
});
