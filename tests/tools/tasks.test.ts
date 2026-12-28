import { describe, it, expect, vi } from "vitest";
import type { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES, CHARACTER_LIMIT } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

type ToolResult = { content: { text: string }[]; isError?: boolean };
type RegisteredTool = {
  description: string;
  inputSchema: z.ZodObject;
  annotations: { destructiveHint: boolean };
  handler: (args: unknown, extra: unknown) => Promise<ToolResult>;
};

function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    getPresignedBytes: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue({}),
  };
  const ctx: RequestContext = { client: client as unknown as ElnoraApiClient, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  return { client, server, tools, invoke };
}

const TASK_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const ATTACHMENT_ID = "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e";

interface Message {
  id: string;
  role: string;
  content: string;
  metadata?: Record<string, unknown> | null;
}

function makeMessages(count: number, contentLength: number): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i + 1}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: "x".repeat(contentLength),
    metadata: null,
  }));
}

/** Like the platform: the newest `limit` messages before the cursor, oldest first. */
function serveMessages(all: Message[]) {
  return async (_path: string, params: Record<string, string | number | undefined>) => {
    const end = params.cursor === undefined ? all.length : Number(params.cursor);
    const start = Math.max(0, end - Number(params.limit));
    return { items: all.slice(start, end), nextCursor: start > 0 ? String(start) : null, hasMore: start > 0 };
  };
}

describe("elnora_tasks_messages", () => {
  it("a long page keeps the newest messages and a cursor that continues", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const all = makeMessages(50, 5_000);
    client.get.mockImplementation(serveMessages(all));

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const result = await invoke("elnora_tasks_messages", { taskId: TASK_ID, limit: 50, cursor });
      expect(result.content[0].text.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
      const page = JSON.parse(result.content[0].text);
      const ids = page.items.map((m: Message) => m.id);
      if (pages === 0) expect(ids.at(-1)).toBe("m50");
      seen.unshift(...ids);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 50);

    expect(seen).toEqual(all.map((m) => m.id));
  });

  it("asks once for a page that fits, and measures what the caller asked for", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockImplementation(serveMessages(makeMessages(50, 5_000)));

    const result = await invoke("elnora_tasks_messages", { taskId: TASK_ID, limit: 50, fields: "id,role" });

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.content[0].text).items).toHaveLength(50);
  });

  it("shortens one message that is too large instead of dropping it", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockImplementation(serveMessages(makeMessages(2, 150_000)));

    const result = await invoke("elnora_tasks_messages", { taskId: TASK_ID, limit: 50 });

    expect(result.content[0].text.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
    const page = JSON.parse(result.content[0].text);
    expect(page.items.map((m: Message) => m.id)).toEqual(["m2"]);
    expect(page.nextCursor).toBe("1");
    const [, kept, cut] = /^(x+)\n\[message cut, (\d+) more characters\]$/.exec(page.items[0].content) ?? [];
    expect(kept.length + Number(cut)).toBe(150_000);
    expect(kept.length).toBeGreaterThan(90_000);
  });

  it("drops large metadata before content, and keeps its status", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const [message] = makeMessages(1, 5_000);
    message.metadata = { status: "completed", steps: "y".repeat(120_000) };
    client.get.mockImplementation(serveMessages([message]));

    const result = await invoke("elnora_tasks_messages", { taskId: TASK_ID, limit: 50 });

    expect(JSON.parse(result.content[0].text).items).toEqual([
      { id: "m1", role: "user", content: message.content, metadata: { status: "completed" }, truncatedFields: ["metadata"] },
    ]);
  });
});

describe("the run details of a message", () => {
  const metadata = { status: "completed", stop_reason: "limit", sources: [{ id: "s" }], usage: { calls: 3 }, activity: [{ kind: "tool" }] };
  const reply = { id: "m1", role: "assistant", content: "4.76", metadata };
  const answers = {
    elnora_tasks_messages: { items: [reply], hasMore: false },
    elnora_tasks_get: { id: TASK_ID, messages: [reply] },
  };

  it.each(Object.entries(answers))("%s leaves out usage and activity unless the full form is asked for", async (name, answer) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue(answer);
    const read = async (args: Record<string, unknown>) => {
      const parsed = JSON.parse((await invoke(name, { taskId: TASK_ID, limit: 50, includeMessages: true, ...args })).content[0].text);
      return (parsed.items ?? parsed.messages)[0].metadata;
    };

    expect(await read({})).toEqual({ status: "completed", stop_reason: "limit", sources: [{ id: "s" }] });
    expect(await read({ compact: false })).toEqual(metadata);
  });
});

describe("elnora_tasks_get", () => {
  it("says that the messages were left out, instead of an empty list", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ id: TASK_ID, messageCount: 4, messages: [] });

    const result = await invoke("elnora_tasks_get", { taskId: TASK_ID, includeMessages: false });

    expect(JSON.parse(result.content[0].text)).toEqual({ id: TASK_ID, messageCount: 4, messagesOmitted: true });
  });

  it("says so also when the caller names the fields to keep", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ id: TASK_ID, title: "Plate", messages: [] });

    const result = await invoke("elnora_tasks_get", { taskId: TASK_ID, includeMessages: false, fields: "id,messages" });

    expect(JSON.parse(result.content[0].text)).toEqual({ id: TASK_ID, messagesOmitted: true });
  });

  it("a task with a long conversation keeps the newest message", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ id: TASK_ID, title: "Long", isRunning: false, messages: makeMessages(50, 5_000) });

    const result = await invoke("elnora_tasks_get", { taskId: TASK_ID, includeMessages: true });

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(result.content[0].text.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
    const task = JSON.parse(result.content[0].text);
    expect(task).toMatchObject({ id: TASK_ID, isRunning: false, truncated: true });
    expect(task.messages.length).toBeGreaterThan(15);
    expect(task.messages.at(-1).id).toBe("m50");
    expect(task.hint).toBe(`${50 - task.messages.length} older messages were left out. Read them with elnora_tasks_messages.`);
  });

  it("shortens the newest message when it is too large alone", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ id: TASK_ID, isRunning: true, messages: makeMessages(2, 150_000) });

    const result = await invoke("elnora_tasks_get", { taskId: TASK_ID, includeMessages: true });

    expect(result.content[0].text.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
    const task = JSON.parse(result.content[0].text);
    expect(task.isRunning).toBe(true);
    expect(task.messages.map((m: Message) => m.id)).toEqual(["m2"]);
    expect(task.messages[0].content).toMatch(/x\n\[message cut, \d+ more characters\]$/);
    expect(task.hint).toMatch(/^1 older message/);
  });
});

describe("elnora_tasks_attachmentContent", () => {
  const LINK = "https://bucket.s3.amazonaws.com/attachment?X-Amz-Signature=made-up-signature";

  function download(data: Buffer, exceededLimit = false) {
    return { data, contentType: "text/markdown", headers: {}, exceededLimit, sizeBytes: exceededLimit ? 6_000_000 : data.byteLength };
  }

  it("attachmentContent returns the bytes and never the link", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ downloadUrl: LINK });
    client.getPresignedBytes.mockResolvedValue(download(Buffer.from("# Protocol")));

    const result = await invoke("elnora_tasks_attachmentContent", { taskId: TASK_ID, attachmentId: ATTACHMENT_ID });

    expect(client.get).toHaveBeenCalledWith(`/tasks/${TASK_ID}/attachments/${ATTACHMENT_ID}/content`);
    expect(client.getPresignedBytes).toHaveBeenCalledWith(LINK, 5 * 1024 * 1024);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      taskId: TASK_ID,
      attachmentId: ATTACHMENT_ID,
      encoding: "utf8",
      content: "# Protocol",
    });
    expect(result.content[0].text).not.toMatch(/amazonaws|made-up-signature/);
  });

  it("over 5 MB returns a hint, not the link", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ downloadUrl: LINK });
    client.getPresignedBytes.mockResolvedValue(download(Buffer.alloc(0), true));

    const result = await invoke("elnora_tasks_attachmentContent", { taskId: TASK_ID, attachmentId: ATTACHMENT_ID });

    expect(JSON.parse(result.content[0].text)).toMatchObject({ truncated: true, sizeBytes: 6_000_000 });
    expect(result.content[0].text).not.toMatch(/amazonaws|made-up-signature/);
  });

  it("says so when the platform sends no link", async () => {
    const { client, invoke } = makeServerWithSpyClient();

    const result = await invoke("elnora_tasks_attachmentContent", { taskId: TASK_ID, attachmentId: ATTACHMENT_ID });

    expect(result).toMatchObject({ isError: true, content: [{ text: "Error: This attachment has no content to download." }] });
    expect(client.getPresignedBytes).not.toHaveBeenCalled();
  });
});

describe("task tool inputs", () => {
  it("refuses 9 task ids and a 101-character title", () => {
    const { tools } = makeServerWithSpyClient();
    const accepts = (name: string, args: unknown) => tools[name].inputSchema.safeParse(args).success;

    expect(accepts("elnora_tasks_list", { ids: Array(8).fill(TASK_ID) })).toBe(true);
    expect(accepts("elnora_tasks_list", { ids: Array(9).fill(TASK_ID) })).toBe(false);
    expect(accepts("elnora_tasks_create", { title: "t".repeat(100) })).toBe(true);
    expect(accepts("elnora_tasks_create", { title: "t".repeat(101) })).toBe(false);
    expect(accepts("elnora_protocols_generate", { description: "PCR of a 2 kb insert", title: "t".repeat(100) })).toBe(true);
    expect(accepts("elnora_protocols_generate", { description: "PCR of a 2 kb insert", title: "t".repeat(101) })).toBe(false);
  });

  it("renderedConfirm has no extract field", () => {
    const { tools } = makeServerWithSpyClient();
    expect(tools.elnora_tasks_renderedConfirm.inputSchema.shape).not.toHaveProperty("extract");
  });

  it("protocols_generate has no project field", () => {
    const { tools } = makeServerWithSpyClient();
    expect(tools.elnora_protocols_generate.inputSchema.shape).not.toHaveProperty("project");
  });

  it.each([
    ["elnora_tasks_create", { title: "T", message: "Hello" }],
    ["elnora_protocols_generate", { description: "PCR of a 2 kb insert" }],
  ])("%s: a failed first message shows the platform's reason", async (name, args) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValue({ id: TASK_ID });
    client.sendMessage.mockRejectedValue(
      Object.assign(new Error("Request failed with status code 400"), {
        isAxiosError: true,
        response: { status: 400, data: { message: "Not enough credits" } },
      }),
    );

    const result = await invoke(name, args);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: expect.stringMatching(/^Task created but .*Not enough credits/),
      taskId: TASK_ID,
    });
  });
});

describe("tools that stop everything when the id is left out", () => {
  /** Calls through the protocol, so that the input rules apply. */
  async function call(name: string, args: Record<string, unknown>) {
    const { client, server } = makeServerWithSpyClient();
    client.get.mockResolvedValue({ agents: [{ address: "a1", status: "busy" }, { address: "a2", status: "busy" }] });
    const caller = new Client({ name: "test", version: "1.0.0" });
    const [callerTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await caller.connect(callerTransport);
      const result = (await caller.callTool({ name, arguments: { taskId: TASK_ID, ...args } })) as ToolResult;
      return { client, result };
    } finally {
      await caller.close();
      await server.close();
    }
  }

  it.each([
    ["elnora_tasks_stopAgents", { agentId: "" }, "agentId"],
    ["elnora_tasks_stopAgents", { agentID: "a1" }, "agentID"],
    ["elnora_tasks_cancelJobs", { jobId: "" }, "jobId"],
    ["elnora_tasks_cancelJobs", { job_id: "j1" }, "job_id"],
  ])("%s refuses %j", async (name, args, field) => {
    const { client, result } = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(field);
    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
  });

  it.each([
    ["elnora_tasks_stopAgents", { agentId: "a1" }, [[`/tasks/${TASK_ID}/agents/stop`, { address: "a1" }]]],
    [
      "elnora_tasks_stopAgents",
      { compact: false, fields: "stoppedCount" },
      [[`/tasks/${TASK_ID}/agents/stop`, { address: "a1" }], [`/tasks/${TASK_ID}/agents/stop`, { address: "a2" }]],
    ],
    ["elnora_tasks_cancelJobs", { jobId: "j1" }, [[`/tasks/${TASK_ID}/jobs/cancel`, { ids: ["j1"] }]]],
    ["elnora_tasks_cancelJobs", {}, [[`/tasks/${TASK_ID}/jobs/cancel`, {}]]],
  ])("%s still works with %j", async (name, args, calls) => {
    const { client, result } = await call(name, args);
    expect(result.isError).toBeFalsy();
    expect(client.post.mock.calls).toEqual(calls);
  });
});

describe("hints for the caller", () => {
  it.each([
    "elnora_tasks_cancel",
    "elnora_tasks_stopAgents",
    "elnora_tasks_cancelJobs",
    "elnora_folders_breakInheritance",
    "elnora_folders_narrowCascade",
  ])("%s is marked destructive", (name) => {
    const { tools } = makeServerWithSpyClient();
    expect(tools[name].annotations.destructiveHint).toBe(true);
  });

  it.each(["elnora_tasks_send", "elnora_tasks_create", "elnora_protocols_generate"])("%s says that a run costs credits", (name) => {
    const { tools } = makeServerWithSpyClient();
    expect(tools[name].description).toMatch(/starts a paid agent run \(uses credits\)/i);
  });
});
