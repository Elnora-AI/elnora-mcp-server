import { describe, it, expect, vi, beforeEach } from "vitest";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ElnoraOAuthProvider } from "../../src/auth/provider.js";
import { InMemoryTokenStore } from "../../src/auth/in-memory-token-store.js";
import { InMemoryClientsStore } from "../../src/auth/clients-store.js";
import type { ElnoraConfig } from "../../src/types.js";
import { httpError, rejectedRefresh } from "../helpers/fake-platform.js";
import { startConsentedAuthorization } from "./consent-test-utils.js";

vi.mock("axios", () => ({
  default: {
    post: vi.fn(),
    isAxiosError: (e: unknown) => e instanceof Error && "isAxiosError" in (e as Record<string, unknown>) && (e as Record<string, unknown>).isAxiosError === true,
  },
}));

import axios from "axios";

/** The platform renewing its token pair (refresh_token grant). */
const platformRenewal = {
  data: { access_token: "platform-token-456", refresh_token: "platform-refresh-token-456", expires_in: 3600 },
};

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

/** Helper: run the full authorize → callback → exchange flow to get tokens */
async function issueTokens(provider: ElnoraOAuthProvider) {
  // Register client in the store so handlePlatformCallback can validate redirect_uri
  const registered = await provider.clientsStore.registerClient!({
    redirect_uris: ["http://localhost:3000/callback"],
  });
  const client = { client_id: registered.client_id, redirect_uris: ["http://localhost:3000/callback"] };
  const params = {
    codeChallenge: "challenge",
    redirectUri: "http://localhost:3000/callback",
    scopes: ["tasks:read"],
  };
  const flow = await startConsentedAuthorization(provider, client, params);
  const mcpCode = flow.mcpCode;
  await provider.handlePlatformCallback(mcpCode, "platform-auth-code", flow.platformState, flow.binding);

  vi.mocked(axios.post).mockResolvedValueOnce({
    data: { access_token: "platform-token-123", refresh_token: "platform-refresh-token-123" },
  });

  const tokens = await provider.exchangeAuthorizationCode(client, mcpCode, undefined, "http://localhost:3000/callback");
  return { tokens, client };
}

describe("ElnoraOAuthProvider — advanced flows", () => {
  let store: InMemoryTokenStore;
  let provider: ElnoraOAuthProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(axios.post).mockReset();
    store = new InMemoryTokenStore();
    provider = new ElnoraOAuthProvider(config, store, new InMemoryClientsStore());
  });

  describe("verifyAccessToken", () => {
    it("returns AuthInfo for a valid token when platform confirms", async () => {
      const { tokens, client } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { valid: true },
      });

      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe(tokens.access_token);
      expect(authInfo.clientId).toBe(client.client_id);
      expect(authInfo.scopes).toEqual(["tasks:read"]);
      // platformToken should NOT be in AuthInfo.extra (CoSAI MCP-T1: no token passthrough)
      expect(authInfo.extra?.platformToken).toBeUndefined();
      // But it should be accessible via the dedicated method
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-token-123");
    });

    it("revokes token when platform returns { valid: false } and refuses to renew it", async () => {
      const { tokens } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { valid: false },
      });
      vi.mocked(axios.post).mockRejectedValueOnce(rejectedRefresh("Refresh token has expired."));

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Underlying platform token revoked",
      );

      // Token should be deleted — second call fails with "Invalid access token"
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Invalid access token",
      );
    });

    it("fails closed without revoking when validation returns 401 (this server's credentials refused)", async () => {
      const { tokens } = await issueTokens(provider);

      vi.mocked(axios.post).mockRejectedValueOnce(httpError(401));

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Platform token validation unavailable",
      );

      // The grant survives
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true } });
      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe(tokens.access_token);
    });

    it("rejects on network error (fail-closed for security)", async () => {
      const { tokens } = await issueTokens(provider);

      // Network error without response property
      vi.mocked(axios.post).mockRejectedValueOnce(new Error("ECONNREFUSED"));

      // Should reject — fail-closed behavior
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Platform token validation unavailable",
      );

      // Token should NOT be deleted — it's a transient failure, not revocation
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true } });
      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe(tokens.access_token);
    });

    it("uses validation cache on second call (no extra platform request)", async () => {
      const { tokens } = await issueTokens(provider);

      // First call — hits platform
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true } });
      await provider.verifyAccessToken(tokens.access_token);
      const callCountAfterFirst = vi.mocked(axios.post).mock.calls.length;

      // Second call — should use cache, NOT call platform again
      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(vi.mocked(axios.post).mock.calls.length).toBe(callCountAfterFirst);
      expect(authInfo.token).toBe(tokens.access_token);
    });

    it.each([
      ["user_id", { valid: true, user_id: 42 }],
      ["userId", { valid: true, userId: "42" }],
    ])("verifyAccessToken returns the platform user id, also from the cache (%s)", async (_name, answer) => {
      const { tokens } = await issueTokens(provider);
      vi.mocked(axios.post).mockResolvedValueOnce({ data: answer });

      expect((await provider.verifyAccessToken(tokens.access_token)).extra).toMatchObject({ userId: "42" });
      const calls = vi.mocked(axios.post).mock.calls.length;
      expect((await provider.verifyAccessToken(tokens.access_token)).extra).toMatchObject({ userId: "42" });
      expect(vi.mocked(axios.post).mock.calls.length).toBe(calls);
    });

    it("returns AuthInfo with the user and the grant without leaking platformToken", async () => {
      const { tokens, client } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { valid: true, userId: "user-42", organizationId: "org-99" },
      });

      const first = await provider.verifyAccessToken(tokens.access_token);
      expect(first.clientId).toBe(client.client_id);
      expect(first.extra).toEqual({ userId: "user-42", grantId: expect.any(String) });

      // A validation-cache hit gives the same user and grant.
      const cached = await provider.verifyAccessToken(tokens.access_token);
      expect(cached.extra).toEqual(first.extra);

      // Refresh rotation preserves the same grantId.
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      const rotated = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
      const rotatedRecord = await store.getTokenRecord(rotated.access_token);
      expect(rotatedRecord?.grantId).toBe(first.extra?.grantId);
    });

    it("a validation does not undo a renewal that another request stored meanwhile", async () => {
      const { tokens } = await issueTokens(provider);
      const record = (await store.getTokenRecord(tokens.access_token))!;
      vi.mocked(axios.post).mockImplementationOnce(async () => {
        await store.setTokenRecord(tokens.access_token, { ...record, platformToken: "renewed", platformRefreshToken: "renewed-refresh" }, 3600);
        return { data: { valid: true, userId: "user-42" } };
      });

      await provider.verifyAccessToken(tokens.access_token);
      expect(await store.getTokenRecord(tokens.access_token)).toMatchObject({ platformToken: "renewed", platformRefreshToken: "renewed-refresh" });
    });

    it("throws for expired token", async () => {
      const { tokens } = await issueTokens(provider);

      // Manually expire the token by mocking Date.now
      const future = Date.now() + 4000 * 1000; // 4000 seconds in the future
      vi.spyOn(Date, "now").mockReturnValue(future);

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Access token expired",
      );

      vi.restoreAllMocks();
    });
  });

  describe("exchangeRefreshToken", () => {
    it("issues new tokens and rotates the old ones", async () => {
      const { tokens, client } = await issueTokens(provider);

      // Mock the platform renewing its token pair during refresh
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      const newTokens = await provider.exchangeRefreshToken(client, tokens.refresh_token!);

      expect(newTokens.access_token).toBeDefined();
      expect(newTokens.refresh_token).toBeDefined();
      expect(newTokens.access_token).not.toBe(tokens.access_token);
      expect(newTokens.refresh_token).not.toBe(tokens.refresh_token);
      expect(newTokens.token_type).toBe("Bearer");
      expect(newTokens.expires_in).toBeLessThanOrEqual(3600 - 300);
    });

    it("aborts without minting tokens when the grant is revoked during the platform refresh", async () => {
      const { tokens, client } = await issueTokens(provider);

      let renewalStarted!: () => void;
      let finishRenewal!: () => void;
      const started = new Promise<void>((resolve) => { renewalStarted = resolve; });
      const gate = new Promise<void>((resolve) => { finishRenewal = resolve; });
      vi.mocked(axios.post).mockImplementationOnce(async () => {
        renewalStarted();
        await gate;
        return platformRenewal;
      });

      const exchange = provider.exchangeRefreshToken(client, tokens.refresh_token!);
      await started;

      // Revocation deletes the refresh index first. When the platform answer then arrives, the exchange
      // must notice that the grant is gone instead of minting replacement MCP tokens.
      await provider.revokeToken(client, { token: tokens.refresh_token!, token_type_hint: "refresh_token" });
      finishRenewal();

      await expect(exchange).rejects.toBeInstanceOf(InvalidGrantError);
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow("Invalid refresh token");
    });

    it("blocks and purges replacement tokens when revokeToken races during the refresh handoff write", async () => {
      const { tokens, client } = await issueTokens(provider);
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);

      let mintedAccessToken: string | undefined;
      const origSetRefreshIndex = store.setRefreshIndex.bind(store);
      vi.spyOn(store, "setRefreshIndex").mockImplementationOnce(async (refreshToken, accessToken, ttl) => {
        mintedAccessToken = accessToken;
        // Concurrent revocation arrives right in the middle of persisting the rotated tokens.
        await provider.revokeToken(client, { token: tokens.access_token, token_type_hint: "access_token" });
        return origSetRefreshIndex(refreshToken, accessToken, ttl);
      });

      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(InvalidGrantError);
      expect(mintedAccessToken).toBeDefined();
      expect(await store.getTokenRecord(mintedAccessToken!)).toBeUndefined();
      await expect(provider.verifyAccessToken(mintedAccessToken!)).rejects.toThrow("Invalid access token");
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow("Invalid refresh token");
    });

    it("purges newly rotated tokens when revokeToken races between atomic swap and old-access cleanup", async () => {
      const { tokens, client } = await issueTokens(provider);
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);

      const origDeleteTokenRecord = store.deleteTokenRecord.bind(store);
      vi.spyOn(store, "deleteTokenRecord").mockImplementationOnce(async (accessToken) => {
        // Concurrent revocation of the old access token hits right after the swap committed.
        await provider.revokeToken(client, { token: tokens.access_token, token_type_hint: "access_token" });
        return origDeleteTokenRecord(accessToken);
      });

      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toBeInstanceOf(InvalidGrantError);
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow("Invalid access token");
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow("Invalid refresh token");
    });

    it("invalidates rotated tokens when a concurrent revokeToken arrives with the just-rotated old token", async () => {
      const { tokens, client } = await issueTokens(provider);
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);

      const rotated = await provider.exchangeRefreshToken(client, tokens.refresh_token!);

      // Revocation of the old refresh/access token arrives just after rotation committed;
      // the shared grant family tombstone invalidates the newly minted tokens immediately.
      await provider.revokeToken(client, { token: tokens.refresh_token!, token_type_hint: "refresh_token" });

      await expect(provider.verifyAccessToken(rotated.access_token)).rejects.toThrow("Access token has been revoked");
      expect(await provider.getPlatformToken(rotated.access_token)).toBeUndefined();
      await expect(provider.exchangeRefreshToken(client, rotated.refresh_token!)).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it("invalidates old refresh token after rotation", async () => {
      const { tokens, client } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      await provider.exchangeRefreshToken(client, tokens.refresh_token!);

      // Old refresh token should no longer work
      await expect(
        provider.exchangeRefreshToken(client, tokens.refresh_token!),
      ).rejects.toThrow("Invalid refresh token");
    });

    it("throws for invalid refresh token", async () => {
      const client = { client_id: "test-client", redirect_uris: [] };
      await expect(
        provider.exchangeRefreshToken(client, "nonexistent-token"),
      ).rejects.toThrow("Invalid refresh token");
    });

    it("throws when client_id doesn't match", async () => {
      const { tokens } = await issueTokens(provider);
      const wrongClient = { client_id: "wrong-client", redirect_uris: [] };

      // client_id mismatch is checked before platform validation
      await expect(
        provider.exchangeRefreshToken(wrongClient, tokens.refresh_token!),
      ).rejects.toThrow("Invalid refresh token");
    });

    it("throws on scope escalation attempt", async () => {
      const { tokens, client } = await issueTokens(provider);

      // Scope escalation is checked before platform validation
      // Original grant was ["tasks:read"]. Try to escalate to ["orgs:write"].
      await expect(
        provider.exchangeRefreshToken(client, tokens.refresh_token!, ["tasks:read", "orgs:write"]),
      ).rejects.toThrow("Scope escalation not allowed");
    });

    it("allows scope downgrade on refresh", async () => {
      const { tokens, client } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      // Request a subset of original scopes — should succeed
      const newTokens = await provider.exchangeRefreshToken(client, tokens.refresh_token!, ["tasks:read"]);
      expect(newTokens.access_token).toBeDefined();
    });
  });

  describe("handlePlatformCallback", () => {
    it("throws on callback replay (same code used twice)", async () => {
      const registered = await provider.clientsStore.registerClient!({
        redirect_uris: ["http://localhost:3000/callback"],
      });
      const client = { client_id: registered.client_id, redirect_uris: ["http://localhost:3000/callback"] };
      const params = {
        codeChallenge: "challenge",
        redirectUri: "http://localhost:3000/callback",
        scopes: ["tasks:read"],
      };
      const flow = await startConsentedAuthorization(provider, client, params);
      const mcpCode = flow.mcpCode;

      await provider.handlePlatformCallback(mcpCode, "platform-code-1", flow.platformState, flow.binding);

      await expect(provider.handlePlatformCallback(mcpCode, "platform-code-2", flow.platformState, flow.binding)).rejects.toThrow(
        "Authorization callback already processed",
      );
    });
  });

  describe("verifyAccessToken — refresh token cleanup on revocation", () => {
    it("cleans refreshTokenIndex when platform returns { valid: false } and refuses to renew it", async () => {
      const { tokens, client } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      vi.mocked(axios.post).mockRejectedValueOnce(rejectedRefresh("Refresh token has expired."));
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Underlying platform token revoked",
      );

      // Refresh token should also be invalidated
      await expect(
        provider.exchangeRefreshToken(client, tokens.refresh_token!),
      ).rejects.toThrow("Invalid refresh token");
    });

    it("keeps refreshTokenIndex when validation returns 401", async () => {
      const { tokens, client } = await issueTokens(provider);

      vi.mocked(axios.post).mockRejectedValueOnce(httpError(401));

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Platform token validation unavailable",
      );

      // Refresh token still works
      vi.mocked(axios.post).mockResolvedValueOnce(platformRenewal);
      await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).resolves.toBeDefined();
    });
  });

  describe("revokeToken", () => {
    it("revokes an access token and cleans up refresh index", async () => {
      const { tokens, client } = await issueTokens(provider);

      // Verify token works first
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true } });
      await provider.verifyAccessToken(tokens.access_token);

      // Revoke
      await provider.revokeToken(client, { token: tokens.access_token, token_type_hint: "access_token" });

      // Token should be gone
      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Invalid access token",
      );
    });

    it("revokes a refresh token and cleans up token record", async () => {
      const { tokens, client } = await issueTokens(provider);

      await provider.revokeToken(client, { token: tokens.refresh_token!, token_type_hint: "refresh_token" });

      // Refresh should be gone
      await expect(
        provider.exchangeRefreshToken(client, tokens.refresh_token!),
      ).rejects.toThrow("Invalid refresh token");
    });

    it("ignores revocation for wrong client_id", async () => {
      const { tokens } = await issueTokens(provider);
      const wrongClient = { client_id: "wrong-client", redirect_uris: [] };

      // Should not throw but also not revoke
      await provider.revokeToken(wrongClient, { token: tokens.access_token, token_type_hint: "access_token" });

      // Token should still work
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true } });
      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe(tokens.access_token);
    });
  });

  describe("platform token refresh", () => {
    it("refreshes expired platform token when validation returns valid:false", async () => {
      const { tokens } = await issueTokens(provider);

      // Platform validation returns valid:false (token expired)
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      // Platform refresh succeeds with new tokens
      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { access_token: "new-platform-token", refresh_token: "new-platform-refresh-token" },
      });

      // Should succeed — platform token was refreshed transparently
      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe(tokens.access_token);
      expect(authInfo.clientId).toBeDefined();
    });

    it("does not renew when validation returns 401", async () => {
      const { tokens } = await issueTokens(provider);
      vi.mocked(axios.post).mockClear();

      // Platform validation refuses this server's credentials — not evidence the platform token expired
      vi.mocked(axios.post).mockRejectedValueOnce(httpError(401));

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow("Platform token validation unavailable");
      expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-token-123");
    });

    it("revokes when the platform refuses the platform refresh token", async () => {
      const { tokens } = await issueTokens(provider);

      // Platform validation returns valid:false
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      // Platform refuses the refresh token
      vi.mocked(axios.post).mockRejectedValueOnce(rejectedRefresh("Refresh token has expired."));

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Underlying platform token revoked",
      );
    });

    it("fails closed and keeps the grant when platform token refresh fails for another reason", async () => {
      const { tokens } = await issueTokens(provider);

      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      vi.mocked(axios.post).mockRejectedValueOnce(new Error("refresh failed"));

      await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        "Platform token refresh unavailable",
      );
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-token-123");
    });

    it("the call after an in-place renewal asks the platform again and gets the user id", async () => {
      const { tokens } = await issueTokens(provider);

      // First call: platform token expired, refresh succeeds
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { access_token: "new-platform-token", refresh_token: "new-refresh" },
      });
      await provider.verifyAccessToken(tokens.access_token);

      // Second call: the renewal named no user, so the platform is asked about the new token
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true, user_id: 42 } });
      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe(tokens.access_token);
      expect(authInfo.extra).toMatchObject({ userId: "42" });
      expect(vi.mocked(axios.post)).toHaveBeenLastCalledWith(config.tokenValidationUrl, { token: "new-platform-token" }, expect.anything());
    });

    it("getPlatformToken returns refreshed token after refresh", async () => {
      const { tokens } = await issueTokens(provider);

      // Original platform token
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("platform-token-123");

      // Platform token expired, refresh succeeds
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: false } });
      vi.mocked(axios.post).mockResolvedValueOnce({
        data: { access_token: "refreshed-platform-token", refresh_token: "new-refresh" },
      });

      await provider.verifyAccessToken(tokens.access_token);

      // Should return the refreshed token
      expect(await provider.getPlatformToken(tokens.access_token)).toBe("refreshed-platform-token");
    });
  });
});
