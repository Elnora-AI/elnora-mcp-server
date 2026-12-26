import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { ElnoraApiClient } from "../services/elnora-api-client.js";
import { RequestContext } from "../server.js";
import { handleApiError } from "../services/error-handler.js";
import { isHazardFilename, guessMimeType, extractExtension } from "../lib/formats.generated.js";
import { registerFromCatalog } from "./registry-mount.js";

const MAX_CONCURRENCY = 10;

interface BulkUploadItem {
  fileName: string;
  content: string;
  encoding?: "utf8" | "base64";
  contentType?: string;
  folderId?: string;
  taskId?: string;
}

interface BulkParams {
  action:
    | "filesMove"
    | "filesArchive"
    | "filesRestore"
    | "filesCopy"
    | "filesShare"
    | "filesUnshare"
    | "filesUploadContent"
    | "tasksArchive"
    | "tasksUnarchive"
    | "reviewApprove"
    | "reviewReject";
  ids?: string[];
  destinationFolderId?: string;
  userId?: number;
  orgWide?: boolean;
  role?: "viewer" | "editor" | "admin";
  unsharePairs?: { fileId: string; aceId: string }[];
  uploads?: BulkUploadItem[];
  concurrency?: number;
}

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
  registerFromCatalog(server, "elnora_bulk", getContext, async (p: BulkParams) => {
    const client = getClient();
    const conc = Math.min(p.concurrency ?? 5, MAX_CONCURRENCY);
    const role = p.role ?? "editor";

    type ItemOutcome = { id: string; ok: boolean; data?: unknown; error?: string };

    const summarize = (outcomes: ItemOutcome[]) => {
      const succeeded = outcomes.filter((o) => o.ok);
      const failed = outcomes.filter((o) => !o.ok);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            action: p.action,
            total: outcomes.length,
            succeededCount: succeeded.length,
            failedCount: failed.length,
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
        try {
          await client.del(`/files/${fileId}/share/${aceId}`);
          return { id: `${fileId}:${aceId}`, ok: true };
        } catch (err) {
          return { id: `${fileId}:${aceId}`, ok: false, error: handleApiError(err) };
        }
      });
      return summarize(outcomes);
    }

    if (p.action === "filesUploadContent") {
      if (!p.uploads?.length) {
        return { content: [{ type: "text" as const, text: "Error: uploads array is required for filesUploadContent." }], isError: true };
      }
      const outcomes = await mapConcurrent(p.uploads, Math.min(conc, 5), async (u): Promise<ItemOutcome> => {
        if (isHazardFilename(u.fileName)) {
          return { id: u.fileName, ok: false, error: `Blocked hazard extension '${extractExtension(u.fileName)}'` };
        }
        const bytes = u.encoding === "base64" ? Buffer.from(u.content, "base64") : Buffer.from(u.content, "utf8");
        if (bytes.byteLength === 0 || bytes.byteLength > 5 * 1024 * 1024) {
          return { id: u.fileName, ok: false, error: "File must be between 1 B and 5 MB for bulk inline upload" };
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
          await client.post(`/files/${init.fileId}/upload/confirm`, undefined, { params: { versionId: init.versionId } });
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
          return { id: u.fileName, ok: false, error: handleApiError(err) };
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
            data = await client.post(`/files/${id}/share`, p.orgWide ? { isOrgWide: true, role } : { userId: p.userId, role });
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
        return { id, ok: false, error: handleApiError(err) };
      }
    });

    return summarize(outcomes);
  });
}
