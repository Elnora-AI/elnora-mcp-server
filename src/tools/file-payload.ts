import { createHash } from "node:crypto";
import type { BoundedBytesResult } from "../services/elnora-api-client.js";
import { isBinaryFilename } from "../lib/formats.generated.js";

export const MAX_INLINE_DOWNLOAD_BYTES = 5 * 1024 * 1024; // 5 MB inline return cap

function fileNameFrom(contentDisposition: string | undefined): string | undefined {
  const match = contentDisposition?.match(/filename\*?=(?:UTF-8''|")?([^";\r\n"]+)/i);
  if (!match) return undefined;
  const rawName = match[1].replace(/"$/, "");
  try {
    return decodeURIComponent(rawName);
  } catch {
    return rawName;
  }
}

/** The text, or undefined when the bytes are not valid UTF-8. A leading BOM stays in the text. */
function decodeUtf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function mayBeText(bytes: Buffer, contentType: string, fileName: string | undefined): boolean {
  if (bytes.subarray(0, 8192).includes(0)) return false;
  return (
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("yaml") ||
    fileName === undefined ||
    !isBinaryFilename(fileName)
  );
}

/**
 * Turn downloaded bytes into a tool answer: UTF-8 text or base64, with sizes and checksum. Over
 * `maxBytes` the answer has a hint instead of the content.
 */
export function inlineFilePayload(
  ids: Record<string, string | undefined>,
  download: BoundedBytesResult,
  options: { fileName?: string; encoding?: "auto" | "utf8" | "base64"; maxBytes: number },
): Record<string, unknown> {
  const { data: bytes, contentType, headers, exceededLimit, sizeBytes } = download;
  const { encoding = "auto", maxBytes } = options;
  const fileName = options.fileName ?? fileNameFrom(headers["content-disposition"]);

  if (exceededLimit || bytes.byteLength > maxBytes) {
    return {
      ...ids,
      fileName,
      contentType,
      sizeBytes,
      truncated: true,
      hint: `File exceeds ${maxBytes} byte inline MCP cap; save it in the Elnora web app, or a file's current version with 'elnora files download <fileId> --output-file <path>' via CLI.`,
    };
  }

  const text = encoding === "base64" ? undefined : decodeUtf8(bytes);
  const asText = encoding === "utf8" || (text !== undefined && mayBeText(bytes, contentType, fileName));
  return {
    ...ids,
    fileName,
    contentType,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    encoding: asText ? "utf8" : "base64",
    content: asText ? (text ?? bytes.toString("utf8")) : bytes.toString("base64"),
    ...(bytes.byteLength === 0 ? { hint: "The file is empty." } : {}),
    ...(asText && text === undefined
      ? { warning: "Some bytes are not valid UTF-8 and were replaced. Use encoding='base64' for the exact file." }
      : {}),
  };
}
