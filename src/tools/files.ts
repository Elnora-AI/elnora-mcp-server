import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import axios from "axios";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { inlineFilePayload, MAX_INLINE_DOWNLOAD_BYTES } from "./file-payload.js";
import { CHARACTER_LIMIT, LONG_REQUEST_TIMEOUT_MS } from "../constants.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";
import {
  FORMAT_COUNT,
  isHazardFilename,
  guessMimeType,
  extractExtension,
} from "../lib/formats.js";

// Total per call. As base64 it fits in the 1 MB that a request may have.
export const MAX_INLINE_UPLOAD_BYTES = 700 * 1024;
export const INVALID_BASE64_ERROR = "Error: content is not valid base64.";

/** Buffer.from skips characters that are not base64, which would store a damaged file. */
export function decodeInlineContent(content: string, encoding?: string): Buffer | undefined {
  if (encoding !== "base64") return Buffer.from(content, "utf8");
  // A space inside a line is not a line break: the content is plain text, or a "+" got lost on the way.
  const base64 = content.replace(/^data:[^,]*;base64,/i, "").split(/[\r\n]+/).map((line) => line.trim()).join("");
  return /^[A-Za-z0-9+/_-]*={0,2}$/.test(base64) && base64.replace(/=+$/, "").length % 4 !== 1
    ? Buffer.from(base64, "base64")
    : undefined;
}

export type BatchUploadItem = { status: string; data?: object };

/** Beside the upload link, where the `fields` option treats it like the link. A failed item has no link. */
export function withContentType(item: BatchUploadItem, contentType: string): BatchUploadItem {
  return item?.data ? { ...item, data: { ...item.data, contentType } } : item;
}

export const INLINE_UPLOAD_LIMIT_ERROR =
  "Error: Inline uploads are limited to about 700 KB per call. For larger files use elnora_files_upload, PUT the bytes to its uploadUrl, then elnora_files_confirmUpload.";

/**
 * Initiate, PUT and confirm. A failed confirm comes back as `confirmError`, because the bytes are stored
 * then: with the ids the caller can still use elnora_files_confirmUpload.
 */
export async function uploadBytes(
  client: ElnoraApiClient,
  { fileName, bytes, contentType, folderId, taskId }: { fileName: string; bytes: Buffer; contentType: string; folderId?: string; taskId?: string },
): Promise<{ fileId: string; versionId: string; sizeBytes: number; sha256: string; confirmed?: unknown; confirmError?: unknown }> {
  const init = await client.post<{ fileId: string; versionId: string; uploadUrl: string }>(
    folderId ? `/folders/${folderId}/files/upload` : "/files/upload",
    { fileName, contentType, fileSizeBytes: bytes.byteLength, folderId, taskId },
  );
  if (!init?.fileId || !init.versionId || !init.uploadUrl) {
    throw new Error("Upload initiation returned an incomplete response (missing fileId, versionId, or uploadUrl).");
  }
  const { fileId, versionId } = init;
  await client.putPresignedBytes(init.uploadUrl, bytes, contentType);
  const upload = { fileId, versionId, sizeBytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
  try {
    return { ...upload, confirmed: await client.post(`/files/${fileId}/upload/confirm`, undefined, { params: { versionId } }) };
  } catch (confirmError) {
    return { ...upload, confirmError };
  }
}

const RUN_LANGUAGE_MAP: Record<string, string> = {
  python: "Python",
  py: "Python",
  r: "R",
  bash: "Shell",
  sh: "Shell",
  shell: "Shell",
};

function normalizeRunLanguage(language: string): string {
  const trimmed = language.trim();
  return RUN_LANGUAGE_MAP[trimmed.toLowerCase()] ?? trimmed;
}

const textReplaceOpSchema = z.object({
  kind: z.literal("text.replace"),
  from: z.number().int().min(0).describe("Start offset in the base text, in UTF-16 code units, without a BOM"),
  to: z.number().int().min(0).describe("End offset, exclusive (same as 'from' to insert only)"),
  expect: z.string().describe("The base text between 'from' and 'to', exactly"),
  insert: z.string().describe("The new text (empty to delete)"),
});

const officeTextOpSchema = z.object({
  kind: z.literal("office.text"),
  part: z.string().describe("'part' of the paragraph, from elnora_files_officeText"),
  anchor: z.string().describe("'anchor' of the paragraph, from elnora_files_officeText"),
  expect: z.string().describe("The whole paragraph's text now, exactly"),
  insert: z.string().describe("The whole paragraph's new text"),
});

const editOpSchema = z.discriminatedUnion("kind", [textReplaceOpSchema, officeTextOpSchema]);

/** The content routes answer with a signed storage link. Return what it points to, never the link. */
async function readContent(client: ElnoraApiClient, path: string, ids: { fileId: string; versionId?: string }) {
  const answer = await client.get<{ downloadUrl?: string; versionId?: string } | null>(path);
  if (!answer?.downloadUrl) {
    return { content: [{ type: "text" as const, text: "Error: The platform returned no content for this file." }], isError: true };
  }
  const download = await client.getPresignedBytes(answer.downloadUrl, MAX_INLINE_DOWNLOAD_BYTES);
  const payload = inlineFilePayload({ versionId: answer.versionId, ...ids }, download, { maxBytes: MAX_INLINE_DOWNLOAD_BYTES });
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

/** Sign-in, credits or request limit: the next call would be refused for the same reason. */
function refusesEveryCall(error: unknown): boolean {
  return axios.isAxiosError(error) && [401, 402, 429].includes(error.response?.status ?? 0);
}

/**
 * File tools — full platform parity across all 449 catalogued formats (+ default-accept opaque binaries),
 * binary-safe downloads/uploads, edits, office-text, extraction status/retry, file run, sharing, and access.
 */
export function registerFileTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_files_formats",
    {
      title: "elnora_files_formats",
      description: `List the platform's supported file format catalog (${FORMAT_COUNT} catalogued formats, compound extensions, hazard denylist, and default-accept opaque binary policy).`,
      inputSchema: {
        live: z.boolean().default(true).describe("Fetch live /api/v1/formats from platform (falls back to bundled catalog)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_formats", getContext, async ({ live }) => {
      try {
        if (live) {
          const result = await getClient().get("/formats");
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ catalogCount: FORMAT_COUNT, defaultPolicy: "accept-opaque-binary" }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_list",
    {
      title: "elnora_files_list",
      description: "List accessible workspace files with optional name substring, folder filter, and pagination. Looks only at the most recently changed matching files, so a large workspace is not listed in full: narrow with q or folderId, or list a whole folder with elnora_folders_files.",
      inputSchema: {
        q: z.string().max(255).optional().describe("Case-insensitive filename substring filter"),
        folderId: z.string().uuid().optional().describe("Filter to files placed directly in this folder UUID"),
        page: z.number().int().min(1).default(1).describe("Page number"),
        pageSize: z.number().int().min(1).max(200).default(50).describe("Results per page (max 200)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_list", getContext, async ({ q, folderId, page, pageSize }) => {
      try {
        const params: Record<string, string | number | undefined> = { page, pageSize };
        if (q) params.q = q;
        if (folderId) params.folderId = folderId;
        const { data, headers } = await getClient().getWithHeaders<unknown>("/folders/files", params);
        const totalHeader = headers["x-total-count"] ?? null;
        const truncatedHeader = headers["x-truncated"] ?? null;
        const totalCount = totalHeader ? Number(totalHeader) : Array.isArray(data) ? data.length : 0;
        const truncated = truncatedHeader === "true";
        // Truncated on the last page: older files were never looked at, so there is no total.
        const capped = truncated && page * pageSize >= totalCount;
        const envelope = totalHeader !== null || truncatedHeader !== null
          ? {
              items: data,
              page,
              pageSize,
              ...(capped
                ? { hint: "Last page, but not all files: only the most recently changed ones were looked at. Narrow with q or folderId, or use elnora_folders_files." }
                : { totalCount }),
              truncated,
            }
          : data;
        return { content: [{ type: "text" as const, text: JSON.stringify(envelope) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_get",
    {
      title: "elnora_files_get",
      description: "Get metadata and version details of a specific file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_get", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_content",
    {
      title: "elnora_files_content",
      description: "Get a file's content (up to 5 MB): UTF-8 text, or base64 for other formats.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_content", getContext, async ({ fileId }) => {
      try {
        return await readContent(getClient(), `/files/${fileId}/content`, { fileId });
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }, { holdsFile: () => true }),
  );

  server.registerTool(
    "elnora_files_create",
    {
      title: "elnora_files_create",
      description: "Create a new workspace file (optionally with initial text content).",
      inputSchema: {
        name: z.string().min(1).max(255).describe("Filename"),
        folder: z.string().uuid().optional().describe("Library folder UUID (from elnora_library_folders). To put a file in a Knowledge Base folder use elnora_files_uploadContent with folderId."),
        type: z.string().default("document").describe("File type: document, protocol, or upload"),
        description: z.string().max(2000).optional().describe("Optional description"),
        contentType: z.string().max(100).optional().describe("Optional MIME type (auto-detected from 449-format catalog if omitted)"),
        content: z.string().max(CHARACTER_LIMIT).optional().describe("Optional initial UTF-8 text content"),
        tags: z.array(z.string().max(64)).max(20).optional().describe("Optional tags"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_create", getContext, async ({ name, folder, type, description, contentType, content, tags }) => {
      if (isHazardFilename(name)) {
        return {
          content: [{ type: "text" as const, text: `Error: File extension '${extractExtension(name)}' is blocked by the platform hazard policy.` }],
          isError: true,
        };
      }
      try {
        const body: Record<string, unknown> = {
          name,
          fileType: type,
          contentType: contentType ?? guessMimeType(name),
        };
        if (folder) body.folderId = folder;
        if (description !== undefined) body.description = description;
        if (content !== undefined) body.content = content;
        if (tags) body.tags = tags;
        const result = await getClient().post("/files", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_upload",
    {
      title: "elnora_files_upload",
      description: "Initiate a presigned upload (returns fileId, versionId, uploadUrl, contentType). PUT the bytes with the header Content-Type set to the returned contentType, then call elnora_files_confirmUpload. For single-step content upload over MCP, use elnora_files_uploadContent.",
      inputSchema: {
        fileName: z.string().min(1).max(255).describe("Filename"),
        fileSizeBytes: z.number().int().min(1).max(104_857_600).describe("File size in bytes (1 B to 100 MB)"),
        contentType: z.string().max(100).optional().describe("MIME type (auto-detected from 449-format catalog if omitted)"),
        folderId: z.string().uuid().optional().describe("Destination KB folder UUID"),
        taskId: z.string().uuid().optional().describe("Optional task UUID to link this upload to"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_upload", getContext, async ({ fileName, fileSizeBytes, contentType, folderId, taskId }) => {
      if (isHazardFilename(fileName)) {
        return {
          content: [{ type: "text" as const, text: `Error: File extension '${extractExtension(fileName)}' is blocked by the platform hazard policy.` }],
          isError: true,
        };
      }
      try {
        const body: Record<string, unknown> = {
          fileName,
          fileSizeBytes,
          contentType: contentType ?? guessMimeType(fileName),
        };
        if (taskId) body.taskId = taskId;
        const result = await getClient().post<object>(folderId ? `/folders/${folderId}/files/upload` : "/files/upload", body);
        return { content: [{ type: "text" as const, text: JSON.stringify({ ...result, contentType: body.contentType }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_uploadContent",
    {
      title: "elnora_files_uploadContent",
      description:
        "Complete end-to-end 3-stage upload (initiate → presigned PUT → confirm with versionId) for ANY supported file format (text UTF-8 or binary base64, up to about 700 KB per call). For larger files use elnora_files_upload, PUT the bytes to its uploadUrl with the header Content-Type set to its contentType, then elnora_files_confirmUpload.",
      inputSchema: {
        fileName: z.string().min(1).max(255).describe("Filename with extension (e.g. report.pdf, sample.fastq.gz, plate.xlsx, image.ome.tif)"),
        content: z.string().min(1).describe("File contents as UTF-8 text or base64 (set encoding='base64' for binary files)"),
        encoding: z.enum(["utf8", "base64"]).default("utf8").describe("Content encoding: utf8 (default) or base64"),
        contentType: z.string().max(100).optional().describe("Optional MIME type override (auto-detected from 449-format catalog)"),
        folderId: z.string().uuid().optional().describe("Optional destination KB folder UUID"),
        taskId: z.string().uuid().optional().describe("Optional task UUID to link this upload to"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_uploadContent", getContext, async ({ fileName, content, encoding, contentType, folderId, taskId }) => {
      if (isHazardFilename(fileName)) {
        return {
          content: [{ type: "text" as const, text: `Error: File extension '${extractExtension(fileName)}' is blocked by the platform hazard policy.` }],
          isError: true,
        };
      }
      const bytes = decodeInlineContent(content, encoding);
      if (!bytes) return { content: [{ type: "text" as const, text: INVALID_BASE64_ERROR }], isError: true };
      if (bytes.byteLength === 0) {
        return { content: [{ type: "text" as const, text: "Error: Uploaded file content cannot be empty." }], isError: true };
      }
      if (bytes.byteLength > MAX_INLINE_UPLOAD_BYTES) {
        return {
          content: [{ type: "text" as const, text: INLINE_UPLOAD_LIMIT_ERROR }],
          isError: true,
        };
      }
      const mime = contentType ?? guessMimeType(fileName);
      const upload = await uploadBytes(getClient(), { fileName, bytes, contentType: mime, folderId, taskId });
      const { fileId, versionId, sizeBytes, sha256, confirmed } = upload;
      if ("confirmError" in upload) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: `${handleApiError(upload.confirmError).replace(/^Error:\s*/, "")} Try elnora_files_confirmUpload with these ids. If it says that the file was not found, upload again.`,
            fileId,
            versionId,
          }) }],
          isError: true,
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify({ fileId, versionId, fileName, contentType: mime, sizeBytes, sha256, confirmed }) }] };
    }),
  );

  server.registerTool(
    "elnora_files_uploadBatch",
    {
      title: "elnora_files_uploadBatch",
      description: "Batch-initiate presigned uploads for up to 50 files in one API call. For each item, PUT the bytes with the header Content-Type set to the returned contentType, then call elnora_files_confirmUpload.",
      inputSchema: {
        items: z.array(z.object({
          fileName: z.string().min(1).max(255),
          fileSizeBytes: z.number().int().min(1).max(104_857_600),
          contentType: z.string().max(100).optional(),
          folderId: z.string().uuid().optional(),
          taskId: z.string().uuid().optional(),
        })).min(1).max(50).describe("Files to initiate uploads for"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_uploadBatch", getContext, async ({ items }) => {
      for (const item of items) {
        if (isHazardFilename(item.fileName)) {
          return {
            content: [{ type: "text" as const, text: `Error: File '${item.fileName}' has a blocked hazard extension '${extractExtension(item.fileName)}'.` }],
            isError: true,
          };
        }
      }
      // The platform takes one folder per call, so each folder's items go together.
      const groups = new Map<string | undefined, number[]>();
      items.forEach(({ folderId }, index) => groups.set(folderId, [...(groups.get(folderId) ?? []), index]));

      const client = getClient();
      const results: unknown[] = items.map(({ fileName }) => ({ status: "failed", fileName, error: "Not attempted" }));
      let anyAccepted = false;
      let lastError: unknown;
      for (const [folderId, indexes] of groups) {
        try {
          const answer = await client.post<{ items: BatchUploadItem[] }>(
            folderId ? `/folders/${folderId}/files/upload/batch` : "/files/upload/batch",
            {
              items: indexes.map((i) => ({
                fileName: items[i].fileName,
                fileSizeBytes: items[i].fileSizeBytes,
                contentType: items[i].contentType ?? guessMimeType(items[i].fileName),
                ...(items[i].taskId ? { taskId: items[i].taskId } : {}),
              })),
            },
          );
          indexes.forEach((i, n) => {
            results[i] = withContentType(answer.items[n], items[i].contentType ?? guessMimeType(items[i].fileName));
          });
          anyAccepted = true;
        } catch (error) {
          lastError = error;
          for (const i of indexes) results[i] = { status: "failed", fileName: items[i].fileName, error: handleApiError(error) };
          if (refusesEveryCall(error)) break;
        }
      }
      if (!anyAccepted) {
        return { content: [{ type: "text" as const, text: handleApiError(lastError) }], isError: true };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify({ items: results }) }] };
    }),
  );

  server.registerTool(
    "elnora_files_confirmUpload",
    {
      title: "elnora_files_confirmUpload",
      description: "Confirm a completed presigned file upload (passes required ?versionId= query parameter).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID from upload initiation"),
        versionId: z.string().uuid().describe("Version UUID from upload initiation"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_confirmUpload", getContext, async ({ fileId, versionId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/upload/confirm`, undefined, { params: { versionId } });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_download",
    {
      title: "elnora_files_download",
      description: "Binary-safe download of any file format. Returns UTF-8 text for text formats or base64 + SHA-256 + contentType for binary files (PDF/DOCX/PNG/XLSX/H5AD/etc.).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        encoding: z.enum(["auto", "utf8", "base64"]).default("auto").describe("Output encoding: auto (UTF-8 for text, base64 for binary), utf8, or base64"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_download", getContext, async ({ fileId, encoding }) => {
      try {
        const download = await getClient().getBytes(`/files/${fileId}/download`, undefined, MAX_INLINE_DOWNLOAD_BYTES);
        const payload = inlineFilePayload({ fileId }, download, { encoding, maxBytes: MAX_INLINE_DOWNLOAD_BYTES });
        return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }, { holdsFile: () => true }),
  );

  server.registerTool(
    "elnora_files_update",
    {
      title: "elnora_files_update",
      description: "Update a file's metadata (name, description, folder, or tags).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        name: z.string().min(1).max(255).optional().describe("New name"),
        description: z.string().max(2000).optional().describe("New description"),
        folder: z.string().uuid().optional().describe("New folder UUID"),
        tags: z.array(z.string().max(64)).max(20).optional().describe("Replacement tags"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_update", getContext, async ({ fileId, name, description, folder, tags }) => {
      if (name && isHazardFilename(name)) {
        return { content: [{ type: "text" as const, text: `Error: File extension '${extractExtension(name)}' is blocked by hazard policy.` }], isError: true };
      }
      try {
        const body: Record<string, unknown> = {};
        if (name !== undefined) body.name = name;
        if (description !== undefined) body.description = description;
        if (folder !== undefined) body.folderId = folder;
        if (tags !== undefined) body.tags = tags;
        if (Object.keys(body).length === 0) {
          return { content: [{ type: "text" as const, text: "Error: At least one field (name, description, folder, or tags) must be provided." }], isError: true };
        }
        const result = await getClient().put(`/files/${fileId}`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_archive",
    {
      title: "elnora_files_archive",
      description: "Archive (soft-delete) a file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_archive", getContext, async ({ fileId }) => {
      try {
        await getClient().del(`/files/${fileId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, fileId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_archived",
    {
      title: "elnora_files_archived",
      description: "List archived files you can restore.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50).describe("Max archived files (1-100)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_archived", getContext, async ({ limit }) => {
      try {
        const result = await getClient().get("/files/archived", { limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_restore",
    {
      title: "elnora_files_restore",
      description: "Restore an archived file (or, if versionId is passed, restore that specific version).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        versionId: z.string().uuid().optional().describe("Optional version UUID; if omitted, restores an archived file"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_restore", getContext, async ({ fileId, versionId }) => {
      try {
        const path = versionId ? `/files/${fileId}/versions/${versionId}/restore` : `/files/${fileId}/restore`;
        const result = await getClient().post(path, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { restored: true, fileId, versionId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_restoreVersion",
    {
      title: "elnora_files_restoreVersion",
      description: "Restore a file to a specific historical version.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        versionId: z.string().uuid().describe("Version UUID to restore"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_restoreVersion", getContext, async ({ fileId, versionId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/versions/${versionId}/restore`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_versions",
    {
      title: "elnora_files_versions",
      description: "List versions of a file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_versions", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/versions`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_versionContent",
    {
      title: "elnora_files_versionContent",
      description: "Get the content of a specific file version (up to 5 MB): UTF-8 text, or base64 for other formats.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        versionId: z.string().uuid().describe("Version UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_versionContent", getContext, async ({ fileId, versionId }) => {
      try {
        return await readContent(getClient(), `/files/${fileId}/versions/${versionId}/content`, { fileId, versionId });
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }, { holdsFile: () => true }),
  );

  server.registerTool(
    "elnora_files_createVersion",
    {
      title: "elnora_files_createVersion",
      description: "Create a new text version of a file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        content: z.string().min(1).max(CHARACTER_LIMIT).describe("Version content"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_createVersion", getContext, async ({ fileId, content }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/versions`, { content });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_edit",
    {
      title: "elnora_files_edit",
      description: "Apply structured text.replace or office.text edit operations to a file version.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        baseVersionId: z.string().uuid().describe("Base version UUID the edits target"),
        ops: z.array(editOpSchema).min(1).max(1000).describe("Edit operations, all text.replace or all office.text. Sort text.replace by position, without overlaps."),
        encoding: z.string().max(32).optional().describe("Text encoding (default utf-8)"),
        bom: z.boolean().optional().describe("Whether base starts with a BOM"),
        sessionId: z.string().uuid().optional().describe("Optional edit session UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_edit", getContext, async ({ fileId, baseVersionId, ops, encoding, bom, sessionId }) => {
      try {
        const body: Record<string, unknown> = { baseVersionId, ops };
        if (encoding !== undefined) body.encoding = encoding;
        if (bom !== undefined) body.bom = bom;
        if (sessionId !== undefined) body.sessionId = sessionId;
        const result = await getClient().post(`/files/${fileId}/edits`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_officeText",
    {
      title: "elnora_files_officeText",
      description: "Extract structured editable text runs from an Office document (DOCX/PPTX).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        versionId: z.string().uuid().optional().describe("Optional specific version UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_officeText", getContext, async ({ fileId, versionId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/office-text`, versionId ? { versionId } : undefined);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_promote",
    {
      title: "elnora_files_promote",
      description: "Makes the file visible to everyone in the organization. Cannot be undone.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        visibility: z.enum(["organization"]).describe("Target visibility level"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_promote", getContext, async ({ fileId, visibility }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/promote`, { visibility });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_fork",
    {
      title: "elnora_files_fork",
      description: "Fork a file into your workspace.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_fork", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/fork`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_copy",
    {
      title: "elnora_files_copy",
      description: "Copy a file into a destination Knowledge Base folder.",
      inputSchema: {
        fileId: z.string().uuid().describe("Source file UUID"),
        destinationFolderId: z.string().uuid().describe("Destination folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_copy", getContext, async ({ fileId, destinationFolderId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/copy`, { destinationFolderId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_workingCopy",
    {
      title: "elnora_files_workingCopy",
      description: "Create a task-scoped working copy of a file (passes taskId as query parameter).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        taskId: z.string().uuid().describe("Associated task UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_workingCopy", getContext, async ({ fileId, taskId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/working-copy`, undefined, { params: { taskId } });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_commit",
    {
      title: "elnora_files_commit",
      description: "Commit a file's working copy back to its source file.",
      inputSchema: {
        fileId: z.string().uuid().describe("Working copy file UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_commit", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/commit`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_search",
    {
      title: "elnora_files_search",
      description: "Fast filename search across all accessible KB and task files (excluding internal agent memory).",
      inputSchema: {
        q: z.string().max(255).optional().describe("Filename substring"),
        limit: z.number().int().min(1).max(50).default(30).describe("Max results"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_search", getContext, async ({ q, limit }) => {
      try {
        const result = await getClient().get("/files/search", { q, limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_searchAttachments",
    {
      title: "elnora_files_searchAttachments",
      description: "Search legacy task attachments by filename.",
      inputSchema: {
        q: z.string().max(255).optional().describe("Filename substring"),
        limit: z.number().int().min(1).max(50).default(30).describe("Max results"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_searchAttachments", getContext, async ({ q, limit }) => {
      try {
        const result = await getClient().get("/attachments/search", { q, limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_searchContent",
    {
      title: "elnora_files_searchContent",
      description: "Full-text search inside accessible file contents.",
      inputSchema: {
        query: z.string().min(1).max(1000).describe("Search query"),
        page: z.number().int().min(1).default(1).describe("Page number"),
        pageSize: z.number().int().min(1).max(100).default(25).describe("Results per page"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_searchContent", getContext, async ({ query, page, pageSize }) => {
      try {
        const result = await getClient().get("/search/file-content", { q: query, page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_move",
    {
      title: "elnora_files_move",
      description: "Move a file to a different Knowledge Base folder.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        parentFolderId: z.string().uuid().describe("Destination KB folder UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_move", getContext, async ({ fileId, parentFolderId }) => {
      try {
        const result = await getClient().patch(`/files/${fileId}/move`, { parentFolderId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_share",
    {
      title: "elnora_files_share",
      description: "Share a file with a user or the whole organization (default role: editor).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        userId: z.number().int().positive().optional().describe("User ID to share with (omit when using orgWide)"),
        orgWide: z.boolean().default(false).describe("Share with everyone in the organization"),
        role: z.enum(["viewer", "editor", "admin"]).default("editor").describe("Access role"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_share", getContext, async ({ fileId, userId, orgWide, role }) => {
      if (orgWide === (userId !== undefined)) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "Specify exactly one recipient: either userId or orgWide." }) }], isError: true };
      }
      try {
        const body = orgWide ? { isOrgWide: true, role } : { userId, role };
        const result = await getClient().post(`/files/${fileId}/share`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_unshare",
    {
      title: "elnora_files_unshare",
      description: "Revoke a file share by its ACE ID.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        aceId: z.string().uuid().describe("Share ACE UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_unshare", getContext, async ({ fileId, aceId }) => {
      try {
        await getClient().del(`/files/${fileId}/share/${aceId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ revoked: true, fileId, aceId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_shares",
    {
      title: "elnora_files_shares",
      description: "List current shares on a file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_shares", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/shares`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_access",
    {
      title: "elnora_files_access",
      description: "Inspect effective ACL / permissions for a file (inherited vs direct grants).",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_access", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/access`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_extraction",
    {
      title: "elnora_files_extraction",
      description: "Get text extraction (OCR) status for an uploaded file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_extraction", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/extraction`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_retryExtraction",
    {
      title: "elnora_files_retryExtraction",
      description: "Re-queue failed text/OCR extraction for a file.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_retryExtraction", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/extraction/retry`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_run",
    {
      title: "elnora_files_run",
      description: "Run a script file in a task's sandbox. Uses credits for the sandbox time (requires files:read, files:write and messages:write).",
      inputSchema: {
        fileId: z.string().uuid().describe("Code file UUID"),
        taskId: z.string().uuid().describe("Task UUID providing the sandbox"),
        language: z.string().min(1).max(64).describe("Script language (Python, R, or Shell)"),
        versionId: z.string().uuid().optional().describe("Optional specific file version UUID (defaults to head)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_files_run", getContext, async ({ fileId, taskId, language, versionId }) => {
      try {
        const body: Record<string, unknown> = { taskId, language: normalizeRunLanguage(language) };
        if (versionId) body.versionId = versionId;
        const result = await getClient().post(`/files/${fileId}/run`, body, { timeout: LONG_REQUEST_TIMEOUT_MS });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
