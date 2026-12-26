import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ElnoraApiClient } from "../../src/services/elnora-api-client.js";
import { ElnoraConfig } from "../../src/types.js";
import { TOOL_SCOPES } from "../../src/tools/scope-guard.js";
import { ALL_SCOPES } from "../../src/constants.js";

const mockConfig: ElnoraConfig = {
  apiUrl: "https://platform.elnora.ai/api/v1",
  tokenValidationUrl: "https://platform.elnora.ai/api/v1/auth/validate-token",
  port: 3000,
  publicUrl: "https://mcp.elnora.ai",
  loginUrl: "https://platform.elnora.ai/login",
  tokenExchangeUrl: "https://platform.elnora.ai/api/v1/auth/token",
  platformClientId: "test",
  platformClientSecret: "test",
  mcpServiceKey: "test-service-key",
};

function createTestContext(): RequestContext {
  const client = new ElnoraApiClient(mockConfig, "test-token");
  return { client, clientId: "test", scopes: ALL_SCOPES };
}

describe("Tool Registration", () => {
  it("registers all expected tools", () => {
    const getContext = () => createTestContext();
    const server = createElnoraServer(getContext);

    // Access internal tool registry — McpServer stores tools in _registeredTools
    const registeredTools = Object.keys(
      (server as unknown as Record<string, Record<string, unknown>>)._registeredTools,
    );
    const expectedTools = Object.keys(TOOL_SCOPES);

    expect(registeredTools.length).toBeGreaterThanOrEqual(expectedTools.length);
    for (const toolName of expectedTools) {
      expect(registeredTools, `Tool "${toolName}" not registered on server`).toContain(toolName);
    }
  });

  it("has scope definitions for all tool groups", () => {
    const toolGroups = {
      tasks: ["elnora_tasks_list", "elnora_tasks_get", "elnora_tasks_messages", "elnora_tasks_create", "elnora_tasks_send", "elnora_tasks_update", "elnora_tasks_archive", "elnora_tasks_unarchive", "elnora_tasks_attachments", "elnora_tasks_attachmentContent", "elnora_tasks_modelCalls", "elnora_tasks_usage", "elnora_tasks_workRecord", "elnora_tasks_cancel", "elnora_tasks_agents", "elnora_tasks_jobs", "elnora_tasks_runLimits"],
      files: ["elnora_files_formats", "elnora_files_list", "elnora_files_get", "elnora_files_content", "elnora_files_versions", "elnora_files_versionContent", "elnora_files_upload", "elnora_files_uploadContent", "elnora_files_create", "elnora_files_update", "elnora_files_archive", "elnora_files_archived", "elnora_files_download", "elnora_files_createVersion", "elnora_files_restore", "elnora_files_restoreVersion", "elnora_files_edit", "elnora_files_officeText", "elnora_files_promote", "elnora_files_fork", "elnora_files_copy", "elnora_files_workingCopy", "elnora_files_commit", "elnora_files_uploadBatch", "elnora_files_confirmUpload", "elnora_files_searchContent", "elnora_files_search", "elnora_files_searchAttachments", "elnora_files_move", "elnora_files_share", "elnora_files_unshare", "elnora_files_shares", "elnora_files_access", "elnora_files_extraction", "elnora_files_retryExtraction", "elnora_files_run"],
      search: ["elnora_search_tasks", "elnora_search_files", "elnora_search_all", "elnora_search_fileContent"],
      orgs: ["elnora_orgs_list", "elnora_orgs_get", "elnora_orgs_update", "elnora_orgs_members", "elnora_orgs_updateRole", "elnora_orgs_removeMember", "elnora_orgs_billing", "elnora_orgs_setDefault", "elnora_orgs_invite", "elnora_orgs_invitations", "elnora_orgs_cancelInvite", "elnora_orgs_resendInvite", "elnora_orgs_invitationInfo", "elnora_orgs_acceptInvite", "elnora_orgs_files", "elnora_orgs_directory", "elnora_orgs_setAutotidy", "elnora_orgs_sso", "elnora_orgs_export"],
      review: ["elnora_review_list", "elnora_review_approve", "elnora_review_reject"],
      folders: ["elnora_folders_roots", "elnora_folders_children", "elnora_folders_tree", "elnora_folders_get", "elnora_folders_files", "elnora_folders_fileCount", "elnora_folders_archived", "elnora_folders_create", "elnora_folders_rename", "elnora_folders_move", "elnora_folders_copy", "elnora_folders_archive", "elnora_folders_restore", "elnora_folders_delete", "elnora_folders_share", "elnora_folders_unshare", "elnora_folders_shares", "elnora_folders_access", "elnora_folders_breakInheritance", "elnora_folders_containedOverrides", "elnora_folders_narrowCascade", "elnora_folders_sharingDrift", "elnora_folders_upload", "elnora_folders_uploadBatch", "elnora_folders_ensureDrafts", "elnora_folders_ensureKb", "elnora_folders_ensureTaskUploads"],
      library: ["elnora_library_files", "elnora_library_folders", "elnora_library_createFolder", "elnora_library_renameFolder", "elnora_library_deleteFolder"],
      apiKeys: ["elnora_api-keys_list", "elnora_api-keys_getPolicy"],
      audit: ["elnora_audit_list"],
      account: ["elnora_whoami", "elnora_account_get", "elnora_account_update", "elnora_account_agreements", "elnora_account_acceptTerms"],
      feedback: ["elnora_feedback_submit"],
      health: ["elnora_health_check"],
      protocols: ["elnora_protocols_generate"],
      consolidated: ["elnora_routines", "elnora_skills", "elnora_credits_usage", "elnora_sources", "elnora_connections", "elnora_models", "elnora_design", "elnora_secrets", "elnora_bulk"],
    };

    for (const [group, tools] of Object.entries(toolGroups)) {
      for (const tool of tools) {
        expect(TOOL_SCOPES, `Missing scope for ${tool} in group ${group}`).toHaveProperty(tool);
      }
    }
  });

  it("server creates without errors", () => {
    const getContext = () => createTestContext();
    const server = createElnoraServer(getContext);
    expect(server).toBeDefined();
  });

  it("does not advertise account deletion, even with all scopes", async () => {
    const server = createElnoraServer(createTestContext);
    const client = new Client({ name: "test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const names = tools.map(({ name }) => name);
      expect(names).toContain("elnora_account_update");
      expect(names).not.toContain("elnora_account_delete");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("ElnoraApiClient", () => {
  it("creates with bearer token auth", () => {
    const client = new ElnoraApiClient(mockConfig, "test-bearer-token");
    expect(client).toBeDefined();
  });

  it("creates with API key auth", () => {
    const client = new ElnoraApiClient(mockConfig, { apiKey: "elnora_live_1234567890abcdef" });
    expect(client).toBeDefined();
  });
});
