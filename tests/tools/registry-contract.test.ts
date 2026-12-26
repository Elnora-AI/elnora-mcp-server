/**
 * Drift-proof contract tests for the unified capability registry mount:
 *   1. Exact 1:1 bijection between live registered MCP tools and `buildMcpToolCatalog()` (131 tools).
 *   2. Wire-level JSON Schema serialization check across all 131 tools (flat `type: "object"`,
 *      expected properties, zero top-level `oneOf`/`anyOf` — proves zero Zod v4 dual-instance drift).
 *   3. Sensitive parameter redaction coverage: every `sensitiveParams` entry across all 131 tools
 *      is actually redacted by `redactParams` in `src/middleware/tool-logging.ts`.
 *   4. Strict per-action validation on consolidated domain tools + fail-fast unknown tool guard.
 *   5. Bounded output ceiling preservation (`8 * 1024 * 1024` for binary/archive/CSV downloads).
 */
import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { ALL_SCOPES } from "../../src/constants.js";
import { redactParams } from "../../src/middleware/tool-logging.js";
import {
  BOUNDED_PAYLOAD_MAX_OUTPUT_CHARS,
  buildMcpToolCatalog,
  DEFAULT_MAX_OUTPUT_CHARS,
  resolveMaxOutputChars,
} from "../../src/registry/index.js";
import { createElnoraServer, type RequestContext } from "../../src/server.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";
import { registerFromCatalog } from "../../src/tools/registry-mount.js";

function makeSpyContext(): { client: ElnoraApiClient; getContext: () => RequestContext } {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    getWithHeaders: vi.fn().mockResolvedValue({ data: [], headers: {} }),
    getBytes: vi.fn().mockResolvedValue({ data: Buffer.alloc(0), contentType: "text/plain", headers: {}, exceededLimit: false, sizeBytes: 0 }),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  } as unknown as ElnoraApiClient;
  const ctx: RequestContext = { client, clientId: "contract-test", scopes: ALL_SCOPES };
  return { client, getContext: () => ctx };
}

describe("Unified capability registry contract", () => {
  const catalog = buildMcpToolCatalog();
  const catalogByName = new Map(catalog.map((d) => [d.name, d]));

  it("exposes exact 1:1 bijection between server registrations and buildMcpToolCatalog() (131 tools)", () => {
    expect(catalog.length).toBe(131);

    const { getContext } = makeSpyContext();
    const server = createElnoraServer(getContext, { filterByScope: false });
    const registeredNames = Object.keys(
      (server as unknown as Record<string, Record<string, unknown>>)._registeredTools,
    ).sort();
    const catalogNames = catalog.map((d) => d.name).sort();

    const missingInServer = catalogNames.filter((n) => !registeredNames.includes(n));
    const extraInServer = registeredNames.filter((n) => !catalogByName.has(n));

    expect(missingInServer).toEqual([]);
    expect(extraInServer).toEqual([]);
    expect(registeredNames.length).toBe(131);
  });

  it("serializes a valid, non-empty flat object JSON Schema over MCP tools/list for all 131 tools", async () => {
    const { getContext } = makeSpyContext();
    const server = createElnoraServer(getContext, { filterByScope: false });
    const client = new Client({ name: "contract-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();

      expect(tools.length).toBe(131);

      for (const tool of tools) {
        const descriptor = catalogByName.get(tool.name);
        expect(descriptor, `Descriptor missing for ${tool.name}`).toBeDefined();

        const schema = tool.inputSchema as Record<string, unknown>;
        expect(schema.type, `${tool.name} inputSchema.type`).toBe("object");
        expect(schema.oneOf, `${tool.name} must not have top-level oneOf`).toBeUndefined();
        expect(schema.anyOf, `${tool.name} must not have top-level anyOf`).toBeUndefined();

        const props = schema.properties as Record<string, unknown> | undefined;
        expect(props, `${tool.name} must serialize non-empty properties`).toBeDefined();
        const actualKeys = Object.keys(props ?? {}).sort();
        const expectedKeys = Object.keys(descriptor!.inputSchema.shape).sort();
        expect(actualKeys, `${tool.name} JSON Schema property keys`).toEqual(expectedKeys);
        expect(actualKeys.length, `${tool.name} property count`).toBeGreaterThanOrEqual(2);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("redacts every sensitiveParams entry across all 131 catalog tools in tool-logging", () => {
    const sentinel = "SUPER_SECRET_SENTINEL_VALUE_987654";
    const uniqueSensitive = new Set<string>();

    for (const tool of catalog) {
      for (const param of tool.sensitiveParams) {
        uniqueSensitive.add(param);

        const redactedString = redactParams({ [param]: sentinel });
        expect(
          JSON.stringify(redactedString),
          `${tool.name}.${param} (string) leaked raw value in audit logs`,
        ).not.toContain(sentinel);

        const redactedArray = redactParams({ [param]: [sentinel, "other"] });
        expect(
          JSON.stringify(redactedArray),
          `${tool.name}.${param} (array) leaked raw value in audit logs`,
        ).not.toContain(sentinel);

        const redactedObject = redactParams({ [param]: { nested: sentinel } });
        expect(
          JSON.stringify(redactedObject),
          `${tool.name}.${param} (object) leaked raw value in audit logs`,
        ).not.toContain(sentinel);
      }
    }

    // Sanity check that the catalog actually declares substantial sensitive parameters
    expect(uniqueSensitive.size).toBeGreaterThanOrEqual(25);
  });

  it("validates consolidated tool action parameters via descriptor.actionSchemas before calling the API", async () => {
    const { client, getContext } = makeSpyContext();
    const server = createElnoraServer(getContext, { filterByScope: false });
    const tools = (
      server as unknown as {
        _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }>;
      }
    )._registeredTools;

    const cases: Array<{ tool: string; args: Record<string, unknown>; expectedField: string }> = [
      { tool: "elnora_routines", args: { action: "get" }, expectedField: "routineId" },
      { tool: "elnora_design", args: { action: "uploadLogo" }, expectedField: "mime" },
      { tool: "elnora_models", args: { action: "createBudgetRequest" }, expectedField: "taskId" },
      { tool: "elnora_orgs_export", args: { action: "download", orgId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" }, expectedField: "jobId" },
      { tool: "elnora_bulk", args: { action: "filesMove" }, expectedField: "ids" },
    ];

    for (const c of cases) {
      const res = await tools[c.tool].handler(c.args, {});
      expect(res.isError, `${c.tool}(${c.args.action}) should fail validation`).toBe(true);
      expect(res.content[0].text, `${c.tool}(${c.args.action}) should mention ${c.expectedField}`).toContain(c.expectedField);
    }

    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put).not.toHaveBeenCalled();
    expect(client.patch).not.toHaveBeenCalled();
    expect(client.del).not.toHaveBeenCalled();
  });

  it("throws loudly at startup when registerFromCatalog receives an unregistered tool name", () => {
    const { getContext } = makeSpyContext();
    const server = new McpServer({ name: "test", version: "0.0.0" });
    expect(() =>
      registerFromCatalog(server, "elnora_nonexistent_tool", getContext, async () => ({
        content: [{ type: "text", text: "ok" }],
      })),
    ).toThrow(/not registered in the canonical capability catalog/);
  });

  it("preserves the 8 MB output character ceiling for bounded binary, archive, and CSV download tools", () => {
    expect(BOUNDED_PAYLOAD_MAX_OUTPUT_CHARS).toBe(8 * 1024 * 1024);
    expect(DEFAULT_MAX_OUTPUT_CHARS).toBe(100_000);

    expect(resolveMaxOutputChars("elnora_files_download", {})).toBe(8 * 1024 * 1024);
    expect(resolveMaxOutputChars("elnora_orgs_export", { action: "download" })).toBe(8 * 1024 * 1024);
    expect(resolveMaxOutputChars("elnora_orgs_export", { action: "status" })).toBe(100_000);

    for (const csvAction of ["eventsCsv", "queryCsv", "activityCsv", "myQueryCsv", "myActivityCsv"]) {
      expect(resolveMaxOutputChars("elnora_credits_usage", { action: csvAction })).toBe(8 * 1024 * 1024);
    }
    expect(resolveMaxOutputChars("elnora_credits_usage", { action: "balance" })).toBe(100_000);
    expect(resolveMaxOutputChars("elnora_tasks_list", {})).toBe(100_000);
  });
});
