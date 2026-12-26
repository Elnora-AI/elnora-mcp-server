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

    expect(first).toEqual({ userId: "42", scopes: ["tasks:read", "files:read"] });
    expect(second).toEqual({ userId: "42", scopes: ["tasks:read", "files:read"] });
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
  ])("reports Platform request failures as unavailable, not as an invalid key, and does not cache them (%j)", async (failure) => {
    vi.mocked(axios.post).mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ data: { valid: true, userId: "42" } });
    await expect(validateApiKey(testKey, config, store)).rejects.toMatchObject({ reason: "platform_unavailable" });
    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: [] });
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["1", 1],
    ["7", 7],
    ["120", 120],
    ["0", 5],
    ["121", 5],
    ["2.5", 5],
    ["", 5],
    ["Wed, 21 Oct 2026 07:28:00 GMT", 5],
    [undefined, 5],
  ])("passes on a short Retry-After of the platform and else says 5 seconds (%s)", async (header, expected) => {
    vi.mocked(axios.post).mockRejectedValueOnce({ response: { status: 429, headers: { "retry-after": header } } });
    await expect(validateApiKey(testKey, config, store)).rejects.toMatchObject({
      reason: "platform_unavailable",
      retryAfterSeconds: expected,
    });
  });

  it("accepts a scope array from the platform response", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, user_id: "7", organization_id: "org-7", scopes: ["tasks:read", "account:read"] },
    });
    const result = await validateApiKey(testKey, config, store);
    expect(result).toEqual({ userId: "7", scopes: ["tasks:read", "account:read"] });
  });

  it("checks the key again when a legacy cache entry has no scopes", async () => {
    const keyHash = crypto.createHmac("sha256", config.mcpServiceKey).update(testKey).digest("hex");
    await store.setApiKeyValidation(keyHash, { userId: "42" } as never, 90);
    vi.mocked(axios.post).mockResolvedValueOnce({ data: { valid: true, userId: "42", scopes: "tasks:read" } });

    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: ["tasks:read"] });
    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: ["tasks:read"] });
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
  });

  it("fails closed to no scopes when the platform omits or malformed-marks them", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { valid: true, userId: "42", scopes: 7 },
    });
    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: [] });
  });

});

describe("validateApiKey calls at the same time", () => {
  const otherKey = `elnora_live_${"b".repeat(32)}`;
  const outcomeOf = (call: Promise<unknown>) => call.catch((err: { reason?: string }) => err.reason);
  /** Counts like the store of the HTTP server. */
  function counterFor(address: string, hits = 0) {
    const store = {
      increment: vi.fn(async () => ({ totalHits: ++hits, resetTime: undefined })),
      decrement: vi.fn(async () => void hits--),
    };
    return { store, key: address };
  }

  let store: InMemoryTokenStore;
  beforeEach(() => {
    store = new InMemoryTokenStore();
    vi.mocked(axios.post).mockReset();
  });

  it("40 calls with one valid key get one answer from one platform call", async () => {
    vi.mocked(axios.post).mockResolvedValue({ data: { valid: true, userId: "42", scopes: "tasks:read" } });
    const counter = counterFor("203.0.113.7");

    const answers = await Promise.all(Array.from({ length: 40 }, () => outcomeOf(validateApiKey(testKey, config, store, counter))));

    expect(answers).toEqual(Array(40).fill({ userId: "42", scopes: ["tasks:read"] }));
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
    expect(counter.store.increment).toHaveBeenCalledTimes(1);
  });

  it("a failed check is shared, but not remembered", async () => {
    vi.mocked(axios.post).mockRejectedValueOnce(new Error("platform offline"))
      .mockResolvedValue({ data: { valid: true, userId: "42" } });

    const answers = await Promise.all(Array.from({ length: 3 }, () => outcomeOf(validateApiKey(testKey, config, store))));

    expect(answers).toEqual(Array(3).fill("platform_unavailable"));
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(1);
    expect(await validateApiKey(testKey, config, store)).toEqual({ userId: "42", scopes: [] });
  });

  it("two keys never share an answer", async () => {
    vi.mocked(axios.post).mockImplementation(async (_url, body) => ({
      data: (body as { token: string }).token === testKey ? { valid: true, userId: "42" } : { valid: false },
    }));

    const answers = await Promise.all([testKey, otherKey, testKey, otherKey].map((key) => validateApiKey(key, config, store)));

    expect(answers).toEqual([{ userId: "42", scopes: [] }, null, { userId: "42", scopes: [] }, null]);
    expect(vi.mocked(axios.post)).toHaveBeenCalledTimes(2);
  });

  it("an address without checks left does not refuse the same key from another address", async () => {
    vi.mocked(axios.post).mockResolvedValue({ data: { valid: true, userId: "42" } });

    const answers = await Promise.all(
      [counterFor("203.0.113.7", 20), counterFor("203.0.113.8")].map((counter) => outcomeOf(validateApiKey(testKey, config, store, counter))),
    );

    expect(answers).toEqual(["too_many_checks", { userId: "42", scopes: [] }]);
  });
});
