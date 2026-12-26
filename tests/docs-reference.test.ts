import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_SIGN_IN_SCOPES, SUPPORTED_SCOPES } from "../src/constants.js";
import { TOOL_SCOPES } from "../src/tools/scope-guard.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("scripts/gen-docs-reference.ts", () => {
  // The script deletes *.mdx in its output folder, so it always gets a new empty one.
  const outDir = mkdtempSync(join(tmpdir(), "elnora-docs-reference-"));
  afterAll(() => rmSync(outDir, { recursive: true, force: true }));

  it("documents every registered tool", { timeout: 60_000 }, () => {
    execFileSync(process.execPath, ["--import", "tsx", "scripts/gen-docs-reference.ts", "--out", outDir], { cwd: ROOT, stdio: "pipe" });
    const pages = readdirSync(outDir)
      .filter((f) => f.endsWith(".mdx"))
      .map((f) => readFileSync(join(outDir, f), "utf8"))
      .join("\n");
    const sections = new Map(
      pages.split(/^## (?=elnora_)/m).slice(1).map((s): [string, string] => [s.slice(0, s.indexOf("\n")), s]),
    );
    /** "type | required | description" of one parameter. */
    const row = (tool: string, param: string) => sections.get(tool)?.match(new RegExp(`^\\| \`${param}\` \\| (.*) \\|$`, "m"))?.[1];

    expect([...sections.keys()].sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    expect(row("elnora_tasks_get", "taskId")).toMatch(/^uuid \| yes \|/);
    expect(row("elnora_tasks_list", "page")).toMatch(/^integer \| no \|.*Default: `1`\./);
    expect(row("elnora_tasks_list", "ids")).toMatch(/^uuid\[\] \| no \|/);
    expect(row("elnora_design", "action")).toMatch(/^enum \| yes \|.*One of: `get`, `update`,/);
    // This tool registers a finished schema, not a plain field list.
    expect(row("elnora_tasks_stopAgents", "agentId")).toMatch(/^string \| no \|/);
  });
});

describe("README, INSTALL_FOR_AGENTS and local-e2e", () => {
  const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

  it("the docs name only tools that exist", () => {
    const unknown = ["README.md", "INSTALL_FOR_AGENTS.md", "docs/local-e2e.md"].flatMap((file) =>
      [...read(file).matchAll(/\belnora_[A-Za-z][\w-]*/g)]
        .map((m) => m[0])
        // "elnora_live_" is how an API key starts.
        .filter((name) => !name.startsWith("elnora_live_") && !Object.hasOwn(TOOL_SCOPES, name))
        .map((name) => `${file}: ${name}`),
    );
    expect(unknown).toEqual([]);
  });

  it("the README names every scope that a default sign-in leaves out", () => {
    const readme = read("README.md");
    const leftOut = SUPPORTED_SCOPES.filter((s) => !DEFAULT_SIGN_IN_SCOPES.includes(s));
    expect(leftOut.length).toBeGreaterThan(0);
    expect(leftOut.filter((s) => !readme.includes(`\`${s}\``))).toEqual([]);
  });
});
