import crypto from "node:crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("axios", () => ({
  default: { post: vi.fn() },
  isAxiosError: () => false,
}));

import axios from "axios";
import { InMemoryTokenStore } from "../../src/auth/in-memory-token-store.js";
import { validateApiKey } from "../../src/auth/validate-api-key.js";
import type { ElnoraConfig } from "../../src/types.js";

const testKey = `elnora_live_${"a".repeat(32)}`;

const config: ElnoraConfig = {
  apiUrl: "https://api.example.com",
  tokenValidationUrl: "https://api.example.com/auth/validate-token",
  port: 3001,
  publicUrl: "https://mcp.example.com",
  loginUrl: "https://example.com/login",
  tokenExchangeUrl: "https://api.example.com/oauth/token",
  platformClientId: "mcp",
  platformClientSecret: "s",
  mcpServiceKey: "svc",
  redisUrl: "redis://localhost:6379",
  allowHostedClients: false,
};

describe("validateApiKey caching", () => {
  let store: InMemoryTokenStore;
  beforeEach(() => {
    store = new InMemoryTokenStore();
    vi.mocked(axios.post).mockReset();
  });

  it("hits the platform on first call and serves subsequent calls from cache", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, userId: "42", organizationId: "org-9", scopes: "tasks:read files:read" },
    });

    const first = await validateApiKey(testKey, config, store);
    const second = await validateApiKey(testKey, config, store);

    expect(first).toEqual({ userId: "42", organizationId: "org-9", scopes: ["tasks:read", "files:read"] });
    expect(second).toEqual({ userId: "42", organizationId: "org-9", scopes: ["tasks:read", "files:read"] });
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
  });

  it("accepts snake_case user_id from the platform response", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, user_id: "7" },
    });
    const result = await validateApiKey(testKey, config, store);
    expect(result).toEqual({ userId: "7", scopes: [] });
  });

  it("caches explicit invalid responses for 30 seconds", async () => {
    const write = vi.spyOn(store, "setApiKeyValidation");
    vi.mocked(axios.post).mockResolvedValue({ data: { valid: false } });

    const first = await validateApiKey(testKey, config, store);
    const second = await validateApiKey(testKey, config, store);

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/), null, 30);
  });

  it("keys the cache by hashed key — the raw key is never stored", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, userId: "42" },
    });
    await validateApiKey(testKey, config, store);

    const internalMap = (store as unknown as { apiKeyValidations: Map<string, unknown> }).apiKeyValidations;
    for (const key of internalMap.keys()) {
      expect(key).not.toContain(testKey);
      expect(key).toMatch(/^[0-9a-f]{64}$/); // sha256 hex
    }
    expect(internalMap.size).toBe(1);
  });

  it("falls back to the direct platform call when cache read throws", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, userId: "42" },
    });
    const brokenStore = {
      getApiKeyValidation: vi.fn().mockRejectedValue(new Error("redis down")),
      setApiKeyValidation: vi.fn().mockRejectedValue(new Error("redis down")),
    };
    const result = await validateApiKey(testKey, config, brokenStore as never);
    expect(result).toEqual({ userId: "42", scopes: [] });
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
  });

  it.each([
    new Error("platform offline"),
    { response: { status: 503 } },
    { response: { status: 401 } },
  ])("does not cache Platform request failures (%j)", async (failure) => {
    vi.mocked(axios.post).mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ data: { valid: true, userId: "42" } });
    expect(await validateApiKey(testKey, config, store)).toBeNull();
    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: [] });
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(2);
  });


  it("accepts snake_case organization_id and a scope array from the platform response", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, user_id: "7", organization_id: "org-7", scopes: ["tasks:read", "account:read"] },
    });
    const result = await validateApiKey(testKey, config, store);
    expect(result).toEqual({ userId: "7", organizationId: "org-7", scopes: ["tasks:read", "account:read"] });
  });

  it("normalizes a legacy cache entry without scopes to an empty, fail-closed scope list", async () => {
    const keyHash = crypto.createHmac("sha256", config.mcpServiceKey).update(testKey).digest("hex");
    await store.setApiKeyValidation(keyHash, { userId: "legacy-user" } as never, 90);

    const result = await validateApiKey(testKey, config, store);

    expect(result).toEqual({ userId: "legacy-user", scopes: [] });
    expect(vi.mocked(axios.post)).not.toHaveBeenCalled();
  });

  it("fails closed to no scopes when the platform omits or malformed-marks them", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, userId: "42", scopes: 7 },
    });
    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: [] });
  });

});
