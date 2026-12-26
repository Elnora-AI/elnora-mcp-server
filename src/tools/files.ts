import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { CHARACTER_LIMIT } from "../constants.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";
import {
  FORMAT_COUNT,
  isHazardFilename,
  isBinaryFilename,
  guessMimeType,
  extractExtension,
} from "../lib/formats.generated.js";

const MAX_INLINE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB inline over MCP JSON-RPC
const MAX_INLINE_DOWNLOAD_BYTES = 5 * 1024 * 1024; // 5 MB inline return cap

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
      description: "List accessible workspace files with optional name substring, folder filter, and pagination.",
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
        const envelope = totalHeader !== null || truncatedHeader !== null
          ? {
              items: data,
              page,
              pageSize,
              totalCount: totalHeader ? Number(totalHeader) : Array.isArray(data) ? data.length : undefined,
              truncated: truncatedHeader === "true",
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
      description:
        "Get a presigned download URL and current versionId ({ downloadUrl, versionId }) for a file. To retrieve file contents inline over MCP, use elnora_files_download.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_content", getContext, async ({ fileId }) => {
      try {
        const result = await getClient().getFileContent(fileId);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_create",
    {
      title: "elnora_files_create",
      description: "Create a new workspace file (optionally with initial text content).",
      inputSchema: {
        name: z.string().min(1).max(255).describe("Filename"),
        folder: z.string().uuid().optional().describe("Folder UUID"),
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
      description: "Initiate a presigned upload (returns fileId, versionId, uploadUrl). For single-step content upload over MCP, use elnora_files_uploadContent.",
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
        if (folderId) body.folderId = folderId;
        if (taskId) body.taskId = taskId;
        const result = await getClient().post("/files/upload", body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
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
        "Complete end-to-end 3-stage upload (initiate → presigned PUT → confirm with versionId) for ANY supported file format (text UTF-8 or binary base64, up to 10 MB inline).",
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
      const bytes = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
      if (bytes.byteLength === 0) {
        return { content: [{ type: "text" as const, text: "Error: Uploaded file content cannot be empty." }], isError: true };
      }
      if (bytes.byteLength > MAX_INLINE_UPLOAD_BYTES) {
        return {
          content: [{ type: "text" as const, text: `Error: Inline upload exceeds ${MAX_INLINE_UPLOAD_BYTES} bytes. Use elnora_files_upload + external PUT + elnora_files_confirmUpload for larger files.` }],
          isError: true,
        };
      }
      const mime = contentType ?? guessMimeType(fileName);
      try {
        const client = getClient();
        const initBody: Record<string, unknown> = {
          fileName,
          contentType: mime,
          fileSizeBytes: bytes.byteLength,
        };
        if (folderId) initBody.folderId = folderId;
        if (taskId) initBody.taskId = taskId;

        const endpoint = folderId ? `/folders/${folderId}/files/upload` : "/files/upload";
        const init = await client.post<{ fileId: string; versionId: string; uploadUrl: string }>(endpoint, initBody);
        if (!init?.fileId || !init?.versionId || !init?.uploadUrl) {
          return {
            content: [{
              type: "text" as const,
              text: "Error: Upload initiation returned an incomplete response (missing fileId, versionId, or uploadUrl).",
            }],
            isError: true,
          };
        }
        await client.putPresignedBytes(init.uploadUrl, bytes, mime);
        const confirmed = await client.post(`/files/${init.fileId}/upload/confirm`, undefined, { params: { versionId: init.versionId } });
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              fileId: init.fileId,
              versionId: init.versionId,
              fileName,
              contentType: mime,
              sizeBytes: bytes.byteLength,
              sha256,
              confirmed,
            }),
          }],
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );

  server.registerTool(
    "elnora_files_uploadBatch",
    {
      title: "elnora_files_uploadBatch",
      description: "Batch-initiate presigned uploads for up to 50 files in one API call.",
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
      try {
        const prepared = items.map((i) => ({
          fileName: i.fileName,
          fileSizeBytes: i.fileSizeBytes,
          contentType: i.contentType ?? guessMimeType(i.fileName),
          ...(i.folderId ? { folderId: i.folderId } : {}),
          ...(i.taskId ? { taskId: i.taskId } : {}),
        }));
        const result = await getClient().post("/files/upload/batch", { items: prepared });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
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
        const { data: bytes, contentType, headers, exceededLimit, sizeBytes } = await getClient().getBytes(
          `/files/${fileId}/download`,
          undefined,
          MAX_INLINE_DOWNLOAD_BYTES,
        );
        const contentDisposition = headers["content-disposition"];
        const filenameMatch = contentDisposition?.match(/filename\*?=(?:UTF-8''|")?([^";\r\n"]+)/i);
        let fileName: string | undefined;
        if (filenameMatch) {
          const rawName = filenameMatch[1].replace(/"$/, "");
          try {
            fileName = decodeURIComponent(rawName);
          } catch {
            fileName = rawName;
          }
        }

        if (exceededLimit || bytes.byteLength > MAX_INLINE_DOWNLOAD_BYTES) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                fileId,
                fileName,
                contentType,
                sizeBytes,
                truncated: true,
                hint: `File exceeds ${MAX_INLINE_DOWNLOAD_BYTES} byte inline MCP cap; use 'elnora files download ${fileId} --output-file <path>' via CLI to save full binary.`,
              }),
            }],
          };
        }

        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const looksText =
          encoding === "utf8" ||
          (encoding === "auto" &&
            !bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0) &&
            (contentType.startsWith("text/") ||
              contentType.includes("json") ||
              contentType.includes("xml") ||
              contentType.includes("yaml") ||
              (fileName !== undefined && !isBinaryFilename(fileName))));

        const chosenEncoding = looksText ? "utf8" : "base64";
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              fileId,
              fileName,
              contentType,
              sizeBytes: bytes.byteLength,
              sha256,
              encoding: chosenEncoding,
              content: bytes.toString(chosenEncoding),
            }),
          }],
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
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
        page: z.number().int().min(1).default(1).describe("Page number"),
        pageSize: z.number().int().min(1).max(100).default(25).describe("Results per page"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_versions", getContext, async ({ fileId, page, pageSize }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/versions`, { page, pageSize });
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
      description: "Get a presigned download URL ({ downloadUrl }) for a specific file version.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        versionId: z.string().uuid().describe("Version UUID"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    withGuard("elnora_files_versionContent", getContext, async ({ fileId, versionId }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/versions/${versionId}/content`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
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
        ops: z.array(z.record(z.string(), z.unknown())).max(1000).describe("Edit operations (text.replace or office.text)"),
        encoding: z.string().max(32).optional().describe("Text encoding (default utf-8)"),
        bom: z.boolean().optional().describe("Whether base starts with a BOM"),
        sessionId: z.string().max(128).optional().describe("Optional edit session ID"),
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
      description: "Extract structured editable text runs from an Office document (DOCX/PPTX/XLSX).",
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
      description: "Promote a file to a new visibility level.",
      inputSchema: {
        fileId: z.string().uuid().describe("File UUID"),
        visibility: z.string().min(1).describe("Target visibility level"),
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
        limit: z.number().int().min(1).max(100).default(30).describe("Max results"),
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
        limit: z.number().int().min(1).max(100).default(30).describe("Max results"),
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
      description: "Get text/OCR/Docling extraction status for an uploaded file.",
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
      description: "Execute a script/code file inside a task's isolated sandbox (requires files:write and messages:write).",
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
        const result = await getClient().post(`/files/${fileId}/run`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    }),
  );
}
