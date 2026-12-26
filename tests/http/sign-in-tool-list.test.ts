import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import { format } from "node:util";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import axios from "axios";
import { createApp } from "../../src/app.js";
import { InMemoryTokenStore } from "../../src/auth/in-memory-token-store.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import { ElnoraApiClient } from "../../src/services/elnora-api-client.js";
import type { ElnoraConfig } from "../../src/types.js";

/**
 * POST /mcp filters tools/list by the credential's real scopes. Sign-in tokens use their granted
 * OAuth scopes; API keys use the scopes returned by the platform validation endpoint.
 */
const config: ElnoraConfig = {
  apiUrl: "https://api.example.com",
  tokenValidationUrl: "https://api.example.com/auth/validate-token",
  port: 0,
  publicUrl: "https://mcp.example.com",
  loginUrl: "https://platform.example.com/login",
  tokenExchangeUrl: "https://api.example.com/oauth/token",
  platformClientId: "mcp-server",
  platformClientSecret: "secret",
  mcpServiceKey: "test-service-key",
  redisUrl: "redis://localhost:6379",
  allowHostedClients: false,
};

let server: Server;
let baseUrl: string;
let store: InMemoryTokenStore;

beforeAll(async () => {
  store = new InMemoryTokenStore();
  const app = createApp(config, store, new InMemoryClientsStore(false));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// Every call to Elnora must be mocked by the test that expects it.
let platformPost: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  platformPost = vi.spyOn(axios, "post").mockRejectedValue(new Error("unexpected platform call"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A valid sign-in access token holding exactly the scopes supplied by the test, by default already validated. */
async function seedSignInToken(scopes: string[], { validated = true } = {}): Promise<string> {
  const accessToken = crypto.randomBytes(32).toString("base64url");
  const refreshToken = crypto.randomBytes(32).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  await store.setTokenRecord(accessToken, {
    accessToken,
    refreshToken,
    platformToken: "platform-token",
    platformRefreshToken: "platform-refresh-token",
    clientId: "sign-in-client",
    scopes,
    expiresAt: now + 3600,
    createdAt: now,
  }, 3600);
  await store.setRefreshIndex(refreshToken, accessToken, 3600);
  if (validated) await store.setValidationCache(accessToken, { checkedAt: now }, 300);
  return accessToken;
}

async function rpc(headers: Record<string, string>, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  });
  return { status: res.status, body: await res.json() };
}

async function listedTools(headers: Record<string, string>): Promise<string[]> {
  const { status, body } = await rpc(headers, "tools/list");
  expect(status).toBe(200);
  return (body.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
}

function apiKey(): string {
  return `elnora_live_${crypto.randomBytes(16).toString("hex")}`;
}

describe("POST /mcp tools/list", () => {
  it("a sign-in session lists only tools visible to its granted OAuth scopes", async () => {
    const tools = await listedTools({ Authorization: `Bearer ${await seedSignInToken(["tasks:read"])}` });

    expect(tools).toContain("elnora_tasks_list");
    expect(tools).not.toContain("elnora_files_list");
    expect(tools).not.toContain("elnora_audit_list");
    expect(platformPost).not.toHaveBeenCalled();
  });

  it.each([
    ["a string", "tasks:read"],
    ["a list", ["tasks:read"]],
  ])("a sign-in whose platform token has fewer scopes lists only the tools that work (%s)", async (_form, scopes) => {
    const headers = { Authorization: `Bearer ${await seedSignInToken(["tasks:read", "files:read"], { validated: false })}` };
    platformPost.mockResolvedValueOnce({ data: { valid: true, user_id: 42, scopes } });

    for (const _call of ["validated", "cached"]) {
      const tools = await listedTools(headers);
      expect(tools).toContain("elnora_tasks_list");
      expect(tools).not.toContain("elnora_files_list");
    }
    expect(platformPost).toHaveBeenCalledTimes(1);
  });

  it("a sign-in never gets a scope that only its platform token has", async () => {
    const headers = { Authorization: `Bearer ${await seedSignInToken(["tasks:read"], { validated: false })}` };
    platformPost.mockResolvedValueOnce({ data: { valid: true, user_id: 42, scopes: "tasks:read files:read" } });

    expect(await listedTools(headers)).not.toContain("elnora_files_list");
  });

  it.each([[undefined], [""], [null]])("a platform answer without scopes (%j) leaves a sign-in's own scopes", async (scopes) => {
    const headers = { Authorization: `Bearer ${await seedSignInToken(["tasks:read", "files:read"], { validated: false })}` };
    platformPost.mockResolvedValueOnce({ data: { valid: true, user_id: 42, scopes } });

    expect(await listedTools(headers)).toContain("elnora_files_list");
  });

  it("after an in-place renewal the tool list is narrow again", async () => {
    const headers = { Authorization: `Bearer ${await seedSignInToken(["tasks:read", "files:read"], { validated: false })}` };
    platformPost
      .mockResolvedValueOnce({ data: { valid: false } })
      .mockResolvedValueOnce({ data: { access_token: "renewed", refresh_token: "renewed-refresh", expires_in: 3600 } })
      .mockResolvedValueOnce({ data: { valid: true, user_id: 42, scopes: "tasks:read" } });

    await listedTools(headers); // renews
    const tools = await listedTools(headers);
    expect(tools).toContain("elnora_tasks_list");
    expect(tools).not.toContain("elnora_files_list");
  });

  it("an API-key session uses the real scopes returned by platform validation", async () => {
    platformPost.mockResolvedValueOnce({ data: { valid: true, userId: "42", organizationId: "org-1", scopes: "tasks:read" } });

    const tools = await listedTools({ "X-API-Key": apiKey() });

    expect(tools).toContain("elnora_tasks_list");
    expect(tools).not.toContain("elnora_files_list");
    expect(tools).not.toContain("elnora_audit_list");
    expect(platformPost).toHaveBeenCalledTimes(1);
  });

  it("an API-key validation response without scopes fails closed instead of listing every tool", async () => {
    platformPost.mockResolvedValueOnce({ data: { valid: true, userId: "42" } });

    const tools = await listedTools({ "X-API-Key": apiKey() });

    expect(tools).toContain("elnora_health_check");
    expect(tools).not.toContain("elnora_tasks_list");
    expect(tools).not.toContain("elnora_files_list");
    expect(tools).not.toContain("elnora_audit_list");
  });
});

describe("POST /mcp tools/call", () => {
  it("calling a scope-hidden tool by name says which scope is missing and logs it, without contacting Elnora", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = (["get", "post", "put", "patch", "del"] as const).map((m) => vi.spyOn(ElnoraApiClient.prototype, m));

    const { status, body } = await rpc({ Authorization: `Bearer ${await seedSignInToken(["tasks:read"])}` }, "tools/call", {
      name: "elnora_audit_list",
      arguments: { orgId: crypto.randomUUID() },
    });

    expect(status).toBe(200);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/^Error: Insufficient scope\. This connection does not have audit:read\./);
    expect(log.mock.calls.flat().filter((line) => String(line).includes('"elnora_audit_list"'))).toHaveLength(1);
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(platformPost).not.toHaveBeenCalled();
  });

  it("the log line of a scope-hidden tool leaves out the arguments, which nothing has checked", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await rpc({ Authorization: `Bearer ${await seedSignInToken(["tasks:read"])}` }, "tools/call", {
      name: "elnora_audit_list",
      arguments: { orgId: "not-a-uuid", unknownKey: 1 },
    });

    const line = log.mock.calls.flat().map(String).find((entry) => entry.includes('"elnora_audit_list"'));
    expect(JSON.parse(line!).params).toEqual({});
  });

  it.each([
    ["elnora_routines", { action: "delete" }, /does not have routines:write\./],
    ["elnora_routines", {}, /does not have routines:/],
    ["elnora_no_such_tool", {}, /elnora_no_such_tool not found/],
  ])("calling %s with %j explains itself", async (name, args, expected) => {
    const { body } = await rpc({ Authorization: `Bearer ${await seedSignInToken(["tasks:read"])}` }, "tools/call", { name, arguments: args });

    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(expected);
  });
});

it("a store error does not put the access token into the log", async () => {
  const token = await seedSignInToken(["tasks:read"]);
  const record = (await store.getTokenRecord(token))!;
  // ioredis puts the refused command, with its key, on the error it throws.
  const refused = Object.assign(new Error("LOADING Redis is loading the dataset in memory"), { command: { name: "get", args: [`elnora:mcp:token:${token}`] } });
  vi.spyOn(store, "getTokenRecord").mockResolvedValueOnce(record).mockRejectedValueOnce(refused);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});

  expect((await rpc({ Authorization: `Bearer ${token}` }, "tools/list")).status).toBe(500);

  const logged = log.mock.calls.map((args) => format(...args)).join("\n");
  expect(logged).toContain("LOADING Redis");
  expect(logged).not.toContain(token);
});
