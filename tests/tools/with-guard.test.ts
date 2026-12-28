import { describe, it, expect, vi } from "vitest";
import { refuseHiddenTool, withGuard } from "../../src/tools/with-guard.js";
import type { RequestContext } from "../../src/server.js";
import { handleApiError } from "../../src/services/error-handler.js";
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

  it("does not send the user to a normal sign-in for a scope that it leaves out", () => {
    const text = refuseHiddenTool("elnora_audit_list", {}, makeContext(["tasks:read"])).content[0].text;

    expect(text).toContain("does not have audit:read.");
    expect(text).toContain("A normal sign-in leaves audit:read out");
    expect(text).not.toContain("sign in again and allow it");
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

  it.each([
    ["a platform refusal", Object.assign(new Error("Request failed"), { isAxiosError: true, response: { status: 404, headers: {}, data: { message: "No such file" } } })],
    ["a lost connection", Object.assign(new Error("reset"), { isAxiosError: true, code: "ECONNRESET" })],
    ["any other error", new Error("boom")],
  ])("%s answers and logs the same, whether the handler throws it or answers with it", async (_what, error) => {
    const run = async (handler: () => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const answer = await withGuard("elnora_files_get", () => makeContext(["files:read"]), handler)({ fileId: "f-1" });
      const lines = log.mock.calls.map(([line]) => ({ ...JSON.parse(String(line)), timestamp: "", durationMs: 0 }));
      log.mockRestore();
      return { answer, lines };
    };

    const thrown = await run(async () => { throw error; });
    expect(thrown).toEqual(await run(async () => ({ content: [{ type: "text", text: handleApiError(error) }], isError: true })));
    expect(thrown.lines).toMatchObject([{ type: "tool_invocation", success: false }]);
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
