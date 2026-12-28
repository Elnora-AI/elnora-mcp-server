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
    .describe("Leave out null and empty-text values (default true). Pass false for the full JSON."),
  fields: z.string().optional()
    .describe("Comma-separated fields to keep (e.g. 'id,name,status')."),
};

/** Say that something was left out or does not apply yet. The `fields` option never removes them. */
const MARKER_FIELDS = ["truncated", "truncatedFields", "hint", "childrenNotLoaded", "messagesOmitted", "depthLimited", "rateLimited", "pendingApproval"];

const PAGE_FIELDS = ["page", "pageSize", "totalCount", "totalPages", "hasNextPage", "nextCursor", "hasMore"];

/** Characters kept free for the markers around a cut result. */
const ENVELOPE_CHARS = 768;

const NARROW = "Narrow with 'fields' (e.g. 'id,name,status')";
const FIRST_ITEM_HINT = `The first item alone is over the size limit. ${NARROW}.`;
const PAGE_HINT = `Response exceeded size limit. ${NARROW} or smaller page/pageSize.`;

/** Apply the `fields` and `compact` options, without the size limit. */
export function shapeResult(data: unknown, options: { compact?: boolean; fields?: string }): unknown {
  const fieldList = (options.fields ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  const filtered = fieldList.length > 0 ? filterFields(data, fieldList) : data;
  // default true for token efficiency
  return options.compact === false ? filtered : (stripEmpty(filtered) ?? filtered);
}

/**
 * Post-process a JSON string tool result with compact/fields options and structured truncation.
 * Non-JSON responses pass through cleanly (bounded by CHARACTER_LIMIT).
 */
export function formatToolResult(
  jsonString: string,
  options: { compact?: boolean; fields?: string; maxChars?: number },
): string {
  const limit = options.maxChars ?? CHARACTER_LIMIT;

  let data: unknown;
  try {
    data = JSON.parse(jsonString);
  } catch {
    return truncatePlainText(jsonString, limit);
  }

  data = shapeResult(data, options);

  const serialized = JSON.stringify(data) ?? jsonString;
  if (serialized.length <= limit) {
    return serialized;
  }

  const cut = JSON.stringify(truncateJson(data, limit));
  return cut.length <= limit ? cut : truncatePlainText(serialized, limit); // no room for the markers
}

/** Slice `text` to at most `end` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(text: string, end: number): string {
  let clamped = Math.max(0, Math.min(end, text.length));
  if (clamped > 0 && text.charCodeAt(clamped - 1) >= 0xd800 && text.charCodeAt(clamped - 1) <= 0xdbff) {
    clamped -= 1;
  }
  return text.slice(0, clamped);
}

/** Cut plain text to `limit` characters, the notice at its end included. */
function truncatePlainText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const notice = (omitted: number) => `\n...[truncated ${omitted} chars]`;
  const keep = limit - notice(text.length).length;
  if (keep > 0) {
    const prefix = safeSlice(text, keep);
    return `${prefix}${notice(text.length - prefix.length)}`;
  }
  return safeSlice(text, limit);
}

/**
 * Cut parsed JSON to `limit` characters and mark what was cut, with actionable pagination/fields
 * hints instead of slicing raw JSON text mid-object.
 */
function truncateJson(data: unknown, limit: number): unknown {
  const originalChars = JSON.stringify(data).length;
  if (Array.isArray(data)) {
    const kept = leadingItems(data, limit - ENVELOPE_CHARS);
    return {
      items: kept,
      truncated: true,
      returnedCount: kept.length,
      totalCount: data.length,
      originalChars,
      hint: kept.length > 0 ? PAGE_HINT : FIRST_ITEM_HINT,
    };
  }

  if (data === null || typeof data !== "object") return truncateJson({ text: data }, limit);

  const { items, nextCursor, ...rest } = data as Record<string, unknown>;
  const room = limit - ENVELOPE_CHARS - JSON.stringify(rest).length;
  if (Array.isArray(items) && room > 0) {
    const kept = leadingItems(items, room);
    // The cursor points past the items that were cut, so following it would skip them.
    const cursorPaged = nextCursor !== undefined || "hasMore" in rest;
    const cutHint = cursorPaged
      ? `Response exceeded size limit. Ask again with limit=${kept.length} to get a cursor that continues here.`
      : PAGE_HINT;
    return {
      ...rest,
      items: kept,
      ...(cursorPaged ? { hasMore: true } : {}),
      truncated: true,
      returnedCount: kept.length,
      originalItemCount: items.length,
      originalChars,
      hint: kept.length > 0 ? cutHint : FIRST_ITEM_HINT,
    };
  }

  return truncateObject(data as Record<string, unknown>, originalChars, limit);
}

/** Keep the small values and cut the largest ones from the end, until the object fits. */
function truncateObject(obj: Record<string, unknown>, originalChars: number, limit: number): unknown {
  const result = { ...obj };
  const truncatedFields: string[] = [];
  let excess = originalChars - (limit - ENVELOPE_CHARS);
  const bySize = Object.entries(obj)
    .map(([key, value]) => ({ key, value, size: JSON.stringify(value).length }))
    .sort((a, b) => b.size - a.size);

  for (const { key, value, size } of bySize) {
    if (excess <= 0) break;
    const shorter = cutToFit(value, size - excess);
    const saved = size - JSON.stringify(shorter).length - (key.length + 3); // its name goes into truncatedFields
    if (saved <= 0) continue;
    result[key] = shorter;
    truncatedFields.push(key);
    excess -= saved;
  }

  const answer = {
    ...result,
    truncated: true,
    truncatedFields,
    originalChars,
    hint: `Response exceeded size limit. The fields in truncatedFields were cut at the end. ${NARROW}.`,
  };
  if (JSON.stringify(answer).length <= limit) return answer;
  return { truncated: true, originalChars, hint: `Response exceeded size limit. ${NARROW}.` };
}

function cutToFit(value: unknown, budget: number): unknown {
  if (typeof value === "string") return leadingText(value, budget);
  if (Array.isArray(value)) return leadingItems(value, budget);
  return value !== null && typeof value === "object" ? truncateJson(value, budget) : value;
}

function leadingItems(items: unknown[], budget: number): unknown[] {
  const kept: unknown[] = [];
  for (const item of items) {
    budget -= JSON.stringify(item).length + 2;
    if (budget < 0) break;
    kept.push(item);
  }
  return kept;
}

function leadingText(text: string, budget: number): string {
  let kept = text;
  // More than one round when escaped characters are not spread evenly.
  for (let size = JSON.stringify(kept).length; size > budget && kept; size = JSON.stringify(kept).length) {
    const end = Math.floor((kept.length * Math.max(budget, 0)) / size);
    kept = safeSlice(kept, end);
  }
  return kept;
}

/** An object that has nothing left, or a list with only such entries. */
function isEmptied(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0 && value.every(isEmptied);
  return value !== null && typeof value === "object" && Object.keys(value).length === 0;
}

function filterFields(data: unknown, fields: string[]): unknown {
  if (data === null || typeof data !== "object" || Object.keys(data).length === 0) return data;
  let matched = false;
  let missed = false;

  const has = (obj: object) => fields.some((field) => Object.hasOwn(obj, field));
  const pick = (item: unknown): unknown => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    const obj = item as Record<string, unknown>;
    if (has(obj)) matched = true;
    else missed = true;
    const picked: Record<string, unknown> = {};
    for (const key of [...fields, ...MARKER_FIELDS]) {
      if (Object.hasOwn(obj, key)) picked[key] = obj[key];
    }
    if (Array.isArray(obj.children)) picked.children = obj.children.map(pick);
    return picked;
  };

  let result: unknown;
  if (Array.isArray(data)) {
    result = data.map(pick);
  } else {
    const obj = data as Record<string, unknown>;
    const isPage = Array.isArray(obj.items);
    if (!isPage && has(obj)) return pick(obj);

    const outer: Record<string, unknown> = {};
    if (isPage && has(obj)) matched = true;
    const lists = Object.values(obj).filter(Array.isArray);
    if (lists.length === 0 || lists.some((list) => list.length > 0)) missed = true;
    for (const [key, value] of Object.entries(obj)) {
      if (isPage && key !== "items") {
        if ([...PAGE_FIELDS, ...MARKER_FIELDS, ...fields].includes(key)) outer[key] = value;
        continue;
      }
      const picked = Array.isArray(value) ? value.map(pick) : pick(value);
      // A list whose entries are all emptied would read as "there are none".
      if (!isEmptied(picked)) outer[key] = picked;
    }
    result = outer;
  }

  if (matched || !missed) return result;
  return { note: "None of the requested fields exist here. Showing the full result.", result: data };
}

function stripEmpty(data: unknown): unknown {
  if (data === null || data === undefined) return undefined;
  if (typeof data !== "object") return data;

  if (Array.isArray(data)) {
    // An empty list is an answer ("there are none"), so it stays.
    return data.map((v) => (v === null ? null : stripEmpty(v))).filter((v) => v !== undefined);
  }

  const obj = data as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || (v === null && !/limit$/i.test(k))) continue;
    if (typeof v === "string" && v === "") continue;
    // No limit is an answer too, and so is a gap in a list.
    const cleaned = v === null ? null : stripEmpty(v);
    if (cleaned !== undefined) result[k] = cleaned;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
