import { describe, it, expect } from "vitest";
import { formatToolResult, shapeResult } from "../../src/services/response-formatter.js";

describe("formatToolResult", () => {
  it("returns the input unchanged when no options are set", () => {
    expect(formatToolResult("[]", {})).toBe("[]");
    expect(formatToolResult('{"a":1}', {})).toBe('{"a":1}');
  });

  it("returns non-JSON input unchanged", () => {
    expect(formatToolResult("raw file content", { compact: true })).toBe("raw file content");
  });

  // Regression: compact on an EMPTY result must stay a valid JSON string.
  // stripEmpty([]) → undefined and JSON.stringify(undefined) → undefined, which
  // previously produced `text: undefined` and crashed the tool call with -32602.
  it("keeps an empty array as '[]' under compact (not undefined)", () => {
    const out = formatToolResult("[]", { compact: true });
    expect(out).toBe("[]");
    expect(typeof out).toBe("string");
  });

  it("keeps an empty object as '{}' under compact", () => {
    const out = formatToolResult("{}", { compact: true });
    expect(out).toBe("{}");
    expect(typeof out).toBe("string");
  });

  it("always returns a string even when compaction strips everything", () => {
    // An object whose only values are empty collapses to undefined via stripEmpty.
    expect(formatToolResult('{"note":"","meta":{}}', { compact: true })).toBe('{"note":"","meta":{}}');
  });

  it("compact keeps empty lists", () => {
    expect(JSON.parse(formatToolResult('{"items":[],"note":""}', { compact: true }))).toEqual({ items: [] });
    const connection = { id: "c", allowedTools: [], owner: null, nested: { tags: [], label: "" } };
    expect(JSON.parse(formatToolResult(JSON.stringify(connection), {}))).toEqual({ id: "c", allowedTools: [], nested: { tags: [] } });
    expect(formatToolResult('{"note":"","tags":[]}', { compact: true })).toBe('{"tags":[]}');
  });

  it("keeps a null that is an answer: no limit, and a gap in a list", () => {
    const usage = { limit: null, monthlyLimit: null, spent: 3, values: [1, null, 3] };
    expect(shapeResult({ ...usage, note: null }, {})).toEqual(usage);
  });

  it("compacts a non-empty result (strips null/empty fields)", () => {
    const out = formatToolResult('{"id":"x","note":null,"tags":[]}', { compact: true });
    expect(JSON.parse(out)).toEqual({ id: "x", tags: [] });
  });

  it("preserves empty items: [] on paginated list envelopes under default compaction", () => {
    const folderFilesEnvelope = JSON.stringify({
      items: [],
      page: 1,
      pageSize: 50,
      totalCount: 0,
      totalPages: 0,
      hasNextPage: false,
    });
    expect(JSON.parse(formatToolResult(folderFilesEnvelope, {}))).toEqual({
      items: [],
      page: 1,
      pageSize: 50,
      totalCount: 0,
      totalPages: 0,
      hasNextPage: false,
    });

    const filesListEnvelope = JSON.stringify({
      items: [],
      page: 1,
      pageSize: 50,
      totalCount: 0,
      truncated: false,
    });
    expect(JSON.parse(formatToolResult(filesListEnvelope, { compact: true }))).toEqual({
      items: [],
      page: 1,
      pageSize: 50,
      totalCount: 0,
      truncated: false,
    });

    expect(JSON.parse(formatToolResult('{"items":[],"note":""}', { compact: true }))).toEqual({
      items: [],
    });
  });

  it("preserves empty top-level collection keys", () => {
    for (const key of ["items", "files", "folders", "tasks", "messages", "results", "members", "invitations", "data"]) {
      const out = formatToolResult(JSON.stringify({ [key]: [], totalCount: 0, extra: "" }), {});
      expect(JSON.parse(out), `top-level '${key}' must keep []`).toEqual({ [key]: [], totalCount: 0 });
    }
  });

  it("applies fields filtering", () => {
    const out = formatToolResult('[{"id":"1","name":"a","extra":9}]', { fields: "id,name" });
    expect(JSON.parse(out)).toEqual([{ id: "1", name: "a" }]);
  });

  describe("fields", () => {
    const shape = (data: unknown, fields: string, compact = true) =>
      JSON.parse(formatToolResult(JSON.stringify(data), { fields, compact }));

    it("fields filters lists under other names", () => {
      expect(shape({ models: [{ id: "m", name: "M", zdr: true }], totalCount: 9 }, "id,name")).toEqual({
        models: [{ id: "m", name: "M" }],
        totalCount: 9,
      });
      const bulk = { action: "filesArchive", succeededCount: 1, failedCount: 1, results: [{ id: "a", ok: true, x: 1 }, { id: "b", ok: false, x: 2 }] };
      expect(shape(bulk, "id,ok")).toEqual({ ...bulk, results: [{ id: "a", ok: true }, { id: "b", ok: false }] });
    });

    it("fields finds a value one level down and leaves out what has none of them", () => {
      const usage = {
        wholeOrg: true,
        totals: { creditsUsed: 5, calls: 2 },
        groups: [{ label: "Chat", creditsUsed: 5, calls: 2 }],
        series: [{ periodStart: "2026-01-01" }],
        notes: [],
      };
      // `series: []` would say that there is no series.
      expect(shape(usage, "creditsUsed")).toEqual({
        wholeOrg: true,
        totals: { creditsUsed: 5 },
        groups: [{ creditsUsed: 5 }],
        notes: [],
      });
    });

    it("fields of the outer object win over its lists", () => {
      expect(shape({ id: "t", status: "active", messages: [{ id: "m" }] }, "id,status")).toEqual({ id: "t", status: "active" });
    });

    it("fields keeps the tree", () => {
      const leaf = { id: "c", name: "C", kind: "folder" };
      const node = { id: "b", name: "B", kind: "folder", children: [leaf] };
      const filtered = [{ id: "b", name: "B", children: [{ id: "c", name: "C" }] }];
      expect(shape({ roots: [node], truncated: true }, "id,name")).toEqual({ roots: filtered, truncated: true });
      expect(shape({ id: "a", name: "A", kind: "folder", children: [node], truncated: false }, "id,name")).toEqual({
        id: "a",
        name: "A",
        children: filtered,
        truncated: false,
      });
    });

    it("fields keeps the markers", () => {
      expect(shape({ id: "a", title: "A", childrenNotLoaded: true }, "id")).toEqual({ id: "a", childrenNotLoaded: true });
      const markers = { truncated: true, truncatedFields: ["log"], hint: "h", childrenNotLoaded: true, depthLimited: true, rateLimited: true };
      expect(shape({ id: "a", log: "x", ...markers }, "id")).toEqual({ id: "a", ...markers });
      expect(shape({ items: [{ id: "a", x: 1, ...markers }], x: 1, ...markers }, "id")).toEqual({ items: [{ id: "a", ...markers }], ...markers });
    });

    it("fields keeps the note that an edit waits for its owner", () => {
      const routine = { id: "a", status: "active", latestVersion: 2, pendingApproval: "It waits." };
      expect(shape(routine, "id,status")).toEqual({ id: "a", status: "active", pendingApproval: "It waits." });
    });

    it("fields keeps the paging values of a page, and an outer value that was asked for", () => {
      const page = { items: [{ id: "a", x: 1 }], nextCursor: "n", hasMore: true, total: { credits: 3 }, other: 1 };
      expect(shape(page, "id")).toEqual({ items: [{ id: "a" }], nextCursor: "n", hasMore: true });
      expect(shape(page, "id,total")).toEqual({ items: [{ id: "a" }], nextCursor: "n", hasMore: true, total: { credits: 3 } });
      expect(shape(page, "total")).toEqual({ nextCursor: "n", hasMore: true, total: { credits: 3 } });
    });

    it.each([
      ["a list", [{ id: "a" }]],
      ["a page", { items: [{ id: "a" }], totalCount: 1 }],
      ["a list under another name", { models: [{ id: "a" }], totalCount: 1 }],
      ["one object", { id: "a", status: "active" }],
      ["a list of texts", { makers: ["a"], count: 1 }],
    ])("an unknown field returns the full result with a note: %s", (_label, data) => {
      expect(shape(data, "title,nme")).toEqual({
        note: "None of the requested fields exist here. Showing the full result.",
        result: data,
      });
    });

    it.each([[[]], [{ items: [], totalCount: 0 }], [{ models: [], totalCount: 0 }], [{}]])("an empty list needs no note: %j", (data) => {
      expect(shape(data, "id")).toEqual(data);
      expect(shape(data, "id", false)).toEqual(data);
    });

    it("shapeResult gives the same data without the size limit", () => {
      expect(shapeResult({ items: [{ id: "a", x: null }], note: "" }, {})).toEqual({ items: [{ id: "a" }] });
      expect(shapeResult([{ id: "a", x: null }], { compact: false, fields: "x" })).toEqual([{ x: null }]);
    });
  });

  describe("size limit", () => {
    const LIMIT = 10_000;
    const cut = (data: unknown, options = {}) => {
      const out = formatToolResult(JSON.stringify(data), { maxChars: LIMIT, ...options });
      expect(out.length).toBeLessThanOrEqual(LIMIT);
      return JSON.parse(out);
    };
    const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `r${i}`, text: "x".repeat(1000) }));

    it.each([
      ["with more pages", { nextCursor: "next", hasMore: true }],
      ["on the last page", { nextCursor: null, hasMore: false }],
    ])("drops a cursor that would skip the cut items (%s)", (_label, paging) => {
      const result = cut({ items: rows(30), ...paging });

      expect(result.items.length).toBeGreaterThan(5);
      expect(result.items).toEqual(rows(30).slice(0, result.items.length));
      expect(result).not.toHaveProperty("nextCursor");
      expect(result).toMatchObject({ hasMore: true, truncated: true, returnedCount: result.items.length, originalItemCount: 30 });
      expect(result.hint).toContain(`Ask again with limit=${result.items.length} to get a cursor that continues here.`);
    });

    it("a cut page without a cursor keeps its numbers", () => {
      const result = cut({ items: rows(30), page: 1, pageSize: 30, totalCount: 90 });
      expect(result).toMatchObject({ page: 1, pageSize: 30, totalCount: 90, truncated: true });
      expect(result).not.toHaveProperty("hasMore");
      expect(result.hint).toContain("page/pageSize");
    });

    it("says to narrow with fields when the first item alone is too large", () => {
      const huge = [{ id: "a", text: "x".repeat(2 * LIMIT) }];
      for (const result of [cut({ items: huge, nextCursor: "next", hasMore: true }), cut(huge)]) {
        expect(result.items).toEqual([]);
        expect(result).not.toHaveProperty("nextCursor");
        expect(result.hint).toContain("first item alone");
        expect(result.hint).toContain("'fields'");
      }
    });

    it("keeps small fields of a large object", () => {
      const result = cut({ id: "t", status: "active", isRunning: false, log: "line\n".repeat(LIMIT), steps: ["a", "b"] });

      expect(result).toMatchObject({ id: "t", status: "active", isRunning: false, steps: ["a", "b"], truncated: true, truncatedFields: ["log"] });
      expect(result.log.length).toBeGreaterThan(LIMIT / 2);
      expect("line\n".repeat(LIMIT).startsWith(result.log)).toBe(true);
      expect(result).not.toHaveProperty("preview");
    });

    it("cuts the largest list from the end", () => {
      const result = cut({ rows: rows(30), notes: ["short"], count: 30 });
      expect(result.rows.length).toBeGreaterThan(5);
      expect(result.rows).toEqual(rows(30).slice(0, result.rows.length));
      expect(result).toMatchObject({ notes: ["short"], count: 30, truncatedFields: ["rows"] });
    });

    it("cuts more than one field when it must", () => {
      const result = cut({ id: "t", a: "a".repeat(LIMIT), b: rows(30), c: "c".repeat(100) });
      expect(result).toMatchObject({ id: "t", c: "c".repeat(100) });
      expect(result.truncatedFields.sort()).toEqual(["a", "b"]);
    });

    it("cuts inside a nested result", () => {
      const result = cut({ items: rows(30), nextCursor: "next", hasMore: true }, { fields: "nme" });
      expect(result.note).toContain("None of the requested fields");
      expect(result.result.items.length).toBeGreaterThan(5);
      expect(result.result).not.toHaveProperty("nextCursor");
      expect(result.result.hint).toContain(`limit=${result.result.items.length}`);
    });

    it("stays within the limit for many small values and for one long text", () => {
      const map = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`key${i}`, i]));
      expect(cut(map)).toMatchObject({ truncated: true, originalChars: JSON.stringify(map).length });
      expect(cut("\u0001".repeat(LIMIT))).toMatchObject({ truncated: true });
    });

    it("never splits UTF-16 surrogate pairs when truncating JSON strings or plain text with non-BMP characters", () => {
      // Test both odd and even prefix offsets across emoji and supplementary math symbols.
      for (const prefix of ["", "a"]) {
        const text = `${prefix}${"🧬🧪𝐀".repeat(2500)}`;
        // Structured JSON truncation (leadingText path, above ENVELOPE_CHARS)
        for (const maxChars of [900, 901, 1000, 1001, 2000, 2001]) {
          const out = formatToolResult(JSON.stringify({ id: "t", body: text }), { maxChars });
          expect(out.length).toBeLessThanOrEqual(maxChars);
          expect(out.isWellFormed()).toBe(true);
          const parsed = JSON.parse(out) as { body?: string; truncated?: boolean };
          expect(parsed.truncated).toBe(true);
          if (typeof parsed.body === "string" && parsed.body.length > 0) {
            const lastCode = parsed.body.charCodeAt(parsed.body.length - 1);
            expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
            expect(parsed.body.isWellFormed()).toBe(true);
          }
        }
        // Plain-text fallback path (small maxChars or raw non-JSON text)
        for (const maxChars of [50, 51, 120, 121]) {
          const plainOut = formatToolResult(text, { maxChars });
          expect(plainOut.length).toBeLessThanOrEqual(maxChars);
          expect(plainOut.isWellFormed()).toBe(true);
        }
      }
    });
  });

  describe("100k-char cap enforcement", () => {
    it("never exceeds 100,000 chars for plain text inputs at 100,000, 100,001, and 250,000 chars", () => {
      const exact = "a".repeat(100_000);
      const exactOut = formatToolResult(exact, {});
      expect(exactOut.length).toBe(100_000);
      expect(exactOut).toBe(exact);

      for (const size of [100_001, 250_000]) {
        const input = "a".repeat(size);
        const out = formatToolResult(input, {});
        expect(out.length, `plain text length ${size} overshot cap`).toBeLessThanOrEqual(100_000);
        expect(out).toContain("[truncated ");
      }
    });

    it("never exceeds 100,000 chars for oversized JSON strings, quote-heavy objects, arrays, and item envelopes", () => {
      // Oversized JSON string literal
      for (const size of [100_001, 250_000]) {
        const out = formatToolResult(JSON.stringify("x".repeat(size)), {});
        expect(out.length, `JSON string ${size} overshot cap`).toBeLessThanOrEqual(100_000);
        expect(JSON.parse(out).truncated).toBe(true);
      }

      // Quote-heavy object whose JSON-escaped preview grows much larger than raw text
      const quoteHeavy: Record<string, string> = {};
      for (let i = 0; i < 6000; i++) quoteHeavy[`k${i}`] = `"val_${i}"`;
      const quoteHeavyRaw = JSON.stringify(quoteHeavy);
      expect(quoteHeavyRaw.length).toBeGreaterThan(100_001);
      const quoteHeavyOut = formatToolResult(quoteHeavyRaw, {});
      expect(quoteHeavyOut.length).toBeLessThanOrEqual(100_000);
      expect(JSON.parse(quoteHeavyOut).truncated).toBe(true);

      // Oversized array
      const bigArray = Array.from({ length: 3000 }, (_, i) => ({ id: i, text: "y".repeat(80) }));
      expect(JSON.stringify(bigArray).length).toBeGreaterThan(250_000);
      const arrayOut = formatToolResult(JSON.stringify(bigArray), {});
      expect(arrayOut.length).toBeLessThanOrEqual(100_000);
      const parsedArray = JSON.parse(arrayOut);
      expect(parsedArray.truncated).toBe(true);
      expect(Array.isArray(parsedArray.items)).toBe(true);

      // Oversized paginated items envelope with large sibling metadata
      const bigEnvelope = {
        items: Array.from({ length: 2000 }, (_, i) => ({ id: i, text: "z".repeat(80) })),
        meta: "m".repeat(2000),
      };
      const envelopeOut = formatToolResult(JSON.stringify(bigEnvelope), {});
      expect(envelopeOut.length).toBeLessThanOrEqual(100_000);
      expect(JSON.parse(envelopeOut).truncated).toBe(true);
    });

    it("respects small custom maxChars limits without overshooting", () => {
      expect(formatToolResult("a".repeat(200), { maxChars: 50 }).length).toBeLessThanOrEqual(50);
      expect(formatToolResult("a".repeat(200), { maxChars: 10 }).length).toBeLessThanOrEqual(10);
      expect(formatToolResult(JSON.stringify({ big: "a".repeat(500) }), { maxChars: 50 }).length).toBeLessThanOrEqual(50);
      expect(formatToolResult(JSON.stringify({ big: "a".repeat(500) }), { maxChars: 10 }).length).toBeLessThanOrEqual(10);
    });
  });
});
