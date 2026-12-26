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

1. A browser window opens for login
2. If the application is a hosted (web) connector, a consent screen shows which application is
   requesting access and where the authorization code will be delivered — review it and approve
3. You authenticate with your Elnora account
4. The client receives a token and uses it for subsequent requests

No manual configuration needed.

Both OAuth 2.1 sessions and API keys filter `tools/list` dynamically to the scopes granted to the
credential. Sensitive account and organization mutations are **web-only** (requiring a signed-in
browser session at [platform.elnora.ai](https://platform.elnora.ai)) and are not exposed over MCP,
even with an API key: organization membership and invitation changes (inviting members, updating
roles, removing members, cancelling/resending/accepting invitations), billing/payment changes, SSO
configuration edits, creating or revoking API keys, account deletion, and platform administration.
Organization MCP tools cover read/inspection, compliance data exports, and non-membership settings
(name/description, default organization, Knowledge Base auto-tidy).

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

**Security best practices:**
- Never commit API keys to version control
- Use environment variables or a secrets manager
- Rotate keys periodically via the Elnora dashboard
- Use OAuth when possible — it handles token refresh automatically

## Capabilities

The server exposes 131 tools across 22 categories. Every connection — OAuth 2.1 or API key — dynamically lists only the tools authorized by its granted scopes (see [Authentication](#authentication)).

| Category | Tools | What you can do |
|----------|------:|-----------------|
| Protocols | 1 | Generate optimized bioprotocols from natural language descriptions |
| Tasks | 23 | Create tasks, send messages, inspect provenance/work records, manage attachments and runtime controls |
| Files | 36 | Format catalog, upload/download, version, edit, extract Office text, share, and run scripts |
| Folders | 27 | Organize Knowledge Base folder hierarchies, sharing/ACL controls, and batch uploads |
| Review | 3 | List, approve, and reject Knowledge Base review queue items |
| Library | 5 | Access and organize the organization's shared protocol library |
| Search | 4 | Full-text search across tasks, files, file contents, and all resources |
| Routines | 1 | Manage scheduled routines and inspect versions |
| Skills | 1 | List, edit, publish, restore, and delete personal and organization skills |
| Credits & Usage | 1 | Inspect credit balance, spend reports, saved usage views, and limits (billing mutations stay web-only) |
| Sources | 1 | Connect, sync, pause, recover, and manage external knowledge sources |
| Connections | 1 | Inspect integration catalog/providers and manage personal MCP connections |
| Models | 1 | Inspect model catalogue, policy status, ZDR preview, and submit budget requests |
| Design | 1 | Read and update organization design and brand profile |
| Secrets | 1 | Inspect secret metadata inventory (never secret values; mutations stay web-only) |
| Bulk | 1 | Execute up to 50 file, task, or review actions in one bounded-concurrency call |
| Organizations | 13 | Read org details, members, invitations, billing status, and SSO status; run compliance exports; update non-membership settings (membership, invitation, billing, and SSO mutations stay web-only) |
| API Keys | 2 | List API key metadata and read key creation policy (creating/revoking keys stays web-only) |
| Audit | 1 | Query organization audit logs (CSV export stays web-only) |
| Account | 5 | Inspect caller identity (`elnora_whoami`), profile, and legal agreements (account deletion stays web-only) |
| Feedback | 1 | Submit platform feedback |
| Health | 1 | Verify API connectivity |

## Examples

### Generate a bioprotocol

> "Use Elnora to generate a HEK 293 cell maintenance protocol"

The assistant will call `elnora_protocols_generate` with your description and return the task and queued message. Poll `elnora_tasks_get` and `elnora_tasks_messages` until the assistant reply completes.

### Search and read files

> "List my files in Elnora, then download the content of the most recent protocol"

### Manage tasks

> "Show me my active Elnora tasks and get the messages from the latest one"

### Organize Knowledge Base folders

> "Create a Knowledge Base folder called 'Q3 Assays', add a subfolder for each cell line, and share it with the organization"

## Troubleshooting

| Error | Cause | Solution |
|-------|-------|----------|
| 401 Unauthorized | Missing or expired token | Re-authenticate via OAuth or check your API key |
| 403 Forbidden | Insufficient permissions | Verify your account has access to the requested resource |
| 408 / Timeout | Complex operation taking too long | Protocol generation can take up to 120s — try again or simplify the request |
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
