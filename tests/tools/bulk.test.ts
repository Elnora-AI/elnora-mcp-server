import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

type ToolResult = { content: { text: string }[]; isError?: boolean };

function makeServerWithSpyClient() {
  const client = {
    post: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue(null),
    putPresignedBytes: vi.fn().mockResolvedValue(undefined),
    stopOnRateLimit: vi.fn(),
  };
  const ctx: RequestContext = { client: client as unknown as ElnoraApiClient, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tool = (server as unknown as {
    _registeredTools: Record<string, {
      handler: (args: unknown, extra: unknown) => Promise<ToolResult>;
      inputSchema: { safeParse: (value: unknown) => { success: boolean } };
    }>;
  })._registeredTools["elnora_bulk"];
  const invoke = async (args: Record<string, unknown>) => {
    const result = await tool.handler({ concurrency: 5, role: "editor", ...args }, {});
    return { ...result, text: result.content[0].text };
  };
  return { client, invoke, schema: tool.inputSchema };
}

const refused = (status: number, message = "No.") =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, headers: {}, data: { message } },
  });

const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
const uploadOf = (fileName: string, content = "a,b") => ({ fileName, content, encoding: "utf8" });
const init = { fileId: randomUUID(), versionId: randomUUID(), uploadUrl: "https://files.s3.amazonaws.com/x?X-Amz-Signature=made-up" };

describe("elnora_bulk", () => {
  it.each([
    { action: "filesArchive", input: { ids: ids(20) }, method: "del" as const },
    { action: "filesUnshare", input: { unsharePairs: ids(20).map((fileId) => ({ fileId, aceId: randomUUID() })) }, method: "del" as const },
    { action: "filesUploadContent", input: { uploads: ids(20).map((id) => uploadOf(`${id}.csv`)) }, method: "post" as const },
  ])("$action stops at the first 429 and marks the rest as not attempted", async ({ action, input, method }) => {
    const { client, invoke } = makeServerWithSpyClient();
    client[method].mockResolvedValueOnce(init).mockResolvedValueOnce(init).mockRejectedValueOnce(refused(429)).mockResolvedValue(init);

    const { text } = await invoke({ action, ...input, concurrency: 2 });
    const summary = JSON.parse(text);

    expect(client.stopOnRateLimit).toHaveBeenCalled();
    expect(client[method].mock.calls.length).toBeLessThan(10);
    expect(summary.notAttemptedCount).toBeGreaterThan(10);
    expect(summary.failedCount).toBe(1);
    expect(summary.succeededCount + summary.failedCount + summary.notAttemptedCount).toBe(20);
    expect(summary.results).toHaveLength(20);
    expect(summary.results.at(-1)).toEqual({
      id: expect.any(String),
      ok: false,
      notAttempted: true,
      error: "Not attempted: rate limit reached.",
    });
  });

  it("one failed item does not fail the call", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const targets = ids(3);
    client.del.mockResolvedValueOnce(null).mockRejectedValueOnce(refused(404, "File not found."));

    const { text, isError } = await invoke({ action: "filesArchive", ids: targets, concurrency: 1 });

    expect(isError).toBeUndefined();
    expect(JSON.parse(text)).toMatchObject({
      total: 3,
      succeededCount: 2,
      failedCount: 1,
      notAttemptedCount: 0,
      results: [
        { id: targets[0], ok: true },
        { id: targets[1], ok: false, error: "Error: Resource not found. File not found." },
        { id: targets[2], ok: true },
      ],
    });
  });

  it("every item failed sets isError", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.del.mockRejectedValue(refused(403));
    expect((await invoke({ action: "filesArchive", ids: ids(3) })).isError).toBe(true);
  });

  it("a 429 on the first item sets isError", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.del.mockRejectedValue(refused(429));
    expect((await invoke({ action: "filesArchive", ids: ids(3), concurrency: 1 })).isError).toBe(true);
    expect(client.del).toHaveBeenCalledTimes(1);
  });

  it("51 ids are refused by the schema", () => {
    const { schema } = makeServerWithSpyClient();
    expect(schema.safeParse({ action: "filesArchive", ids: ids(50) }).success).toBe(true);
    expect(schema.safeParse({ action: "filesArchive", ids: ids(51) }).success).toBe(false);
  });
});

describe("elnora_bulk filesUploadContent", () => {
  it("PUT happens before confirm", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const order: string[] = [];
    client.post.mockImplementation(async (path: string) => {
      order.push(path);
      return init;
    });
    client.putPresignedBytes.mockImplementation(async () => { order.push("PUT"); });

    await invoke({ action: "filesUploadContent", uploads: [uploadOf("a.csv")] });

    expect(order).toEqual(["/files/upload", "PUT", `/files/${init.fileId}/upload/confirm`]);
  });

  it("a failed PUT is not confirmed", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValue(init);
    client.putPresignedBytes.mockRejectedValue(new Error("Presigned upload failed with HTTP 403"));

    const { isError } = await invoke({ action: "filesUploadContent", uploads: [uploadOf("a.csv")] });

    expect(isError).toBe(true);
    expect(client.post).toHaveBeenCalledTimes(1);
  });

  it("a failed confirm gives the ids to confirm again", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValueOnce(init).mockRejectedValueOnce(refused(500));

    const { text } = await invoke({ action: "filesUploadContent", uploads: [uploadOf("a.csv")] });

    // An answer in which every item failed keeps its JSON.
    expect(JSON.parse(text).results).toEqual([
      { id: "a.csv", ok: false, error: "Error: API request failed (500). No.", fileId: init.fileId, versionId: init.versionId },
    ]);
  });

  it("refuses uploads that are over 700 KB together", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const half = "a".repeat(400 * 1024);

    const { text, isError } = await invoke({ action: "filesUploadContent", uploads: [uploadOf("a.csv", half), uploadOf("b.csv", half)] });

    expect(isError).toBe(true);
    expect(text).toContain("about 700 KB");
    expect(text).toMatch(/elnora_files_upload\b.*PUT.*elnora_files_confirmUpload/);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.putPresignedBytes).not.toHaveBeenCalled();
  });

  it("refuses an empty file and uploads the others", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValue(init);

    const { text } = await invoke({ action: "filesUploadContent", uploads: [uploadOf("empty.csv", ""), uploadOf("b.csv")] });

    expect(JSON.parse(text)).toMatchObject({ succeededCount: 1, failedCount: 1, results: [{ id: "empty.csv", ok: false }, { id: "b.csv", ok: true }] });
  });
});
