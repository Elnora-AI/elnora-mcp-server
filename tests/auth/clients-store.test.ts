import { describe, it, expect } from "vitest";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import { SUPPORTED_SCOPES } from "../../src/constants.js";
import { InvalidClientMetadataError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

describe("InMemoryClientsStore", () => {
  it("returns undefined for unregistered client", () => {
    const store = new InMemoryClientsStore();
    expect(store.getClient("nonexistent")).toBeUndefined();
  });

  it("registers a client and returns it with generated id and secret", () => {
    const store = new InMemoryClientsStore();
    const registered = store.registerClient({
      redirect_uris: ["http://localhost:3000/callback"],
      token_endpoint_auth_method: "client_secret_post",
    });

    expect(registered.client_id).toBeDefined();
    expect(registered.client_secret).toBeDefined();
    expect(registered.client_id_issued_at).toBeGreaterThan(0);
    expect(registered.client_secret_expires_at).toBeGreaterThan(registered.client_id_issued_at!);
    expect(registered.redirect_uris).toEqual(["http://localhost:3000/callback"]);
  });

  it("stores only bounded, supported client metadata", () => {
    const store = new InMemoryClientsStore();
    const metadata = {
      redirect_uris: ["http://localhost/callback"],
      client_name: "a".repeat(256),
      grant_types: ["authorization_code"],
      contacts: ["example@example.com"],
      jwks: { keys: [] },
      jwks_uri: "https://example.com/jwks",
      software_statement: "statement",
      extra: "value",
    };
    const registered = store.registerClient(metadata);
    const stored = store.getClient(registered.client_id);
    expect(stored).toMatchObject({ client_name: metadata.client_name, grant_types: metadata.grant_types });
    for (const field of ["contacts", "jwks", "jwks_uri", "software_statement", "extra"]) {
      expect(stored).not.toHaveProperty(field);
    }
  });

  it("accepts the full advertised 28-scope SUPPORTED_SCOPES list in DCR scope metadata", () => {
    const store = new InMemoryClientsStore();
    const allScopes = SUPPORTED_SCOPES.join(" ");
    expect(allScopes.length).toBeGreaterThan(256);
    const registered = store.registerClient({
      redirect_uris: ["http://localhost:3000/callback"],
      token_endpoint_auth_method: "none",
      scope: allScopes,
    });
    expect(registered.scope).toBe(allScopes);
  });

  it.each([
    { redirect_uris: [] },
    { redirect_uris: Array(11).fill("http://localhost/callback") },
    { redirect_uris: ["http://localhost/" + "a".repeat(2048)] },
    { client_name: "a".repeat(257) },
    { scope: "a".repeat(2049) },
    { client_uri: "https://example.com/" + "a".repeat(2048) },
    { response_types: Array(11).fill("code") },
  ])("rejects out-of-bounds metadata with an OAuth error", (overrides) => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["http://localhost/callback"], ...overrides }))
      .toThrow(InvalidClientMetadataError);
  });

  it("does not issue a client secret to a public PKCE client using token_endpoint_auth_method none", () => {
    const store = new InMemoryClientsStore();
    const registered = store.registerClient({
      redirect_uris: ["http://localhost:3000/callback"],
      token_endpoint_auth_method: "none",
    });

    expect(registered.client_id).toBeDefined();
    expect(registered.client_secret).toBeUndefined();
    expect(registered.client_secret_expires_at).toBeUndefined();
    expect(registered.token_endpoint_auth_method).toBe("none");
    expect(store.getClient(registered.client_id)).toEqual(registered);
  });

  it.each(["client_secret_basic", "client_secret_post"] as const)(
    "still issues a client secret to a confidential %s client",
    (method) => {
      const store = new InMemoryClientsStore();
      const registered = store.registerClient({
        redirect_uris: ["http://localhost:3000/callback"],
        token_endpoint_auth_method: method,
      });

      expect(registered.client_secret).toBeDefined();
      expect(registered.client_secret_expires_at).toBeGreaterThan(registered.client_id_issued_at!);
    },
  );

  it("retrieves a registered client by ID", () => {
    const store = new InMemoryClientsStore();
    const registered = store.registerClient({
      redirect_uris: ["http://localhost:3000/callback"],
    });

    const retrieved = store.getClient(registered.client_id);
    expect(retrieved).toEqual(registered);
  });

  it("returns expired client for SDK to handle (per SDK contract)", () => {
    const store = new InMemoryClientsStore();
    const registered = store.registerClient({
      redirect_uris: ["http://localhost:3000/callback"],
    });

    // Manually expire the secret
    (registered as Record<string, unknown>).client_secret_expires_at = Math.floor(Date.now() / 1000) - 1;

    // SDK docs: "implementations should NOT delete expired client secrets in-place"
    // The SDK middleware checks client_secret_expires_at and returns the correct RFC 7592 error
    const retrieved = store.getClient(registered.client_id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.client_secret_expires_at).toBeLessThan(Math.floor(Date.now() / 1000));
  });

  it("generates unique IDs for each registered client", () => {
    const store = new InMemoryClientsStore();
    const client1 = store.registerClient({ redirect_uris: ["http://localhost:3001/callback"] });
    const client2 = store.registerClient({ redirect_uris: ["http://localhost:3002/callback"] });

    expect(client1.client_id).not.toBe(client2.client_id);
    expect(client1.client_secret).not.toBe(client2.client_secret);
  });

  it("rejects javascript: redirect URIs", () => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["javascript:alert(1)"] })).toThrow(
      "redirect_uri must use HTTPS",
    );
  });

  it("rejects data: redirect URIs", () => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["data:text/html,<h1>hi</h1>"] })).toThrow(
      "redirect_uri must use HTTPS",
    );
  });

  it("rejects non-localhost HTTP redirect URIs", () => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["http://evil.example.com/callback"] })).toThrow(
      "HTTP redirect_uri only allowed for localhost",
    );
  });

  it("rejects non-loopback HTTPS redirect URIs", () => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["https://app.example.com/callback"] })).toThrow(
      "redirect_uri must be a loopback address",
    );
  });

  it("accepts loopback HTTPS redirect URIs", () => {
    const store = new InMemoryClientsStore();
    const registered = store.registerClient({ redirect_uris: ["https://localhost:3000/callback"] });
    expect(registered.redirect_uris).toEqual(["https://localhost:3000/callback"]);
  });

  it("accepts localhost HTTP redirect URIs", () => {
    const store = new InMemoryClientsStore();
    const registered = store.registerClient({ redirect_uris: ["http://localhost:3000/callback"] });
    expect(registered.redirect_uris).toEqual(["http://localhost:3000/callback"]);
  });

  it("rejects a redirect_uri containing userinfo", () => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["https://user:pass@localhost/cb"] })).toThrow(
      "must not contain userinfo",
    );
  });

  it("rejects a redirect_uri containing a fragment", () => {
    const store = new InMemoryClientsStore();
    expect(() => store.registerClient({ redirect_uris: ["http://localhost:3000/cb#frag"] })).toThrow(
      "must not contain a fragment",
    );
  });

  describe("when hosted clients are enabled", () => {
    it("accepts a non-loopback HTTPS redirect URI", () => {
      const store = new InMemoryClientsStore(true);
      const registered = store.registerClient({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
      expect(registered.redirect_uris).toEqual(["https://claude.ai/api/mcp/auth_callback"]);
    });

    it("still rejects a non-localhost HTTP redirect URI", () => {
      const store = new InMemoryClientsStore(true);
      expect(() => store.registerClient({ redirect_uris: ["http://evil.example.com/cb"] })).toThrow(
        "HTTP redirect_uri only allowed for localhost",
      );
    });

    it("still rejects userinfo in a redirect URI", () => {
      const store = new InMemoryClientsStore(true);
      expect(() => store.registerClient({ redirect_uris: ["https://user:pass@claude.ai/cb"] })).toThrow(
        "must not contain userinfo",
      );
    });
  });
});
