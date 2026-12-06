https://learn-mcp-step-07.mrahmed42.workers.dev/mcp

## Step 07: Multi-Tenancy — Summary & Verification

- **Hybrid Tenancy Architecture:** Standard organizations share a Neon PostgreSQL database (`HYPERDRIVE`) protected by forced Row-Level Security (`FORCE ROW LEVEL SECURITY` on `app.tenant_id`), while enterprise organizations route to a dedicated Neon database (`HYPERDRIVE_ENTERPRISE`). Both Hyperdrive configurations have query caching disabled so cached reads never cross tenant boundaries.
- **Control-Plane Routing & Auth:** `resolveTenant()` extracts verified user/company claims and re-checks live D1 membership, role, tier, and `tenant_routing` on every request, failing closed on missing or mismatched routing.
- **Tenant-Scoped Settings & Membership Tools:** Added `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, and `remove_member` with Zod schemas, `org:<orgId>:settings` KV cache isolation, and strict admin role gating (`403` on member attempts).
- **Testing & Live Verification:** 66/66 tests passing across unit, integration, offline cross-tenant, and live Neon RLS/isolation suites (`npm test`), verified live via Claude (`claude.png`) and MCP Inspector (`chatgpt.png`).