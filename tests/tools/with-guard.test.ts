import { describe, it, expect, vi } from "vitest";
import { refuseHiddenTool, withGuard } from "../../src/tools/with-guard.js";
import type { RequestContext } from "../../src/server.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

function makeContext(scopes: string[]): RequestContext {
  return {
    client: {} as ElnoraApiClient,
    clientId: "test-client",
    scopes,
  };
}

describe("withGuard", () => {
  it("allows execution when scopes are satisfied", async () => {
    const handler = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
    });
    const guarded = withGuard("elnora_tasks_list", () => makeContext(["tasks:read"]), handler);

    const result = await guarded({});
    expect(handler).toHaveBeenCalled();
    expect(result.content[0].text).toBe("ok");
    expect(result.isError).toBeUndefined();
  });

  it("blocks execution when scopes are missing", async () => {
    const handler = vi.fn();
    const guarded = withGuard("elnora_tasks_create", () => makeContext(["tasks:read"]), handler);

    const result = await guarded({});
    expect(handler).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Insufficient scope");
    expect(result.content[0].text).toContain("tasks:write");
  });

  it("tells an API key holder what to do about a missing scope", async () => {
    const guarded = withGuard("elnora_tasks_create", () => makeContext(["tasks:read"]), vi.fn());

    const result = await guarded({ message: "start" });
    expect(result.content[0].text).toBe(
      "Error: Insufficient scope. This connection does not have tasks:write, messages:write. " +
        "API key: create a key with that scope in the Elnora web app. " +
        "Hosted (web) connectors are read-only: use an API key or a local client. " +
        "Otherwise sign in again and allow it.",
    );
  });

  it("refuses a hidden tool that has no scope entry", () => {
    const result = refuseHiddenTool("elnora_unlisted", {}, makeContext([]));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("tool_not_registered:elnora_unlisted");
  });

  it("blocks unknown tools (deny-by-default)", async () => {
    const handler = vi.fn();
    const guarded = withGuard("nonexistent_tool", () => makeContext(["tasks:read"]), handler);

    const result = await guarded({});
    expect(handler).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    // Signing in again cannot help here.
    expect(result.content[0].text).toBe("Error: Insufficient scope. Missing: tool_not_registered:nonexistent_tool.");
  });

  it.each(["elnora_files_content", "elnora_files_versionContent", "elnora_tasks_attachmentContent", "elnora_files_download"])(
    "does not cut base64 of a content tool: %s",
    async (toolName) => {
      const text = JSON.stringify({ encoding: "base64", content: "A".repeat(150_000) });
      const handler = vi.fn().mockResolvedValue({ content: [{ type: "text", text }] });
      const guarded = withGuard(toolName, () => makeContext(["files:read", "tasks:read"]), handler);

      expect((await guarded({})).content[0].text).toBe(text);
    },
  );

  it("cuts a long answer of any other tool", async () => {
    const text = JSON.stringify({ id: "t", log: "A".repeat(150_000) });
    const handler = vi.fn().mockResolvedValue({ content: [{ type: "text", text }] });
    const guarded = withGuard("elnora_tasks_get", () => makeContext(["tasks:read"]), handler);

    const result = (await guarded({})).content[0].text;
    expect(result.length).toBeLessThanOrEqual(100_000);
    expect(JSON.parse(result)).toMatchObject({ id: "t", truncated: true });
  });

  it("allows tools with no scope requirements", async () => {
    const handler = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "healthy" }],
    });
    const guarded = withGuard("elnora_health_check", () => makeContext([]), handler);

    const result = await guarded({});
    expect(handler).toHaveBeenCalled();
    expect(result.content[0].text).toBe("healthy");
  });

  it("attributes the scope-free invitation lookup to its authenticated client", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handler = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      const guarded = withGuard("elnora_orgs_invitationInfo", () => makeContext([]), handler);
      await guarded({ token: "example" });
      expect(handler).toHaveBeenCalled();
      expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
        clientId: "test-client", params: { token: "[REDACTED]" }, success: true,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("redacts free-text audit reason on elnora_orgs_export from stderr logs", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handler = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "{\"status\":\"queued\"}" }] });
      const guarded = withGuard("elnora_orgs_export", () => makeContext(["orgs:export"]), handler);
      await guarded({
        action: "request",
        orgId: "d1ff6d88-f3e6-465e-b1d6-89cd840b1dc5",
        reason: "confidential patient review",
      });
      expect(handler).toHaveBeenCalled();
      const rawLine = spy.mock.calls[0][0] as string;
      expect(rawLine).not.toContain("confidential patient review");
      expect(JSON.parse(rawLine)).toMatchObject({
        tool: "elnora_orgs_export",
        params: { action: "request", reason: "[REDACTED]" },
        success: true,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("catches thrown errors from handler and returns isError", async () => {
    const handler = vi.fn().mockRejectedValue(new Error("unexpected crash"));
    const guarded = withGuard("elnora_tasks_list", () => makeContext(["tasks:read"]), handler);

    const result = await guarded({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Unexpected error");
    expect(result.content[0].text).toContain("unexpected crash");
  });

  it("sets isError on handler failure results", async () => {
    const handler = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "Error: something broke" }],
      isError: true,
    });
    const guarded = withGuard("elnora_tasks_list", () => makeContext(["tasks:read"]), handler);

    const result = await guarded({});
    expect(result.isError).toBe(true);
  });
});
