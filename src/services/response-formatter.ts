/**
 * Token-efficient response formatting for MCP tool results.
 *
 * Defaults to compact single-line JSON with null/empty stripping ON (saves ~30-45% tokens
 * per response across every tool call) plus optional `fields` projection and structured
 * smart truncation that NEVER emits broken mid-JSON slices.
 */

import { z } from "zod";
import { CHARACTER_LIMIT } from "../constants.js";

/**
 * Shared Zod schema fragment for output options.
 * compact defaults to true for token efficiency; callers can pass compact=false for full raw JSON.
 */
export const OUTPUT_OPTIONS_SCHEMA = {
  compact: z.boolean().optional()
    .describe("Strip null/empty values (default true). Pass false for full raw JSON."),
  fields: z.string().optional()
    .describe("Comma-separated fields to keep (e.g. 'id,name,status')."),
};

/**
 * Post-process a JSON string tool result with compact/fields options and structured truncation.
 * Non-JSON responses pass through cleanly (bounded by CHARACTER_LIMIT).
 */
export function formatToolResult(
  jsonString: string,
  options: { compact?: boolean; fields?: string; maxChars?: number },
): string {
  const compact = options.compact !== false; // default true for token efficiency
  const hasFields = Boolean(options.fields && options.fields.trim().length > 0);
  const limit = options.maxChars ?? CHARACTER_LIMIT;

  let data: unknown;
  try {
    data = JSON.parse(jsonString);
  } catch {
    if (jsonString.length <= limit) return jsonString;
    return `${jsonString.slice(0, limit)}\n...[truncated ${jsonString.length - limit} chars]`;
  }

  if (hasFields) {
    const fieldList = options.fields!.split(",").map((f) => f.trim()).filter(Boolean);
    if (fieldList.length > 0) {
      data = filterFields(data, fieldList);
    }
  }

  if (compact) {
    const stripped = stripEmpty(data);
    if (stripped !== undefined) {
      data = stripped;
    }
  }

  const serialized = JSON.stringify(data) ?? jsonString;
  if (serialized.length <= limit) {
    return serialized;
  }

  return smartTruncateJson(data, serialized.length, limit);
}

/**
 * Produce a valid JSON truncation envelope with actionable pagination/fields hints instead of
 * slicing raw JSON text mid-object.
 */
function smartTruncateJson(data: unknown, originalChars: number, limit = CHARACTER_LIMIT): string {
  const hint = "Response exceeded size limit. Narrow with 'fields' (e.g. 'id,name,status') or smaller page/pageSize.";
  if (Array.isArray(data)) {
    const kept: unknown[] = [];
    let budget = limit - 512;
    for (const item of data) {
      const s = JSON.stringify(item);
      if (s.length + 2 > budget) break;
      kept.push(item);
      budget -= s.length + 2;
    }
    return JSON.stringify({
      items: kept,
      truncated: true,
      returnedCount: kept.length,
      totalCount: data.length,
      originalChars,
      hint,
    });
  }

  if (data && typeof data === "object" && "items" in data && Array.isArray((data as Record<string, unknown>).items)) {
    const obj = data as Record<string, unknown>;
    const allItems = obj.items as unknown[];
    const kept: unknown[] = [];
    let budget = limit - 768;
    for (const item of allItems) {
      const s = JSON.stringify(item);
      if (s.length + 2 > budget) break;
      kept.push(item);
      budget -= s.length + 2;
    }
    return JSON.stringify({
      ...obj,
      items: kept,
      truncated: true,
      returnedCount: kept.length,
      originalItemCount: allItems.length,
      originalChars,
      hint,
    });
  }

  const preview = JSON.stringify(data).slice(0, limit - 512);
  return JSON.stringify({
    truncated: true,
    originalChars,
    hint,
    preview,
  });
}

function filterFields(data: unknown, fields: string[]): unknown {
  if (data === null || data === undefined || typeof data !== "object") {
    return data;
  }

  const fieldSet = new Set(fields);

  if (Array.isArray(data)) {
    return data.map((item) => pickFields(item, fieldSet));
  }

  const obj = data as Record<string, unknown>;

  if ("items" in obj && Array.isArray(obj.items)) {
    const paginationKeys = new Set([
      "page", "pageSize", "totalCount", "totalPages", "hasNextPage",
      "nextCursor", "hasMore", "truncated",
    ]);
    const result: Record<string, unknown> = {};
    result.items = (obj.items as unknown[]).map((item) => pickFields(item, fieldSet));
    for (const [k, v] of Object.entries(obj)) {
      if (paginationKeys.has(k)) result[k] = v;
    }
    return result;
  }

  return pickFields(data, fieldSet);
}

function pickFields(item: unknown, fieldSet: Set<string>): unknown {
  if (item === null || item === undefined || typeof item !== "object" || Array.isArray(item)) {
    return item;
  }
  const obj = item as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const field of fieldSet) {
    if (Object.hasOwn(obj, field)) result[field] = obj[field];
  }
  return result;
}

function stripEmpty(data: unknown): unknown {
  if (data === null || data === undefined) return undefined;
  if (typeof data !== "object") return data;

  if (Array.isArray(data)) {
    const filtered = data
      .map(stripEmpty)
      .filter((v) => v !== undefined);
    return filtered.length > 0 ? filtered : undefined;
  }

  const obj = data as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === "string" && v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    const cleaned = stripEmpty(v);
    if (cleaned !== undefined) result[k] = cleaned;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
