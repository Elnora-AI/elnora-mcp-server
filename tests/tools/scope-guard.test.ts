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

  it.each([
    ["elnora_files_update", undefined, "files"],
    ["elnora_files_edit", undefined, "files"],
    ["elnora_review_approve", undefined, "files"],
    ["elnora_review_reject", undefined, "files"],
    ["elnora_bulk", "reviewApprove", "files"],
    ["elnora_bulk", "reviewReject", "files"],
    ["elnora_tasks_update", undefined, "tasks"],
    ["elnora_files_move", undefined, "files"],
    ["elnora_files_restore", undefined, "files"],
    ["elnora_files_restoreVersion", undefined, "files"],
    ["elnora_files_promote", undefined, "files"],
    ["elnora_files_fork", undefined, "files"],
    ["elnora_files_copy", undefined, "files"],
    ["elnora_files_workingCopy", undefined, "files"],
    ["elnora_files_commit", undefined, "files"],
    ["elnora_folders_rename", undefined, "files"],
    ["elnora_folders_move", undefined, "files"],
    ["elnora_folders_copy", undefined, "files"],
    ["elnora_folders_restore", undefined, "files"],
    ["elnora_library_renameFolder", undefined, "files"],
    ["elnora_bulk", "filesMove", "files"],
    ["elnora_bulk", "filesRestore", "files"],
    ["elnora_bulk", "filesCopy", "files"],
    ["elnora_routines", "update", "routines"],
    ["elnora_routines", "runNow", "routines"],
    ["elnora_routines", "takeOver", "routines"],
    ["elnora_routines", "orgSetEnabled", "routines"],
    ["elnora_connections", "update", "connections"],
    ["elnora_connections", "setEnabled", "connections"],
    ["elnora_connections", "setDefault", "connections"],
    ["elnora_connections", "probe", "connections"],
    ["elnora_orgs_update", undefined, "orgs"],
    ["elnora_orgs_setDefault", undefined, "orgs"],
    ["elnora_orgs_setAutotidy", undefined, "orgs"],
    ["elnora_design", "update", "design"],
    ["elnora_design", "uploadLogo", "design"],
    ["elnora_account_update", undefined, "account"],
    ["elnora_skills", "update", "skills"],
    ["elnora_sources", "update", "sources"],
    ["elnora_credits_usage", "updateView", "usage"],
  ])("%s %s needs %s:read too, because the answer shows the item", (tool, action, resource) => {
    const params = action ? { action } : {};
    expect(checkToolScopes(tool, [`${resource}:write`], params)).toEqual([`${resource}:read`]);
    expect(checkToolScopes(tool, [`${resource}:read`], params)).toEqual([`${resource}:write`]);
    expect(checkToolScopes(tool, [`${resource}:read`, `${resource}:write`], params)).toEqual([]);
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
