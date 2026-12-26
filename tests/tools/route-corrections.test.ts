import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    getWithHeaders: vi.fn().mockResolvedValue({ data: [], headers: {} }),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  } as unknown as ElnoraApiClient;
  const ctx: RequestContext = { client, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => unknown }> })._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  return { client, invoke, tools };
}

const ORG_ID = "d1ff6d88-f3e6-465e-b1d6-89cd840b1dc5";
const VERSION_ID = "db025baa-3d6d-4c32-8e0b-b15bc1b827b7";
const FILE_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const TASK_ID = "c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f";
const TOKEN = "a-_".repeat(14) + "A";

describe("identifier schemas for Platform paths", () => {
  it.each([
    ["elnora_orgs_cancelInvite", "invitationId", VERSION_ID],
    ["elnora_orgs_resendInvite", "invitationId", VERSION_ID],
    ["elnora_orgs_invitationInfo", "token", TOKEN],
    ["elnora_orgs_acceptInvite", "token", TOKEN],
    ["elnora_files_confirmUpload", "versionId", VERSION_ID],
    ["elnora_files_workingCopy", "taskId", TASK_ID],
  ])("%s requires a valid %s", (name, field, value) => {
    const server = createElnoraServer(() => { throw new Error("Context not needed for schema checks"); });
    const tools = (server as unknown as {
      _registeredTools: Record<string, { inputSchema: { shape: Record<string, { safeParse: (value: string) => { success: boolean } }> } }>;
    })._registeredTools;
    const schema = tools[name].inputSchema.shape[field];
    expect(schema.safeParse(value).success).toBe(true);
    expect(schema.safeParse("").success).toBe(false);
    expect(schema.safeParse("not an identifier").success).toBe(false);
  });
});

describe("route corrections & security removals", () => {
  it("elnora_orgs_setDefault → PUT /organizations/{id}/set-default", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_orgs_setDefault", { orgId: ORG_ID });
    expect(client.put).toHaveBeenCalledWith(`/organizations/${ORG_ID}/set-default`);
  });

  it("elnora_files_confirmUpload passes ?versionId= query param (ELN-2809)", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_confirmUpload", { fileId: FILE_ID, versionId: VERSION_ID });
    expect(client.post).toHaveBeenCalledWith(`/files/${FILE_ID}/upload/confirm`, undefined, { params: { versionId: VERSION_ID } });
  });

  it("elnora_files_workingCopy passes ?taskId= query param (ELN-2227)", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_files_workingCopy", { fileId: FILE_ID, taskId: TASK_ID });
    expect(client.post).toHaveBeenCalledWith(`/files/${FILE_ID}/working-copy`, undefined, { params: { taskId: TASK_ID } });
  });

  it("excludes SystemAdmin and InteractiveUserOnly tools from registration (ELN-6467, ELN-6577)", () => {
    const { tools } = makeServerWithSpyClient();
    const removed = [
      "elnora_account_delete",
      "elnora_account_users",
      "elnora_account_addLegalDoc",
      "elnora_account_updateLegalDoc",
      "elnora_account_deleteLegalDoc",
      "elnora_api-keys_create",
      "elnora_api-keys_revoke",
      "elnora_api-keys_setPolicy",
      "elnora_orgs_create",
      "elnora_orgs_delete",
      "elnora_orgs_listAll",
      "elnora_orgs_setStripe",
      "elnora_flags_list",
      "elnora_flags_set",
    ];
    for (const name of removed) {
      expect(tools[name], `${name} must not be registered`).toBeUndefined();
    }
  });
});
