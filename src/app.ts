import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import crypto from "node:crypto";
import express, { Request, Response, NextFunction } from "express";
import rateLimit, { ipKeyGenerator, MemoryStore, type Options } from "express-rate-limit";
import { ElnoraConfig } from "./types.js";
import { ElnoraApiClient } from "./services/elnora-api-client.js";
import { ElnoraOAuthProvider } from "./auth/provider.js";
import { createElnoraServer } from "./server.js";
import { corsMiddleware } from "./middleware/cors.js";
import { DEFAULT_SIGN_IN_SCOPES } from "./constants.js";
import { logAuthEvent } from "./middleware/tool-logging.js";
import { TokenStore } from "./auth/token-store.js";
import { resolveApiKeyFromHeaders } from "./auth/api-key-header.js";
import { KeyCheckUnavailableError, validateApiKey } from "./auth/validate-api-key.js";
import { authzBindingCookieName, readSingleCookie, bindingCookieOptions } from "./auth/authz-binding.js";
import { renderConsentErrorPage, CONSENT_CSP } from "./auth/consent-page.js";

/** Rate-limit key of the client's address. Addresses of one IPv6 network share a key. */
function clientAddressKey(req: Pick<Request, "ip" | "socket">): string {
  return ipKeyGenerator(req.ip || req.socket.remoteAddress || "unresolved");
}

/**
 * Rate-limit key of an authenticated `/mcp` request: the person, whatever keys and sign-ins they use.
 * While the platform has not named the user, the sign-in counts alone. Never the bare `clientId`, because
 * unrelated people can share one OAuth client.
 */
export function derivePostAuthRateLimitKey(
  req: Pick<Request, "auth" | "ip" | "socket">,
  hmacSecret: string,
): string {
  const userId = req.auth?.extra?.userId;
  if (typeof userId === "string" && userId) {
    return `user:${userId}`;
  }
  const clientId = req.auth?.clientId || "unauthenticated";
  const grantId = req.auth?.extra?.grantId;
  if (typeof grantId === "string" && grantId) {
    return `grant:${clientId}:${grantId}`;
  }
  const token = req.auth?.token;
  if (typeof token === "string" && token) {
    const tokenHash = crypto
      .createHmac("sha256", hmacSecret)
      .update(token)
      .digest("hex")
      .slice(0, 32);
    return `token:${clientId}:${tokenHash}`;
  }
  return `client:${clientId}:${clientAddressKey(req)}`;
}

/**
 * Build the Express app with all middleware and routes. Lifecycle (store connection, listen,
 * heartbeat, graceful shutdown) stays in index.ts; keeping construction here lets tests boot the full
 * HTTP surface with in-memory stores and no Redis.
 */
export function createApp(
  config: ElnoraConfig,
  store: TokenStore,
  clientsStore: OAuthRegisteredClientsStore,
): express.Express {
  const app = express();

  // Trust one proxy hop (ALB) so X-Forwarded-For is used for req.ip
  // Required for express-rate-limit to identify clients correctly behind ALB
  app.set("trust proxy", 1);

  // --- Security middleware (CoSAI MCP-T7) ---
  app.use(corsMiddleware(config));
  // Flood guard before sign-in. People in one office can share an address, so it is well above the
  // per-person budget below.
  app.use("/mcp", rateLimit({
    windowMs: 60_000,
    limit: 1_500,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: clientAddressKey,
    message: { error: "rate_limit_exceeded", error_description: "Too many requests. Please retry later." },
  }));
  app.use("/register", express.json({ limit: "16kb" }));
  app.use(express.json({ limit: "1mb" })); // Payload size limit (CoSAI MCP-T10)

  // Security headers — defense-in-depth (CoSAI MCP-T7)
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-XSS-Protection", "0"); // Disabled per OWASP (modern browsers don't need it)
    res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // Health check — verifies Redis connectivity
  app.get("/health", async (_req, res) => {
    try {
      await store.ping();
      res.json({ status: "ok", service: "elnora-mcp-server", redis: "connected" });
    } catch {
      res.status(503).json({ status: "degraded", service: "elnora-mcp-server", redis: "disconnected" });
    }
  });

  // --- OAuth 2.1 Authorization Server ---
  const provider = new ElnoraOAuthProvider(config, store, clientsStore);
  const issuerUrl = new URL(config.publicUrl);
  const mcpServerUrl = new URL(`${config.publicUrl}/mcp`);

  // A refresh that cannot be answered now is a 503 that says "retry": the SDK would send a 400, which reads as
  // final, or (when the store fails before the provider is asked) a server_error, on which the MCP client
  // library drops the grant and opens a new browser sign-in.
  app.use("/token", (req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      if (body?.error === "server_error" && req.body?.grant_type === "refresh_token") {
        logAuthEvent("refresh_store_unavailable", "unknown");
        body = new TemporarilyUnavailableError("Token refresh unavailable, please retry").toResponseObject();
      }
      if (body?.error === "temporarily_unavailable") res.status(503).setHeader("Retry-After", "5");
      return json(body);
    };
    next();
  });

  // Install OAuth routes: /.well-known/oauth-authorization-server,
  // /.well-known/oauth-protected-resource, /authorize, /token, /register, /revoke
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      resourceServerUrl: mcpServerUrl,
      scopesSupported: [...DEFAULT_SIGN_IN_SCOPES],
      resourceName: "Elnora MCP Server",
      serviceDocumentationUrl: new URL("https://github.com/Elnora-AI/elnora-mcp-server"),
    }),
  );

  // Platform OAuth callback — receives the auth code from Elnora platform login
  // CSRF protection: validates mcp_code exists in our session store (CoSAI MCP-T7)
  // Rate limited to prevent brute-force auth code guessing (CoSAI MCP-T10)
  const callbackLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "rate_limit_exceeded", error_description: "Too many callback requests. Please retry later." },
  });
  app.get("/oauth/callback", callbackLimiter, async (req, res) => {
    const mcpCode = req.query.mcp_code as string;
    const platformCode = req.query.code as string;
    const platformState = req.query.state as string;

    // All parameters are required for a valid callback — reject if any is missing.
    // An OAuth error response from the platform will also lack `code`, so it's caught here.
    if (!mcpCode || !platformCode || !platformState) {
      const errorParam = req.query.error;
      const context = typeof errorParam === "string" ? errorParam.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200) : "missing_params";
      logAuthEvent("platform_callback_error", "unknown", { reason: context });
      res.status(400).json({ error: "invalid_request", error_description: "Missing mcp_code, code, or state parameter" });
      return;
    }

    // Read the one-time user-agent binding cookie set at /authorize (RFC 9700). undefined = absent,
    // null = duplicate/ambiguous; the provider fails closed on either.
    const bindingCookieName = authzBindingCookieName(config.publicUrl);
    const browserBinding = readSingleCookie(req.headers.cookie, bindingCookieName);

    try {
      const redirectUrl = await provider.handlePlatformCallback(mcpCode, platformCode, platformState, browserBinding);
      // Binding is single-use — clear it (same attributes as set, required for __Host- cookies).
      res.clearCookie(bindingCookieName, bindingCookieOptions(config.publicUrl));
      res.redirect(redirectUrl);
    } catch (err) {
      logAuthEvent("platform_callback_failed", "unknown", { error: String(err) });
      res.status(400).json({
        error: "invalid_grant",
        error_description: "Authorization callback failed",
      });
    }
  });

  // Consent decision from the MCP-server-rendered consent screen (non-loopback / hosted clients).
  // The decision is bound to the initiating user agent by the same __Host- cookie set at /authorize
  // (SameSite=Lax + HttpOnly), so a cross-site POST cannot carry it and the binding check fails closed
  // — that is the CSRF defense; X-Frame-Options: DENY (above) blocks clickjacking the buttons.
  const consentLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "rate_limit_exceeded", error_description: "Too many requests. Please retry later." },
  });
  app.post("/oauth/consent", consentLimiter, express.urlencoded({ extended: false, limit: "10kb" }), async (req, res) => {
    const decision = typeof req.body?.decision === "string" ? req.body.decision : "";
    const mcpCode = typeof req.body?.mcp_code === "string" ? req.body.mcp_code : "";
    const bindingCookieName = authzBindingCookieName(config.publicUrl);
    const browserBinding = readSingleCookie(req.headers.cookie, bindingCookieName);

    const sendError = (message: string) => {
      res.status(400);
      res.setHeader("Content-Security-Policy", CONSENT_CSP);
      res.type("html").send(renderConsentErrorPage(message));
    };

    // The consent decision (allow/deny) is the user's own choice and legitimately selects the branch;
    // the action it leads to (grantConsent/denyConsent) independently verifies the __Host- browser-
    // binding cookie server-side, so a forged `decision` grants nothing — no security check is bypassed.
    if (decision !== "allow" && decision !== "deny") { // codeql[js/user-controlled-bypass]
      logAuthEvent("consent_invalid_decision", "unknown");
      sendError("Invalid request. Please start the connection again.");
      return;
    }

    try {
      if (decision === "allow") {
        // Keep the binding cookie — it is still required when the platform callback lands.
        const loginUrl = await provider.grantConsent(mcpCode, browserBinding);
        res.redirect(loginUrl);
      } else {
        const redirectUrl = await provider.denyConsent(mcpCode, browserBinding);
        res.clearCookie(bindingCookieName, bindingCookieOptions(config.publicUrl));
        res.redirect(redirectUrl);
      }
    } catch (err) {
      logAuthEvent("consent_failed", "unknown", { error: String(err) });
      sendError("This authorization request could not be verified or has expired. Please start the connection again.");
    }
  });

  // --- Auth middleware for /mcp endpoint ---
  const oauthMiddleware = requireBearerAuth({
    verifier: provider,
    requiredScopes: [],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpServerUrl),
  });

  // Counts the API key checks per client address that the validation cache cannot answer.
  const keyCheckStore = new MemoryStore();
  keyCheckStore.init({ windowMs: 60_000 } as Options); // init reads only windowMs

  /**
   * Middleware 1: API key authentication (runs first).
   * Accepts an Elnora API key from either `X-API-Key` or an
   * `Authorization: Bearer elnora_live_...` header (see resolveApiKeyFromHeaders).
   * If a key is present it is validated against the platform: valid → sets auth
   * context and calls next(); invalid → 401; no answer about the key → 503; too many
   * unknown keys from one address → 429. A bearer value that is NOT an API key (a real
   * OAuth token) yields no key here and falls through to OAuth.
   */
  async function apiKeyAuthMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    const token = resolveApiKeyFromHeaders(req.headers["x-api-key"], req.headers["authorization"]);
    // codeql[js/user-controlled-bypass] Dual auth by design: both API key and OAuth paths
    // validate credentials server-side. API key is validated by the platform's token endpoint;
    // absence of an API key falls through to OAuth bearer token verification in ensureAuthenticated.
    if (token === undefined) {
      next();
      return;
    }

    // Validate against the platform (CoSAI MCP-T7)
    let result: Awaited<ReturnType<typeof validateApiKey>>;
    try {
      result = await validateApiKey(token, config, store, { store: keyCheckStore, key: clientAddressKey(req) });
    } catch (err) {
      if (!(err instanceof KeyCheckUnavailableError)) {
        next(err);
        return;
      }
      res.setHeader("Retry-After", String(err.retryAfterSeconds));
      if (err.reason === "too_many_checks") {
        res.status(429).json({
          error: "rate_limit_exceeded",
          error_description: "Too many API key checks from this address. The key was not rejected. Please retry later.",
        });
        return;
      }
      res.status(503).json({
        error: "temporarily_unavailable",
        error_description: "Elnora could not check this API key right now. The key was not rejected. Please retry.",
      });
      return;
    }

    if (!result) {
      logAuthEvent("api_key_rejected", "unknown");
      res.status(401).json({
        error: "invalid_api_key",
        error_description: "API key rejected",
      });
      return;
    }

    // Use platform-assigned user ID as client identifier (no local hashing)
    const apiKeyClientId = `apikey:${result.userId}`;

    // Set auth context compatible with OAuth flow — use SDK's typed req.auth.
    // The API key's platform scopes are authoritative; an absent/malformed scope list
    // has already been normalized to an empty list, so this fails closed.
    req.auth = {
      token,
      clientId: apiKeyClientId,
      scopes: result.scopes,
      extra: {
        isApiKeyAuth: true,
        userId: result.userId,
      },
    } satisfies AuthInfo;

    logAuthEvent("api_key_authenticated", apiKeyClientId);
    next();
  }

  /**
   * Middleware 2: Ensure request is authenticated.
   * If auth context was set by apiKeyAuthMiddleware, proceeds.
   * Otherwise delegates to OAuth bearer token verification.
   */
  function ensureAuthenticated(req: Request, res: Response, next: NextFunction): void {
    if (req.auth) {
      // Already authenticated via API key
      next();
      return;
    }
    // Delegate to OAuth bearer token verification
    oauthMiddleware(req, res, next);
  }

  // Post-auth per-principal limiter. This deliberately runs only after authentication:
  // unauthenticated traffic is governed by the pre-auth per-IP limiter above, while valid
  // credentials get one bucket per person that cannot be reset by rotating tokens or keys.
  const mcpPostAuthLimiter = rateLimit({
    windowMs: 60_000,
    limit: 150,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => derivePostAuthRateLimitKey(req, config.mcpServiceKey),
    message: { error: "rate_limit_exceeded", error_description: "Too many requests. Please retry later." },
  });

  // --- MCP Endpoint (protected by dual auth and split pre/post-auth rate limits) ---
  app.post("/mcp", apiKeyAuthMiddleware, ensureAuthenticated, mcpPostAuthLimiter, async (req: Request, res: Response) => {
    let server: ReturnType<typeof createElnoraServer> | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    try {
      if (Array.isArray(req.body)) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: { code: -32600, message: "JSON-RPC batch requests are not supported" },
          id: null,
        });
        return;
      }

      const auth = req.auth;

      const isApiKeyAuth = auth?.extra?.isApiKeyAuth === true;
      const clientId = auth?.clientId || "unknown";
      const scopes = auth?.scopes || [];

      // Retrieve platform token via provider method (not via AuthInfo.extra — CoSAI MCP-T1)
      const platformToken = !isApiKeyAuth && auth?.token ? await provider.getPlatformToken(auth.token) : undefined;

      // Guard against empty/missing platform token
      if (!isApiKeyAuth && !platformToken) {
        res.status(401).json({ error: "invalid_token", error_description: "No platform token available" });
        return;
      }

      // Create per-request API client — API key (from auth.token) or bearer token
      const client = isApiKeyAuth
        ? new ElnoraApiClient(config, { apiKey: auth!.token })
        : new ElnoraApiClient(config, platformToken!);

      const getContext = () => ({ client, clientId, scopes });
      server = createElnoraServer(getContext, { signIn: !isApiKeyAuth });

      // Stateless transport — new transport per request
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on("close", () => {
        transport?.close().catch(() => {});
        server?.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      transport?.close().catch(() => {});
      server?.close().catch(() => {});
      console.error("MCP request error:", error instanceof Error ? error.stack : String(error));
      if (!res.headersSent) {
        res.status(500).json({ error: "internal_error", error_description: "MCP request failed" });
      }
    }
  });

  // GET and DELETE on /mcp return 405 per MCP Streamable HTTP spec (stateless mode)
  app.get("/mcp", (_req, res) => {
    res.status(405).json({ error: "method_not_allowed", error_description: "Stateless server — use POST" });
  });
  app.delete("/mcp", (_req, res) => {
    res.status(405).json({ error: "method_not_allowed", error_description: "Stateless server — sessions not supported" });
  });

  // MCP clients read JSON-RPC errors, not HTML pages: tell them what to do with a too large tool call.
  app.use((err: { type?: string }, req: Request, res: Response, next: NextFunction) => {
    if (err.type !== "entity.too.large" || req.path !== "/mcp") {
      next(err);
      return;
    }
    res.status(413).json({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message:
          "Request is larger than 1 MB. Send files up to about 700 KB inline. For larger files use elnora_files_upload, PUT the bytes to the returned URL, then elnora_files_confirmUpload.",
      },
      id: null,
    });
  });

  return app;
}
