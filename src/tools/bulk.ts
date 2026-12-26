import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError, isRateLimited } from "../services/error-handler.js";
import { withGuard } from "./with-guard.js";
import { decodeInlineContent, INLINE_UPLOAD_LIMIT_ERROR, MAX_INLINE_UPLOAD_BYTES } from "./files.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../services/response-formatter.js";
import { isHazardFilename, guessMimeType, extractExtension } from "../lib/formats.generated.js";

const MAX_BULK_ITEMS = 50;
const MAX_CONCURRENCY = 10;

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * First-class bulk operations tool — executes up to 50 operations per call with bounded
 * concurrency (<= 10) and partial-failure reporting, slashing LLM round-trips and tokens.
 */
export function registerBulkTools(
  server: McpServer,
  getClient: () => ElnoraApiClient,
  getContext: () => RequestContext,
): void {
  server.registerTool(
    "elnora_bulk",
    {
      title: "elnora_bulk",
      description:
        "Execute up to 50 bulk actions in one round-trip with bounded concurrency and partial-failure reporting. Actions: filesMove, filesArchive, filesRestore, filesCopy, filesShare, filesUnshare, filesUploadContent (files:write); reviewApprove, reviewReject (files:read and files:write); tasksArchive (tasks:write); tasksUnarchive (tasks:read and tasks:write). filesUploadContent takes up to about 700 KB per call; for more use elnora_files_upload, PUT the bytes to its uploadUrl, then elnora_files_confirmUpload.",
      inputSchema: {
        action: z.enum([
          "filesMove",
          "filesArchive",
          "filesRestore",
          "filesCopy",
          "filesShare",
          "filesUnshare",
          "filesUploadContent",
          "tasksArchive",
          "tasksUnarchive",
          "reviewApprove",
          "reviewReject",
        ]).describe("Bulk operation"),
        ids: z.array(z.string().uuid()).min(1).max(MAX_BULK_ITEMS).optional().describe("Target UUIDs (files, tasks, or review items)"),
        destinationFolderId: z.string().uuid().optional().describe("Target folder UUID (filesMove, filesCopy, filesUploadContent)"),
        userId: z.number().int().positive().optional().describe("Recipient user ID (filesShare)"),
        orgWide: z.boolean().optional().describe("Share org-wide (filesShare)"),
        role: z.enum(["viewer", "editor", "admin"]).default("editor").describe("Share role (filesShare)"),
        unsharePairs: z.array(z.object({ fileId: z.string().uuid(), aceId: z.string().uuid() })).min(1).max(MAX_BULK_ITEMS).optional().describe("Pairs for filesUnshare"),
        uploads: z.array(z.object({
          fileName: z.string().min(1).max(255),
          content: z.string().min(1),
          encoding: z.enum(["utf8", "base64"]).default("utf8"),
          contentType: z.string().max(100).optional(),
          folderId: z.string().uuid().optional(),
          taskId: z.string().uuid().optional(),
        })).min(1).max(20).optional().describe("Files to upload end-to-end (filesUploadContent, max 20, up to about 700 KB together)"),
        concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).default(5).describe("Max parallel requests (1-10, default 5)"),
        ...OUTPUT_OPTIONS_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    withGuard("elnora_bulk", getContext, async (p) => {
      const client = getClient();
      const conc = Math.min(p.concurrency, MAX_CONCURRENCY);

      type ItemOutcome = {
        id: string;
        ok: boolean;
        data?: unknown;
        error?: string;
        notAttempted?: true;
        fileId?: string;
        versionId?: string;
      };

      // Waiting out a 429 for every item would only add to the load. The items that did not start go back to the caller.
      client.stopOnRateLimit();
      let rateLimited = false;
      const fail = (id: string, err: unknown): ItemOutcome => {
        if (isRateLimited(err)) rateLimited = true;
        return { id, ok: false, error: handleApiError(err) };
      };
      const notAttempted = (id: string): ItemOutcome =>
        ({ id, ok: false, notAttempted: true, error: "Not attempted: rate limit reached." });

      const summarize = (outcomes: ItemOutcome[]) => {
        const succeeded = outcomes.filter((o) => o.ok);
        const failed = outcomes.filter((o) => !o.ok && !o.notAttempted);
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              action: p.action,
              total: outcomes.length,
              succeededCount: succeeded.length,
              failedCount: failed.length,
              notAttemptedCount: outcomes.length - succeeded.length - failed.length,
              results: outcomes,
            }),
          }],
          ...(failed.length > 0 && succeeded.length === 0 ? { isError: true } : {}),
        };
      };

      if (p.action === "filesUnshare") {
        if (!p.unsharePairs?.length) {
          return { content: [{ type: "text" as const, text: "Error: unsharePairs is required for filesUnshare." }], isError: true };
        }
        const outcomes = await mapConcurrent(p.unsharePairs, conc, async ({ fileId, aceId }): Promise<ItemOutcome> => {
          if (rateLimited) return notAttempted(`${fileId}:${aceId}`);
          try {
            await client.del(`/files/${fileId}/share/${aceId}`);
            return { id: `${fileId}:${aceId}`, ok: true };
          } catch (err) {
            return fail(`${fileId}:${aceId}`, err);
          }
        });
        return summarize(outcomes);
      }

      if (p.action === "filesUploadContent") {
        if (!p.uploads?.length) {
          return { content: [{ type: "text" as const, text: "Error: uploads array is required for filesUploadContent." }], isError: true };
        }
        const uploads = p.uploads.map((u) => ({
          ...u,
          bytes: decodeInlineContent(u.content, u.encoding),
        }));
        if (uploads.reduce((total, u) => total + (u.bytes?.byteLength ?? 0), 0) > MAX_INLINE_UPLOAD_BYTES) {
          return { content: [{ type: "text" as const, text: INLINE_UPLOAD_LIMIT_ERROR }], isError: true };
        }
        const outcomes = await mapConcurrent(uploads, Math.min(conc, 5), async ({ bytes, ...u }): Promise<ItemOutcome> => {
          if (rateLimited) return notAttempted(u.fileName);
          if (isHazardFilename(u.fileName)) {
            return { id: u.fileName, ok: false, error: `Blocked hazard extension '${extractExtension(u.fileName)}'` };
          }
          if (!bytes) return { id: u.fileName, ok: false, error: "content is not valid base64" };
          if (bytes.byteLength === 0) {
            return { id: u.fileName, ok: false, error: "Uploaded file content cannot be empty" };
          }
          const mime = u.contentType ?? guessMimeType(u.fileName);
          const targetFolder = u.folderId ?? p.destinationFolderId;
          try {
            const initBody: Record<string, unknown> = {
              fileName: u.fileName,
              contentType: mime,
              fileSizeBytes: bytes.byteLength,
              ...(targetFolder ? { folderId: targetFolder } : {}),
              ...(u.taskId ? { taskId: u.taskId } : {}),
            };
            const endpoint = targetFolder ? `/folders/${targetFolder}/files/upload` : "/files/upload";
            const init = await client.post<{ fileId: string; versionId: string; uploadUrl: string }>(endpoint, initBody);
            await client.putPresignedBytes(init.uploadUrl, bytes, mime);
            try {
              await client.post(`/files/${init.fileId}/upload/confirm`, undefined, { params: { versionId: init.versionId } });
            } catch (err) {
              // The bytes are stored. With the ids the caller can still use elnora_files_confirmUpload.
              return { ...fail(u.fileName, err), fileId: init.fileId, versionId: init.versionId };
            }
            return {
              id: u.fileName,
              ok: true,
              data: {
                fileId: init.fileId,
                versionId: init.versionId,
                sizeBytes: bytes.byteLength,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              },
            };
          } catch (err) {
            return fail(u.fileName, err);
          }
        });
        return summarize(outcomes);
      }

      if (!p.ids?.length) {
        return { content: [{ type: "text" as const, text: `Error: ids array is required for action '${p.action}'.` }], isError: true };
      }

      if ((p.action === "filesMove" || p.action === "filesCopy") && !p.destinationFolderId) {
        return { content: [{ type: "text" as const, text: `Error: destinationFolderId is required for '${p.action}'.` }], isError: true };
      }

      if (p.action === "filesShare" && Boolean(p.orgWide) === (p.userId !== undefined)) {
        return { content: [{ type: "text" as const, text: "Error: filesShare requires exactly one of userId or orgWide=true." }], isError: true };
      }

      const outcomes = await mapConcurrent(p.ids, conc, async (id): Promise<ItemOutcome> => {
        if (rateLimited) return notAttempted(id);
        try {
          let data: unknown;
          switch (p.action) {
            case "filesMove":
              data = await client.patch(`/files/${id}/move`, { parentFolderId: p.destinationFolderId });
              break;
            case "filesArchive":
              await client.del(`/files/${id}`);
              data = { archived: true };
              break;
            case "filesRestore":
              data = await client.post(`/files/${id}/restore`, {});
              break;
            case "filesCopy":
              data = await client.post(`/files/${id}/copy`, { destinationFolderId: p.destinationFolderId });
              break;
            case "filesShare":
              data = await client.post(`/files/${id}/share`, p.orgWide ? { isOrgWide: true, role: p.role } : { userId: p.userId, role: p.role });
              break;
            case "tasksArchive":
              await client.del(`/tasks/${id}`);
              data = { archived: true };
              break;
            case "tasksUnarchive":
              await client.post(`/tasks/${id}/unarchive`, {});
              data = { unarchived: true };
              break;
            case "reviewApprove":
              data = await client.post(`/kb-review-items/${id}/approve`, {});
              break;
            case "reviewReject":
              data = await client.post(`/kb-review-items/${id}/reject`, {});
              break;
          }
          return { id, ok: true, data };
        } catch (err) {
          return fail(id, err);
        }
      });

      return summarize(outcomes);
    }),
  );
}
