import axios, { AxiosInstance, AxiosError, AxiosRequestConfig, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { Readable } from "node:stream";
import { ElnoraConfig } from "../types.js";
import { REQUEST_TIMEOUT_MS, LONG_REQUEST_TIMEOUT_MS } from "../constants.js";

/** Default maximum bytes buffered into memory by MCP download helpers (OOM DoS guard). */
const DEFAULT_MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;

/** Maximum bytes read from the body of a refused download. */
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export interface BoundedBytesResult {
  data: Buffer;
  contentType: string;
  headers: Record<string, string>;
  exceededLimit: boolean;
  sizeBytes: number;
}

async function readStreamBounded(
  stream: Readable,
  headers: Record<string, string>,
  maxBytes: number,
): Promise<{ data: Buffer; exceededLimit: boolean; sizeBytes: number }> {
  const declaredLen = Number.parseInt(headers["content-length"] ?? "", 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    stream.on("error", () => {});
    stream.destroy();
    return { data: Buffer.alloc(0), exceededLimit: true, sizeBytes: declaredLen };
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    stream.on("data", (chunk: Buffer | Uint8Array | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.byteLength;
      if (received > maxBytes) {
        settled = true;
        stream.destroy();
        resolve({ data: Buffer.alloc(0), exceededLimit: true, sizeBytes: received });
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ data: Buffer.concat(chunks, received), exceededLimit: false, sizeBytes: received });
    });
    stream.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/** A refused stream request has an unread stream as its body. Read it, so the reason is not lost. */
async function readErrorBody(error: unknown): Promise<void> {
  const response = axios.isAxiosError(error) ? error.response : undefined;
  if (!(response?.data instanceof Readable)) return;
  let text = "";
  try {
    text = (await readStreamBounded(response.data, {}, MAX_ERROR_BODY_BYTES)).data.toString("utf8");
    response.data = JSON.parse(text);
  } catch {
    response.data = text;
  }
}

/** axios gives "" for a 204. Callers write `result ?? fallback`, which needs null. */
const bodyOf = <T>(response: AxiosResponse<T>): T => (response.status === 204 ? (null as T) : response.data);

/** Minimum milliseconds between requests (prevents accidental DoS). */
const THROTTLE_MS = 100;

/** Maximum retries on 429 rate limit responses. */
const MAX_RETRIES = 3;

/** Base delay for exponential backoff (ms). Doubles each retry: 1s, 2s, 4s. */
const BACKOFF_BASE_MS = 1000;

/**
 * Allowed API hostnames. Requests to any other host are blocked (SSRF prevention).
 * Localhost is allowed in development only.
 */
const ALLOWED_HOSTNAMES = new Set(["platform.elnora.ai"]);
const DEV_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);

export class ElnoraApiClient {
  private client: AxiosInstance;
  private originUrl: string;
  private orgId?: string;
  private lastRequestTime = 0;
  private failOnRateLimit = false;

  constructor(config: Pick<ElnoraConfig, "apiUrl">, auth: string | { apiKey: string }) {
    // Validate base URL hostname (SSRF prevention — CoSAI MCP-T7)
    const parsed = new URL(config.apiUrl);
    this.validateHostname(parsed.hostname);
    // Block URL userinfo (user:pass@host) — potential credential leak
    if (parsed.username || parsed.password) {
      throw new Error("API URL must not contain credentials in the URL.");
    }

    this.originUrl = parsed.origin;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    if (typeof auth === "string") {
      // Bearer token (OAuth flow)
      headers["Authorization"] = `Bearer ${auth}`;
    } else {
      // API key (direct auth)
      headers["X-API-Key"] = auth.apiKey;
    }

    this.client = axios.create({
      baseURL: config.apiUrl,
      timeout: REQUEST_TIMEOUT_MS,
      headers,
      // SSRF: limit redirects to same-origin only
      maxRedirects: 3,
      beforeRedirect: (options: Record<string, unknown>) => {
        const redirectUrl = new URL(options.href as string);
        if (redirectUrl.origin !== this.originUrl) {
          throw new Error(`Blocked redirect to untrusted origin: ${redirectUrl.origin}`);
        }
      },
    });
  }

  // --- Hostname validation ---

  private validateHostname(hostname: string): void {
    if (ALLOWED_HOSTNAMES.has(hostname)) return;
    const env = process.env.NODE_ENV;
    if (DEV_HOSTNAMES.has(hostname) && env !== "production") return;
    // Allow test hostnames in test/development environments
    if (env === "test" || env === "development") return;
    throw new Error(`Blocked request to untrusted host: ${hostname}. Only ${[...ALLOWED_HOSTNAMES].join(", ")} allowed.`);
  }

  // --- Org context ---

  /** Set the organization context for subsequent requests (adds X-Organization-Id header). */
  setOrgContext(orgId: string): void {
    this.orgId = orgId;
  }

  private get orgHeaders(): Record<string, string> {
    if (this.orgId) return { "X-Organization-Id": this.orgId };
    return {};
  }

  // --- Throttle ---

  /** Enforce minimum delay between requests to prevent accidental DoS. */
  private async throttle(): Promise<void> {
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < THROTTLE_MS) {
      await new Promise((resolve) => setTimeout(resolve, THROTTLE_MS - elapsed));
    }
    this.lastRequestTime = Date.now();
  }

  // --- Retry with exponential backoff ---

  /** Do not wait and retry after a 429. For tools that send many requests in one call. */
  stopOnRateLimit(): void {
    this.failOnRateLimit = true;
  }

  /**
   * Execute a request function with automatic retry on 429 rate limit.
   * Respects Retry-After header when present. After `stopOnRateLimit` the 429 is thrown at once.
   */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        await this.throttle();
        return await fn();
      } catch (error) {
        lastError = error;
        if (!axios.isAxiosError(error) || error.response?.status !== 429) {
          throw error; // Not a rate limit — don't retry
        }
        if (this.failOnRateLimit || attempt === MAX_RETRIES) break;

        // Calculate delay: use Retry-After header or exponential backoff
        const retryAfter = error.response?.headers?.["retry-after"];
        let delayMs: number;
        if (retryAfter) {
          const parsed = parseInt(retryAfter, 10);
          delayMs = isNaN(parsed) ? BACKOFF_BASE_MS * Math.pow(2, attempt) : parsed * 1000;
        } else {
          delayMs = BACKOFF_BASE_MS * Math.pow(2, attempt); // 1s, 2s, 4s
        }

        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  private validatePath(path: string): void {
    if (!path.startsWith("/") || path.startsWith("//") || /[?#\\]|%2e|%2f|%5c/i.test(path) ||
        new URL(path, this.originUrl).pathname !== path) {
      throw new Error("Invalid Platform API path.");
    }
  }

  // --- Generic HTTP helpers (used by tools) ---

  async get<T = unknown>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
    this.validatePath(path);
    const cleaned: Record<string, string | number> = {};
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.client.get<T>(path, { params: cleaned, headers: this.orgHeaders });
      return bodyOf(response);
    });
  }

  async post<T = unknown>(
    path: string,
    body?: unknown,
    options?: { timeout?: number; params?: Record<string, string | number | boolean | undefined> },
  ): Promise<T> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (options?.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.client.post<T>(path, body, {
        ...(options?.timeout ? { timeout: options.timeout } : {}),
        ...(Object.keys(cleaned).length > 0 ? { params: cleaned } : {}),
        headers: this.orgHeaders,
      });
      return bodyOf(response);
    });
  }

  async put<T = unknown>(
    path: string,
    body?: unknown,
    options?: { params?: Record<string, string | number | boolean | undefined> },
  ): Promise<T> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (options?.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.client.put<T>(path, body, {
        ...(Object.keys(cleaned).length > 0 ? { params: cleaned } : {}),
        headers: this.orgHeaders,
      });
      return bodyOf(response);
    });
  }

  async patch<T = unknown>(
    path: string,
    body?: unknown,
    options?: { params?: Record<string, string | number | boolean | undefined> },
  ): Promise<T> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (options?.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.client.patch<T>(path, body, {
        ...(Object.keys(cleaned).length > 0 ? { params: cleaned } : {}),
        headers: this.orgHeaders,
      });
      return bodyOf(response);
    });
  }

  async del<T = unknown>(
    path: string,
    options?: { params?: Record<string, string | number | boolean | undefined> },
  ): Promise<T> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (options?.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.client.delete<T>(path, {
        ...(Object.keys(cleaned).length > 0 ? { params: cleaned } : {}),
        headers: this.orgHeaders,
      });
      return bodyOf(response);
    });
  }

  private async getStream(path: string, config: AxiosRequestConfig): Promise<AxiosResponse<Readable>> {
    try {
      return await this.client.get<Readable>(path, config);
    } catch (error) {
      await readErrorBody(error);
      throw error;
    }
  }

  /**
   * Binary-safe bounded GET returning raw bytes + headers without buffering unbounded bodies into RAM.
   * Aborts early with `exceededLimit: true` when Content-Length or streamed bytes exceed `maxBytes`.
   */
  async getBytes(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  ): Promise<BoundedBytesResult> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.getStream(path, {
        params: cleaned,
        headers: { ...this.orgHeaders, Accept: "*/*" },
        responseType: "stream",
        timeout: LONG_REQUEST_TIMEOUT_MS,
      });
      const contentType = String(response.headers["content-type"] ?? "application/octet-stream");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      const { data, exceededLimit, sizeBytes } = await readStreamBounded(response.data, headers, maxBytes);
      return { data, contentType, headers, exceededLimit, sizeBytes };
    });
  }

  private validateTrustedStorageUrl(storageUrl: string): void {
    const parsed = new URL(storageUrl);
    if (parsed.username || parsed.password) {
      throw new Error("Storage URL must not contain userinfo.");
    }
    const env = process.env.NODE_ENV;
    const isDevLocal = DEV_HOSTNAMES.has(parsed.hostname) && env !== "production";
    const isAllowedStorage =
      parsed.protocol === "https:" &&
      (parsed.hostname.endsWith(".amazonaws.com") ||
        parsed.hostname === "storage.googleapis.com" ||
        parsed.hostname.endsWith(".storage.googleapis.com") ||
        parsed.hostname.endsWith(".blob.core.windows.net"));
    if (!isAllowedStorage && !isDevLocal) {
      throw new Error(`Blocked transfer to untrusted storage host: ${parsed.hostname}`);
    }
  }

  /**
   * Bounded GET of a presigned storage link. Uses plain axios, because `this.client` carries the
   * platform credential. The link is a secret, so no error message may contain it.
   */
  async getPresignedBytes(url: string, maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES): Promise<BoundedBytesResult> {
    this.validateTrustedStorageUrl(url);
    try {
      const response = await axios.get<Readable>(url, {
        responseType: "stream",
        timeout: LONG_REQUEST_TIMEOUT_MS,
        maxRedirects: 0,
        headers: { Accept: "*/*" },
      });
      const contentType = String(response.headers["content-type"] ?? "application/octet-stream");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      const { data, exceededLimit, sizeBytes } = await readStreamBounded(response.data, headers, maxBytes);
      return { data, contentType, headers, exceededLimit, sizeBytes };
    } catch (error) {
      const response = axios.isAxiosError(error) ? error.response : undefined;
      if (response?.data instanceof Readable) response.data.on("error", () => {}).destroy();
      throw new Error(response ? `Storage download failed with HTTP ${response.status}` : "Storage download failed");
    }
  }

  /**
   * Binary-safe bounded GET for endpoints that return a 302 redirect to a presigned storage URL
   * (e.g. GET /organizations/{orgId}/exports/{jobId}/download). Never forwards platform credentials
   * to the storage host, enforces the trusted storage allowlist, and aborts streams > `maxBytes`.
   */
  async getBytesFollowingTrustedStorageRedirect(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  ): Promise<BoundedBytesResult> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.getStream(path, {
        params: cleaned,
        headers: { ...this.orgHeaders, Accept: "*/*" },
        responseType: "stream",
        timeout: LONG_REQUEST_TIMEOUT_MS,
        maxRedirects: 0,
        validateStatus: (status) => (status >= 200 && status < 300) || status === 302 || status === 303 || status === 307,
      });

      if (response.status >= 300 && response.status < 400) {
        response.data.on("error", () => {});
        response.data.destroy();
        const location = typeof response.headers["location"] === "string" ? response.headers["location"] : "";
        if (!location) {
          throw new Error("Export redirect response was missing a Location header.");
        }
        return this.getPresignedBytes(new URL(location, this.originUrl).toString(), maxBytes);
      }

      const contentType = String(response.headers["content-type"] ?? "application/octet-stream");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      const { data, exceededLimit, sizeBytes } = await readStreamBounded(response.data, headers, maxBytes);
      return { data, contentType, headers, exceededLimit, sizeBytes };
    });
  }

  /** Upload raw bytes to a validated presigned storage URL (never attaches platform API credentials). */
  async putPresignedBytes(uploadUrl: string, bytes: Buffer, contentType: string): Promise<void> {
    this.validateTrustedStorageUrl(uploadUrl);
    const res = await axios.put(uploadUrl, bytes, {
      headers: { "Content-Type": contentType },
      timeout: LONG_REQUEST_TIMEOUT_MS,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Presigned upload failed with HTTP ${res.status}`);
    }
  }

  /** GET returning both parsed data and response headers (e.g. X-Total-Count, X-Truncated). */
  async getWithHeaders<T = unknown>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
  ): Promise<{ data: T; headers: Record<string, string> }> {
    this.validatePath(path);
    const cleaned: Record<string, string | number | boolean> = {};
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    return this.withRetry(async () => {
      const response = await this.client.get<T>(path, { params: cleaned, headers: this.orgHeaders });
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      return { data: response.data, headers };
    });
  }

  /** Hit root-level /health (not under /api/v1). */
  async healthCheck(): Promise<unknown> {
    return this.withRetry(async () => {
      const response = await this.client.get<unknown>(`${this.originUrl}/health`, { timeout: REQUEST_TIMEOUT_MS });
      return response.data;
    });
  }

  // --- Convenience methods used by tool handlers ---

  async sendMessage(taskId: string, content: string, fileIds?: string[], clientTimeZone?: string): Promise<unknown> {
    const body: Record<string, unknown> = { content };
    if (clientTimeZone) body.clientTimeZone = clientTimeZone;
    if (fileIds && fileIds.length > 0) {
      body.referencedFileIds = fileIds;
    }
    return this.post(`/tasks/${taskId}/messages`, body, { timeout: LONG_REQUEST_TIMEOUT_MS });
  }

  async uploadFile(name: string, content: string, fileType?: string): Promise<unknown> {
    return this.post("/files/content", { name, content, fileType: fileType || "text/markdown" });
  }
}
