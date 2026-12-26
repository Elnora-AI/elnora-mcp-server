import { describe, it, expect, vi } from "vitest";
import { logToolInvocation, logAuthEvent } from "../../src/middleware/tool-logging.js";

describe("logToolInvocation", () => {
  it("logs structured JSON to stderr", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("elnora_list_tasks", { page: 1 }, "test-client", { success: true, durationMs: 42 });

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.type).toBe("tool_invocation");
    expect(logged.tool).toBe("elnora_list_tasks");
    expect(logged.clientId).toBe("test-client");
    expect(logged.success).toBe(true);
    expect(logged.durationMs).toBe(42);
    expect(logged.timestamp).toBeDefined();

    spy.mockRestore();
  });

  it("redacts content fields to length only", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("elnora_send_message", {
      task_id: "abc-123",
      message: "hello world",
      content: "some file content",
    }, "test-client", { success: true, durationMs: 10 });

    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.params.message).toBe("[11 chars]");
    expect(logged.params.content).toBe("[17 chars]");
    expect(logged.params.task_id).toBe("abc-123"); // not redacted

    spy.mockRestore();
  });

  it("redacts PII fields", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("elnora_invite_org_member", {
      org_id: "org-123",
      email: "user@example.com",
      first_name: "Alice",
      last_name: "Smith",
    }, "test-client", { success: true, durationMs: 5 });

    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.params.email).toBe("[REDACTED]");
    expect(logged.params.first_name).toBe("[REDACTED]");
    expect(logged.params.last_name).toBe("[REDACTED]");
    expect(logged.params.org_id).toBe("org-123");

    spy.mockRestore();
  });

  it("redacts normalized keys without changing the audit field names", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("test_tool", {
      firstName: "Alice", lastName: "Smith", clientSecret: "example", API_KEY: "example",
      initialMessage: "", contextFileIds: [],
    }, "test-client", { success: false, durationMs: 0 });

    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.params).toEqual({
      firstName: "[REDACTED]", lastName: "[REDACTED]", clientSecret: "[REDACTED]", API_KEY: "[REDACTED]",
      initialMessage: "[0 chars]", contextFileIds: "[0 items]",
    });
    spy.mockRestore();
  });

  it("redacts array fields to count", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("elnora_send_message", {
      task_id: "abc",
      file_ids: ["id1", "id2", "id3"],
      context_file_ids: ["id4"],
    }, "test-client", { success: true, durationMs: 1 });

    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.params.file_ids).toBe("[3 items]");
    expect(logged.params.context_file_ids).toBe("[1 items]");

    spy.mockRestore();
  });

  it("redacts connector headers, url, search alias q, logo base64 data, and routine instructions", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("elnora_connections", {
      action: "create",
      url: "https://mcp.vendor.example/sse?api_key=leak-me-123",
      q: "alice@pharma.example",
      headers: { Authorization: "Bearer super-secret-third-party-token" },
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      instructions: "Run private pharma protocol",
      items: [{ a: 1 }, { a: 2 }],
    }, "test-client", { success: true, durationMs: 2 });

    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.params.url).toBe("[REDACTED]");
    expect(logged.params.q).toBe("[20 chars]");
    expect(logged.params.headers).toBe("[REDACTED]");
    expect(logged.params.data).toBe("[32 chars]");
    expect(logged.params.instructions).toBe("[27 chars]");
    expect(logged.params.items).toBe("[2 items]");
    expect(spy.mock.calls[0][0]).not.toContain("leak-me-123");
    expect(spy.mock.calls[0][0]).not.toContain("alice@pharma.example");
    expect(spy.mock.calls[0][0]).not.toContain("super-secret-third-party-token");
    expect(spy.mock.calls[0][0]).not.toContain("iVBORw0KGgo");

    spy.mockRestore();
  });

  it("does not log titles, names or file names", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const texts = {
      title: "Target-X inhibitor",
      name: "Target-X",
      fileName: "target-x.csv",
      slug: "target-x",
      cursor: "dGFyZ2V0LXg=",
      display_name: "Alice",
    };

    logToolInvocation("test_tool", texts, "test-client", { success: true, durationMs: 1 });

    const line = spy.mock.calls[0][0] as string;
    expect(JSON.parse(line).params).toEqual(
      Object.fromEntries(Object.entries(texts).map(([key, value]) => [key, `[${value.length} chars]`])),
    );
    expect(line).not.toMatch(/target-x|alice/i);
    spy.mockRestore();
  });

  it("keeps ids, fixed choices, numbers and booleans in clear", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const params = {
      task_id: "abc-123",
      org_id: "org-123",
      id: "routine-1",
      folder: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      action: "filesArchive",
      scope: "tasks",
      role: "Admin",
      status: "active",
      encoding: "base64",
      language: "python",
      visibility: "organization",
      type: "Bug",
      range: "this_month",
      granularity: "day",
      metric: "credits",
      triggerKind: "schedule",
      narrowTo: "private",
      limit: 25,
      compact: true,
    };

    logToolInvocation("test_tool", params, "test-client", { success: true, durationMs: 1 });

    expect(JSON.parse(spy.mock.calls[0][0] as string).params).toEqual(params);
    spy.mockRestore();
  });

  it("does not log free text in an id or a fixed choice", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const long = "a".repeat(65);

    logToolInvocation("test_tool", { taskId: "the Target-X task", status: "line\nbreak", fileId: long }, "test-client", {
      success: false,
      durationMs: 1,
    });

    expect(JSON.parse(spy.mock.calls[0][0] as string).params).toEqual({
      taskId: "[17 chars]",
      status: "[10 chars]",
      fileId: "[65 chars]",
    });
    spy.mockRestore();
  });

  it("redacts free-text export audit reason so it never appears in stderr logs", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logToolInvocation("elnora_orgs_export", {
      action: "request",
      orgId: "d1ff6d88-f3e6-465e-b1d6-89cd840b1dc5",
      reason: "confidential patient review",
    }, "test-client", { success: true, durationMs: 8 });

    expect(spy).toHaveBeenCalledTimes(1);
    const rawLine = spy.mock.calls[0][0] as string;
    const logged = JSON.parse(rawLine);
    expect(logged.params.reason).toBe("[REDACTED]");
    expect(logged.params.action).toBe("request");
    expect(rawLine).not.toContain("confidential patient review");

    spy.mockRestore();
  });
});

describe("logAuthEvent", () => {
  it("logs structured JSON auth event to stderr", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logAuthEvent("tokens_issued", "client-abc", { expiresAt: "2026-01-01T00:00:00Z" });

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.type).toBe("auth_event");
    expect(logged.event).toBe("tokens_issued");
    expect(logged.clientId).toBe("client-abc");
    expect(logged.details).toEqual({ expiresAt: "2026-01-01T00:00:00Z" });
    expect(logged.timestamp).toBeDefined();

    spy.mockRestore();
  });

  it("works without optional details", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    logAuthEvent("authorize_redirect", "client-xyz");

    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged.type).toBe("auth_event");
    expect(logged.event).toBe("authorize_redirect");
    expect(logged.clientId).toBe("client-xyz");

    spy.mockRestore();
  });
});
