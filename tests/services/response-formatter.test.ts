import { describe, it, expect } from "vitest";
import { formatToolResult } from "../../src/services/response-formatter.js";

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
    // An object whose only values are non-collection empty values collapses via stripEmpty.
    const out = formatToolResult('{"note":"","tags":[]}', { compact: true });
    expect(typeof out).toBe("string");
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("compacts a non-empty result (strips null/empty fields)", () => {
    const out = formatToolResult('{"id":"x","note":null,"tags":[]}', { compact: true });
    expect(JSON.parse(out)).toEqual({ id: "x" });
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

  it("preserves empty top-level collection keys while still stripping non-collection and nested empty arrays", () => {
    for (const key of ["items", "files", "folders", "tasks", "messages", "results", "members", "invitations", "data"]) {
      const out = formatToolResult(JSON.stringify({ [key]: [], totalCount: 0, extra: "" }), {});
      expect(JSON.parse(out), `top-level '${key}' must keep []`).toEqual({ [key]: [], totalCount: 0 });
    }

    // Nested non-items empty arrays and non-collection arrays still compact away
    const nested = formatToolResult(JSON.stringify({ id: "1", tags: [], meta: { files: [] } }), { compact: true });
    expect(JSON.parse(nested)).toEqual({ id: "1" });
  });

  it("applies fields filtering", () => {
    const out = formatToolResult('[{"id":"1","name":"a","extra":9}]', { fields: "id,name" });
    expect(JSON.parse(out)).toEqual([{ id: "1", name: "a" }]);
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
