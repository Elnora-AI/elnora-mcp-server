import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { BoundedBytesResult, ElnoraApiClient } from "../../src/services/elnora-api-client.js";

type ToolResult = { content: { text: string }[]; isError?: boolean };
type FieldSchema = { safeParse: (value: unknown) => { success: boolean } };

function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    getPresignedBytes: vi.fn(),
    putPresignedBytes: vi.fn().mockResolvedValue(undefined),
  };
  const ctx: RequestContext = { client: client as unknown as ElnoraApiClient, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (server as unknown as {
    _registeredTools: Record<string, {
      handler: (args: unknown, extra: unknown) => Promise<ToolResult>;
      inputSchema: { shape: Record<string, FieldSchema> };
    }>;
  })._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  const field = (name: string, param: string) => tools[name].inputSchema.shape[param];
  return { client, invoke, field };
}

const refused = (status: number, message: string) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, headers: {}, data: { message } },
  });

const bytesOf = (data: Buffer, contentType: string): BoundedBytesResult => ({
  data,
  contentType,
  headers: {},
  exceededLimit: false,
  sizeBytes: data.byteLength,
});

const json = (result: ToolResult) => JSON.parse(result.content[0].text) as Record<string, unknown>;

const FILE_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const VERSION_ID = "db025baa-3d6d-4c32-8e0b-b15bc1b827b7";
const FOLDER_1 = "d1ff6d88-f3e6-465e-b1d6-89cd840b1dc5";
const FOLDER_2 = "c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f";
const LINK = "https://files.s3.amazonaws.com/protocol.md?X-Amz-Signature=made-up-signature";

describe("file content tools", () => {
  const tools = [
    {
      name: "elnora_files_content",
      args: { fileId: FILE_ID },
      path: `/files/${FILE_ID}/content`,
      answer: { downloadUrl: LINK, versionId: VERSION_ID },
    },
    {
      name: "elnora_files_versionContent",
      args: { fileId: FILE_ID, versionId: VERSION_ID },
      path: `/files/${FILE_ID}/versions/${VERSION_ID}/content`,
      answer: { downloadUrl: LINK },
    },
  ];

  it.each(tools)("$name returns the text and never the link", async ({ name, args, path, answer }) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValueOnce(answer);
    client.getPresignedBytes.mockResolvedValueOnce(bytesOf(Buffer.from("# Protocol"), "text/markdown"));

    const result = await invoke(name, args);

    expect(result.content[0].text).not.toMatch(/amazonaws|Signature/);
    expect(json(result)).toMatchObject({ fileId: FILE_ID, versionId: VERSION_ID, encoding: "utf8", content: "# Protocol" });
    expect(client.get).toHaveBeenCalledWith(path);
    expect(client.getPresignedBytes).toHaveBeenCalledWith(LINK, 5 * 1024 * 1024);
  });

  it.each(tools)("$name over 5 MB returns a hint, not the link", async ({ name, args, answer }) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValueOnce(answer);
    client.getPresignedBytes.mockResolvedValueOnce({
      ...bytesOf(Buffer.alloc(0), "application/pdf"),
      exceededLimit: true,
      sizeBytes: 6_000_000,
    });

    const result = await invoke(name, args);

    expect(json(result)).toMatchObject({ fileId: FILE_ID, truncated: true, sizeBytes: 6_000_000, hint: expect.any(String) });
    expect(result.content[0].text).not.toMatch(/amazonaws|Signature/);
  });

  it.each(tools)("$name reports an answer without a link as an error", async ({ name, args }) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.get.mockResolvedValueOnce({ versionId: VERSION_ID });

    const result = await invoke(name, args);

    expect(result).toMatchObject({ isError: true, content: [{ text: "Error: The platform returned no content for this file." }] });
    expect(client.getPresignedBytes).not.toHaveBeenCalled();
  });
});

describe("uploads into a Knowledge Base folder", () => {
  it.each([
    [FOLDER_1, `/folders/${FOLDER_1}/files/upload`],
    [undefined, "/files/upload"],
  ])("elnora_files_upload uses the folder route (folder %s)", async (folderId, path) => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_upload", { fileName: "plate.csv", fileSizeBytes: 12, folderId });
    expect(client.post).toHaveBeenCalledWith(path, { fileName: "plate.csv", fileSizeBytes: 12, contentType: "text/csv" });
  });

  it("uploadBatch sends each folder its own call and keeps the input order", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockImplementation(async (_path: string, body: { items: { fileName: string }[] }) => ({
      items: body.items.map((i) => ({ status: "success", data: { fileId: `id-${i.fileName}` } })),
    }));

    const result = await invoke("elnora_files_uploadBatch", {
      items: [
        { fileName: "a.csv", fileSizeBytes: 1, folderId: FOLDER_1 },
        { fileName: "b.csv", fileSizeBytes: 2 },
        { fileName: "c.csv", fileSizeBytes: 3, folderId: FOLDER_2 },
        { fileName: "d.csv", fileSizeBytes: 4, folderId: FOLDER_1 },
      ],
    });

    const sent = client.post.mock.calls.map(([path, body]) => [path, body.items.map((i: { fileName: string }) => i.fileName)]);
    expect(sent).toEqual([
      [`/folders/${FOLDER_1}/files/upload/batch`, ["a.csv", "d.csv"]],
      ["/files/upload/batch", ["b.csv"]],
      [`/folders/${FOLDER_2}/files/upload/batch`, ["c.csv"]],
    ]);
    expect(json(result).items).toEqual(
      ["a.csv", "b.csv", "c.csv", "d.csv"].map((name) => ({ status: "success", data: { fileId: `id-${name}` }, contentType: "text/csv" })),
    );
  });

  const twoFolders = {
    items: [
      { fileName: "a.csv", fileSizeBytes: 1, folderId: FOLDER_1 },
      { fileName: "b.csv", fileSizeBytes: 2, folderId: FOLDER_2 },
      { fileName: "c.csv", fileSizeBytes: 3 },
    ],
  };
  const started = { items: [{ status: "success", data: { fileId: FILE_ID } }] };

  it("a payment refusal is an error, not a list of failed items", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockRejectedValueOnce(refused(402, "Your organization is out of credits."));

    const result = await invoke("elnora_files_uploadBatch", twoFolders);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Your organization is out of credits.");
    expect(client.post).toHaveBeenCalledTimes(1);
  });

  it("one refused folder does not hide the uploads that started", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post
      .mockResolvedValueOnce(started)
      .mockRejectedValueOnce(refused(403, "No write access to this folder."))
      .mockResolvedValueOnce(started);

    const result = await invoke("elnora_files_uploadBatch", twoFolders);

    expect(result.isError).toBeUndefined();
    expect(json(result).items).toEqual([
      { ...started.items[0], contentType: "text/csv" },
      { status: "failed", fileName: "b.csv", error: "Error: Permission denied. No write access to this folder." },
      { ...started.items[0], contentType: "text/csv" },
    ]);
  });

  it.each([401, 402, 429])("a %i after the first folder stops the rest", async (status) => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValueOnce(started).mockRejectedValueOnce(refused(status, "No."));

    const result = await invoke("elnora_files_uploadBatch", twoFolders);

    expect(client.post).toHaveBeenCalledTimes(2);
    expect(json(result).items).toEqual([
      { ...started.items[0], contentType: "text/csv" },
      { status: "failed", fileName: "b.csv", error: expect.stringMatching(/^Error: /) },
      { status: "failed", fileName: "c.csv", error: "Not attempted" },
    ]);
  });

  it("returns the error itself when every folder refuses", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockRejectedValue(refused(404, "Folder not found."));

    const result = await invoke("elnora_files_uploadBatch", twoFolders);

    expect(result).toMatchObject({ isError: true, content: [{ text: "Error: Resource not found. Folder not found." }] });
    expect(client.post).toHaveBeenCalledTimes(3);
  });
});

describe("elnora_files_uploadContent", () => {
  const upload = { fileName: "notes.md", content: "# Notes", encoding: "utf8" };
  const init = { fileId: FILE_ID, versionId: VERSION_ID, uploadUrl: LINK };

  it("refuses 800 KB inline and names the other way", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const result = await invoke("elnora_files_uploadContent", { ...upload, content: "a".repeat(800 * 1024) });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("about 700 KB");
    expect(result.content[0].text).toMatch(/elnora_files_upload\b.*PUT.*elnora_files_confirmUpload/);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("uploadContent puts the bytes before it confirms", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    const order: string[] = [];
    client.post.mockImplementation(async (path: string) => {
      order.push(path);
      return init;
    });
    client.putPresignedBytes.mockImplementation(async () => { order.push("PUT"); });

    const result = await invoke("elnora_files_uploadContent", upload);

    expect(result.isError).toBeUndefined();
    expect(order).toEqual(["/files/upload", "PUT", `/files/${FILE_ID}/upload/confirm`]);
    expect(client.putPresignedBytes).toHaveBeenCalledWith(LINK, Buffer.from("# Notes"), "text/markdown");
  });

  it("a failed PUT is not confirmed", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    client.post.mockResolvedValue(init);
    client.putPresignedBytes.mockRejectedValueOnce(new Error("Presigned upload failed with HTTP 403"));

    const result = await invoke("elnora_files_uploadContent", upload);

    expect(result.isError).toBe(true);
    expect(client.post).toHaveBeenCalledTimes(1);
  });
});

describe("input rules of the file tools", () => {
  const textOp = { kind: "text.replace", from: 0, to: 2, expect: "10", insert: "20" };
  const officeOp = { kind: "office.text", part: "word/document.xml", anchor: "p:4", expect: "10 ml", insert: "" };

  it("edit refuses an operation without a kind and an empty list", () => {
    const { field } = makeServerWithSpyClient();
    const ops = field("elnora_files_edit", "ops");
    const { kind: _kind, ...withoutKind } = textOp;
    expect(ops.safeParse([textOp]).success).toBe(true);
    expect(ops.safeParse([officeOp]).success).toBe(true);
    expect(ops.safeParse([]).success).toBe(false);
    expect(ops.safeParse([withoutKind]).success).toBe(false);
    expect(ops.safeParse([{ type: "text.replace", search: "10", replace: "20" }]).success).toBe(false);
  });

  it.each([textOp, officeOp])("edit needs every field of $kind and drops none", (op) => {
    const { field } = makeServerWithSpyClient();
    const ops = field("elnora_files_edit", "ops");
    expect(ops.safeParse([op])).toMatchObject({ success: true, data: [op] });
    for (const name of Object.keys(op)) {
      const { [name as keyof typeof op]: _left, ...rest } = op;
      expect(ops.safeParse([rest]).success, `without ${name}`).toBe(false);
    }
  });

  it("edit takes only a UUID as session id", () => {
    const { field } = makeServerWithSpyClient();
    const sessionId = field("elnora_files_edit", "sessionId");
    expect(sessionId.safeParse(VERSION_ID).success).toBe(true);
    expect(sessionId.safeParse("my session").success).toBe(false);
  });

  it("promote accepts only organization", () => {
    const { field } = makeServerWithSpyClient();
    const visibility = field("elnora_files_promote", "visibility");
    expect(visibility.safeParse("organization").success).toBe(true);
    expect(visibility.safeParse("task").success).toBe(false);
  });
});
