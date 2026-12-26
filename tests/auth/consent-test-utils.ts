import { vi } from "vitest";
import type { ElnoraOAuthProvider } from "../../src/auth/provider.js";

/** Every scope name the previous version offered, as older clients registered them. */
export const PREVIOUS_SCOPES = [
  "tasks:read",
  "tasks:write",
  "files:read",
  "files:write",
  "messages:read",
  "messages:write",
  "projects:read",
  "projects:write",
  "search:read",
  "orgs:read",
  "orgs:write",
  "folders:read",
  "folders:write",
  "review:read",
  "review:write",
  "library:read",
  "library:write",
  "api-keys:read",
  "api-keys:write",
  "audit:read",
  "account:read",
  "account:write",
  "feedback:write",
];

/** A fake Express response that captures both the consent-render and redirect paths. */
export function makeProviderRes() {
  const redirectFn = vi.fn();
  const cookieFn = vi.fn();
  const setHeaderFn = vi.fn();
  const typeFn = vi.fn();
  const sendFn = vi.fn();
  const res = {
    redirect: redirectFn,
    cookie: cookieFn,
    clearCookie: vi.fn(),
    setHeader: setHeaderFn,
    type: typeFn,
    send: sendFn,
  };
  typeFn.mockReturnValue(res);
  return { res: res as never, redirectFn, cookieFn, setHeaderFn, typeFn, sendFn };
}

/** Extract the opaque authorization session handle embedded in the server-rendered consent form. */
export function extractMcpCode(html: string): string {
  const match = html.match(/name="mcp_code" value="([^"]+)"/);
  if (!match) throw new Error("mcp_code not found in consent HTML");
  return match[1];
}

/**
 * Start an authorization at the consent screen. Returns the session handle, the one-time browser
 * binding value, and the captured response mocks. Does not consent: tests choose Allow/Deny explicitly.
 */
export async function startAuthorization(
  provider: ElnoraOAuthProvider,
  client: unknown,
  params: Record<string, unknown>,
) {
  const captured = makeProviderRes();
  await provider.authorize(client as never, params as never, captured.res);
  const html = captured.sendFn.mock.calls[0]?.[0] as string | undefined;
  if (!html) throw new Error("authorize did not render the consent page");
  return {
    ...captured,
    html,
    mcpCode: extractMcpCode(html),
    binding: captured.cookieFn.mock.calls[0]?.[1] as string,
  };
}

/** Start an authorization and approve it, returning the platform-login state needed for the callback. */
export async function startConsentedAuthorization(
  provider: ElnoraOAuthProvider,
  client: unknown,
  params: Record<string, unknown>,
) {
  const started = await startAuthorization(provider, client, params);
  const loginUrl = new URL(await provider.grantConsent(started.mcpCode, started.binding));
  return {
    ...started,
    loginUrl,
    platformState: loginUrl.searchParams.get("state")!,
  };
}
