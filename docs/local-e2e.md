# Local E2E verification

This recipe validates the MCP server against a real backend end-to-end.
Run it before cutting a release when the tool surface has changed.

## 1. Start the platform locally

In a local checkout of the platform:

```bash
npm run docker:dev:build
```

Wait for `docker ps` to show these containers healthy:
- frontend (:3000)
- backend (:5265)
- ai-server (:8000)
- postgres (:5432)
- redis (:6379)

## 2. Mint a test API key

- Open http://localhost:3000
- Sign up a test user, create an org
- Settings → API Keys → Create new key with every scope (starts with `elnora_live_`)

## 3. Start the MCP server

In `elnora-mcp-server`:

```bash
docker compose up -d    # starts redis for the MCP server's own token store
cp .env.example .env
# edit .env: ELNORA_API_URL=http://localhost:5265/api/v1, PORT=3100 and
# ELNORA_PUBLIC_URL=http://localhost:3100 (the web app uses 3000)
npm install
npx tsx watch --env-file=.env src/index.ts
```

Wait for `Elnora MCP server running on http://0.0.0.0:3100/mcp`.

## 4. Smoke-test via MCP Inspector

```bash
npx @modelcontextprotocol/inspector http://localhost:3100/mcp
```

In the Inspector UI:
1. Connect with `X-API-Key: <your-key>` header.
2. Click **List Tools**. The scopes of the key decide the list. Every name
   starts with `elnora_`.
3. Call five representative tools and verify successful JSON responses:
   - `elnora_health_check` — needs no scope.
   - `elnora_whoami` — needs no scope, shows the key's scopes.
   - `elnora_tasks_list` — read, paginated.
   - `elnora_folders_roots` — read.
   - `elnora_files_uploadContent` — write, one small text file.

## 5. Run the live audit

In `elnora-cli`:

```bash
pnpm exec tsx scripts/audit-mcp-parity.ts \
  --live http://localhost:3100/mcp \
  --header "X-API-Key: <your-key>"
```

Expected: `Missing in MCP: 0`, `Extra in MCP: 0`, exit code 0. A key without
every scope lists fewer tools, and the audit reports the rest as missing.

## 6. End-to-end from Claude Code

```bash
claude mcp remove elnora
claude mcp add elnora --transport http --scope user \
  http://localhost:3100/mcp --header "X-API-Key: <your-key>"
```

In a Claude Code session ask: "List my tasks via the elnora MCP server."
Verify the tool that gets called is `elnora_tasks_list` and it returns
real data.

## 7. Teardown

```bash
docker compose down        # MCP redis
npm run docker:down        # platform, in its checkout
```
