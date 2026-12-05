# Step 06: Neon Production, Hyperdrive, Forced RLS & Transactional MCP Tools

## Architecture Overview
- **Auth & Tenant Context:** Cloudflare D1 (`learn-mcp-step-06-auth`, ID `f58ee45d-190b-4d2c-a912-ff517e1f2396`) backs Better Auth and OAuth (`BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` configured as Worker secrets), resolving the active user, role, and organization (`Ahmed's Company`).
- **Business Data & Pooling:** Neon PostgreSQL (`step-06` branch, with `dev` branch used for local migration and matrix testing) connects through Cloudflare Hyperdrive (`stockroom-step-06-hd`, ID `534b657e19e94fd785e38f159c9f1b79`) with query caching disabled (`--caching-disabled`) so Hyperdrive never serves cached rows across tenant boundaries.
- **Database Access Lifecycle (`src/db.ts`):** Uses `pg` (`Client` per request/operation) wrapped in `forTenant`, opening a transaction, setting `app.tenant_id` transaction-locally (`set_config('app.tenant_id', $1, true)`), executing queries, committing, and cleanly closing the socket.

## Tenant Isolation & Least Privilege
- **Forced Row-Level Security (`0006_row_level_security.sql`):** Enabled and forced (`FORCE ROW LEVEL SECURITY`) across all six business tables (`staging.flat_sales`, `sales.customers`, `sales.categories`, `sales.products`, `sales.orders`, and `sales.order_items`), scoped to `app.tenant_id`.
- **Connector Role Hardening:** The `stockroom_connector` role operates with least privilege, `NOBYPASSRLS`, and `REVOKE TRUNCATE` so runtime connections cannot bypass tenant policies or truncate tables.

## MCP Tools & Verification
- **Exposed Tools (7):** `list_company_members`, `describe_schema`, `compare_designs`, `get_sales_summary`, `list_orders` (with keyset cursor pagination), `answer_business_question`, and `create_order` (transactional write snapshotting product `list_price` into `order_items.unit_price` and validating tenant-owned customer/product references).
- **Automated Test Suite:** `npm test` (Vitest) passed all 31 tests across `test/step06.spec.ts` (16), `test/auth.spec.ts` (8), and `test/rls-matrix.spec.ts` (7) with 0 unhandled errors after resolving `pg-cloudflare` socket teardown.
- **Live Deployment & Client Checks:** Deployed Worker `learn-mcp-step-06` to `https://learn-mcp-step-06.mrahmed42.workers.dev/mcp` (Version `2ebecc20-2c07-4c17-8bc1-c0f097c1bd29`), verified end-to-end tool execution in Claude, and verified live `Ahmed's Company` data (`144` staging rows, `49` orders, `149` order items, `6` customers, `5` categories, `10` products) in MCP Inspector.
