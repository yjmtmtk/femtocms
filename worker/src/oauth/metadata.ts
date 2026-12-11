// OAuth 2.1 discovery for MCP: the protected resource is `<origin>/mcp`, and the Worker's own origin is its authorization server.

/** RFC 9728: served at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`. */
export const protectedResourceMetadata = (origin: string) => ({
  resource: `${origin}/mcp`,
  authorization_servers: [origin],
});

/** RFC 8414: served at `/.well-known/oauth-authorization-server`. Codes with PKCE S256, public clients identified by CIMD. */
export const authorizationServerMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
});

/** The `WWW-Authenticate` value of a 401 from `/mcp`: it tells an MCP client where discovery starts. */
export const mcpChallenge = (origin: string) =>
  `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;

/**
 * `resource` (RFC 8707) is accepted when absent, the MCP endpoint, or the origin itself (ChatGPT sends the origin),
 * with or without a trailing slash (a user may paste `<origin>/mcp/` as the connector URL). It is still this site.
 */
export const acceptsResource = (origin: string, resource: string | undefined) =>
  resource === undefined || [`${origin}/mcp`, `${origin}/mcp/`, origin, `${origin}/`].includes(resource);
