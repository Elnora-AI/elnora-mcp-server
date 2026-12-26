# Elnora MCP Server

Connect AI agents to the [Elnora](https://elnora.ai) bioprotocol optimization platform via the [Model Context Protocol](https://modelcontextprotocol.io).

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

## What is Elnora?

Elnora is an AI-powered platform that helps researchers generate, optimize, and manage bioprotocols for wet-lab experiments. With this MCP server, you can interact with Elnora directly from AI coding assistants like Claude Code, Cursor, VS Code, Codex, and ChatGPT.

## Quick Start

Add the Elnora MCP server to your AI client. No installation required — just point to the remote URL.

> **Setting this up from inside a coding agent?** See
> [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md) for a step-by-step,
> self-verifying runbook (client config, auth, and a smoke test).

### Claude Code

```bash
claude mcp add elnora --transport http --scope user https://mcp.elnora.ai/mcp
```

**Installation scopes:**

| Scope | Flag | Where it's stored | Best for |
|-------|------|--------------------|----------|
| User | `--scope user` | `~/.claude.json` | Available in all your projects (recommended) |
| Local | `--scope local` | Current project config | Single-project use (default if omitted) |
| Project | `--scope project` | `.mcp.json` in project root | Team sharing via version control |

### Cursor

Add to your Cursor MCP settings (Settings > MCP Servers):

```json
{
  "mcpServers": {
    "elnora": {
      "url": "https://mcp.elnora.ai/mcp"
    }
  }
}
```

### VS Code (Copilot)

Add to your `.vscode/mcp.json`:

```json
{
  "servers": {
    "elnora": {
      "type": "http",
      "url": "https://mcp.elnora.ai/mcp"
    }
  }
}
```

### Codex

```bash
codex --mcp-config mcp.json
```

With `mcp.json`:

```json
{
  "mcpServers": {
    "elnora": {
      "url": "https://mcp.elnora.ai/mcp"
    }
  }
}
```

### ChatGPT

Add as a remote MCP server in ChatGPT settings using the URL `https://mcp.elnora.ai/mcp`.

---

On first connection, a browser window will open for OAuth login. Subsequent requests use the issued token automatically.

## Authentication

### OAuth 2.1 (Recommended)

Most MCP clients handle OAuth automatically. On first connection:

1. A browser window opens with a consent screen. It shows which application is requesting access, what
   it may do, and where the authorization code will be delivered — review it and approve
2. You authenticate with your Elnora account
3. The client receives a token and uses it for subsequent requests

No manual configuration needed.

A default sign-in leaves out these seven scopes. An application must ask for them by name. If yours cannot,
connect with an API key that has them.

| Scope | What it opens |
|-------|---------------|
| `orgs:export` | Exports of the organization's data |
| `orgs:write` | Changes to organization settings |
| `audit:read` | The organization's audit log |
| `secrets:read` | The list of saved secrets (metadata only, never the values) |
| `api-keys:read` | The list of your API keys and the creation policy |
| `account:write` | Changes to your profile |
| `connections:write` | Changes to your personal connections |

A hosted (web) connector gets read-only access, and none of these seven.

### API Key

Create an API key in your [Elnora dashboard](https://platform.elnora.ai) and pass it via the `X-API-Key` header:

```json
{
  "mcpServers": {
    "elnora": {
      "url": "https://mcp.elnora.ai/mcp",
      "headers": {
        "X-API-Key": "YOUR_API_KEY"
      }
    }
  }
}
```

If your client only exposes a single bearer/token field, you can instead pass
the same key as `Authorization: Bearer YOUR_API_KEY` — the server accepts an
Elnora API key on either header.

A key has the scopes that were chosen when it was created.

**Security best practices:**
- Never commit API keys to version control
- Use environment variables or a secrets manager
- Rotate keys periodically via the Elnora dashboard
- Use OAuth when possible — it handles token refresh automatically

### Which tools you see

The scopes of the connection decide which tools it lists, for sign-ins and for API keys. What a call may do
also depends on your role in the organization. `elnora_whoami` shows your organization, role, and scopes.

Some changes are made only in the [Elnora web app](https://platform.elnora.ai), also when you connect with an API
key: organization members and invitations, billing and payment, SSO, creating or revoking API keys, accepting legal
agreements, and deleting your account. Accept an invitation from its link in your browser.

## Capabilities

| Category | What you can do |
|----------|-----------------|
| Protocols | Generate optimized bioprotocols from natural language descriptions |
| Tasks | Create tasks, chat with Elnora's AI, read provenance and work records, manage attachments and runs |
| Files | Upload, download, edit, version, fork, share, extract Office text, and run scripts |
| Folders | Organize Knowledge Base files into nested folders, and share them |
| Review | Approve or reject proposed Knowledge Base changes |
| Library | Access the organization's shared protocol library |
| Search | Full-text search across tasks, files, file contents, and all resources |
| Routines | Create, edit, pause, run, and delete scheduled and command routines |
| Skills | View, edit, publish, and restore personal and organization skills |
| Credits and usage | View credits, usage, and spend limits; manage saved usage views |
| Knowledge sources | Sync knowledge from SharePoint, OneDrive, and Google Drive |
| Connections | View providers and manage your personal connections |
| Models | View the model catalogue, the policy, and a preview of zero data retention; request a task budget increase |
| Design | Manage the organization's design profile and logo |
| Saved secrets | List saved secrets (metadata only, never the values) |
| Bulk | Run up to 50 file, task, or review actions in one call |
| Organizations | Settings, exports; read members, invitations, billing status, and SSO status |
| API Keys | List your keys and read the creation policy |
| Audit | Query organization audit logs |
| Account | View your identity and agreements, and manage your profile |
| Feedback | Submit platform feedback |
| Health | Verify API connectivity |

A new routine or an edit does not apply at once. It waits until its owner clicks Save routine in Elnora under Settings > Routines.

Projects no longer exist. Organize your files in folders.

## Examples

### Generate a bioprotocol

> "Use Elnora to generate a HEK 293 cell maintenance protocol"

The assistant will call `elnora_protocols_generate` with your description. The call returns at once and starts a paid run (uses credits). The assistant then polls `elnora_tasks_messages` until the protocol is ready.

### Search and read files

> "List my files in Elnora, then download the content of the most recent protocol"

### Manage tasks

> "Show me my active Elnora tasks and get the messages from the latest one"

### Organize files in folders

> "Create a folder called 'Q3 Assays' in my Elnora Knowledge Base, add a folder for each cell line inside it, and share it with the organization"

## Troubleshooting

| Error | Cause | Solution |
|-------|-------|----------|
| 401 Unauthorized | Missing or expired token | Re-authenticate via OAuth or check your API key |
| 403 Forbidden | Insufficient permissions | Verify your account has access to the requested resource |
| 408 / Timeout | The operation took too long to answer | It may still be in progress — check the result before you try again |
| A tool is not listed | The connection does not have its scope | Sign in again, or use an API key with that scope (see [Authentication](#authentication)) |
| Connection refused | Server unreachable | Check your internet connection; verify `https://mcp.elnora.ai/health` is accessible |

If you encounter persistent issues, please [open a GitHub issue](https://github.com/Elnora-AI/elnora-mcp-server/issues).

## Security

We take security seriously. If you discover a vulnerability, please report it responsibly — see our [security policy](.github/SECURITY.md).

## Contributing

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for contribution guidelines.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for version history.

## License

[Apache License 2.0](LICENSE)

## Support

- **Bug reports and feature requests:** [GitHub Issues](https://github.com/Elnora-AI/elnora-mcp-server/issues)
- **Account and billing:** [support@elnora.ai](mailto:support@elnora.ai)
- **Security vulnerabilities:** [security@elnora.ai](mailto:security@elnora.ai)
