import { InvalidClientMetadataError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { z } from "zod";

const textField = z.string().max(256).optional();
const uriField = z.string().max(2048).optional();
const typeList = z.array(z.string().max(256)).max(10).optional();
const clientMetadataSchema = z.object({
  redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
  token_endpoint_auth_method: textField,
  grant_types: typeList,
  response_types: typeList,
  client_name: textField,
  client_uri: uriField,
  logo_uri: uriField,
  scope: z.string().max(2048).optional(),
  tos_uri: uriField,
  policy_uri: uriField,
  software_id: textField,
  software_version: textField,
});

export function validateClientMetadata(client: unknown, allowHostedClients: boolean) {
  const result = clientMetadataSchema.safeParse(client);
  if (!result.success) {
    throw new InvalidClientMetadataError("Client metadata is missing or exceeds registration limits.");
  }

  const loopbackHosts = ["localhost", "127.0.0.1", "[::1]"];
  for (const uri of result.data.redirect_uris) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new InvalidClientMetadataError("Invalid redirect_uri");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new InvalidClientMetadataError("redirect_uri must use HTTPS");
    }
    if (parsed.username || parsed.password) {
      throw new InvalidClientMetadataError("redirect_uri must not contain userinfo");
    }
    if (parsed.hash) {
      throw new InvalidClientMetadataError("redirect_uri must not contain a fragment");
    }
    if (parsed.protocol === "http:" && !loopbackHosts.includes(parsed.hostname)) {
      throw new InvalidClientMetadataError("HTTP redirect_uri only allowed for localhost");
    }
    if (!allowHostedClients && !loopbackHosts.includes(parsed.hostname)) {
      throw new InvalidClientMetadataError("redirect_uri must be a loopback address");
    }
  }

  return result.data;
}
