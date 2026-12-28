/**
 * Structural checks on the deploy workflow: cloud credentials exist only in the
 * deploy job, which runs in the production environment and runs no package
 * manager or Node on the runner. Dependency install scripts and tests run in a
 * job that cannot request an OIDC token.
 *
 * Plain text checks (no YAML parser dependency): jobs are the 2-space-indented
 * keys under the top-level `jobs:` key, steps the 6-space `- ` items in a job.
 * Where a spelling could vary, the checks fail closed: `id-token` may appear
 * once in the whole file, inside the deploy job.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKFLOWS = fileURLToPath(new URL("../.github/workflows", import.meta.url));
const read = (file: string) => readFileSync(join(WORKFLOWS, file), "utf8").replace(/\r\n/g, "\n");
const DEPLOY = read("deploy.yml");

interface Workflow {
  header: string;
  jobs: Map<string, string>;
}

function parse(text: string): Workflow {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  expect(start, "workflow has a top-level jobs: key").toBeGreaterThanOrEqual(0);
  const jobs = new Map<string, string>();
  let name: string | null = null;
  let body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // next top-level key
    const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job) {
      if (name) jobs.set(name, body.join("\n"));
      name = job[1];
      body = [];
    } else if (name) {
      body.push(line);
    }
  }
  if (name) jobs.set(name, body.join("\n"));
  return { header: lines.slice(0, start).join("\n"), jobs };
}

/** The shell scripts of a job's `run:` steps, single-line or block. */
function runScripts(job: string): string[] {
  const lines = job.split("\n");
  const scripts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!/^[|>][-+]?\s*$/.test(m[2])) {
      scripts.push(m[2]);
      continue;
    }
    const indent = m[1].length;
    const block: string[] = [];
    while (i + 1 < lines.length && (lines[i + 1].trim() === "" || /^\s*/.exec(lines[i + 1])![0].length > indent)) {
      block.push(lines[++i]);
    }
    scripts.push(block.join("\n"));
  }
  return scripts;
}

const steps = (job: string) => job.split(/^(?= {6}- )/m).slice(1);
const uses = (job: string) => [...job.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((m) => m[1]);
const runsNpm = (job: string) => runScripts(job).some((s) => /\bnp[mx]\b/.test(s));
const usesAwsCredentials = (job: string) => job.includes("aws-actions/configure-aws-credentials");
const declaresEnvironment = (text: string) => /^\s*['"]?environment['"]?\s*:/im.test(text);

describe("deploy workflow", () => {
  const { header, jobs } = parse(DEPLOY);
  const tokenJobs = [...jobs].filter(([, body]) => body.includes("id-token"));

  it("lets exactly one job request an OIDC token, and no other way to grant one", () => {
    expect((DEPLOY.match(/id-token/g) ?? []).length, "id-token appears once in the file").toBe(1);
    expect(tokenJobs.map(([name]) => name)).toHaveLength(1);
    expect(DEPLOY).not.toMatch(/write-all/);
    // Jobs without their own permissions inherit these, not the repository default.
    expect(header).toMatch(/^permissions:/m);
  });

  it("runs the token job, and only that job, in the production environment", () => {
    const [deployName, deploy] = tokenJobs[0];
    expect(deploy).toMatch(/^ {4}environment:\s*production\s*$/m);
    for (const [name, body] of jobs) {
      if (name !== deployName) expect(declaresEnvironment(body), name).toBe(false);
    }
  });

  it("runs npm, but never in the token job", () => {
    expect([...jobs].some(([, body]) => runsNpm(body))).toBe(true);
    expect(runsNpm(tokenJobs[0][1])).toBe(false);
  });

  it("runs no package manager, Node or other jobs' output in the token job", () => {
    const [, deploy] = tokenJobs[0];
    for (const script of runScripts(deploy)) {
      expect(script).not.toMatch(/\b(npm|npx|yarn|pnpm|node|bun|deno|corepack)\b/);
    }
    for (const action of uses(deploy)) {
      expect(action).not.toMatch(/actions\/(setup-node|download-artifact|cache)\b/);
    }
  });

  it("pins every action in the token job to a commit", () => {
    const [, deploy] = tokenJobs[0];
    expect(uses(deploy).length).toBeGreaterThan(0);
    for (const action of uses(deploy)) {
      expect(action, action).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it("passes step outputs and event data to the token job's scripts only through env", () => {
    const [, deploy] = tokenJobs[0];
    for (const script of runScripts(deploy)) {
      expect(script).not.toContain("${{");
    }
  });

  it("stops the deploy unless the image tag is a release version or a commit SHA", () => {
    const [, deploy] = tokenJobs[0];
    const [step] = steps(deploy).filter((s) => s.includes("=~"));
    expect(step, "the image tag is validated with a regex").toBeDefined();
    expect(step).not.toMatch(/^\s*(-\s+)?(if|continue-on-error):/m);
    expect(step).toMatch(/\bexit 1\b/);
    const tag = new RegExp(/\[\[ "\$IMAGE_TAG" =~ (\S+) \]\]/.exec(step)![1]);
    for (const good of ["mcp-server-v1.8.12", "a1b2c3d", "0123456789abcdef0123456789abcdef01234567"]) {
      expect(tag.test(good), good).toBe(true);
    }
    for (const bad of ["", "latest", "mcp-server-v1.8.12$(id)", "v1.8.12", "A1B2C3D", "mcp-server-v1.8"]) {
      expect(tag.test(bad), bad).toBe(false);
    }
    expect(deploy.indexOf("=~")).toBeLessThan(deploy.indexOf("docker build"));
  });

  it("assumes the cloud role only in that job, after the image is built from the repo alone", () => {
    const [deployName, deploy] = tokenJobs[0];
    for (const [name, body] of jobs) {
      if (name !== deployName) expect(usesAwsCredentials(body), name).toBe(false);
    }
    expect(usesAwsCredentials(deploy)).toBe(true);
    const build = deploy.indexOf("docker build");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(build).toBeLessThan(deploy.indexOf("aws-actions/configure-aws-credentials"));
    for (const script of runScripts(deploy).filter((s) => s.includes("docker build"))) {
      expect(script.replace(/\\\n/g, " ")).not.toMatch(/--(build-arg|secret|ssh|network|build-context|allow)\b/);
    }
    expect(DEPLOY).not.toMatch(/ACTIONS_(ID_TOKEN_REQUEST|RUNTIME)_/);
  });

  it("deploys only after the tests pass, and never despite a failure", () => {
    const [, deploy] = tokenJobs[0];
    const testJobs = [...jobs].filter(([, body]) => runScripts(body).some((s) => /^npm test\b/.test(s.trim())));
    expect(testJobs).toHaveLength(1);
    expect(deploy).toMatch(new RegExp(`^ {4}needs:\\s*\\[?\\s*${testJobs[0][0]}\\b`, "m"));
    expect(deploy).not.toMatch(/^ {4}if:/m);
    expect(DEPLOY).not.toMatch(/continue-on-error/);
  });

  it("fails when ECS rolled the new revision back", () => {
    const [, deploy] = tokenJobs[0];
    const wait = deploy.indexOf("services-stable");
    expect(wait).toBeGreaterThanOrEqual(0);
    const [step] = steps(deploy.slice(wait)).filter((s) => s.includes('!= "$TASK_DEF_ARN"'));
    expect(step, "a step after the waiter compares the running revision").toBeDefined();
    expect(step).toMatch(/status==['`]PRIMARY['`]/);
    expect(step).not.toMatch(/^\s*(-\s+)?if:/m);
    expect(step).toMatch(/\bexit 1\b/);
  });

  it("queues deploys instead of running two at once", () => {
    expect(header).toMatch(/^concurrency:\n {2}group: \S+\n {2}cancel-in-progress: false$/m);
  });

  it("only lets deploy and npm publish name GitHub environments", () => {
    for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f) && !["deploy.yml", "publish.yml"].includes(f))) {
      expect(declaresEnvironment(read(file)), file).toBe(false);
    }
  });
});
