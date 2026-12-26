/**
 * MCP catalog generator for docs.elnora.ai.
 *
 * Runs every tool-registration function against a mock MCP server to capture the
 * exact tools the server exposes (name, description, annotations, input schema),
 * then emits one MDX page per category + a connection guide + meta.json for the
 * Fumadocs developer portal. Because it executes the real registrations, the
 * catalog can never drift from the deployed MCP server.
 *
 * Usage: tsx scripts/gen-docs-reference.ts --out ../elnora-docs/content/docs/mcp
 */

import { mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

import { registerTaskTools } from "../src/tools/tasks.js";
import { registerFileTools } from "../src/tools/files.js";
import { registerProtocolTools } from "../src/tools/protocols.js";
import { registerOrgTools } from "../src/tools/orgs.js";
import { registerFolderTools } from "../src/tools/folders.js";
import { registerReviewTools } from "../src/tools/review.js";
import { registerLibraryTools } from "../src/tools/library.js";
import { registerSearchTools } from "../src/tools/search.js";
import { registerRoutineTools } from "../src/tools/routines.js";
import { registerSkillTools } from "../src/tools/skills.js";
import { registerCreditsUsageTools } from "../src/tools/credits-usage.js";
import { registerSourceTools } from "../src/tools/sources.js";
import { registerConnectionTools } from "../src/tools/connections.js";
import { registerModelTools } from "../src/tools/models.js";
import { registerDesignTools } from "../src/tools/design.js";
import { registerSecretTools } from "../src/tools/secrets.js";
import { registerBulkTools } from "../src/tools/bulk.js";
import { registerApiKeyTools } from "../src/tools/api-keys.js";
import { registerAuditTools } from "../src/tools/audit.js";
import { registerAccountTools } from "../src/tools/account.js";
import { registerFeedbackTools } from "../src/tools/feedback.js";
import { registerHealthTools } from "../src/tools/health.js";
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
// capture tools via a mock server
// ---------------------------------------------------------------------------
interface ToolConfig {
	title?: string;
	description?: string;
	inputSchema?: z.ZodRawShape | z.ZodType;
	annotations?: Record<string, unknown>;
}
interface Captured {
	name: string;
	config: ToolConfig;
	category: string;
}

const tools: Captured[] = [];
let currentCategory = "";

// A no-op that survives any property access or call (e.g. `.enable()` chains).
const noopChain: unknown = new Proxy(function () {}, {
	get: () => noopChain,
	apply: () => noopChain,
});
const mockServer: unknown = new Proxy(
	{},
	{
		get(_t, prop) {
			if (prop === "registerTool") {
				return (name: string, config: ToolConfig) => {
					tools.push({ name, config: config ?? {}, category: currentCategory });
					return noopChain;
				};
			}
			return () => noopChain;
		},
	},
);
const stubGetClient = () => new Proxy({}, { get: () => () => {} });
const stubGetContext = () => ({ client: stubGetClient(), clientId: "stub", scopes: [] as string[] });

const REGISTRATIONS: [string, (s: any, gc: any, gx: any) => void][] = [
	["tasks", registerTaskTools],
	["files", registerFileTools],
	["protocols", registerProtocolTools],
	["orgs", registerOrgTools],
	["folders", registerFolderTools],
	["review", registerReviewTools],
	["library", registerLibraryTools],
	["search", registerSearchTools],
	["routines", registerRoutineTools],
	["skills", registerSkillTools],
	["credits-usage", registerCreditsUsageTools],
	["sources", registerSourceTools],
	["connections", registerConnectionTools],
	["models", registerModelTools],
	["design", registerDesignTools],
	["secrets", registerSecretTools],
	["bulk", registerBulkTools],
	["api-keys", registerApiKeyTools],
	["audit", registerAuditTools],
	["account", registerAccountTools],
	["feedback", registerFeedbackTools],
	["health", registerHealthTools],
];

for (const [cat, fn] of REGISTRATIONS) {
	currentCategory = cat;
	// biome-ignore lint/suspicious/noExplicitAny: mock server intentionally untyped
	fn(mockServer as any, stubGetClient as any, stubGetContext as any);
}

// ---------------------------------------------------------------------------
// exclude staff-only tools from the PUBLIC catalog
// ---------------------------------------------------------------------------
// docs.elnora.ai is public. A tool whose description says "(admin)" is for staff:
// it is not documented, and the docs safety-scan refuses to publish that marker.
function isInternalTool(t: Captured): boolean {
	return /\(admin\)/i.test(t.config.description ?? "");
}
const excluded = tools.filter(isInternalTool).map((t) => t.name);
for (let i = tools.length - 1; i >= 0; i--) {
	if (isInternalTool(tools[i])) tools.splice(i, 1);
}
if (excluded.length) {
	console.log(`Excluded ${excluded.length} staff-only tool(s) from the public catalog: ${excluded.join(", ")}`);
}

// ---------------------------------------------------------------------------
// helpers (MDX + table safe) — mirror the CLI generator
// ---------------------------------------------------------------------------
function inlineText(s: string | undefined): string {
	return (s ?? "")
		.replace(/\r?\n+/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/\{/g, "&#123;")
		.replace(/\}/g, "&#125;")
		.replace(/\|/g, "&#124;")
		.trim();
}
function frontmatterValue(s: string): string {
	return `"${(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n+/g, " ").trim()}"`;
}

interface ParamRow {
	name: string;
	type: string;
	required: boolean;
	description: string;
}

/** The parts of a JSON Schema that the tables show. */
interface JsonSchema {
	type?: string;
	format?: string;
	description?: string;
	enum?: unknown[];
	default?: unknown;
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
	required?: string[];
}

function typeName(s: JsonSchema): string {
	if (s.enum) return "enum";
	if (s.type === "array") return `${typeName(s.items ?? {})}[]`;
	// A union of objects has no type of its own.
	return s.format ?? s.type ?? "object";
}

function paramRows(inputSchema: ToolConfig["inputSchema"]): ParamRow[] {
	if (!inputSchema) return [];
	const schema = inputSchema instanceof z.ZodType ? inputSchema : z.object(inputSchema);
	const { properties = {}, required = [] } = z.toJSONSchema(schema, { io: "input" }) as JsonSchema;
	return Object.entries(properties)
		.filter(([name]) => !OUTPUT_FIELDS.has(name))
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, s]) => {
			const parts: string[] = [];
			if (s.description) parts.push(s.description);
			if (s.enum) parts.push(`One of: ${s.enum.map((v) => `\`${String(v)}\``).join(", ")}.`);
			if (s.default !== undefined) parts.push(`Default: \`${String(s.default)}\`.`);
			return { name, type: typeName(s), required: required.includes(name), description: parts.join(" ") };
		});
}

function badges(annotations: Record<string, unknown> | undefined): string {
	if (!annotations) return "";
	const tags: string[] = [];
	if (annotations.readOnlyHint) tags.push("Read-only");
	if (annotations.destructiveHint) tags.push("Destructive");
	if (annotations.idempotentHint) tags.push("Idempotent");
	return tags.length ? `*${tags.join(" · ")}*\n\n` : "";
}

function renderTool(t: Captured): string {
	const rows = paramRows(t.config.inputSchema);
	let out = `## ${t.name}\n\n`;
	if (t.config.description) out += `${inlineText(t.config.description)}\n\n`;
	out += badges(t.config.annotations);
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
// category metadata
// ---------------------------------------------------------------------------
const CATEGORY: Record<string, { title: string; blurb: string }> = {
	tasks: { title: "Tasks", blurb: "Create tasks, send messages, inspect provenance, and drive the Elnora agent." },
	files: { title: "Files", blurb: "Upload, download, edit, version, share, and execute workspace files." },
	protocols: { title: "Protocols", blurb: "Generate and optimize bioprotocols." },
	orgs: { title: "Organizations", blurb: "View your organization, its members and billing status, change its settings, and export its data." },
	folders: { title: "Folders", blurb: "Create and manage folders." },
	review: { title: "Review", blurb: "Approve or reject proposed Knowledge Base changes." },
	library: { title: "Library", blurb: "Manage your organization's shared library." },
	search: { title: "Search", blurb: "Search across your knowledge base and content." },
	routines: { title: "Routines", blurb: "Manage scheduled and command routines." },
	skills: { title: "Skills", blurb: "Manage personal and organization skills." },
	"credits-usage": { title: "Credits and usage", blurb: "View credits, usage, and spend limits, and manage saved usage views." },
	sources: { title: "Knowledge sources", blurb: "Sync knowledge from SharePoint, OneDrive, and Google Drive." },
	connections: { title: "Connections", blurb: "View providers and manage your personal connections." },
	models: { title: "Models", blurb: "View the model catalogue and policy, and request a task budget increase." },
	design: { title: "Design", blurb: "Manage your organization's design profile and logo." },
	secrets: { title: "Saved secrets", blurb: "List saved secrets. Metadata only, never the values." },
	bulk: { title: "Bulk", blurb: "Run up to 50 file, task, or review actions in one call." },
	"api-keys": { title: "API keys", blurb: "List your API keys and read the creation policy." },
	audit: { title: "Audit", blurb: "Read your organization's audit log." },
	account: { title: "Account", blurb: "View your identity, and manage your profile and legal agreements." },
	feedback: { title: "Feedback", blurb: "Submit product feedback." },
	health: { title: "Health", blurb: "Service health checks." },
};

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------
mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) {
	if (f.endsWith(".mdx") || f === "meta.json") rmSync(join(outDir, f));
}

const categoriesInOrder = REGISTRATIONS.map(([c]) => c);
for (const cat of categoriesInOrder) {
	const meta = CATEGORY[cat] ?? { title: cat, blurb: "" };
	const catTools = tools.filter((t) => t.category === cat).sort((a, b) => a.name.localeCompare(b.name));
	if (!catTools.length) continue;
	let body = `---\ntitle: ${frontmatterValue(meta.title)}\ndescription: ${frontmatterValue(meta.blurb)}\n---\n\n`;
	body += `${meta.blurb}\n\n`;
	for (const t of catTools) body += renderTool(t);
	writeFileSync(join(outDir, `${cat}.mdx`), body, "utf-8");
}

// connection guide (index) — stable; embedded here so the whole dir is generated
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
	.filter((c) => tools.some((t) => t.category === c))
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
	pages: ["index", ...categoriesInOrder.filter((c) => tools.some((t) => t.category === c))],
};
writeFileSync(join(outDir, "meta.json"), `${JSON.stringify(metaJson, null, 2)}\n`, "utf-8");

console.log(`Generated MCP catalog: ${tools.length} tools / ${categoriesInOrder.length} categories -> ${outDir}`);
