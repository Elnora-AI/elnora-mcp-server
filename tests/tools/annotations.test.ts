import { describe, it, expect } from "vitest";
import { createElnoraServer, type RequestContext } from "../../src/server.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

interface Registered {
  annotations?: { destructiveHint?: boolean };
  inputSchema?: { shape?: { action?: { options?: string[] } } };
}

/** Words for an act that takes something away. "unarchive" and "archived" do not. */
const TAKES_AWAY = /delete|unshare|remove|reset|cancel|(?<!un)archive(?!d)/i;

/** These take something away too, but their names do not say so. */
const BY_NAME = ["elnora_tasks_stopAgents", "elnora_folders_breakInheritance", "elnora_folders_narrowCascade"];

describe("Tool annotations", () => {
  const getContext = (): RequestContext => ({ client: {} as ElnoraApiClient, clientId: "test", scopes: [] });
  const server = createElnoraServer(getContext, { filterByScope: false });
  const tools = Object.entries((server as unknown as { _registeredTools: Record<string, Registered> })._registeredTools);

  it("every tool that can take something away has the destructive hint", () => {
    const takesAway = tools.filter(([name, tool]) =>
      BY_NAME.includes(name) || [name, ...(tool.inputSchema?.shape?.action?.options ?? [])].some((n) => TAKES_AWAY.test(n)),
    );
    const names = takesAway.map(([name]) => name);
    // One tool by its own name, one by an action, and the three by name.
    expect(names).toEqual(expect.arrayContaining(["elnora_files_archive", "elnora_design", ...BY_NAME]));
    expect(names).not.toContain("elnora_tasks_unarchive");
    expect(names).not.toContain("elnora_files_archived");

    expect(takesAway.filter(([, tool]) => tool.annotations?.destructiveHint !== true).map(([name]) => name)).toEqual([]);
  });
});
