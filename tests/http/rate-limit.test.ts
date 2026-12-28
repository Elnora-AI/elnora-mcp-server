import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from "vitest";
import axios from "axios";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, derivePostAuthRateLimitKey } from "../../src/app.js";
import { InMemoryTokenStore } from "../../src/auth/in-memory-token-store.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import type { ElnoraConfig } from "../../src/types.js";
import { httpError, networkError } from "../helpers/fake-platform.js";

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

const PER_PERSON_LIMIT = 150;
const FLOOD_LIMIT = 1500;
const KEY_CHECK_LIMIT = 20;

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function boot(store = new InMemoryTokenStore()): Promise<string> {
  const app = createApp(config, store, new InMemoryClientsStore(false));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe("HTTP input bounds", () => {
  it("rejects a malformed API key before contacting Platform", async () => {
    const baseUrl = await boot();
    const post = vi.spyOn(axios, "post").mockRejectedValue(new Error("unexpected outbound request"));
    try {
      for (const headers of [
        { "X-API-Key": "example" },
        { Authorization: "Bearer elnora_live_short" },
      ]) {
        const res = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: new Headers(headers as Record<string, string>) });
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: "invalid_api_key" });
      }
      expect(post).not.toHaveBeenCalled();
    } finally {
      post.mockRestore();
    }
  });

  it("treats an empty X-API-Key header as no key and asks for a sign-in", async () => {
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { "X-API-Key": "" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer .*resource_metadata=/);
    expect(await res.json()).toMatchObject({ error: "invalid_token" });
  });

  it("answers an oversized tool call with a JSON-RPC error", async () => {
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { content: "a".repeat(1024 * 1024) } }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message:
          "Request is larger than 1 MB. Send files up to about 700 KB inline. For larger files use elnora_files_upload, PUT the bytes to the returned URL, then elnora_files_confirmUpload.",
      },
      id: null,
    });
  });

  it("leaves other body errors to the default handler", async () => {
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("text/html");
    await res.body?.cancel();
  });

  it("uses the registration body limit and returns an OAuth 400 for invalid metadata", async () => {
    const baseUrl = await boot();
    const register = (metadata: object) => fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost/callback"], ...metadata }),
    });

    const oversized = await register({ client_name: "a".repeat(17 * 1024) });
    expect(oversized.status).toBe(413);
    expect(await oversized.text()).not.toContain("jsonrpc");

    const invalid = await register({ client_name: "a".repeat(257) });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_client_metadata" });

    const valid = await register({ client_name: "Test client", contacts: ["example@example.com"] });
    expect(valid.status).toBe(201);
    expect(await valid.json()).not.toHaveProperty("contacts");
  });

  it("registers a public PKCE client without a client_secret when token_endpoint_auth_method is none", async () => {
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://localhost/callback"],
        token_endpoint_auth_method: "none",
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.client_id).toBeDefined();
    expect(body).not.toHaveProperty("client_secret");
    expect(body).not.toHaveProperty("client_secret_expires_at");
  });
});

async function postBatch(baseUrl: string, apiKey: string, ip: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-API-Key": apiKey,
      "X-Forwarded-For": ip,
    },
    body: "[]",
  });
}

async function postOAuthBatch(baseUrl: string, bearer: string, ip: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${bearer}`,
      "X-Forwarded-For": ip,
    },
    body: "[]",
  });
}

function key(seed: string): string {
  return `elnora_live_${seed.repeat(32).slice(0, 32)}`;
}

/** Distinct well-formed keys. */
function numberedKey(n: number): string {
  return `elnora_live_${String(n).padStart(32, "0")}`;
}

const INVALID = { data: { valid: false } };
const VALID = { data: { valid: true, userId: "42", scopes: ["tasks:read"] } };

describe("/mcp limits per client address", () => {
  let post: MockInstance<typeof axios.post>;
  beforeEach(() => {
    post = vi.spyOn(axios, "post");
  });
  afterEach(() => {
    post.mockRestore();
  });

  /** Spend the address's uncached key checks on keys the platform calls invalid. */
  async function useUpKeyChecks(baseUrl: string, ip: string): Promise<void> {
    post.mockResolvedValue(INVALID);
    for (let i = 0; i < KEY_CHECK_LIMIT; i++) {
      expect((await postBatch(baseUrl, numberedKey(i), ip)).status).toBe(401);
    }
  }

  it("one office address can send more than 150 signed-in requests", async () => {
    const baseUrl = await boot();
    post.mockImplementation(async (_url, body) => ({
      data: { valid: true, userId: `user-${(body as { token: string }).token.at(-1)}`, scopes: ["tasks:read"] },
    }));
    for (let i = 0; i < 40; i++) {
      for (let person = 1; person <= 5; person++) {
        expect((await postBatch(baseUrl, numberedKey(person), "203.0.113.7")).status).toBe(400);
      }
    }
  }, 20_000);

  it("one valid key in many calls uses one check", async () => {
    const baseUrl = await boot();
    post.mockResolvedValue(VALID);
    for (let i = 0; i < 30; i++) {
      expect((await postBatch(baseUrl, key("a"), "203.0.113.7")).status).toBe(400);
    }
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("one valid key in many calls at the same time uses one check", async () => {
    const baseUrl = await boot();
    post.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return VALID;
    });
    const answers = await Promise.all(Array.from({ length: 40 }, () => postBatch(baseUrl, key("a"), "203.0.113.7")));
    expect(answers.map((answer) => answer.status)).toEqual(Array(40).fill(400));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("sends the flood guard budget and Retry-After headers", async () => {
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/mcp`);
    expect(res.status).toBe(405);
    expect(res.headers.get("ratelimit-policy")).toBe(`${FLOOD_LIMIT};w=60`);

    let last = res;
    for (let sent = 1; sent <= FLOOD_LIMIT; sent += 100) {
      const answers = await Promise.all(Array.from({ length: 100 }, () => fetch(`${baseUrl}/mcp`)));
      last = answers.find((answer) => answer.status === 429) ?? last;
    }
    expect(last.status).toBe(429);
    expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(0);
  }, 20_000);

  it("limits uncached key checks per address and says the key was not rejected", async () => {
    const baseUrl = await boot();
    await useUpKeyChecks(baseUrl, "203.0.113.7");

    const res = await postBatch(baseUrl, numberedKey(KEY_CHECK_LIMIT), "203.0.113.7");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(await res.json()).toEqual({
      error: "rate_limit_exceeded",
      error_description: "Too many API key checks from this address. The key was not rejected. Please retry later.",
    });
    expect(post).toHaveBeenCalledTimes(KEY_CHECK_LIMIT);

    expect((await postBatch(baseUrl, numberedKey(KEY_CHECK_LIMIT), "203.0.113.8")).status).toBe(401);
  });

  it("counts IPv6 addresses from the same /56 network as one client", async () => {
    const baseUrl = await boot();
    await useUpKeyChecks(baseUrl, "2001:db8:abcd:1200::1");
    expect((await postBatch(baseUrl, key("a"), "2001:db8:abcd:12ff::2")).status).toBe(429);
    expect((await postBatch(baseUrl, key("a"), "2001:db8:abcd:1300::1")).status).toBe(401);
  });

  it("counts an IPv4-mapped IPv6 address as its IPv4 address", async () => {
    const baseUrl = await boot();
    await useUpKeyChecks(baseUrl, "203.0.113.7");
    expect((await postBatch(baseUrl, key("a"), "::ffff:203.0.113.7")).status).toBe(429);
    expect((await postBatch(baseUrl, key("a"), "203.0.113.8")).status).toBe(401);
  });

  it("a valid key gives its check back", async () => {
    const baseUrl = await boot();
    post.mockResolvedValue(VALID);
    for (let i = 0; i < 25; i++) {
      expect((await postBatch(baseUrl, numberedKey(i), "203.0.113.7")).status).toBe(400);
    }
  });

  it("an outage does not use up the checks", async () => {
    const baseUrl = await boot();
    post.mockRejectedValue(networkError());
    for (let i = 0; i < 25; i++) {
      expect((await postBatch(baseUrl, numberedKey(i), "203.0.113.7")).status).toBe(503);
    }
    post.mockResolvedValue(VALID);
    expect((await postBatch(baseUrl, key("a"), "203.0.113.7")).status).toBe(400);
  });

  it("a platform that asks to slow down is asked less", async () => {
    const baseUrl = await boot();
    post.mockRejectedValue(httpError(429));
    for (let i = 0; i < KEY_CHECK_LIMIT; i++) {
      expect((await postBatch(baseUrl, key("a"), "203.0.113.7")).status).toBe(503);
    }
    expect((await postBatch(baseUrl, key("a"), "203.0.113.7")).status).toBe(429);
    expect(post).toHaveBeenCalledTimes(KEY_CHECK_LIMIT);
  });

  it("keys that arrive together and are refused a check do not use one up", async () => {
    const baseUrl = await boot();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    post.mockImplementation(async () => {
      await answered;
      return VALID;
    });
    const statuses: number[] = [];
    const requests = Array.from({ length: 2 * KEY_CHECK_LIMIT }, async (_, i) => {
      statuses.push((await postBatch(baseUrl, numberedKey(i), "203.0.113.7")).status);
    });
    await vi.waitFor(() => expect(statuses).toEqual(Array(KEY_CHECK_LIMIT).fill(429)), 5_000);
    answer();
    await Promise.all(requests);
    expect(statuses.slice(KEY_CHECK_LIMIT)).toEqual(Array(KEY_CHECK_LIMIT).fill(400));

    expect((await postBatch(baseUrl, key("a"), "203.0.113.7")).status).toBe(400);
  });
});

describe("API key check when the platform gives no verdict", () => {
  it("answers 503 with Retry-After when the platform is busy", async () => {
    const baseUrl = await boot();
    const post = vi.spyOn(axios, "post").mockRejectedValue(
      Object.assign(httpError(429), { response: { status: 429, headers: { "retry-after": "7" } } }),
    );
    try {
      const res = await postBatch(baseUrl, key("a"), "198.51.100.10");
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("7");
      expect(await res.json()).toEqual({
        error: "temporarily_unavailable",
        error_description: "Elnora could not check this API key right now. The key was not rejected. Please retry.",
      });
    } finally {
      post.mockRestore();
    }
  });
});

describe("/mcp post-auth per-principal rate limit", () => {
  it("rejects JSON-RPC batch requests with the JSON-RPC invalid-request error", async () => {
    const baseUrl = await boot();
    const apiKey = key("a");
    const post = vi.spyOn(axios, "post").mockResolvedValue({
      data: { valid: true, userId: "42", organizationId: "org-1", scopes: ["tasks:read"] },
    });
    try {
      const res = await postBatch(baseUrl, apiKey, "198.51.100.10");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32600, message: "JSON-RPC batch requests are not supported" },
        id: null,
      });
    } finally {
      post.mockRestore();
    }
  });

  it("users of one organization have separate budgets, and two keys of one user share one", async () => {
    const baseUrl = await boot();
    const keyA1 = key("a");
    const keyA2 = key("b");
    const keyB = key("c");
    const post = vi.spyOn(axios, "post").mockImplementation(async (_url, body) => {
      const token = (body as { token?: string }).token;
      return { data: { valid: true, userId: token === keyB ? "user-b" : "user-a", organizationId: "org-shared", scopes: ["tasks:read"] } };
    });

    try {
      // Rotate both keys and source IPs: neither may reset the person's budget.
      for (let i = 0; i < PER_PERSON_LIMIT; i++) {
        const res = await postBatch(baseUrl, i % 2 === 0 ? keyA1 : keyA2, `198.51.100.${i + 1}`);
        expect(res.status).toBe(400);
      }

      expect((await postBatch(baseUrl, keyA1, "198.51.100.250")).status).toBe(429);
      expect((await postBatch(baseUrl, keyA2, "198.51.100.251")).status).toBe(429);
      // A colleague has a budget of their own and still reaches the batch rejection.
      expect((await postBatch(baseUrl, keyB, "198.51.100.252")).status).toBe(400);
    } finally {
      post.mockRestore();
    }
  }, 20_000);

  it("a sign-in and an API key of one person share one budget, and a colleague on the same client has their own", async () => {
    const store = new InMemoryTokenStore();
    const now = Math.floor(Date.now() / 1000);
    for (const person of ["user-a", "user-b"]) {
      await store.setTokenRecord(`access-${person}`, {
        accessToken: `access-${person}`,
        refreshToken: `refresh-${person}`,
        platformToken: person,
        clientId: "shared-client",
        scopes: ["tasks:read"],
        expiresAt: now + 3600,
        createdAt: now,
      }, 3600);
    }
    const baseUrl = await boot(store);
    const signedIn = (person: string) => postOAuthBatch(baseUrl, `access-${person}`, "198.51.100.11");
    const post = vi.spyOn(axios, "post").mockImplementation(async (_url, body) => ({
      data: { valid: true, user_id: (body as { token: string }).token === "user-b" ? "user-b" : "user-a", scopes: "tasks:read" },
    }));

    try {
      for (let i = 0; i < PER_PERSON_LIMIT / 2; i++) {
        expect((await signedIn("user-a")).status).toBe(400);
        expect((await postBatch(baseUrl, key("a"), "198.51.100.10")).status).toBe(400);
      }
      expect((await signedIn("user-a")).status).toBe(429);
      expect((await postBatch(baseUrl, key("a"), "198.51.100.10")).status).toBe(429);
      expect((await signedIn("user-b")).status).toBe(400);
    } finally {
      post.mockRestore();
    }
  }, 20_000);

  it("isolates OAuth rate-limit buckets across different users/tenants sharing the same client_id", async () => {
    const store = new InMemoryTokenStore();
    const baseUrl = await boot(store);
    const sharedClientId = "shared-public-oauth-client";
    const now = Math.floor(Date.now() / 1000);

    await store.setTokenRecord("oauth-access-tenant-a", {
      grantId: "grant-a",
      accessToken: "oauth-access-tenant-a",
      refreshToken: "oauth-refresh-tenant-a",
      platformToken: "platform-token-a",
      clientId: sharedClientId,
      scopes: ["tasks:read"],
      expiresAt: now + 3600,
      createdAt: now,
    }, 3600);
    await store.setTokenRecord("oauth-access-tenant-b", {
      grantId: "grant-b",
      accessToken: "oauth-access-tenant-b",
      refreshToken: "oauth-refresh-tenant-b",
      platformToken: "platform-token-b",
      clientId: sharedClientId,
      scopes: ["tasks:read"],
      expiresAt: now + 3600,
      createdAt: now,
    }, 3600);

    const post = vi.spyOn(axios, "post").mockImplementation(async (_url, body) => {
      const token = (body as { token?: string }).token;
      if (token === "platform-token-a") {
        return { data: { valid: true, userId: "user-tenant-a" } };
      }
      if (token === "platform-token-b") {
        return { data: { valid: true, userId: "user-tenant-b" } };
      }
      return { data: { valid: false } };
    });

    try {
      for (let i = 0; i < PER_PERSON_LIMIT; i++) {
        const res = await postOAuthBatch(baseUrl, "oauth-access-tenant-a", `198.51.100.${(i % 200) + 1}`);
        expect(res.status).toBe(400);
      }

      // Tenant A is rate-limited on its own principal bucket.
      expect((await postOAuthBatch(baseUrl, "oauth-access-tenant-a", "198.51.100.240")).status).toBe(429);
      // Tenant B on the SAME shared OAuth client_id has an independent bucket and is NOT rate-limited.
      expect((await postOAuthBatch(baseUrl, "oauth-access-tenant-b", "198.51.100.241")).status).toBe(400);
    } finally {
      post.mockRestore();
    }
  }, 20_000);

  it("isolates OAuth rate-limit buckets on the same client_id even when Platform omits userId/organizationId", async () => {
    const store = new InMemoryTokenStore();
    const baseUrl = await boot(store);
    const sharedClientId = "shared-public-oauth-client-no-principal";
    const now = Math.floor(Date.now() / 1000);

    await store.setTokenRecord("oauth-access-ip-a", {
      accessToken: "oauth-access-ip-a",
      refreshToken: "oauth-refresh-ip-a",
      platformToken: "platform-token-ip-a",
      clientId: sharedClientId,
      scopes: ["tasks:read"],
      expiresAt: now + 3600,
      createdAt: now,
    }, 3600);
    await store.setTokenRecord("oauth-access-ip-b", {
      accessToken: "oauth-access-ip-b",
      refreshToken: "oauth-refresh-ip-b",
      platformToken: "platform-token-ip-b",
      clientId: sharedClientId,
      scopes: ["tasks:read"],
      expiresAt: now + 3600,
      createdAt: now,
    }, 3600);

    const post = vi.spyOn(axios, "post").mockResolvedValue({ data: { valid: true } });

    try {
      for (let i = 0; i < PER_PERSON_LIMIT; i++) {
        const res = await postOAuthBatch(baseUrl, "oauth-access-ip-a", `203.0.113.${(i % 200) + 1}`);
        expect(res.status).toBe(400);
      }

      expect((await postOAuthBatch(baseUrl, "oauth-access-ip-a", "203.0.113.240")).status).toBe(429);
      // Distinct tenant on a different IP using the same shared client_id is NOT impacted.
      expect((await postOAuthBatch(baseUrl, "oauth-access-ip-b", "203.0.113.241")).status).toBe(400);
    } finally {
      post.mockRestore();
    }
  }, 20_000);

  it("never falls back to raw clientId alone in derivePostAuthRateLimitKey", () => {
    const secret = "test-hmac-secret";
    const ipA = derivePostAuthRateLimitKey(
      { auth: { clientId: "shared-client", token: "", scopes: [] }, ip: "198.51.100.1", socket: {} as never },
      secret,
    );
    const ipB = derivePostAuthRateLimitKey(
      { auth: { clientId: "shared-client", token: "", scopes: [] }, ip: "198.51.100.2", socket: {} as never },
      secret,
    );
    expect(ipA).not.toBe("client:shared-client");
    expect(ipB).not.toBe("client:shared-client");
    expect(ipA).not.toBe(ipB);
    expect(ipA).toContain("shared-client:");
    expect(ipB).toContain("shared-client:");

    // Token hash path isolates tokens without embedding raw bearer values.
    const rawToken = "secret-bearer-token-value";
    const tokA = derivePostAuthRateLimitKey(
      { auth: { clientId: "shared-client", token: rawToken, scopes: [] }, ip: "198.51.100.1", socket: {} as never },
      secret,
    );
    const tokB = derivePostAuthRateLimitKey(
      { auth: { clientId: "shared-client", token: "other-bearer-token", scopes: [] }, ip: "198.51.100.1", socket: {} as never },
      secret,
    );
    expect(tokA).not.toBe(tokB);
    expect(tokA).not.toContain(rawToken);

    // One sign-in keeps its bucket when a refresh replaces its token.
    const grantKey = (token: string) =>
      derivePostAuthRateLimitKey(
        { auth: { clientId: "shared-client", token, scopes: [], extra: { grantId: "grant-1" } }, ip: "198.51.100.1", socket: {} as never },
        secret,
      );
    expect(grantKey("before")).toBe(grantKey("after"));
  });
});
