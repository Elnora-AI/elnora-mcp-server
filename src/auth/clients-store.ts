import crypto from "node:crypto";
import { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { CLIENT_SECRET_TTL_SECONDS } from "../constants.js";
import { validateClientMetadata } from "./client-metadata.js";

/**
 * In-memory OAuth client store supporting Dynamic Client Registration (RFC 7591).
 *
 * For single-instance deployments (ECS). Migrate to Redis/DynamoDB for multi-instance.
 */
export class InMemoryClientsStore implements OAuthRegisteredClientsStore {
  private clients = new Map<string, OAuthClientInformationFull>();
  private allowHostedClients: boolean;

  constructor(allowHostedClients = false) {
    this.allowHostedClients = allowHostedClients;
    // Periodically evict expired clients to prevent unbounded memory growth
    setInterval(() => {
      const now = Math.floor(Date.now() / 1000);
      for (const [id, client] of this.clients) {
        // Public clients have no secret expiry, so use their registration age; this matches the
        // Redis store's key TTL and prevents unbounded in-memory growth.
        const expiresAt = client.client_secret_expires_at
          ?? (client.client_id_issued_at !== undefined ? client.client_id_issued_at + CLIENT_SECRET_TTL_SECONDS : undefined);
        if (expiresAt && expiresAt < now) {
          this.clients.delete(id);
        }
      }
    }, CLIENT_SECRET_TTL_SECONDS * 1000 / 10).unref(); // Run ~every 9 days
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    // Return the client even if expired — the SDK's auth middleware checks
    // client_secret_expires_at itself and returns the correct RFC 7592 error.
    // Per SDK docs: "implementations should NOT delete expired client secrets in-place."
    return this.clients.get(clientId);
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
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

    this.clients.set(clientId, registered);
    return registered;
  }
}
