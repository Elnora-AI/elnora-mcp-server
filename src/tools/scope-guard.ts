import { normalizeScopes } from "../constants.js";

/**
 * Per-tool scope enforcement aligned 1:1 with the platform's scope policy.
 * CoSAI MCP-T2: Least privilege — every tool declares exact canonical platform scopes.
 *
 * Empty array (`[]`) = available to any authenticated non-pairing credential (or public health/invite info).
 * Keep aligned with elnora-cli command scopes (audit script enforces parity).
 */
export const TOOL_SCOPES: Record<string, string[]> = {
  // Health & Identity
  elnora_health_check: [],
  elnora_whoami: [],

  // Tasks (includes messaging, runtime controls, provenance, work record)
  elnora_tasks_list: ["tasks:read"],
  elnora_tasks_get: ["tasks:read"],
  elnora_tasks_create: ["tasks:write"], // + messages:write dynamically when `message` is provided
  elnora_tasks_send: ["messages:write"],
  elnora_tasks_messages: ["messages:read"],
  elnora_tasks_update: ["tasks:read", "tasks:write"],
  elnora_tasks_archive: ["tasks:write"],
  elnora_tasks_unarchive: ["tasks:write"],
  elnora_tasks_attachments: ["tasks:read", "files:read"],
  elnora_tasks_attachmentContent: ["tasks:read", "files:read"],
  elnora_tasks_deleteAttachment: ["tasks:write", "files:write"],
  elnora_tasks_modelCalls: ["tasks:read"],
  elnora_tasks_usage: ["tasks:read"],
  elnora_tasks_workRecord: ["tasks:read", "files:read"],
  elnora_tasks_cancel: ["tasks:write"],
  elnora_tasks_agents: ["tasks:read", "messages:read"],
  elnora_tasks_stopAgents: ["tasks:write"],
  elnora_tasks_jobs: ["tasks:read"],
  elnora_tasks_cancelJobs: ["tasks:write"],
  elnora_tasks_runLimits: ["tasks:read"],
  elnora_tasks_renderedUpload: ["tasks:write", "files:write"],
  elnora_tasks_renderedConfirm: ["tasks:write", "files:write"],

  // Files (aligned with canonical files:read / files:write; includes 449-format catalog & content upload)
  elnora_files_formats: [],
  elnora_files_list: ["files:read"],
  elnora_files_get: ["files:read"],
  elnora_files_content: ["files:read"],
  elnora_files_create: ["files:write"],
  elnora_files_upload: ["files:write"],
  elnora_files_uploadContent: ["files:write"],
  elnora_files_uploadBatch: ["files:write"],
  elnora_files_confirmUpload: ["files:write"],
  elnora_files_download: ["files:read"],
  elnora_files_update: ["files:read", "files:write"],
  elnora_files_archive: ["files:write"],
  elnora_files_archived: ["files:read"],
  elnora_files_restore: ["files:read", "files:write"],
  elnora_files_restoreVersion: ["files:read", "files:write"],
  elnora_files_versions: ["files:read"],
  elnora_files_versionContent: ["files:read"],
  elnora_files_createVersion: ["files:write"],
  elnora_files_edit: ["files:read", "files:write"],
  elnora_files_officeText: ["files:read"],
  elnora_files_promote: ["files:read", "files:write"],
  elnora_files_fork: ["files:read", "files:write"],
  elnora_files_copy: ["files:read", "files:write"],
  elnora_files_workingCopy: ["files:read", "files:write"],
  elnora_files_commit: ["files:read", "files:write"],
  elnora_files_searchContent: ["files:read"],
  elnora_files_search: ["files:read"],
  elnora_files_searchAttachments: ["files:read"],
  elnora_files_move: ["files:read", "files:write"],
  elnora_files_share: ["files:write"],
  elnora_files_unshare: ["files:write"],
  elnora_files_shares: ["files:read"],
  elnora_files_access: ["files:read"],
  elnora_files_extraction: ["files:read"],
  elnora_files_retryExtraction: ["files:write"],
  // The output of a run shows the file.
  elnora_files_run: ["files:read", "files:write", "messages:write"],

  // Folders (canonical files:read / files:write)
  elnora_folders_roots: ["files:read"],
  elnora_folders_children: ["files:read"],
  elnora_folders_tree: ["files:read"],
  elnora_folders_get: ["files:read"],
  elnora_folders_files: ["files:read"],
  elnora_folders_fileCount: ["files:read"],
  elnora_folders_archived: ["files:read"],
  elnora_folders_create: ["files:write"],
  elnora_folders_rename: ["files:read", "files:write"],
  elnora_folders_move: ["files:read", "files:write"],
  elnora_folders_copy: ["files:read", "files:write"],
  elnora_folders_archive: ["files:write"],
  elnora_folders_restore: ["files:read", "files:write"],
  elnora_folders_delete: ["files:write"],
  elnora_folders_share: ["files:write"],
  elnora_folders_unshare: ["files:write"],
  elnora_folders_shares: ["files:read"],
  elnora_folders_access: ["files:read"],
  elnora_folders_breakInheritance: ["files:write"],
  elnora_folders_containedOverrides: ["files:read"],
  elnora_folders_narrowCascade: ["files:write"],
  elnora_folders_sharingDrift: ["files:read"],
  elnora_folders_upload: ["files:write"],
  elnora_folders_uploadBatch: ["files:write"],
  elnora_folders_ensureDrafts: ["files:write"],
  elnora_folders_ensureKb: ["files:write"],
  elnora_folders_ensureTaskUploads: ["files:write"],

  // KB review queue (canonical files:read / files:write)
  elnora_review_list: ["files:read"],
  elnora_review_approve: ["files:read", "files:write"],
  elnora_review_reject: ["files:read", "files:write"],

  // Search (task search also inspects messages, so it requires messages:read)
  elnora_search_tasks: ["tasks:read", "messages:read"],
  elnora_search_files: ["files:read"],
  elnora_search_all: ["tasks:read", "files:read", "messages:read"],
  elnora_search_fileContent: ["files:read"],

  // Library (canonical files:read / files:write)
  elnora_library_files: ["files:read"],
  elnora_library_folders: ["files:read"],
  elnora_library_createFolder: ["files:write"],
  elnora_library_renameFolder: ["files:read", "files:write"],
  elnora_library_deleteFolder: ["files:write"],

  // Orgs (bound to the active org; membership and invitation changes are browser-only, staff-only routes are left out)
  elnora_orgs_list: [], // Any non-pairing credential; backend filters to caller's active org
  elnora_orgs_get: ["orgs:read"],
  elnora_orgs_update: ["orgs:read", "orgs:write"],
  elnora_orgs_members: ["orgs:read"],
  elnora_orgs_directory: ["orgs:read"],
  elnora_orgs_billing: ["orgs:read"],
  elnora_orgs_setDefault: ["orgs:read", "orgs:write"],
  elnora_orgs_invitations: ["orgs:read"],
  elnora_orgs_invitationInfo: [],
  elnora_orgs_files: ["files:read"],
  elnora_orgs_setAutotidy: ["orgs:read", "orgs:write"],
  elnora_orgs_sso: ["orgs:read"],
  elnora_orgs_export: ["orgs:export"],

  // Account (staff-only routes are left out; account deletion is browser-only)
  elnora_account_get: ["account:read"],
  elnora_account_update: ["account:read", "account:write"],
  elnora_account_agreements: ["account:read"],

  // API Keys (read-only; create/revoke/setPolicy require an interactive user session)
  "elnora_api-keys_list": ["api-keys:read"],
  "elnora_api-keys_getPolicy": ["api-keys:read"],

  // Audit (read-only; CSV export is browser-only)
  elnora_audit_list: ["audit:read"],

  // Feedback
  elnora_feedback_submit: ["feedback:write"],

  // Protocols (aggregate)
  elnora_protocols_generate: ["tasks:write", "messages:write"],

  // Consolidated token-efficient domain action tools (exact per-action scopes in TOOL_ACTION_SCOPES)
  elnora_routines: ["routines:read"],
  elnora_skills: ["skills:read"],
  elnora_credits_usage: ["usage:read"],
  elnora_sources: ["sources:read"],
  elnora_connections: ["connections:read"],
  elnora_models: ["models:read"],
  elnora_design: ["design:read"],
  elnora_secrets: ["secrets:read"],
  elnora_bulk: ["files:write"],
};

/**
 * Per-action required scopes for consolidated domain action tools.
 * Every action is checked fail-closed before handler execution, AND tools/list visibility
 * checks whether the caller satisfies ANY action scope of a consolidated tool.
 */
const TOOL_ACTION_SCOPES = {
  elnora_orgs_export: {
    request: ["orgs:export"],
    status: ["orgs:export"],
    download: ["orgs:export"],
  },
  elnora_routines: {
    list: ["routines:read"],
    get: ["routines:read"],
    create: ["routines:write"],
    update: ["routines:read", "routines:write"],
    delete: ["routines:write"],
    runNow: ["routines:read", "routines:write"],
    versions: ["routines:read"],
    orgList: ["routines:read"],
    orgSetEnabled: ["routines:read", "routines:write"],
    takeOver: ["routines:read", "routines:write"],
  },
  elnora_skills: {
    list: ["skills:read"],
    get: ["skills:read"],
    update: ["skills:read", "skills:write"],
    restore: ["skills:write"],
    publish: ["skills:write"],
    delete: ["skills:write"],
    members: ["skills:read"],
    memberGet: ["skills:read"],
    memberPublish: ["skills:write"],
  },
  elnora_credits_usage: {
    balance: ["usage:read"],
    notice: ["usage:read"],
    orders: ["usage:read"],
    topUpOptions: ["usage:read"],
    billingDetails: ["usage:read"],
    autoTopUp: ["usage:read"],
    summary: ["usage:read"],
    events: ["usage:read"],
    eventsCsv: ["usage:read"],
    query: ["usage:read"],
    queryCsv: ["usage:read"],
    activity: ["usage:read"],
    activityCsv: ["usage:read"],
    activityRow: ["usage:read"],
    myQuery: ["usage:read"],
    myQueryCsv: ["usage:read"],
    myActivity: ["usage:read"],
    myActivityCsv: ["usage:read"],
    myActivityRow: ["usage:read"],
    money: ["usage:read"],
    views: ["usage:read"],
    createView: ["usage:write"],
    updateView: ["usage:read", "usage:write"],
    deleteView: ["usage:write"],
    limits: ["usage:read"],
    myLimits: ["usage:read"],
  },
  elnora_sources: {
    list: ["sources:read"],
    items: ["sources:read"],
    create: ["sources:write"],
    update: ["sources:read", "sources:write"],
    sync: ["sources:write"],
    stop: ["sources:write"],
    recover: ["sources:write"],
    delete: ["sources:write"],
  },
  elnora_connections: {
    providers: ["connections:read"],
    registry: ["connections:read"],
    inventory: ["connections:read"],
    list: ["connections:read"],
    slack: ["connections:read"],
    create: ["connections:write"],
    update: ["connections:read", "connections:write"],
    setEnabled: ["connections:read", "connections:write"],
    setDefault: ["connections:read", "connections:write"],
    probe: ["connections:read", "connections:write"],
    delete: ["connections:write"],
  },
  elnora_models: {
    catalogue: ["models:read"],
    policy: ["models:read"],
    zdrPreview: ["models:read"],
    ownKeyGaps: ["models:read"],
    logos: ["models:read"],
    notice: ["models:read"],
    changes: ["models:read"],
    requests: ["models:read"],
    budgetRequests: ["models:read"],
    createBudgetRequest: ["usage:write"],
  },
  elnora_design: {
    get: ["design:read"],
    update: ["design:read", "design:write"],
    reset: ["design:write"],
    uploadLogo: ["design:read", "design:write"],
    deleteLogo: ["design:write"],
  },
  elnora_secrets: {
    listOrg: ["secrets:read"],
    listMine: ["secrets:read"],
  },
  elnora_bulk: {
    filesMove: ["files:read", "files:write"],
    filesArchive: ["files:write"],
    filesRestore: ["files:read", "files:write"],
    filesCopy: ["files:read", "files:write"],
    filesShare: ["files:write"],
    filesUnshare: ["files:write"],
    filesUploadContent: ["files:write"],
    tasksArchive: ["tasks:write"],
    tasksUnarchive: ["tasks:write"],
    reviewApprove: ["files:read", "files:write"],
    reviewReject: ["files:read", "files:write"],
  },
} satisfies Record<string, Record<string, string[]>>;

function actionScopesOf(toolName: string): Record<string, string[]> | undefined {
  return (TOOL_ACTION_SCOPES as Record<string, Record<string, string[]>>)[toolName];
}

/** The values of a tool's `action` parameter, in the order of the table above. */
export function actionsOf<T extends keyof typeof TOOL_ACTION_SCOPES>(toolName: T) {
  type Action = Extract<keyof (typeof TOOL_ACTION_SCOPES)[T], string>;
  return Object.keys(TOOL_ACTION_SCOPES[toolName]) as [Action, ...Action[]];
}

function satisfiesAll(required: string[], granted: Set<string>): boolean {
  return required.every((s) => granted.has(s));
}

/**
 * Determine whether a tool should appear in `tools/list` for the caller's granted scopes.
 * - Single-purpose tools: visible iff all scopes in `TOOL_SCOPES[toolName]` are granted.
 * - Consolidated action tools: visible iff the caller satisfies AT LEAST ONE action's scopes.
 * - Unregistered tools: never visible (deny-by-default).
 */
export function isToolVisibleForScopes(toolName: string, grantedScopes: readonly string[]): boolean {
  const baseRequired = TOOL_SCOPES[toolName];
  if (baseRequired === undefined) return false;
  if (baseRequired.length === 0) return true;

  const granted = new Set<string>(normalizeScopes(grantedScopes));
  const actionMap = actionScopesOf(toolName);
  if (actionMap) {
    return Object.values(actionMap).some((req) => satisfiesAll(req, granted));
  }
  return satisfiesAll(baseRequired, granted);
}

/**
 * Compute exact required scopes for a specific tool invocation (including dynamic parameter rules).
 */
export function getRequiredScopesForCall(
  toolName: string,
  params?: Record<string, unknown>,
): string[] | undefined {
  const base = TOOL_SCOPES[toolName];
  if (base === undefined) return undefined;

  const actionMap = actionScopesOf(toolName);
  if (actionMap) {
    const action = typeof params?.action === "string" ? params.action : "";
    if (!Object.hasOwn(actionMap, action)) {
      // Fail closed on unmapped/prototype action names.
      return undefined;
    }
    return [...actionMap[action]];
  }

  // Reading a task with includeMessages=true also reads message content.
  if (toolName === "elnora_tasks_get" && params?.includeMessages === true) {
    return [...base, "messages:read"];
  }
  // Creating a task with an initial message also dispatches a message.
  if (toolName === "elnora_tasks_create" && typeof params?.message === "string" && params.message.trim().length > 0) {
    return [...base, "messages:write"];
  }
  // Omitting agentId queries GET /tasks/{id}/agents before stopping active subagents.
  if (toolName === "elnora_tasks_stopAgents" && !params?.agentId) {
    return [...base, "tasks:read", "messages:read"];
  }

  return [...base];
}

/**
 * Check if the given scopes satisfy the required scopes for a tool (and optional params).
 * Returns the list of missing scopes, or empty array if all present.
 */
export function checkToolScopes(
  toolName: string,
  grantedScopes: readonly string[],
  params?: Record<string, unknown>,
): string[] {
  const required = getRequiredScopesForCall(toolName, params);
  if (!required) {
    // Deny-by-default: unknown tools must not bypass scope checks (CoSAI MCP-T2)
    return [`tool_not_registered:${toolName}`];
  }
  if (required.length === 0) return [];
  const granted = new Set<string>(normalizeScopes(grantedScopes));
  return required.filter((s) => !granted.has(s));
}
