import { describe, it, expect, afterEach, vi } from "vitest";
import axios from "axios";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, derivePostAuthRateLimitKey } from "../../src/app.js";
import { InMemoryTokenStore } from "../../src/auth/in-memory-token-store.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import type { ElnoraConfig } from "../../src/types.js";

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

const MCP_LIMIT = 150;

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function bootWithStore(): Promise<{ baseUrl: string; store: InMemoryTokenStore; clientsStore: InMemoryClientsStore }> {
  const store = new InMemoryTokenStore();
  const clientsStore = new InMemoryClientsStore(false);
  const app = createApp(config, store, clientsStore);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  return { baseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, store, clientsStore };
}

async function boot(): Promise<string> {
  return (await bootWithStore()).baseUrl;
}

/** An unauthenticated request whose client address (via the trusted proxy hop) is `ip`. */
async function getMcpFrom(baseUrl: string, ip: string, headers?: Record<string, string>): Promise<number> {
  const res = await fetch(`${baseUrl}/mcp`, { headers: { "X-Forwarded-For": ip, ...headers } });
  await res.body?.cancel();
  return res.status;
}

describe("/mcp rate limit for unauthenticated clients", () => {
  it("applies the IP budget across requests with distinct credentials", async () => {
    const baseUrl = await boot();
    for (let i = 0; i < MCP_LIMIT; i++) {
      expect(await getMcpFrom(baseUrl, "203.0.113.7", { Authorization: `Bearer example-${i}` })).toBe(405);
    }
    expect(await getMcpFrom(baseUrl, "203.0.113.7", { "X-API-Key": "example" })).toBe(429);
    expect(await getMcpFrom(baseUrl, "203.0.113.8", { "X-API-Key": "example" })).toBe(405);
  });

  it("counts IPv6 addresses from the same /56 network as one client", async () => {
    const baseUrl = await boot();
    for (let i = 0; i < MCP_LIMIT; i++) {
      expect(await getMcpFrom(baseUrl, "2001:db8:abcd:1200::1")).toBe(405);
    }

    expect(await getMcpFrom(baseUrl, "2001:db8:abcd:12ff::2")).toBe(429);
    expect(await getMcpFrom(baseUrl, "2001:db8:abcd:1300::1")).toBe(405);
  });

  it("counts an IPv4-mapped IPv6 address as its IPv4 address", async () => {
    const baseUrl = await boot();
    for (let i = 0; i < MCP_LIMIT; i++) {
      expect(await getMcpFrom(baseUrl, "203.0.113.7")).toBe(405);
    }

    expect(await getMcpFrom(baseUrl, "::ffff:203.0.113.7")).toBe(429);
    expect(await getMcpFrom(baseUrl, "203.0.113.8")).toBe(405);
  });
});


describe("HTTP input bounds", () => {
  it("rejects a malformed API key before contacting Platform", async () => {
    const baseUrl = await boot();
    const post = vi.spyOn(axios, "post").mockRejectedValue(new Error("unexpected outbound request"));
    try {
      for (const headers of [
        { "X-API-Key": "" },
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

  it("uses the registration body limit and returns an OAuth 400 for invalid metadata", async () => {
    const baseUrl = await boot();
    const register = (metadata: object) => fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost/callback"], ...metadata }),
    });

    const oversized = await register({ client_name: "a".repeat(17 * 1024) });
    expect(oversized.status).toBe(413);
    await oversized.body?.cancel();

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

function key(seed: string): string {
  return `elnora_live_${seed.repeat(32).slice(0, 32)}`;
}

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

  it("shares one post-auth budget across users in the same organization, independent of source IP", async () => {
    const baseUrl = await boot();
    const keyA = key("a");
    const keyB = key("b");
    const keyC = key("c");
    const post = vi.spyOn(axios, "post").mockImplementation(async (_url, body) => {
      const token = (body as { token?: string }).token;
      if (token === keyA || token === keyB) {
        return { data: { valid: true, userId: token === keyA ? "user-a" : "user-b", organizationId: "org-shared", scopes: ["tasks:read"] } };
      }
      return { data: { valid: true, userId: "user-c", organizationId: "org-other", scopes: ["tasks:read"] } };
    });

    try {
      // Rotate both credentials and source IPs: neither the pre-auth IP bucket nor token rotation may reset
      // the organization-scoped post-auth bucket.
      for (let i = 0; i < MCP_LIMIT; i++) {
        const res = await postBatch(baseUrl, i % 2 === 0 ? keyA : keyB, `198.51.100.${i + 1}`);
        expect(res.status).toBe(400);
      }

      expect((await postBatch(baseUrl, keyA, "198.51.100.250")).status).toBe(429);
      expect((await postBatch(baseUrl, keyB, "198.51.100.251")).status).toBe(429);
      // A different organization has its own post-auth budget and still reaches the batch rejection.
      expect((await postBatch(baseUrl, keyC, "198.51.100.252")).status).toBe(400);
    } finally {
      post.mockRestore();
    }
  }, 20_000);

  it("isolates OAuth rate-limit buckets across different users/tenants sharing the same client_id", async () => {
    const { baseUrl, store } = await bootWithStore();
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

    const postOAuthBatch = (bearer: string, ip: string) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${bearer}`,
          "X-Forwarded-For": ip,
        },
        body: "[]",
      });

    try {
      for (let i = 0; i < MCP_LIMIT; i++) {
        const res = await postOAuthBatch("oauth-access-tenant-a", `198.51.100.${(i % 200) + 1}`);
        expect(res.status).toBe(400);
      }

      // Tenant A is rate-limited on its own principal bucket.
      expect((await postOAuthBatch("oauth-access-tenant-a", "198.51.100.240")).status).toBe(429);
      // Tenant B on the SAME shared OAuth client_id has an independent bucket and is NOT rate-limited.
      expect((await postOAuthBatch("oauth-access-tenant-b", "198.51.100.241")).status).toBe(400);
      // Even from a different IP without userId/organizationId, two tenants on the same client_id stay isolated.
    } finally {
      post.mockRestore();
    }
  }, 20_000);

  it("isolates OAuth rate-limit buckets on the same client_id even when Platform omits userId/organizationId", async () => {
    const { baseUrl, store } = await bootWithStore();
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

    const postOAuthBatch = (bearer: string, ip: string) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${bearer}`,
          "X-Forwarded-For": ip,
        },
        body: "[]",
      });

    try {
      for (let i = 0; i < MCP_LIMIT; i++) {
        const res = await postOAuthBatch("oauth-access-ip-a", `203.0.113.${(i % 200) + 1}`);
        expect(res.status).toBe(400);
      }

      expect((await postOAuthBatch("oauth-access-ip-a", "203.0.113.240")).status).toBe(429);
      // Distinct tenant on a different IP using the same shared client_id is NOT impacted.
      expect((await postOAuthBatch("oauth-access-ip-b", "203.0.113.241")).status).toBe(400);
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
  });
});
