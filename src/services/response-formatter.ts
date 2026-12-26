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
 * Top-level collection keys whose empty array (`[]`) must be preserved under default
 * compaction so callers iterating paginated or list envelopes never see `undefined`.
 */
const PRESERVED_COLLECTION_KEYS: ReadonlySet<string> = new Set([
  "items",
  "files",
  "folders",
  "tasks",
  "messages",
  "results",
  "members",
  "invitations",
  "data",
  "roots",
  "children",
  "agents",
  "jobs",
]);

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
    return truncatePlainText(jsonString, limit);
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

  return smartTruncateJson(data, serialized.length, limit, serialized);
}

/**
 * Truncate plain text to strictly <= `limit` characters, accounting for the notice suffix length
 * before slicing so the final string never overshoots `limit`.
 */
function truncatePlainText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return "";

  let omitted = text.length - limit;
  for (let i = 0; i < 4; i++) {
    const suffix = `\n...[truncated ${omitted} chars]`;
    if (suffix.length >= limit) {
      return text.slice(0, limit);
    }
    const keep = limit - suffix.length;
    const nextOmitted = text.length - keep;
    if (nextOmitted === omitted) {
      return `${text.slice(0, keep)}${suffix}`;
    }
    omitted = nextOmitted;
  }

  const suffix = `\n...[truncated ${omitted} chars]`;
  const keep = Math.max(0, limit - suffix.length);
  return keep > 0 ? `${text.slice(0, keep)}${suffix}`.slice(0, limit) : text.slice(0, limit);
}

/**
 * Produce a valid JSON truncation envelope with actionable pagination/fields hints instead of
 * slicing raw JSON text mid-object, while guaranteeing `result.length <= limit`.
 */
function smartTruncateJson(
  data: unknown,
  originalChars: number,
  limit = CHARACTER_LIMIT,
  serialized?: string,
): string {
  const hint = "Response exceeded size limit. Narrow with 'fields' (e.g. 'id,name,status') or smaller page/pageSize.";
  if (limit <= 0) return "";

  if (Array.isArray(data)) {
    const baseLen = JSON.stringify({
      items: [],
      truncated: true,
      returnedCount: data.length,
      totalCount: data.length,
      originalChars,
      hint,
    }).length;
    if (baseLen <= limit) {
      const kept: unknown[] = [];
      let budget = limit - baseLen;
      for (const item of data) {
        const s = JSON.stringify(item);
        const cost = kept.length === 0 ? s.length : s.length + 1;
        if (cost > budget) break;
        kept.push(item);
        budget -= cost;
      }
      const out = JSON.stringify({
        items: kept,
        truncated: true,
        returnedCount: kept.length,
        totalCount: data.length,
        originalChars,
        hint,
      });
      if (out.length <= limit) return out;
    }
  }

  if (data && typeof data === "object" && "items" in data && Array.isArray((data as Record<string, unknown>).items)) {
    const obj = data as Record<string, unknown>;
    const allItems = obj.items as unknown[];
    const baseLen = JSON.stringify({
      ...obj,
      items: [],
      truncated: true,
      returnedCount: allItems.length,
      originalItemCount: allItems.length,
      originalChars,
      hint,
    }).length;
    if (baseLen <= limit) {
      const kept: unknown[] = [];
      let budget = limit - baseLen;
      for (const item of allItems) {
        const s = JSON.stringify(item);
        const cost = kept.length === 0 ? s.length : s.length + 1;
        if (cost > budget) break;
        kept.push(item);
        budget -= cost;
      }
      const out = JSON.stringify({
        ...obj,
        items: kept,
        truncated: true,
        returnedCount: kept.length,
        originalItemCount: allItems.length,
        originalChars,
        hint,
      });
      if (out.length <= limit) return out;
    }
  }

  const rawJson = serialized ?? JSON.stringify(data) ?? "";
  const envelopeBaseLen = JSON.stringify({
    truncated: true,
    originalChars,
    hint,
    preview: "",
  }).length;

  if (envelopeBaseLen <= limit) {
    const maxEscapedPreviewChars = limit - envelopeBaseLen;
    let lo = 0;
    let hi = Math.min(rawJson.length, maxEscapedPreviewChars);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const escapedLen = JSON.stringify(rawJson.slice(0, mid)).length - 2;
      if (escapedLen <= maxEscapedPreviewChars) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    // Avoid splitting a UTF-16 surrogate pair at the slice boundary
    if (lo > 0) {
      const lastCode = rawJson.charCodeAt(lo - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        lo -= 1;
      }
    }
    const preview = rawJson.slice(0, lo);
    return JSON.stringify({
      truncated: true,
      originalChars,
      hint,
      preview,
    });
  }

  const minimal = JSON.stringify({ truncated: true });
  return minimal.length <= limit ? minimal : truncatePlainText(rawJson, limit);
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

function stripEmpty(data: unknown, isRoot = true): unknown {
  if (data === null || data === undefined) return undefined;
  if (typeof data !== "object") return data;

  if (Array.isArray(data)) {
    const filtered = data
      .map((v) => stripEmpty(v, false))
      .filter((v) => v !== undefined);
    return filtered.length > 0 ? filtered : undefined;
  }

  const obj = data as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === "string" && v === "") continue;
    if (Array.isArray(v)) {
      const preserveEmpty = k === "items" || (isRoot && PRESERVED_COLLECTION_KEYS.has(k));
      if (v.length === 0) {
        if (preserveEmpty) result[k] = [];
        continue;
      }
      const cleaned = stripEmpty(v, false);
      if (cleaned !== undefined) {
        result[k] = cleaned;
      } else if (preserveEmpty) {
        result[k] = [];
      }
      continue;
    }
    const cleaned = stripEmpty(v, false);
    if (cleaned !== undefined) result[k] = cleaned;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
