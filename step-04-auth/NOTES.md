https://learn-mcp-step-04.mrahmed42.workers.dev/mcp

# Step 04: Auth and Multi-Tenancy Notes

## Project Defence Video

https://youtu.be/ArcY05xYzts?si=qYpqLadWe1zjAPJZ

## Architecture, Better Auth + D1 & Tenant Isolation

- The D1 database `learn-mcp-step-04-auth` stores authentication and identity data, including users, sessions, OAuth clients, organizations, and memberships. The KV namespace `NOTES` stores per-user notes under keys in the form `org:<orgId>:user:<userId>:note:<noteId>`, with listing scoped to the caller's company and user prefix.
- On first sign-in, an automatic personal company is created with the user as `admin`. Every request resolves `userId`, `orgId`, and the user's current `role` from D1; none of these values are accepted from tool inputs. This means membership removal and role changes take effect on the next request. `list_company_members` checks the live role and returns a 403-style error for non-admins.
- Authentication supports CIMD with a DCR fallback. OAuth discovery is exposed through RFC 9728 protected-resource metadata and RFC 8414 authorization-server metadata. Requests to `/mcp` without a valid Bearer token receive a `401` response with a `WWW-Authenticate` header that points clients to the OAuth flow.

## Connect & Sign-In Checklist

- claude.ai: connected to the live MCP endpoint and completed the OAuth sign-in flow.
- Claude Desktop: connected to the live MCP endpoint and completed the OAuth sign-in flow.
- ChatGPT / MCP Inspector: the MCP Inspector was used to verify the custom MCP connector flow against the live OAuth server. Custom MCP connector access on ChatGPT itself was not verified because the available ChatGPT plan does not include custom MCP connectors.

## Security Review & Key Changes

- Token validation: MCP requests require a verified Bearer token, and the tenant context is derived from the verified token rather than client-supplied IDs.
- Redirect URIs: OAuth clients are validated against their registered redirect URIs.
- Secret handling: `.dev.vars` is gitignored and only placeholder values are committed in `.dev.vars.example`; secrets are set locally and through Wrangler for deployments.
- CORS: allowed origins and headers are explicitly configured for the MCP endpoint, including the protocol-version header.
- Safe errors: clients receive clear, recoverable errors without exposing internal implementation details or secrets.
- Configuration: normalizing `BETTER_AUTH_URL` keeps OAuth metadata, redirects, and the public endpoint consistent across environments.
- Cloudflare Workers compatibility: `zod/v4` is aliased so the Worker bundle can resolve the Zod v4 entry point correctly.
- Protocol negotiation: the MCP transport accepts both `2025-11-25` and `2026-07-28`, which restores compatibility with MCP Inspector while keeping the modern protocol path available.
- Optional SSO / Enterprise-Managed Authorization was not implemented.

## Client Verification Screenshots

- `claude.png` and `chatgpt.png` are saved in `step-04-auth/`.
