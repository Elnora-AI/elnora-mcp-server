import { describe, it, expect, vi, beforeEach } from "vitest";
import { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

// Mock axios.create to capture config and return a mock instance
const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPut = vi.fn();
const mockPatch = vi.fn();
const mockDelete = vi.fn();

vi.mock("axios", () => ({
  default: {
    create: vi.fn(() => ({
      get: mockGet,
      post: mockPost,
      put: mockPut,
      patch: mockPatch,
      delete: mockDelete,
    })),
    isAxiosError: (error: unknown) => (error as { isAxiosError?: boolean } | null)?.isAxiosError === true,
  },
}));

import axios from "axios";

describe("ElnoraApiClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("constructor", () => {
    it("sets Authorization header for bearer token auth", () => {
      new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "my-bearer-token");

      expect(axios.create).toHaveBeenCalledWith(
        expect.objectContaining({
          baseURL: "https://api.test.com",
          headers: expect.objectContaining({
            Authorization: "Bearer my-bearer-token",
          }),
        }),
      );
    });

    it("sets X-API-Key header for API key auth", () => {
      new ElnoraApiClient({ apiUrl: "https://api.test.com" }, { apiKey: "elnora_live_abc123xyz" });

      expect(axios.create).toHaveBeenCalledWith(
        expect.objectContaining({
          headers: expect.objectContaining({
            "X-API-Key": "elnora_live_abc123xyz",
          }),
        }),
      );
    });

    it("does not set Authorization header for API key auth", () => {
      new ElnoraApiClient({ apiUrl: "https://api.test.com" }, { apiKey: "elnora_live_abc123xyz" });

      const headers = vi.mocked(axios.create).mock.calls[0][0]?.headers as Record<string, string>;
      expect(headers).not.toHaveProperty("Authorization");
    });
  });

  it.each(["get", "post", "put", "patch", "del"] as const)("rejects invalid paths before %s dispatch", async (method) => {
    const client = new ElnoraApiClient({ apiUrl: "https://platform.elnora.ai/api/v1" }, "test");
    for (const path of ["", "/items/..", "/items/%2e", "/items/%2F", "/items/%5C", "/items?limit=1", "/items#top", "/items/a b"]) {
      await expect(client[method](path)).rejects.toThrow("Invalid Platform API path.");
    }
    for (const mock of [mockGet, mockPost, mockPut, mockDelete]) expect(mock).not.toHaveBeenCalled();
  });

  describe("redirects", () => {
    function beforeRedirect(): (options: Record<string, unknown>) => void {
      new ElnoraApiClient({ apiUrl: "https://platform.elnora.ai/api/v1" }, { apiKey: "elnora_live_abc123xyz" });
      return vi.mocked(axios.create).mock.calls[0][0]?.beforeRedirect as (options: Record<string, unknown>) => void;
    }

    it("follows a redirect within the same origin", () => {
      expect(() => beforeRedirect()({ href: "https://platform.elnora.ai/api/v1/other" })).not.toThrow();
    });

    it.each([
      ["a downgrade to http", "http://platform.elnora.ai/api/v1/other"],
      ["another port", "https://platform.elnora.ai:8443/api/v1/other"],
      ["a local address", "http://localhost:5265/api/v1/other"],
      ["another host", "https://example.com/api/v1/other"],
    ])("blocks %s", (_label, href) => {
      expect(() => beforeRedirect()({ href })).toThrow(/Blocked redirect/);
    });
  });

  describe("get", () => {
    it("calls axios get with path and cleaned params", async () => {
      mockGet.mockResolvedValueOnce({ data: { tasks: [] } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      const result = await client.get("/tasks", { page: 1, status: undefined, pageSize: 25 });

      expect(mockGet).toHaveBeenCalledWith("/tasks", {
        params: { page: 1, pageSize: 25 },
        headers: {},
      });
      expect(result).toEqual({ tasks: [] });
    });

    it("strips undefined params", async () => {
      mockGet.mockResolvedValueOnce({ data: {} });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      await client.get("/tasks", { page: 1, status: undefined });

      const passedParams = mockGet.mock.calls[0][1]?.params;
      expect(passedParams).not.toHaveProperty("status");
    });
  });

  describe("post", () => {
    it("calls axios post with body and returns data", async () => {
      mockPost.mockResolvedValueOnce({ data: { id: "new-task-id" } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      const result = await client.post("/tasks", { title: "Test" });

      expect(mockPost).toHaveBeenCalledWith("/tasks", { title: "Test" }, { headers: {} });
      expect(result).toEqual({ id: "new-task-id" });
    });

    it("passes custom timeout", async () => {
      mockPost.mockResolvedValueOnce({ data: {} });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      await client.post("/tasks", { title: "Test" }, { timeout: 120000 });

      expect(mockPost).toHaveBeenCalledWith("/tasks", { title: "Test" }, { timeout: 120000, headers: {} });
    });
  });

  describe("put", () => {
    it("calls axios put with body and returns data", async () => {
      mockPut.mockResolvedValueOnce({ data: { updated: true } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      const result = await client.put("/tasks/123", { title: "Updated" });

      expect(mockPut).toHaveBeenCalledWith("/tasks/123", { title: "Updated" }, { headers: {} });
      expect(result).toEqual({ updated: true });
    });
  });

  describe("del", () => {
    it("calls axios delete and returns data", async () => {
      mockDelete.mockResolvedValueOnce({ data: null });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      const result = await client.del("/tasks/123");

      expect(mockDelete).toHaveBeenCalledWith("/tasks/123", { headers: {} });
      expect(result).toBeNull();
    });
  });

  it.each([
    ["get", mockGet],
    ["post", mockPost],
    ["put", mockPut],
    ["patch", mockPatch],
    ["del", mockDelete],
  ] as const)("returns null for a 204 (%s)", async (method, mock) => {
    mock.mockResolvedValueOnce({ status: 204, data: "" });
    const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

    expect(await client[method]("/tasks/123")).toBeNull();
  });

  describe("rate limit", () => {
    const rateLimited = () =>
      Object.assign(new Error("Request failed with status code 429"), {
        isAxiosError: true,
        response: { status: 429, headers: { "retry-after": "0" }, data: {} },
      });

    it("retries a 429 by default", async () => {
      mockGet.mockRejectedValueOnce(rateLimited()).mockResolvedValueOnce({ data: { ok: true } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      expect(await client.get("/tasks")).toEqual({ ok: true });
      expect(mockGet).toHaveBeenCalledTimes(2);
    });

    it("does not retry a 429 after stopOnRateLimit", async () => {
      const error = rateLimited();
      mockGet.mockRejectedValueOnce(error);
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");
      client.stopOnRateLimit();

      await expect(client.get("/tasks")).rejects.toBe(error);
      expect(mockGet).toHaveBeenCalledTimes(1);
    });
  });

  describe("sendMessage", () => {
    it("posts to /tasks/{id}/messages with long timeout", async () => {
      mockPost.mockResolvedValueOnce({ data: { response: "AI reply" } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      const result = await client.sendMessage("task-id", "Hello", ["file-1"]);

      expect(mockPost).toHaveBeenCalledWith(
        "/tasks/task-id/messages",
        { content: "Hello", referencedFileIds: ["file-1"] },
        { timeout: 120000, headers: {} },
      );
      expect(result).toEqual({ response: "AI reply" });
    });

    it("posts the time zone with the message", async () => {
      mockPost.mockResolvedValueOnce({ data: {} });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      await client.sendMessage("task-id", "Hello", undefined, "Europe/Tallinn");

      expect(mockPost.mock.calls[0][1]).toEqual({ content: "Hello", clientTimeZone: "Europe/Tallinn" });
    });
  });

  describe("uploadFile", () => {
    it("posts file with default MIME type", async () => {
      mockPost.mockResolvedValueOnce({ data: { id: "new-file-id" } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      const result = await client.uploadFile("test.md", "# Content");

      expect(mockPost).toHaveBeenCalledWith(
        "/files/content",
        { name: "test.md", content: "# Content", fileType: "text/markdown" },
        { headers: {} },
      );
      expect(result).toEqual({ id: "new-file-id" });
    });

    it("uses custom MIME type when provided", async () => {
      mockPost.mockResolvedValueOnce({ data: { id: "new-file-id" } });
      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com" }, "token");

      await client.uploadFile("data.json", "{}", "application/json");

      expect(mockPost).toHaveBeenCalledWith(
        "/files/content",
        { name: "data.json", content: "{}", fileType: "application/json" },
        { headers: {} },
      );
    });
  });

  describe("healthCheck", () => {
    it("calls root-level /health using the instance client", async () => {
      mockGet.mockResolvedValueOnce({ data: { status: "ok" } });

      const client = new ElnoraApiClient({ apiUrl: "https://api.test.com/api/v1" }, "token");
      const result = await client.healthCheck();

      expect(mockGet).toHaveBeenCalledWith("https://api.test.com/health", { timeout: 30000 });
      expect(result).toEqual({ status: "ok" });
    });
  });
});
