/**
 * MCP catalog generator for docs.elnora.ai.
 *
 * Introspects the live `createElnoraServer(..., { filterByScope: false })` over
 * an in-memory MCP transport (`tools/list`) to capture the exact wire-level tool
 * definitions (name, description, annotations, JSON Schema) and combines them
 * with canonical category and scope metadata from `src/registry/`.
 *
 * Emits one MDX page per category + a connection guide (`index.mdx`) + `meta.json`
 * for the Fumadocs developer portal. Because it introspects the real server, the
 * generated reference can never drift from the deployed MCP surface.
 *
 * Usage: tsx scripts/gen-docs-reference.ts --out ../elnora-docs/content/docs/mcp
 */

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { getMcpToolDescriptor, type McpToolDescriptor } from "../src/registry/index.js";
import { createElnoraServer, type RequestContext } from "../src/server.js";
import type { ElnoraApiClient } from "../src/services/elnora-api-client.js";
import { OUTPUT_OPTIONS_SCHEMA } from "../src/services/response-formatter.js";

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
let outArg = "../elnora-docs/content/docs/mcp";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out" && argv[i + 1]) {
    outArg = argv[i + 1];
    i++;
  }
}
const outDir = resolve(process.cwd(), outArg);
const OUTPUT_FIELDS = new Set(Object.keys(OUTPUT_OPTIONS_SCHEMA));

// ---------------------------------------------------------------------------
// live server introspection
// ---------------------------------------------------------------------------
interface CapturedTool {
  tool: Tool;
  category: string;
  descriptor?: McpToolDescriptor;
}

const stubClient = new Proxy({}, { get: () => () => {} }) as unknown as ElnoraApiClient;
const stubGetContext = (): RequestContext => ({
  client: stubClient,
  clientId: "docs-generator",
  scopes: [],
});

async function introspectServerTools(): Promise<CapturedTool[]> {
  const server = createElnoraServer(stubGetContext, { filterByScope: false });
  const client = new Client({ name: "elnora-docs-generator", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();

    return tools.map((tool) => {
      const descriptor = getMcpToolDescriptor(tool.name);
      const category = descriptor?.group ?? inferCategoryFromName(tool.name);
      return { tool, category, descriptor };
    });
  } finally {
    await client.close();
    await server.close();
  }
}

function inferCategoryFromName(toolName: string): string {
  const parts = toolName.split("_");
  return parts.length >= 2 ? parts[1] : "other";
}

// ---------------------------------------------------------------------------
// exclude staff-only tools from the PUBLIC catalog
// ---------------------------------------------------------------------------
const INTERNAL_TOOL_NAMES = new Set([
  "elnora_account_users",
  "elnora_account_addLegalDoc",
  "elnora_account_updateLegalDoc",
  "elnora_account_deleteLegalDoc",
  "elnora_orgs_listAll",
]);

function isInternalTool(entry: CapturedTool): boolean {
  if (INTERNAL_TOOL_NAMES.has(entry.tool.name)) return true;
  const desc = entry.tool.description ?? "";
  return /\bSystemAdmin\b/.test(desc) || /\(admin\)/i.test(desc);
}

// ---------------------------------------------------------------------------
// helpers (MDX + table safe)
// ---------------------------------------------------------------------------
function inlineText(s: string | undefined): string {
  return (s ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
    .replace(/\|/g, "&#124;")
    .trim();
}

function frontmatterValue(s: string): string {
  return `"${(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n+/g, " ").trim()}"`;
}

interface JsonSchemaProperty {
  type?: string | string[];
  format?: string;
  description?: string;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  items?: JsonSchemaProperty;
  anyOf?: JsonSchemaProperty[];
  oneOf?: JsonSchemaProperty[];
}

interface ParamRow {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

function jsonSchemaType(prop: JsonSchemaProperty | undefined): { type: string; enumValues: unknown[] | null } {
  if (!prop) return { type: "any", enumValues: null };

  if (Array.isArray(prop.enum)) {
    return { type: "enum", enumValues: prop.enum };
  }
  if (prop.const !== undefined) {
    return { type: typeof prop.const, enumValues: [prop.const] };
  }

  const variants = prop.anyOf ?? prop.oneOf;
  if (Array.isArray(variants) && variants.length > 0) {
    const nonNull = variants.filter((v) => v.type !== "null");
    if (nonNull.length === 1) {
      return jsonSchemaType(nonNull[0]);
    }
    const types = Array.from(new Set(nonNull.map((v) => jsonSchemaType(v).type)));
    return { type: types.join(" &#124; ") || "any", enumValues: null };
  }

  const primaryType = Array.isArray(prop.type)
    ? prop.type.find((t) => t !== "null") ?? prop.type[0]
    : prop.type;

  switch (primaryType) {
    case "string": {
      if (prop.format && ["uuid", "email", "uri", "url", "date-time", "cuid"].includes(prop.format)) {
        return { type: prop.format, enumValues: null };
      }
      return { type: "string", enumValues: null };
    }
    case "integer":
    case "number":
      return { type: "number", enumValues: null };
    case "boolean":
      return { type: "boolean", enumValues: null };
    case "array":
      return { type: `${jsonSchemaType(prop.items).type}[]`, enumValues: null };
    case "object":
      return { type: "object", enumValues: null };
    default:
      return { type: primaryType ? String(primaryType) : "any", enumValues: null };
  }
}

function paramRows(inputSchema: Tool["inputSchema"] | undefined): ParamRow[] {
  const properties = (inputSchema?.properties ?? {}) as Record<string, JsonSchemaProperty>;
  const requiredSet = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);

  return Object.entries(properties)
    .filter(([name]) => !OUTPUT_FIELDS.has(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, prop]) => {
      const { type, enumValues } = jsonSchemaType(prop);
      const parts: string[] = [];
      if (prop.description) parts.push(prop.description);
      if (enumValues) {
        parts.push(`One of: ${enumValues.map((v) => `\`${String(v)}\``).join(", ")}.`);
      }
      if (prop.default !== undefined) {
        parts.push(`Default: \`${String(prop.default)}\`.`);
      }
      const required = requiredSet.has(name) && prop.default === undefined;
      return { name, type, required, description: parts.join(" ") };
    });
}

function formatScopes(descriptor: McpToolDescriptor | undefined): string {
  if (!descriptor) return "";
  if (descriptor.actionScopes) {
    const byScope = new Map<string, string[]>();
    for (const [action, scopes] of Object.entries(descriptor.actionScopes)) {
      const key = scopes.length > 0 ? scopes.map((s) => `\`${s}\``).join(" + ") : "none";
      const list = byScope.get(key) ?? [];
      list.push(action);
      byScope.set(key, list);
    }
    const summary = [...byScope.entries()]
      .map(([scopeLabel, actions]) => `${scopeLabel} (${actions.join(", ")})`)
      .join("; ");
    return `**Required scopes by action:** ${summary}\n\n`;
  }
  if (descriptor.scopes.length === 0) {
    return "**Required scopes:** none\n\n";
  }
  return `**Required scopes:** ${descriptor.scopes.map((s) => `\`${s}\``).join(", ")}\n\n`;
}

function badges(annotations: Tool["annotations"] | undefined): string {
  if (!annotations) return "";
  const tags: string[] = [];
  if (annotations.readOnlyHint) tags.push("Read-only");
  if (annotations.destructiveHint) tags.push("Destructive");
  if (annotations.idempotentHint) tags.push("Idempotent");
  return tags.length ? `*${tags.join(" · ")}*\n\n` : "";
}

function renderTool(entry: CapturedTool): string {
  const { tool, descriptor } = entry;
  const rows = paramRows(tool.inputSchema);
  let out = `## ${tool.name}\n\n`;
  if (tool.description) out += `${inlineText(tool.description)}\n\n`;
  out += badges(tool.annotations);
  out += formatScopes(descriptor);
  if (rows.length) {
    out += "| Parameter | Type | Required | Description |\n";
    out += "| --- | --- | --- | --- |\n";
    for (const r of rows) {
      out += `| \`${r.name}\` | ${r.type} | ${r.required ? "yes" : "no"} | ${inlineText(r.description)} |\n`;
    }
    out += "\n";
  } else {
    out += "_No parameters._\n\n";
  }
  return out;
}

// ---------------------------------------------------------------------------
// category metadata (all 22 groups)
// ---------------------------------------------------------------------------
const CATEGORY_ORDER = [
  "tasks",
  "files",
  "folders",
  "protocols",
  "review",
  "library",
  "search",
  "routines",
  "skills",
  "usage",
  "sources",
  "connections",
  "models",
  "design",
  "secrets",
  "bulk",
  "orgs",
  "api-keys",
  "audit",
  "account",
  "feedback",
  "health",
] as const;

const CATEGORY: Record<string, { title: string; blurb: string }> = {
  tasks: { title: "Tasks", blurb: "Create tasks, exchange messages, inspect provenance, and control active runs." },
  files: { title: "Files", blurb: "Upload, download, version, edit, share, and execute workspace files." },
  folders: { title: "Folders", blurb: "Browse, organize, share, and manage Knowledge Base folders." },
  protocols: { title: "Protocols", blurb: "Generate and optimize bioprotocols in a single call." },
  review: { title: "KB review", blurb: "List, approve, and reject Knowledge Base auto-tidy proposals." },
  library: { title: "Library", blurb: "Manage your organization's shared library files and folders." },
  search: { title: "Search", blurb: "Search across tasks, files, and file contents." },
  routines: { title: "Routines", blurb: "Create, schedule, run, and manage automated routines." },
  skills: { title: "Skills", blurb: "Inspect, edit, publish, and restore personal and organization skills." },
  usage: { title: "Credits & usage", blurb: "Inspect credit balance, spend limits, usage ledgers, CSV exports, and saved views." },
  sources: { title: "Knowledge sources", blurb: "Connect and synchronize external storage sources (SharePoint, OneDrive, Google Drive)." },
  connections: { title: "Connections", blurb: "Inspect the provider catalog, Slack status, and manage personal MCP connections." },
  models: { title: "Models", blurb: "Inspect the model catalogue, organization policy, ZDR preview, and budget requests." },
  design: { title: "Design profile", blurb: "Manage your organization's brand design profile and deliverable logo." },
  secrets: { title: "Secrets metadata", blurb: "Inspect saved secret metadata (IDs and status — never secret values)." },
  bulk: { title: "Bulk operations", blurb: "Execute up to 50 file, task, or KB review actions in a single round-trip." },
  orgs: { title: "Organizations", blurb: "Inspect organization settings, members, billing status, SSO status, and compliance exports." },
  "api-keys": { title: "API keys", blurb: "Inspect API key metadata and your organization's API key creation policy." },
  audit: { title: "Audit", blurb: "Read your organization's audit log." },
  account: { title: "Account", blurb: "Inspect active identity and manage your account profile and legal agreements." },
  feedback: { title: "Feedback", blurb: "Submit product feedback." },
  health: { title: "Health", blurb: "Service health checks." },
};

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const captured = await introspectServerTools();

  const excluded = captured.filter(isInternalTool).map((c) => c.tool.name);
  const tools = captured.filter((c) => !isInternalTool(c));
  if (excluded.length) {
    console.log(`Excluded ${excluded.length} staff-only tool(s) from the public catalog: ${excluded.join(", ")}`);
  }

  const seenCategories = new Set(tools.map((t) => t.category));
  const categoriesInOrder = [
    ...CATEGORY_ORDER.filter((c) => seenCategories.has(c)),
    ...[...seenCategories].filter((c) => !(CATEGORY_ORDER as readonly string[]).includes(c)).sort(),
  ];

  mkdirSync(outDir, { recursive: true });
  for (const f of readdirSync(outDir)) {
    if (f.endsWith(".mdx") || f === "meta.json") rmSync(join(outDir, f));
  }

  for (const cat of categoriesInOrder) {
    const meta = CATEGORY[cat] ?? { title: cat, blurb: "" };
    const catTools = tools
      .filter((t) => t.category === cat)
      .sort((a, b) => a.tool.name.localeCompare(b.tool.name));
    if (!catTools.length) continue;
    let body = `---\ntitle: ${frontmatterValue(meta.title)}\ndescription: ${frontmatterValue(meta.blurb)}\n---\n\n`;
    body += `${meta.blurb}\n\n`;
    for (const t of catTools) body += renderTool(t);
    writeFileSync(join(outDir, `${cat}.mdx`), body, "utf-8");
  }

  const indexBody = `---
title: "MCP & integrations"
description: "Connect Claude Code, Cursor, VS Code, and other AI tools to Elnora over the Model Context Protocol."
---

The **Elnora MCP server** lets AI tools call the Elnora platform directly over the
[Model Context Protocol](https://modelcontextprotocol.io). It exposes **${tools.length} tools**
across ${categoriesInOrder.length} categories — the same operations as the REST API and CLI.

- **Endpoint:** \`https://mcp.elnora.ai/mcp\` (remote, Streamable HTTP — nothing to install)
- **Health:** \`https://mcp.elnora.ai/health\`

## Authentication

Two options:

1. **OAuth 2.1** (default) — your client opens a browser to authorize on first connect.
2. **API key** — send your Elnora API key in the \`X-API-Key\` header (created in the dashboard).

## Shared output options

Every tool also accepts two optional output-formatting parameters (omitted from individual tables below for brevity):

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| \`compact\` | boolean | no | Strip null/empty values (default \`true\`). Pass \`false\` for full raw JSON. |
| \`fields\` | string | no | Comma-separated fields to keep (e.g. \`id,name,status\`). |

## Connect your client

### Claude Code

\`\`\`bash
claude mcp add elnora --transport http --scope user https://mcp.elnora.ai/mcp
\`\`\`

### Cursor / VS Code / Codex (mcp.json)

\`\`\`json
{
  "mcpServers": {
    "elnora": {
      "url": "https://mcp.elnora.ai/mcp"
    }
  }
}
\`\`\`

## Tool catalog

${categoriesInOrder
  .map((c) => {
    const meta = CATEGORY[c] ?? { title: c, blurb: "" };
    const n = tools.filter((t) => t.category === c).length;
    return `- [${meta.title}](/docs/mcp/${c}) — ${meta.blurb} (${n} tool${n === 1 ? "" : "s"})`;
  })
  .join("\n")}
`;
  writeFileSync(join(outDir, "index.mdx"), indexBody, "utf-8");

  const metaJson = {
    title: "MCP & integrations",
    pages: ["index", ...categoriesInOrder],
  };
  writeFileSync(join(outDir, "meta.json"), `${JSON.stringify(metaJson, null, 2)}\n`, "utf-8");

  console.log(`Generated MCP catalog: ${tools.length} tools / ${categoriesInOrder.length} categories -> ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
