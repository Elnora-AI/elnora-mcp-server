import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BoundedBytesResult } from "../../src/services/elnora-api-client.js";
import { inlineFilePayload } from "../../src/tools/file-payload.js";

const MAX_BYTES = 1024;
const LATIN1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]);

const download = (data: Buffer, contentType = "text/plain", headers: Record<string, string> = {}): BoundedBytesResult => ({
  data,
  contentType,
  headers,
  exceededLimit: false,
  sizeBytes: data.byteLength,
});

describe("inlineFilePayload", () => {
  it("returns text with the ids, the sizes and the checksum", () => {
    const bytes = Buffer.from("# Protocol\n10 µl");
    const result = inlineFilePayload({ fileId: "file-1", versionId: "v-2" }, download(bytes, "text/markdown"), {
      fileName: "protocol.md",
      maxBytes: MAX_BYTES,
    });

    expect(result).toEqual({
      fileId: "file-1",
      versionId: "v-2",
      fileName: "protocol.md",
      contentType: "text/markdown",
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      encoding: "utf8",
      content: "# Protocol\n10 µl",
    });
  });

  it.each([
    ['attachment; filename="plate 1.csv"', "plate 1.csv"],
    ["attachment; filename=plate.csv", "plate.csv"],
    ["attachment; filename*=UTF-8''plate%20%C2%B5.csv", "plate µ.csv"],
    ['attachment; filename="100%.csv"', "100%.csv"],
  ])("reads the file name from %s", (header, fileName) => {
    const result = inlineFilePayload({}, download(Buffer.from("x"), "text/csv", { "content-disposition": header }), {
      maxBytes: MAX_BYTES,
    });
    expect(result.fileName).toBe(fileName);
  });

  it("returns base64 for Latin-1 text", () => {
    expect(inlineFilePayload({}, download(LATIN1), { maxBytes: MAX_BYTES })).toMatchObject({
      encoding: "base64",
      content: LATIN1.toString("base64"),
    });
  });

  it("finds a bad byte after the first 8 KB", () => {
    const bytes = Buffer.concat([Buffer.alloc(9000, "a"), LATIN1]);
    expect(inlineFilePayload({}, download(bytes), { maxBytes: 10_000 }).encoding).toBe("base64");
  });

  it("keeps a BOM", () => {
    const bytes = Buffer.from("\uFEFFa,b\n1,2");
    const result = inlineFilePayload({}, download(bytes, "text/csv"), { maxBytes: MAX_BYTES });
    expect(result).toMatchObject({ encoding: "utf8", content: "\uFEFFa,b\n1,2" });
    expect(Buffer.from(result.content as string, "utf8").equals(bytes)).toBe(true);
  });

  it.each([
    { name: "a zero byte", bytes: Buffer.from("a\0b"), type: "text/plain", fileName: "a.txt", encoding: "base64" },
    { name: "a binary file name", bytes: Buffer.from("%PDF-1.7"), type: "application/pdf", fileName: "a.pdf", encoding: "base64" },
    { name: "a text file name", bytes: Buffer.from("x <- 1"), type: "application/octet-stream", fileName: "a.r", encoding: "utf8" },
    { name: "no file name", bytes: Buffer.from("x"), type: "application/octet-stream", fileName: undefined, encoding: "utf8" },
  ])("auto picks $encoding for $name", ({ bytes, type, fileName, encoding }) => {
    expect(inlineFilePayload({}, download(bytes, type), { fileName, maxBytes: MAX_BYTES }).encoding).toBe(encoding);
  });

  it("keeps to the encoding that was asked for", () => {
    const text = download(Buffer.from("plain"));
    expect(inlineFilePayload({}, text, { encoding: "base64", maxBytes: MAX_BYTES }).encoding).toBe("base64");
    const valid = inlineFilePayload({}, text, { encoding: "utf8", maxBytes: MAX_BYTES });
    expect(valid).toMatchObject({ encoding: "utf8", content: "plain" });
    expect(valid).not.toHaveProperty("warning");
  });

  it("warns in explicit utf8 mode", () => {
    const result = inlineFilePayload({}, download(LATIN1), { encoding: "utf8", maxBytes: MAX_BYTES });
    expect(result).toMatchObject({
      encoding: "utf8",
      content: "caf\uFFFD",
      warning: "Some bytes are not valid UTF-8 and were replaced. Use encoding='base64' for the exact file.",
    });
  });

  it("over the cap returns sizes and a hint", () => {
    const stopped = { ...download(Buffer.alloc(0), "video/mp4"), exceededLimit: true, sizeBytes: 5000 };
    const result = inlineFilePayload({ taskId: "task-1", attachmentId: "att-1" }, stopped, { fileName: "a.mp4", maxBytes: MAX_BYTES });

    expect(result).toMatchObject({
      taskId: "task-1",
      attachmentId: "att-1",
      fileName: "a.mp4",
      contentType: "video/mp4",
      sizeBytes: 5000,
      truncated: true,
      hint: expect.stringContaining("1024 byte"),
    });
    expect(result).not.toHaveProperty("content");
    expect(JSON.stringify(result)).not.toContain("http");
  });
});
