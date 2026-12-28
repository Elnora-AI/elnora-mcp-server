import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../../src/app.js";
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

/** Scopes a client must ask for by name. */
const ASK_BY_NAME = [
  "orgs:export",
  "orgs:write",
  "audit:read",
  "secrets:read",
  "api-keys:read",
  "account:write",
  "connections:write",
];

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = createApp(config, new InMemoryTokenStore(), new InMemoryClientsStore(false));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("OAuth discovery", () => {
  it("both discovery documents offer only the default sign-in scopes", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status).toBe(200);
      const { scopes_supported: scopes } = (await res.json()) as { scopes_supported: string[] };
      expect(scopes.filter((scope) => ASK_BY_NAME.includes(scope))).toEqual([]);
      expect(scopes).toHaveLength(21);
      expect(scopes).toEqual(expect.arrayContaining(["tasks:read", "files:write", "account:read"]));
    }
  });
});
