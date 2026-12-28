import crypto from "node:crypto";
import { Redis } from "ioredis";
import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { CLIENT_SECRET_TTL_SECONDS } from "../constants.js";
import { logAuthEvent } from "../middleware/tool-logging.js";
import { validateClientMetadata } from "./client-metadata.js";

const PREFIX_CLIENT = "elnora:mcp:client:";

/**
 * Redis-backed OAuth client store supporting Dynamic Client Registration (RFC 7591).
 *
 * Persists client registrations across server restarts via Redis.
 * Key layout: elnora:mcp:client:{clientId} → JSON OAuthClientInformationFull (90-day TTL)
 */
export class RedisClientsStore implements OAuthRegisteredClientsStore {
  private redis: Redis;
  private allowHostedClients: boolean;

  constructor(redisUrl: string, allowHostedClients = false) {
    this.allowHostedClients = allowHostedClients;
    this.redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      retryStrategy(times: number) {
        return Math.min(times * 100, 5000);
      },
      enableReadyCheck: true,
      lazyConnect: false,
    });
  }

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const data = await this.redis.get(`${PREFIX_CLIENT}${clientId}`).catch(() => {
      logAuthEvent("client_store_unavailable", "unknown");
      // Any other error becomes a server_error, on which the MCP client library opens a new browser sign-in.
      throw new TemporarilyUnavailableError("Client lookup unavailable, please retry");
    });
    return data ? JSON.parse(data) : undefined;
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): Promise<OAuthClientInformationFull> {
    const metadata = validateClientMetadata(client, this.allowHostedClients);

    const clientId = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const publicClient = metadata.token_endpoint_auth_method === "none";
    const clientSecret = publicClient ? undefined : crypto.randomBytes(32).toString("base64url");

    const registered: OAuthClientInformationFull = {
      ...metadata,
      client_id: clientId,
      client_id_issued_at: now,
      ...(clientSecret
        ? { client_secret: clientSecret, client_secret_expires_at: now + CLIENT_SECRET_TTL_SECONDS }
        : {}),
    };

    await this.redis.set(
      `${PREFIX_CLIENT}${clientId}`,
      JSON.stringify(registered),
      "EX",
      CLIENT_SECRET_TTL_SECONDS,
    );

    return registered;
  }

  async ping(): Promise<void> {
    const result = await this.redis.ping();
    if (result !== "PONG") {
      throw new Error(`Redis ping failed: ${result}`);
    }
  }

  async disconnect(): Promise<void> {
    await this.redis.quit();
  }
}
