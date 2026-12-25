/**
 * Behaviour of .github/scripts/copy-task-definition.sh, which the deploy job runs to copy
 * the service's task definition template with the image the run built.
 *
 * Each case runs the script under bash with a fake `aws` written to a temporary directory
 * at test time (so the file mode never depends on how the repo was checked out) and an
 * environment built from scratch: no AWS credentials, profile or config file can reach a
 * real AWS CLI, and every case asserts that the fake was the one called.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../.github/scripts/copy-task-definition.sh", import.meta.url));
const WORKFLOW = fileURLToPath(new URL("../.github/workflows/deploy.yml", import.meta.url));

const REGISTRY = "000000000000.dkr.ecr.us-east-1.amazonaws.com";
const IMAGE = `${REGISTRY}/elnora-mcp-server@sha256:${"a1".repeat(32)}`;
const DEPLOY_ROLE = "arn:aws:iam::000000000000:role/test-deploy-role";
const TD = "arn:aws:ecs:us-east-1:000000000000:task-definition/";
const TEMPLATE_ARN = `${TD}prod-mcp-server-template:1`;
const NEW_ARN = `${TD}prod-mcp-server:49`;
const SENTINEL = "SENTINEL-VALUE-123";
const AWS_SET = ["taskDefinitionArn", "revision", "status", "requiresAttributes", "compatibilities", "registeredAt", "registeredBy"];

// Canned answers come from files in $SCEN; every call is logged to $SCEN/calls.
const FAKE_AWS = `#!/usr/bin/env bash
set -euo pipefail
op="$1 $2"
echo "$op" >> "$SCEN/calls"
arg() { want=$1; shift; while [ $# -gt 0 ]; do if [ "$1" = "$want" ]; then echo "$2"; return; fi; shift; done; }
[ "$(arg --region "$@")" = us-east-1 ] || { echo "fake aws: no --region us-east-1" >&2; exit 98; }
case $op in
  "ecs list-task-definitions")
    if [ -f "$SCEN/list_fail" ]; then echo "An error occurred (AccessDeniedException): $(cat "$SCEN/sentinel")" >&2; exit 254; fi
    n=$(( $(cat "$SCEN/listcount" 2>/dev/null || echo 0) + 1 )); echo $n > "$SCEN/listcount"
    f="$SCEN/list.$n"; [ -f "$f" ] || f=$(ls "$SCEN"/list.* | sort -t. -k2 -n | tail -n 1)
    jq -n --rawfile a "$f" '{taskDefinitionArns: ($a | split("\\n") | map(select(length > 0)))}' ;;
  "ecs describe-task-definition")
    td=$(arg --task-definition "$@")
    if [ -f "$SCEN/describe_fail.$(basename "$td")" ]; then echo "An error occurred (ServerException): $(cat "$SCEN/sentinel")" >&2; exit 254; fi
    if [ "$td" = "$(cat "$SCEN/template_arn")" ]; then body=$(cat "$SCEN/template.json")
    elif [ -f "$SCEN/registered-input.json" ] && [ "$td" = "$(cat "$SCEN/new_arn")" ]; then
      body=$(jq --arg arn "$td" --arg sentinel "$(cat "$SCEN/sentinel")" -f "$SCEN/stored.jq" "$SCEN/registered-input.json")
    else echo "An error occurred (ClientException): unknown task definition $(cat "$SCEN/sentinel")" >&2; exit 254; fi
    if [ "$(arg --query "$@")" = taskDefinition ]; then echo "$body"; else jq '{taskDefinition: .}' <<<"$body"; fi ;;
  "ecs register-task-definition")
    if [ -f "$SCEN/register_fail" ]; then echo "An error occurred (ClientException) when calling the RegisterTaskDefinition operation: bad value $(cat "$SCEN/sentinel")" >&2; exit 254; fi
    arg --cli-input-json "$@" > "$SCEN/registered-input.json"
    if [ "$(arg --query "$@")" = taskDefinition.taskDefinitionArn ]; then cat "$SCEN/new_arn"; else echo "{}"; fi ;;
  *) echo "fake aws: unexpected $op" >&2; exit 99 ;;
esac
`;

// What AWS adds to a stored revision: the registered input plus these fields.
const STORED = `{taskDefinitionArn: $arn, revision: 49, status: "ACTIVE", requiresAttributes: [{name: "x"}],
  compatibilities: ["EC2", "FARGATE"], registeredAt: "t", registeredBy: "deploy"} + .`;

function template(): Record<string, any> {
  return {
    taskDefinitionArn: TEMPLATE_ARN,
    family: "prod-mcp-server-template",
    revision: 1,
    status: "ACTIVE",
    registeredBy: "arn:aws:sts::000000000000:assumed-role/infra-role/session-1",
    registeredAt: "t",
    requiresAttributes: [{ name: "x" }],
    compatibilities: ["EC2", "FARGATE"],
    requiresCompatibilities: ["FARGATE"],
    networkMode: "awsvpc",
    cpu: "256",
    memory: "512",
    executionRoleArn: "arn:aws:iam::000000000000:role/exec",
    containerDefinitions: [
      {
        name: "prod-mcp-server",
        image: "set-by-deploy.invalid/mcp-server:template",
        essential: true,
        portMappings: [{ containerPort: 3000, hostPort: 3000, protocol: "tcp" }],
        environment: [
          { name: "A", value: SENTINEL },
          { name: "B", value: "b" },
        ],
        secrets: [{ name: "S", valueFrom: "arn:aws:secretsmanager:us-east-1:000000000000:secret:s-AbCdEf" }],
        logConfiguration: { logDriver: "awslogs", options: { "awslogs-group": "g" } },
      },
    ],
  };
}

interface Case {
  args?: string[];
  template?: Record<string, any>;
  lists?: string[][]; // the ARNs each successive list call returns (the last repeats)
  stored?: string; // jq applied to the registered input to make what describe returns
  listFail?: boolean;
  registerFail?: boolean;
  describeFail?: string[]; // ARNs whose describe fails with an error that quotes a value
  env?: Record<string, string | undefined>;
}

interface Result {
  status: number | null;
  out: string;
  calls: string[];
  arnOutput: string[];
  registered: Record<string, any> | null;
}

const ROOT = mkdtempSync(join(tmpdir(), "deploy-copy-"));
const BIN = join(ROOT, "bin");
mkdirSync(BIN);
writeFileSync(join(BIN, "aws"), FAKE_AWS);
chmodSync(join(BIN, "aws"), 0o755);
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let n = 0;
function run(c: Case = {}): Result {
  const scen = join(ROOT, `case-${n++}`);
  mkdirSync(scen);
  writeFileSync(join(scen, "template_arn"), TEMPLATE_ARN);
  writeFileSync(join(scen, "new_arn"), NEW_ARN);
  writeFileSync(join(scen, "sentinel"), SENTINEL);
  writeFileSync(join(scen, "template.json"), JSON.stringify(c.template ?? template()));
  writeFileSync(join(scen, "stored.jq"), `${STORED} | ${c.stored ?? "."}`);
  (c.lists ?? [[TEMPLATE_ARN]]).forEach((arns, i) => writeFileSync(join(scen, `list.${i + 1}`), arns.join("\n")));
  if (c.listFail) writeFileSync(join(scen, "list_fail"), "");
  if (c.registerFail) writeFileSync(join(scen, "register_fail"), "");
  for (const arn of c.describeFail ?? []) writeFileSync(join(scen, `describe_fail.${arn.split("/").pop()}`), "");
  const env: Record<string, string> = {
    PATH: `${BIN}${delimiter}${process.env.PATH ?? ""}`,
    HOME: scen,
    SCEN: scen,
    AWS_REGION: "us-east-1",
    AWS_ECR_REGISTRY: REGISTRY,
    AWS_ROLE_ARN: DEPLOY_ROLE,
    GITHUB_OUTPUT: join(scen, "github-output"),
    WAIT_SECONDS: "0",
    AWS_CONFIG_FILE: join(scen, "no-config"),
    AWS_SHARED_CREDENTIALS_FILE: join(scen, "no-credentials"),
    AWS_EC2_METADATA_DISABLED: "true",
  };
  for (const [k, v] of Object.entries(c.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const r = spawnSync("bash", [SCRIPT, ...(c.args ?? [IMAGE])], { env, encoding: "utf8" });
  const read = (f: string) => (existsSync(join(scen, f)) ? readFileSync(join(scen, f), "utf8") : "");
  const out = `${r.stdout}${r.stderr}`;
  // jq quotes only the first 10 characters of a value in its errors, so look for a prefix.
  expect(out, "no template value, AWS error message or jq error is printed").not.toContain(SENTINEL.slice(0, 8));
  return {
    status: r.status,
    out,
    calls: read("calls").split("\n").filter(Boolean),
    arnOutput: read("github-output").split("\n").filter((l) => l.startsWith("arn=")),
    registered: existsSync(join(scen, "registered-input.json")) ? JSON.parse(read("registered-input.json")) : null,
  };
}

const registers = (r: Result) => r.calls.filter((c) => c === "ecs register-task-definition").length;

/** Refused before anything was registered, with nothing handed to the next step. */
function refused(r: Result, message: RegExp) {
  expect(r.status, r.out).toBe(1);
  expect(registers(r)).toBe(0);
  expect(r.arnOutput).toEqual([]);
  expect(r.out).toMatch(message);
}

/** Registered, but the step fails so the service is never pointed at the revision. */
function registeredButStopped(r: Result, message: RegExp) {
  expect(r.status, r.out).toBe(1);
  expect(registers(r)).toBe(1);
  expect(r.arnOutput).toEqual([]);
  expect(r.out).toMatch(message);
}

const withContainer = (patch: (c: Record<string, any>) => void) => {
  const t = template();
  patch(t.containerDefinitions[0]);
  return t;
};

describe.skipIf(process.platform === "win32")("copy-task-definition.sh", () => {
  it("registers the template with only the family and the image changed", () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.calls[0], "the fake aws was called, not a real one").toBe("ecs list-task-definitions");
    expect(registers(r)).toBe(1);
    expect(r.arnOutput).toEqual([`arn=${NEW_ARN}`]);
    expect(r.out).toContain(`Registered ${NEW_ARN} from ${TEMPLATE_ARN} (image ${IMAGE})`);

    const expected = template();
    for (const key of AWS_SET) delete expected[key];
    expected.family = "prod-mcp-server";
    expected.containerDefinitions[0].image = IMAGE;
    expect(r.registered).toEqual(expected);
  });

  it("--check reads the template and registers nothing", () => {
    const r = run({ args: ["--check"] });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toEqual(["ecs list-task-definitions", "ecs describe-task-definition"]);
    expect(r.arnOutput).toEqual([]);
    expect(r.out).toContain(`${TEMPLATE_ARN} can be copied`);
  });

  it.each([
    ["a tag", `${REGISTRY}/elnora-mcp-server:mcp-server-v1.8.13`],
    ["another repository", `${REGISTRY}/other@sha256:${"a1".repeat(32)}`],
    ["a longer repository name", `${REGISTRY}/elnora-mcp-server-x@sha256:${"a1".repeat(32)}`],
    ["another registry", `111111111111.dkr.ecr.us-east-1.amazonaws.com/elnora-mcp-server@sha256:${"a1".repeat(32)}`],
    ["a short digest", `${REGISTRY}/elnora-mcp-server@sha256:${"a".repeat(63)}`],
    ["an upper-case digest", `${REGISTRY}/elnora-mcp-server@sha256:${"A1".repeat(32)}`],
    ["an empty value", ""],
    ["the template's placeholder", "set-by-deploy.invalid/mcp-server:template"],
  ])("refuses %s as the image before calling AWS", (_, image) => {
    const r = run({ args: [image] });
    refused(r, /refusing image/);
    expect(r.calls).toEqual([]);
  });

  it("refuses to run without the deploy role, before calling AWS", () => {
    const r = run({ env: { AWS_ROLE_ARN: undefined } });
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("refuses when the template has no ACTIVE revision (a family that only starts the same is ignored)", () => {
    refused(run({ lists: [[`${TD}prod-mcp-server-template-old:4`]] }), /exactly one ACTIVE revision/);
  });

  it("refuses when two ACTIVE revisions never settle to one", () => {
    const r = run({ lists: [[TEMPLATE_ARN, `${TD}prod-mcp-server-template:2`]] });
    refused(r, /exactly one ACTIVE revision/);
    expect(r.calls.filter((c) => c === "ecs list-task-definitions").length, "it waited and listed again").toBe(7);
  });

  it("waits for a template update to settle to one revision", () => {
    const r = run({ lists: [[TEMPLATE_ARN, `${TD}prod-mcp-server-template:2`], [TEMPLATE_ARN]] });
    expect(r.status, r.out).toBe(0);
    expect(registers(r)).toBe(1);
  });

  it("stops when the template revisions cannot be listed, without printing AWS's message", () => {
    refused(run({ listFail: true }), /could not list prod-mcp-server-template/);
  });

  it.each([
    ["is not ACTIVE", { ...template(), status: "INACTIVE" }, /must be ACTIVE/],
    ["names its container differently", withContainer((c) => (c.name = "mcp")), /one container named prod-mcp-server/],
    [
      "has a second container",
      (() => {
        const t = template();
        t.containerDefinitions.push({ ...t.containerDefinitions[0], name: "sidecar" });
        return t;
      })(),
      /one container named prod-mcp-server/,
    ],
    ["was registered by a person, not a role session", { ...template(), registeredBy: "arn:aws:iam::000000000000:user/someone" }, /registered by/],
    ["was registered by this deploy role", { ...template(), registeredBy: "arn:aws:sts::000000000000:assumed-role/test-deploy-role/run" }, /registered by/],
    [
      "has no registeredBy",
      (() => {
        const t = template();
        delete t.registeredBy;
        return t;
      })(),
      /registered by/,
    ],
  ])("refuses a template that %s", (_, t, message) => {
    refused(run({ template: t }), message);
    refused(run({ template: t, args: ["--check"] }), message);
  });

  it.each([
    ["a setting changed", '.containerDefinitions[0].environment[1].value = "changed"'],
    ["a secret added", '.containerDefinitions[0].secrets += [{name: "T", valueFrom: "x"}]'],
    ["a setting dropped", ".containerDefinitions[0].environment |= .[:1]"],
    ["another image", '.containerDefinitions[0].image = "elsewhere/image@sha256:00"'],
    ["another family", '.family = "prod-mcp-server-template"'],
    ["a task-level setting changed", '.memory = "1024"'],
  ])("stops when the stored copy differs from the template: %s", (_, stored) => {
    registeredButStopped(run({ stored }), /is not .* with this image/);
  });

  it("accepts a stored copy whose named entries come back in another order", () => {
    const r = run({ stored: ".containerDefinitions[0].environment |= reverse" });
    expect(r.status, r.out).toBe(0);
    expect(r.arnOutput).toEqual([`arn=${NEW_ARN}`]);
  });

  it("stops when the template changes during the run", () => {
    registeredButStopped(run({ lists: [[TEMPLATE_ARN], [`${TD}prod-mcp-server-template:2`]] }), /changed during this run/);
  });

  it("prints only the error code of a failed register", () => {
    const r = run({ registerFail: true });
    expect(r.status).toBe(1);
    expect(r.arnOutput).toEqual([]);
    expect(r.out).toContain("(ClientException)");
  });

  it("stops without AWS's message when the template cannot be described", () => {
    const r = run({ describeFail: [TEMPLATE_ARN] });
    refused(r, /could not describe .*\(ServerException\)/);
  });

  it("stops without AWS's message when the stored copy cannot be described", () => {
    registeredButStopped(run({ describeFail: [NEW_ARN] }), /could not describe .*\(ServerException\)/);
  });

  // jq quotes the offending value in some errors ("Cannot iterate over string (...)").
  it("refuses a malformed template without printing jq's error", () => {
    refused(run({ template: { ...template(), containerDefinitions: SENTINEL } }), /one container named/);
  });

  it("stops on a malformed stored copy without printing jq's error", () => {
    registeredButStopped(run({ stored: ".containerDefinitions = $sentinel" }), /is not .* with this image/);
  });
});

describe("the deploy workflow's use of the script", () => {
  const workflow = readFileSync(WORKFLOW, "utf8").replace(/\r\n/g, "\n");
  const script = readFileSync(SCRIPT, "utf8");
  const CHECK = "run: bash .github/scripts/copy-task-definition.sh --check";
  const COPY = 'run: bash .github/scripts/copy-task-definition.sh "$AWS_ECR_REGISTRY/elnora-mcp-server@$IMAGE_DIGEST"';

  it("checks the template after signing in to the registry and before pushing", () => {
    const check = workflow.indexOf(CHECK);
    expect(check, CHECK).toBeGreaterThan(workflow.indexOf("aws-actions/amazon-ecr-login"));
    expect(check).toBeLessThan(workflow.indexOf("docker push"));
  });

  it("registers through the script, in the step whose output the service update uses", () => {
    const step = workflow.split(/^(?= {6}- )/m).find((s) => s.includes(COPY));
    expect(step, COPY).toBeDefined();
    expect(step).toMatch(/^ {8}id: register$/m);
    expect(workflow.indexOf(COPY)).toBeGreaterThan(workflow.indexOf("docker push"));
    expect(workflow.indexOf(COPY)).toBeLessThan(workflow.indexOf("aws ecs update-service"));
  });

  it("prints only the revision the service was pointed at, not the service's settings", () => {
    const update = workflow.split(/^(?= {6}- )/m).find((s) => s.includes("aws ecs update-service"));
    expect(update).toBeDefined();
    expect(update).toMatch(/--query service\.taskDefinition --output text\s*$/);
  });

  it("never copies the service family's newest revision", () => {
    expect(workflow).not.toMatch(/--task-definition prod-mcp-server\s/);
    expect(workflow).not.toContain("register-task-definition");
  });

  it("keeps the script quiet about settings", () => {
    expect(script).toMatch(/^set -euo pipefail$/m);
    expect(script).not.toMatch(/set -x|\bnode\b|\bnp[mx]\b/);
    expect(script).not.toMatch(/echo[^\n]*\$\{?(template|copy|registered)\b/);
  });
});
