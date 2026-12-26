import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import {
  FORMAT_COUNT,
  isHazardFilename,
  isBinaryFilename,
  guessMimeType,
  extractExtension,
} from "../lib/formats.generated.js";
import { registerFromCatalog } from "./registry-mount.js";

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
  registerFromCatalog(server, "elnora_files_formats", getContext, async ({ live }: { live?: boolean }) => {
    try {
      if (live ?? true) {
        const result = await getClient().get("/formats");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify({ catalogCount: FORMAT_COUNT, defaultPolicy: "accept-opaque-binary" }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_files_list",
    getContext,
    async ({ q, folderId, page, pageSize }: { q?: string; folderId?: string; page?: number; pageSize?: number }) => {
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
    },
  );

  registerFromCatalog(server, "elnora_files_get", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().get(`/files/${fileId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_files_content", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().getFileContent(fileId);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_files_create",
    getContext,
    async ({ name, folder, type, description, contentType, content, tags }: {
      name: string;
      folder?: string;
      type?: string;
      description?: string;
      contentType?: string;
      content?: string;
      tags?: string[];
    }) => {
      if (isHazardFilename(name)) {
        return {
          content: [{ type: "text" as const, text: `Error: File extension '${extractExtension(name)}' is blocked by the platform hazard policy.` }],
          isError: true,
        };
      }
      try {
        const body: Record<string, unknown> = {
          name,
          fileType: type ?? "document",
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_upload",
    getContext,
    async ({ fileName, fileSizeBytes, contentType, folderId, taskId }: {
      fileName: string;
      fileSizeBytes: number;
      contentType?: string;
      folderId?: string;
      taskId?: string;
    }) => {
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_uploadContent",
    getContext,
    async ({ fileName, content, encoding, contentType, folderId, taskId }: {
      fileName: string;
      content: string;
      encoding?: "utf8" | "base64";
      contentType?: string;
      folderId?: string;
      taskId?: string;
    }) => {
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
          return { content: [{ type: "text" as const, text: `Error: Upload initiation returned incomplete response: ${JSON.stringify(init)}` }], isError: true };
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_uploadBatch",
    getContext,
    async ({ items }: {
      items: { fileName: string; fileSizeBytes: number; contentType?: string; folderId?: string; taskId?: string }[];
    }) => {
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_confirmUpload",
    getContext,
    async ({ fileId, versionId }: { fileId: string; versionId: string }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/upload/confirm`, undefined, { params: { versionId } });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_download",
    getContext,
    async ({ fileId, encoding }: { fileId: string; encoding?: "auto" | "utf8" | "base64" }) => {
      try {
        const enc = encoding ?? "auto";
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
          enc === "utf8" ||
          (enc === "auto" &&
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_update",
    getContext,
    async ({ fileId, name, description, folder, tags }: {
      fileId: string;
      name?: string;
      description?: string;
      folder?: string;
      tags?: string[];
    }) => {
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
    },
  );

  registerFromCatalog(server, "elnora_files_archive", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      await getClient().del(`/files/${fileId}`);
      return { content: [{ type: "text" as const, text: JSON.stringify({ archived: true, fileId }) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_files_archived", getContext, async ({ limit }: { limit?: number }) => {
    try {
      const result = await getClient().get("/files/archived", { limit });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_files_restore",
    getContext,
    async ({ fileId, versionId }: { fileId: string; versionId?: string }) => {
      try {
        const path = versionId ? `/files/${fileId}/versions/${versionId}/restore` : `/files/${fileId}/restore`;
        const result = await getClient().post(path, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { restored: true, fileId, versionId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_restoreVersion",
    getContext,
    async ({ fileId, versionId }: { fileId: string; versionId: string }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/versions/${versionId}/restore`, {});
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_versions",
    getContext,
    async ({ fileId, page, pageSize }: { fileId: string; page?: number; pageSize?: number }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/versions`, { page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_versionContent",
    getContext,
    async ({ fileId, versionId }: { fileId: string; versionId: string }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/versions/${versionId}/content`);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_createVersion",
    getContext,
    async ({ fileId, content }: { fileId: string; content: string }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/versions`, { content });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_edit",
    getContext,
    async ({ fileId, baseVersionId, ops, encoding, bom, sessionId }: {
      fileId: string;
      baseVersionId: string;
      ops: Record<string, unknown>[];
      encoding?: string;
      bom?: boolean;
      sessionId?: string;
    }) => {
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
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_officeText",
    getContext,
    async ({ fileId, versionId }: { fileId: string; versionId?: string }) => {
      try {
        const result = await getClient().get(`/files/${fileId}/office-text`, versionId ? { versionId } : undefined);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_promote",
    getContext,
    async ({ fileId, visibility }: { fileId: string; visibility: string }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/promote`, { visibility });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_files_fork", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().post(`/files/${fileId}/fork`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_files_copy",
    getContext,
    async ({ fileId, destinationFolderId }: { fileId: string; destinationFolderId: string }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/copy`, { destinationFolderId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_workingCopy",
    getContext,
    async ({ fileId, taskId }: { fileId: string; taskId: string }) => {
      try {
        const result = await getClient().post(`/files/${fileId}/working-copy`, undefined, { params: { taskId } });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_files_commit", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().post(`/files/${fileId}/commit`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_files_search",
    getContext,
    async ({ q, limit }: { q?: string; limit?: number }) => {
      try {
        const result = await getClient().get("/files/search", { q, limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_searchAttachments",
    getContext,
    async ({ q, limit }: { q?: string; limit?: number }) => {
      try {
        const result = await getClient().get("/attachments/search", { q, limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_searchContent",
    getContext,
    async ({ query, page, pageSize }: { query: string; page?: number; pageSize?: number }) => {
      try {
        const result = await getClient().get("/search/file-content", { q: query, page, pageSize });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_move",
    getContext,
    async ({ fileId, parentFolderId }: { fileId: string; parentFolderId: string }) => {
      try {
        const result = await getClient().patch(`/files/${fileId}/move`, { parentFolderId });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_share",
    getContext,
    async ({ fileId, userId, orgWide, role }: {
      fileId: string;
      userId?: number;
      orgWide?: boolean;
      role?: "viewer" | "editor" | "admin";
    }) => {
      const isOrgWide = Boolean(orgWide);
      const effectiveRole = role ?? "editor";
      if (isOrgWide === (userId !== undefined)) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "Specify exactly one recipient: either userId or orgWide." }) }], isError: true };
      }
      try {
        const body = isOrgWide ? { isOrgWide: true, role: effectiveRole } : { userId, role: effectiveRole };
        const result = await getClient().post(`/files/${fileId}/share`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(
    server,
    "elnora_files_unshare",
    getContext,
    async ({ fileId, aceId }: { fileId: string; aceId: string }) => {
      try {
        await getClient().del(`/files/${fileId}/share/${aceId}`);
        return { content: [{ type: "text" as const, text: JSON.stringify({ revoked: true, fileId, aceId }) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );

  registerFromCatalog(server, "elnora_files_shares", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().get(`/files/${fileId}/shares`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_files_access", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().get(`/files/${fileId}/access`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_files_extraction", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().get(`/files/${fileId}/extraction`);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(server, "elnora_files_retryExtraction", getContext, async ({ fileId }: { fileId: string }) => {
    try {
      const result = await getClient().post(`/files/${fileId}/extraction/retry`, {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
    }
  });

  registerFromCatalog(
    server,
    "elnora_files_run",
    getContext,
    async ({ fileId, taskId, language, versionId }: {
      fileId: string;
      taskId: string;
      language: string;
      versionId?: string;
    }) => {
      try {
        const body: Record<string, unknown> = { taskId, language: normalizeRunLanguage(language) };
        if (versionId) body.versionId = versionId;
        const result = await getClient().post(`/files/${fileId}/run`, body);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: handleApiError(error) }], isError: true };
      }
    },
  );
}
