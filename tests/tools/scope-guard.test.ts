import { describe, it, expect } from "vitest";
import { checkToolScopes, isToolVisibleForScopes, TOOL_SCOPES } from "../../src/tools/scope-guard.js";

describe("checkToolScopes", () => {
  it("returns empty array when all scopes are granted", () => {
    const missing = checkToolScopes("elnora_tasks_list", ["tasks:read"]);
    expect(missing).toEqual([]);
  });

  it("returns missing scopes when not all are granted", () => {
    const missing = checkToolScopes("elnora_tasks_create", ["tasks:read"]);
    expect(missing).toEqual(["tasks:write"]);
  });

  it("returns empty array for tools requiring no scopes (e.g. health check)", () => {
    const missing = checkToolScopes("elnora_health_check", []);
    expect(missing).toEqual([]);
  });

  it("denies unknown tools (deny-by-default)", () => {
    const missing = checkToolScopes("nonexistent_tool", ["tasks:read"]);
    expect(missing).toContain("tool_not_registered:nonexistent_tool");
    expect(missing.length).toBeGreaterThan(0);
  });

  it("handles multi-scope requirements (elnora_protocols_generate)", () => {
    // Requires both tasks:write and messages:write
    const missing = checkToolScopes("elnora_protocols_generate", ["tasks:write"]);
    expect(missing).toEqual(["messages:write"]);

    const noneMissing = checkToolScopes("elnora_protocols_generate", ["tasks:write", "messages:write"]);
    expect(noneMissing).toEqual([]);
  });

  it("requires both tasks:read and messages:read for elnora_tasks_agents", () => {
    expect(checkToolScopes("elnora_tasks_agents", ["tasks:read"])).toEqual(["messages:read"]);
    expect(checkToolScopes("elnora_tasks_agents", ["messages:read"])).toEqual(["tasks:read"]);
    expect(checkToolScopes("elnora_tasks_agents", ["tasks:read", "messages:read"])).toEqual([]);
  });

  it("requires tasks:read and messages:read when elnora_tasks_stopAgents omits agentId", () => {
    expect(checkToolScopes("elnora_tasks_stopAgents", ["tasks:write"], { agentId: "sub-1" })).toEqual([]);
    expect(checkToolScopes("elnora_tasks_stopAgents", ["tasks:write"], {})).toEqual(["tasks:read", "messages:read"]);
    expect(checkToolScopes("elnora_tasks_stopAgents", ["tasks:write", "tasks:read", "messages:read"], {})).toEqual([]);
  });

  it("requires files:read too for elnora_files_run, whose output shows the file", () => {
    expect(checkToolScopes("elnora_files_run", ["files:write", "messages:write"])).toEqual(["files:read"]);
    expect(isToolVisibleForScopes("elnora_files_run", ["files:write", "messages:write"])).toBe(false);
    expect(checkToolScopes("elnora_files_run", ["files:read", "files:write", "messages:write"])).toEqual([]);
  });

  it("requires both tasks:write and files:write for elnora_tasks_deleteAttachment", () => {
    expect(checkToolScopes("elnora_tasks_deleteAttachment", ["tasks:write"])).toEqual(["files:write"]);
    expect(checkToolScopes("elnora_tasks_deleteAttachment", ["files:write"])).toEqual(["tasks:write"]);
    expect(checkToolScopes("elnora_tasks_deleteAttachment", ["tasks:write", "files:write"])).toEqual([]);
    expect(checkToolScopes("elnora_tasks_get", ["tasks:read"], { includeMessages: true })).toEqual(["messages:read"]);
    expect(checkToolScopes("elnora_tasks_get", ["tasks:read", "messages:read"], { includeMessages: true })).toEqual([]);
  });

  it("has no entry for elnora_tasks_withdrawQueued", () => {
    expect(TOOL_SCOPES).not.toHaveProperty("elnora_tasks_withdrawQueued");
  });

  it.each(["elnora_tasks_attachments", "elnora_tasks_workRecord"])("%s needs tasks:read and files:read", (tool) => {
    expect(checkToolScopes(tool, ["tasks:read"])).toEqual(["files:read"]);
    expect(checkToolScopes(tool, ["files:read"])).toEqual(["tasks:read"]);
    expect(checkToolScopes(tool, ["tasks:read", "files:read"])).toEqual([]);
  });

  it("has entries for at least 80 tools", () => {
    const toolCount = Object.keys(TOOL_SCOPES).length;
    expect(toolCount).toBeGreaterThanOrEqual(80);
  });
});
