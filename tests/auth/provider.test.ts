import { describe, it, expect, vi, beforeEach } from "vitest";
import { InvalidScopeError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ElnoraOAuthProvider } from "../../src/auth/provider.js";
import { InMemoryTokenStore } from "../../src/auth/in-memory-token-store.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import type { ElnoraConfig } from "../../src/types.js";
import { normalizeScopes, SUPPORTED_SCOPES } from "../../src/constants.js";
import { PREVIOUS_SCOPES, startAuthorization, startConsentedAuthorization } from "./consent-test-utils.js";

vi.mock("axios", () => ({
  default: {
    post: vi.fn(),
    isAxiosError: (e: unknown) => e instanceof Error && "isAxiosError" in (e as Record<string, unknown>) && (e as Record<string, unknown>).isAxiosError === true,
  },
}));

import axios from "axios";

const config: ElnoraConfig = {
  apiUrl: "https://api.example.com",
  tokenValidationUrl: "https://api.example.com/auth/validate-token",
  port: 3001,
  publicUrl: "https://mcp.example.com",
  loginUrl: "https://platform.example.com/login",
  tokenExchangeUrl: "https://api.example.com/oauth/token",
  platformClientId: "mcp-server",
  platformClientSecret: "secret",
  mcpServiceKey: "test-service-key",
  redisUrl: "redis://localhost:6379",
  allowHostedClients: false,
};

const REDIRECT = "http://localhost:3000/callback";

describe("ElnoraOAuthProvider", () => {
  let provider: ElnoraOAuthProvider;
  let tokenStore: InMemoryTokenStore;

  beforeEach(() => {
    vi.clearAllMocks();
    tokenStore = new InMemoryTokenStore();
    provider = new ElnoraOAuthProvider(config, tokenStore, new InMemoryClientsStore());
  });

  async function registerLoopbackClient(extra: Record<string, unknown> = {}) {
    const registered = await provider.clientsStore.registerClient!({
      redirect_uris: [REDIRECT],
      ...extra,
    });
    return {
      client_id: registered.client_id,
      redirect_uris: [REDIRECT],
      ...(extra.scope ? { scope: extra.scope } : {}),
    };
  }

  function authParams(overrides: Record<string, unknown> = {}) {
    return {
      codeChallenge: "challenge",
      redirectUri: REDIRECT,
      scopes: ["tasks:read"],
      ...overrides,
    };
  }

  /** The scopes an authorization request leads to, as stored for the consent page. */
  async function sessionScopes(client: unknown, params: Record<string, unknown>) {
    const flow = await startAuthorization(provider, client, authParams(params));
    return (await tokenStore.getSession(flow.mcpCode))!.scopes;
  }

  describe("clientsStore", () => {
    it("exposes a clients store that supports registration", () => {
      const store = provider.clientsStore;
      expect(store).toBeDefined();
      expect(store.registerClient).toBeDefined();
    });
  });

  describe("authorize", () => {
    it("renders the consent page for loopback clients instead of silently redirecting", async () => {
      const client = await registerLoopbackClient();
      const flow = await startAuthorization(provider, client, authParams({ state: "test-state" }));

      expect(flow.redirectFn).not.toHaveBeenCalled();
      expect(flow.html).toContain("localhost:3000");
      expect(flow.html).toContain("tasks:read");
      expect(flow.html).toContain(flow.mcpCode);
      expect(flow.setHeaderFn).toHaveBeenCalledWith("Content-Security-Policy", expect.stringContaining("default-src 'none'"));
      expect(flow.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it("after Allow, redirects to platform login with the exact granted scopes", async () => {
      const client = await registerLoopbackClient();
      const flow = await startConsentedAuthorization(provider, client, authParams({ scopes: ["tasks:read", "files:read"] }));

      expect(flow.loginUrl.origin).toBe("https://platform.example.com");
      expect(flow.loginUrl.pathname).toBe("/login");
      expect(flow.loginUrl.searchParams.get("mcp_code")).toBe(flow.mcpCode);
      expect(flow.loginUrl.searchParams.get("redirect_uri")).toBe("https://mcp.example.com/oauth/callback");
      expect(flow.loginUrl.searchParams.get("client_id")).toBe("mcp-server");
      expect(flow.loginUrl.searchParams.get("scope")).toBe("tasks:read files:read");
    });
  });

  describe("challengeForAuthorizationCode", () => {
    it("returns the stored code challenge after authorize", async () => {
      const client = await registerLoopbackClient();
      const flow = await startAuthorization(provider, client, authParams({ codeChallenge: "my-challenge-value", scopes: undefined }));

      const challenge = await provider.challengeForAuthorizationCode(client as never, flow.mcpCode);
      expect(challenge).toBe("my-challenge-value");
    });

    it("throws for invalid authorization code", async () => {
      const client = { client_id: "test-client", redirect_uris: [] };
      await expect(provider.challengeForAuthorizationCode(client as never, "invalid")).rejects.toThrow(
        "Invalid or expired authorization code",
      );
    });
  });

  describe("exchangeAuthorizationCode", () => {
    it("exchanges code for tokens via platform and issues MCP tokens", async () => {
      const client = await registerLoopbackClient();
      const flow = await startConsentedAuthorization(provider, client, authParams());
      await provider.handlePlatformCallback(flow.mcpCode, "platform-auth-code", flow.platformState, flow.binding);

      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { access_token: "platform-token-123" },
      });

      const tokens = await provider.exchangeAuthorizationCode(client as never, flow.mcpCode, undefined, REDIRECT);

      expect(tokens.access_token).toBeDefined();
      expect(tokens.refresh_token).toBeDefined();
      expect(tokens.token_type).toBe("Bearer");
      expect(tokens.expires_in).toBeLessThanOrEqual(3600 - 300);
      expect(tokens.expires_in).toBeGreaterThan(3600 - 300 - 5);
    });

    it("throws for invalid authorization code", async () => {
      const client = { client_id: "test-client", redirect_uris: [] };
      await expect(provider.exchangeAuthorizationCode(client as never, "invalid")).rejects.toThrow(
        "Invalid or expired authorization code",
      );
    });

    it("throws when platform callback not completed", async () => {
      const client = await registerLoopbackClient();
      const flow = await startAuthorization(provider, client, authParams({ scopes: undefined }));

      await expect(provider.exchangeAuthorizationCode(client as never, flow.mcpCode, undefined, REDIRECT)).rejects.toThrow(
        "Platform authentication not completed",
      );
    });

    it("throws when redirect_uri does not match authorization request", async () => {
      const client = await registerLoopbackClient();
      const flow = await startConsentedAuthorization(provider, client, authParams());
      await provider.handlePlatformCallback(flow.mcpCode, "platform-auth-code", flow.platformState, flow.binding);

      await expect(
        provider.exchangeAuthorizationCode(client as never, flow.mcpCode, undefined, "http://evil.example.com/callback"),
      ).rejects.toThrow("redirect_uri does not match the authorization request");
    });

    it("throws when client_id doesn't match", async () => {
      const client1 = await registerLoopbackClient();
      const client2 = { client_id: "client-2", redirect_uris: [] };
      const flow = await startAuthorization(provider, client1, authParams({ scopes: undefined }));

      await expect(provider.exchangeAuthorizationCode(client2 as never, flow.mcpCode)).rejects.toThrow(
        "Authorization code was not issued to this client",
      );
    });
  });

  describe("verifyAccessToken", () => {
    it("throws for unknown token", async () => {
      await expect(provider.verifyAccessToken("unknown-token")).rejects.toThrow("Invalid access token");
    });
  });

  describe("revokeToken", () => {
    it("does not throw for unknown token (idempotent)", async () => {
      const client = { client_id: "test-client", redirect_uris: [] };
      await expect(
        provider.revokeToken(client as never, { token: "unknown", token_type_hint: "access_token" }),
      ).resolves.not.toThrow();
    });
  });

  describe("authorize — edge cases", () => {
    it("rejects when codeChallenge is missing (PKCE mandatory)", async () => {
      const client = { client_id: "test-client", redirect_uris: [REDIRECT] };
      const params = { redirectUri: REDIRECT, scopes: ["tasks:read"] };
      const res = { redirect: vi.fn() } as never;

      await expect(provider.authorize(client as never, params as never, res)).rejects.toThrow(
        "PKCE code_challenge is required",
      );
    });

    it("rejects unsupported scopes", async () => {
      const client = { client_id: "test-client", redirect_uris: [REDIRECT] };
      const res = { redirect: vi.fn() } as never;

      const attempt = provider.authorize(client as never, authParams({ scopes: ["tasks:read", "evil:scope"] }) as never, res);
      await expect(attempt).rejects.toBeInstanceOf(InvalidScopeError);
      await expect(attempt).rejects.toThrow("Unsupported scopes requested: evil:scope");
    });

    it("rejects a non-loopback redirect_uri at authorize when hosted clients are disabled", async () => {
      const client = { client_id: "test-client", redirect_uris: ["https://app.example.com/cb"] };
      const params = {
        codeChallenge: "challenge",
        redirectUri: "https://app.example.com/cb",
        scopes: ["tasks:read"],
        state: "s",
      };
      const res = { redirect: vi.fn() } as never;

      await expect(provider.authorize(client as never, params as never, res)).rejects.toThrow("must be a loopback address");
    });

    it("allows a scope outside the registered list and shows it on the consent page", async () => {
      const client = {
        client_id: "scoped-client",
        redirect_uris: [REDIRECT],
        scope: "tasks:read files:read",
      };

      const flow = await startAuthorization(provider, client, authParams({ scopes: ["tasks:read", "tasks:write"] }));
      expect(flow.html).toContain("tasks:write");
    });

    it("allows a requested scope inside the client's DCR-registered scope", async () => {
      const client = {
        client_id: "scoped-client",
        redirect_uris: [REDIRECT],
        scope: "tasks:read files:read",
      };

      const flow = await startAuthorization(provider, client, authParams({ scopes: ["files:read"] }));
      expect(flow.html).toContain("files:read");
    });
  });

  describe("clients registered before this version", () => {
    const client = { client_id: "older-client", redirect_uris: [REDIRECT], scope: PREVIOUS_SCOPES.join(" ") };

    it("accepts a client registered with the previous scope list that asks for the current list", async () => {
      expect(await sessionScopes(client, { scopes: [...SUPPORTED_SCOPES] })).toEqual([...SUPPORTED_SCOPES]);
    });

    it("ignores retired scope names", async () => {
      expect(await sessionScopes(client, { scopes: PREVIOUS_SCOPES })).toEqual(normalizeScopes(PREVIOUS_SCOPES));
    });

    it("refuses only retired names with invalid_scope", async () => {
      const attempt = provider.authorize(client as never, authParams({ scopes: ["projects:read", "api-keys:write"] }) as never, {} as never);
      await expect(attempt).rejects.toBeInstanceOf(InvalidScopeError);
      await expect(attempt).rejects.toThrow("At least one supported scope must be requested");
    });

    it("limits the default scopes to the registered ones, or uses all of them when none is registered", async () => {
      expect(await sessionScopes({ ...client, scope: "tasks:read projects:read" }, { scopes: undefined })).toEqual(["tasks:read"]);
      expect(await sessionScopes({ ...client, scope: "projects:read" }, { scopes: undefined })).toContain("tasks:write");
    });
  });

  describe("default sign-in scopes", () => {
    const client = { client_id: "unscoped-client", redirect_uris: [REDIRECT] };

    it("omitting scope grants the default sign-in scopes", async () => {
      const granted = await sessionScopes(client, { scopes: undefined });
      expect(granted).toHaveLength(21);
      expect(granted).toEqual(expect.arrayContaining(["tasks:write", "routines:read", "skills:read"]));
      for (const scope of ["orgs:export", "orgs:write", "audit:read", "secrets:read", "api-keys:read", "account:write", "connections:write"]) {
        expect(granted).not.toContain(scope);
      }
    });

    it("a client that names orgs:export gets it on the consent page", async () => {
      const flow = await startAuthorization(provider, client, authParams({ scopes: ["tasks:read", "orgs:export"] }));
      expect(flow.html).toContain("orgs:export");
      expect((await tokenStore.getSession(flow.mcpCode))!.scopes).toEqual(["tasks:read", "orgs:export"]);
    });
  });

  describe("handlePlatformCallback", () => {
    it("throws for invalid mcp_code", async () => {
      await expect(provider.handlePlatformCallback("invalid", "platform-code", "some-state")).rejects.toThrow(
        "Invalid or expired MCP authorization code",
      );
    });

    it("refuses to deliver the code to a non-loopback redirect when hosted clients are disabled", async () => {
      const tokenStore = new InMemoryTokenStore();
      const clientsStore = new InMemoryClientsStore();
      const p = new ElnoraOAuthProvider(config, tokenStore, clientsStore);
      const registered = await clientsStore.registerClient!({ redirect_uris: [REDIRECT] });
      // Simulate a client whose redirect_uri predates the loopback restriction.
      const stored = await clientsStore.getClient(registered.client_id);
      stored!.redirect_uris = ["https://attacker.example.com/cb"];

      const platformState = "pstate";
      await tokenStore.setSession(
        "mcpcode-nonloopback",
        {
          clientId: registered.client_id,
          codeChallenge: "challenge",
          redirectUri: "https://attacker.example.com/cb",
          scopes: ["tasks:read"],
          state: "cli-state",
          platformState,
          browserBinding: "test-binding",
          consented: true,
          createdAt: Date.now(),
        },
        300,
      );

      await expect(
        p.handlePlatformCallback("mcpcode-nonloopback", "platform-code", platformState, "test-binding"),
      ).rejects.toThrow("Redirect URI not permitted");
    });

    it("refuses a loopback session that was never consented", async () => {
      const client = await registerLoopbackClient();
      const flow = await startAuthorization(provider, client, authParams());
      const sessionState = flow.loginUrl?.searchParams.get("state");

      // The user has not clicked Allow; even a correct platform state/binding cannot deliver a code.
      const session = await tokenStore.getSession(flow.mcpCode);
      expect(sessionState).toBeUndefined();
      expect(session).toBeDefined();
      await expect(
        provider.handlePlatformCallback(flow.mcpCode, "platform-code", session!.platformState, flow.binding),
      ).rejects.toThrow("Authorization was not consented");
    });

    it("throws on state mismatch (CSRF protection)", async () => {
      const client = await registerLoopbackClient();
      const flow = await startAuthorization(provider, client, authParams({ state: "my-state", scopes: undefined }));

      await expect(provider.handlePlatformCallback(flow.mcpCode, "platform-code", "wrong-state")).rejects.toThrow(
        "State parameter mismatch",
      );
    });

    it("throws on empty platform code", async () => {
      const client = await registerLoopbackClient();
      const flow = await startConsentedAuthorization(provider, client, authParams({ scopes: undefined }));

      await expect(provider.handlePlatformCallback(flow.mcpCode, "", flow.platformState, flow.binding)).rejects.toThrow(
        "Platform authorization code is empty",
      );
    });

    it("builds redirect URL with code and state after consent", async () => {
      const client = await registerLoopbackClient();
      const flow = await startConsentedAuthorization(provider, client, authParams({ state: "my-state", scopes: undefined }));

      const redirectUrl = await provider.handlePlatformCallback(flow.mcpCode, "platform-code", flow.platformState, flow.binding);
      const parsed = new URL(redirectUrl);

      expect(parsed.origin).toBe("http://localhost:3000");
      expect(parsed.pathname).toBe("/callback");
      expect(parsed.searchParams.get("code")).toBe(flow.mcpCode);
      expect(parsed.searchParams.get("state")).toBe("my-state");
    });
  });

  describe("handlePlatformCallback — user-agent binding (RFC 9700)", () => {
    async function startFlow(scopes?: string[]) {
      const client = await registerLoopbackClient();
      const flow = await startAuthorization(provider, client, authParams({ state: "cli-state", scopes }));
      return {
        client,
        ...flow,
        platformState: (await tokenStore.getSession(flow.mcpCode))!.platformState,
        cookieName: flow.cookieFn.mock.calls[0][0] as string,
        cookieOpts: flow.cookieFn.mock.calls[0][2] as Record<string, unknown>,
      };
    }

    it("authorize sets a host-locked, HttpOnly, SameSite=Lax session binding cookie", async () => {
      const { cookieName, cookieOpts, binding } = await startFlow();
      expect(cookieName).toBe("__Host-mcp_authz_binding");
      expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(cookieOpts).toMatchObject({ httpOnly: true, sameSite: "lax", secure: true, path: "/" });
      expect(cookieOpts.maxAge).toBeUndefined();
    });

    it("rejects when the binding cookie is ABSENT", async () => {
      const { mcpCode, platformState } = await startFlow();
      await expect(
        provider.handlePlatformCallback(mcpCode, "platform-code", platformState, undefined),
      ).rejects.toThrow("Authorization session could not be verified");
    });

    it("rejects when the binding cookie MISMATCHES the session", async () => {
      const { mcpCode, platformState } = await startFlow();
      await expect(
        provider.handlePlatformCallback(mcpCode, "platform-code", platformState, "not-the-right-value"),
      ).rejects.toThrow("Authorization session could not be verified");
    });

    it("rejects when the binding cookie is AMBIGUOUS (duplicate name → null)", async () => {
      const { mcpCode, platformState } = await startFlow();
      await expect(
        provider.handlePlatformCallback(mcpCode, "platform-code", platformState, null),
      ).rejects.toThrow("Authorization session could not be verified");
    });

    it("accepts when the binding cookie MATCHES (same browser) and consent was granted", async () => {
      const { mcpCode, platformState, binding } = await startFlow();
      await provider.grantConsent(mcpCode, binding);
      const redirectUrl = await provider.handlePlatformCallback(mcpCode, "platform-code", platformState, binding);
      expect(new URL(redirectUrl).searchParams.get("code")).toBe(mcpCode);
    });

    it("does NOT bind the platform code when the binding fails (single-mutation invariant)", async () => {
      const { client, mcpCode, platformState } = await startFlow();
      await expect(
        provider.handlePlatformCallback(mcpCode, "unbound-platform-code", platformState, "wrong"),
      ).rejects.toThrow("Authorization session could not be verified");
      await expect(
        provider.exchangeAuthorizationCode(client as never, mcpCode, undefined, REDIRECT),
      ).rejects.toThrow("Platform authentication not completed");
    });
  });
});
