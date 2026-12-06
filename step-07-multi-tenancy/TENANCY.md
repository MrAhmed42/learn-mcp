# Multi-Tenancy: Architecture Decision Record

- **Status:** Accepted
- **Date:** 2026-12-05
- **Step:** 07
- **Client:** Stockroom
- **Decision owners:** Stockroom FDE (the learner) and Stockroom engineering

## Context

Stockroom sells AI-native back-office software to small distributors and retailers. One deployment of its MCP server must serve many customer companies, called **tenants**. Each company has its own people, roles, settings and business data, and no company may ever see another company's rows.

The business has two kinds of customer:

- Many small distributors on a shared plan, where cost and simple operations matter most.
- One large retailer that insists on its own database and its own sign-in.

Steps 4 to 6 already established the basics: Better Auth puts every user in a company, every business row carries `org_id`, and Neon enforces row-level security (RLS). This record decides how the server isolates those companies at the database layer, how it routes each request to the right database, and where it keeps the routing metadata.

The hard rule throughout is that the company comes only from the verified token. No tool, resource or prompt accepts a company or user ID as input, and no request may choose its own database binding.

## Isolation models compared

The three practical choices are shared schema with RLS, schema per tenant, and database (or Neon project) per tenant.

| Dimension | Shared schema + RLS | Schema per tenant | Database / project per tenant |
| --- | --- | --- | --- |
| **Isolation guarantee** | Strong logical isolation. Every table carries `org_id`, and a policy compares it with the transaction-local `app.tenant_id`. A missing setting fails closed. A missing policy or a table without RLS is a real risk. | Namespace isolation. Each company gets its own PostgreSQL schema with the same tables, and the request sets `search_path` per transaction. A bug that sets the wrong schema can still cross the line, and every schema needs the same policies. | Strongest isolation. Each company gets a separate database, connection string, roles, backups and metrics. A query for one company physically cannot reach another company's database. |
| **Cost at small and medium scale** | Lowest. One Neon database, one set of tables, one Hyperdrive configuration. Adding a tenant adds rows, not infrastructure. | Moderate. One database holds many schemas. Storage and compute are still shared, and schema management adds overhead. | Highest. Each tenant needs its own database or project, connection configuration, migration run and monitoring. This is only economic for customers who pay for it. |
| **Migration complexity** | One migration run changes every tenant at once. The cost is discipline: every new business table must add `org_id`, enable RLS and force a policy in the same migration. | The same migration must run once per schema, with a loop or orchestration step. Drift between schemas is easy to introduce and hard to detect. | The same numbered migration must run across every tenant database, with a record of which version each database has. Orchestration and drift detection are mandatory. |
| **Noisy-neighbour risk** | Highest. All companies share compute, connections and storage, so one heavy tenant can slow the rest. Mitigate with per-company limits, Hyperdrive pooling and a dedicated tier for heavy customers. | Still shared at the database level. A heavy query in one schema can consume the shared database's CPU and connections. Schema-level quotas help a little but are not a hard boundary. | Lowest. A heavy tenant mostly consumes its own database. The control plane still has limits, but business queries do not compete with another tenant's database. |
| **Backups and point-in-time recovery (PITR)** | One backup covers every tenant. Restoring is all-or-nothing, and a point-in-time restore can roll back every company at once. Recovering one tenant usually means restoring to a new branch and extracting that tenant's rows. | One database holds every schema, so backups and PITR are shared. Restoring one schema independently is awkward and risks overwriting another tenant's data. | Per-database backups and PITR. One tenant can be restored without touching another, which is exactly what an enterprise buyer expects. |
| **Compliance and enterprise requirements** | Good enough for many SMBs when the RLS design is documented and tested. Harder to satisfy buyers who demand physical separation, dedicated encryption keys, data residency, or a contractual boundary around their data. | Better than shared tables for data separation, but still one database. It may satisfy some buyers while leaving others unconvinced. | Easiest to defend in procurement. Supports dedicated encryption, data residency, customer-specific retention, separate audit access and a clean "your data is in your database" story. |
| **Operational complexity** | Lowest. One database to monitor, patch, back up and migrate. | Moderate. Many schemas, one database, and per-schema migration and drift checks. | Highest. Many databases, per-tenant provisioning, migration fan-out, backup policies and cost attribution. |
| **Best fit** | Most SMB and mid-market customers who value low cost and simple operations. | Products that need more separation than shared tables but cannot afford one database per tenant. | Enterprise customers who pay for isolation, compliance or their own database. |

The middle option, schema per tenant, adds per-schema migration and `search_path` complexity without giving Stockroom the hard boundary its enterprise buyer is asking for. Stockroom therefore goes from the shared pool directly to a dedicated database for the enterprise tier.

## Decision

Stockroom uses **two tiers behind one router**:

### Shared tier: one Neon database with forced RLS

Standard distributors share one Neon database through the `HYPERDRIVE` binding.

- Every business table in `staging` and `sales` carries `org_id`.
- Every table enables and **forces** row-level security:

  ```sql
  ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
  ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;
  ```

- Each policy compares `org_id` with `current_setting('app.tenant_id', true)`, using both `USING` and `WITH CHECK`:

  ```sql
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text)
  ```

- The Worker connects as `stockroom_connector`, a least-privilege role with `NOBYPASSRLS` and no `TRUNCATE`. The owner connection string (`DATABASE_URL`) is used only by offline migrations and seeds.
- Every tool call opens a transaction, sets the company for that transaction with `set_config('app.tenant_id', $1, true)`, runs its fixed SQL, and commits. The setting is transaction-local, so a pooled connection cannot carry one company's context into another request.
- Hyperdrive query caching stays **off**, because the cache does not see `app.tenant_id` and could otherwise serve one company's rows to another.

### Enterprise tier: a dedicated Neon database with the same rules

The enterprise company gets its own Neon database through the `HYPERDRIVE_ENTERPRISE` binding.

- The database receives the **same numbered migrations** as the shared database: `0001` through `0007` today, and every later migration in order.
- The same `org_id` columns, forced RLS policies, `stockroom_connector` role and transaction-local `app.tenant_id` apply. Isolation does not depend on the tier being trusted; it depends on the same database rules.
- A migration runner applies each pending migration across every tenant database and records the version per database, so a later tenant never silently misses a schema change.
- The enterprise database has its own owner and connector connection strings, its own Hyperdrive configuration, and its own backup and recovery policy.

### One router, no tier awareness in tools

A single tenant router turns the verified tenant context into a database client. Tools call the router and never know whether they reached the shared database or an enterprise database. The router reads the company's binding from the tenant registry, validates it against an allowlist, and returns the matching binding from `env`.

If the registry row is missing, the binding is unknown, or the row does not match the verified company, the router fails closed. It does not fall back to the shared database, because a silent fallback could put an enterprise company's data in the wrong place or send a shared company's request to a database it does not own.

## Tenant registry design

The routing metadata lives in **D1**, next to the Better Auth organization records, not in Neon.

This avoids the circular problem of a **database lookup before the database lookup**: the server cannot ask Neon which database a company uses without already knowing which Neon database to ask. D1 is the control plane; Neon is the data plane. Better Auth already reads D1 on every request to re-check membership, so the router can resolve the binding in the same step.

A minimal registry table looks like this:

```sql
CREATE TABLE tenant_routing (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding TEXT NOT NULL CHECK (
    database_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')
  ),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

- `org_id` is the Better Auth organization ID. It is never taken from tool input; it is read from the verified token and the current membership row.
- `tier` records the commercial tier for limits, reporting and consistency checks. It is not a free-form label.
- `database_binding` is the routing decision. It must be exactly `HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`.
- The table's `CHECK` constraints are a safety net, not the only defence. The router also validates the value against a strict in-code allowlist and denies anything else. It never builds an environment lookup from an untrusted string.
- Provisioning writes the Better Auth organization and its `tenant_routing` row together. If a company exists without a routing row, the server fails closed with a clear error instead of guessing.
- A registry row that says `enterprise` must point at `HYPERDRIVE_ENTERPRISE`, and a `shared` row must point at `HYPERDRIVE`. A mismatch is a configuration error, not a reason to choose one of them silently.

Per-company settings stay in Neon under RLS, with Workers KV as a cache only. Migration `0007` creates `app.tenants` and `app.company_settings` in every database, using the same forced RLS policies and transaction-local `app.tenant_id` as the business tables. `app.tenants` is the business-plane copy of the company's tier and binding; it is not consulted for routing, because D1 must decide which database to open first. Cache keys are built with the tenant helper, for example `org:<orgId>:settings` via `tenantKey(ctx, "settings")`, and any result that depends on the caller is returned with `cacheScope: "private"`. The settings update clears the key, and a short TTL is a backstop. KV never becomes the source of truth.

## Optional per-company single sign-on

The baseline already includes Better Auth's `@better-auth/sso` plugin. Per-company SSO is **optional** and scoped to one organization at a time:

- An enterprise company can link its own OIDC or SAML identity provider to its Better Auth organization. Staff who sign in through that provider land in that company with the appropriate role.
- A shared-tier company can buy the same feature without moving to the enterprise database tier. The two decisions are related but independent: SSO changes how people sign in, while the database binding changes where business rows live.
- A person who belongs to two companies still gets one company per token. Reconnecting as the other company issues a context for that company; no tool switches the company behind an existing token.
- SSO provider configuration lives in the Better Auth D1 tables, not in the Neon business database. Business tables keep only business data and `org_id`.
- SSO is not required for the copied step 06 baseline or for the shared-tier cross-tenant tests. It is an enterprise-readiness feature to add after the core tenant router is working.

## Step 07 tools and what they guarantee

The step adds five tools, all of which take the company and user from the verified token instead of tool input:

- `list_my_companies` reads the D1 `member`, `organization` and `tenant_routing` rows for the signed-in user only. It marks the token's current company and explains that switching companies means reconnecting and choosing that company at sign-in; it never changes the token's company.
- `get_company_settings` reads one row from the caller's Neon database inside `withTenant`, so forced RLS applies. It may serve a KV cache entry under `org:<orgId>:settings`; a cache hit is still scoped to the caller and returns `cacheScope: "private"`.
- `update_company_settings` is admin only. It accepts a three-letter currency, a fiscal year start month and a non-negative sales threshold, writes through the router under the caller's `org_id`, then clears and refreshes the company-scoped KV key.
- `invite_member` is admin only. It uses Better Auth's organization adapter to create an invitation in the caller's organization and never sends email; the caller passes the invitation on through its normal onboarding channel.
- `remove_member` is admin only. It uses the same adapter, refuses to remove the caller's own membership, refuses to remove the last administrator, and deletes the membership from the caller's organization only.

In every case the company is re-checked from the live D1 membership row on each request. Removing or demoting a member therefore takes effect on their next call, even if their token is still valid. The invitation and membership tables stay in D1, the auth database; Neon keeps only business data and settings with `org_id`.

## Consequences

**Positive**

- Most customers get the lowest-cost, simplest-to-operate tier while still having database-enforced isolation.
- The enterprise buyer gets the dedicated database and sign-in separation it asked for, without a second codebase.
- One router and one migration sequence keep the tools free of tier-specific branches.
- The tenant registry lives where membership is already checked, so routing adds no circular database dependency.

**Negative and risks**

- Every new business table must add `org_id`, enable and force RLS, and add a policy in the same migration. A review checklist and tests are mandatory.
- The migration runner must reach every tenant database and keep versions in sync. A missed enterprise database is a silent failure until a query touches the missing column.
- The tenant registry and Better Auth organizations must be provisioned together. A missing or stale row must fail closed.
- The shared tier remains a noisy-neighbour risk. Per-company limits, Hyperdrive pooling and a path to the dedicated tier are part of the design, not an afterthought.
- Backups differ by tier: one all-tenant backup for shared, per-database recovery for enterprise. The runbook must say so.

## Test Results

| Check | Command | Shared tier | Enterprise tier | Date / notes |
| --- | --- | --- | --- | --- |
| Install | `npm install` | Passed | Passed | 2026-12-06; 251 packages audited, 0 vulnerabilities |
| Typecheck | `npm run typecheck` | Passed | Passed | 2026-12-06; `wrangler types && tsc`, no errors; typecheck is tier-independent |
| Unit, auth, tenant-context, cross-tenant and live Neon tests | `npm test` | 66 passed, 0 failed, 0 skipped | 66 passed, 0 failed, 0 skipped | 2026-12-06; 8 test files: 7 passed and 1 empty (0 tests). Passed files: `live-shared-rls.spec.ts`, `live-databases.spec.ts`, `auth.spec.ts`, `cross-tenant.spec.ts`, `tenant-context.spec.ts`, `step06.spec.ts`, `company.spec.ts`. The empty file is `live-database-rls.spec.ts`. All 66 test cases passed, including the 7-test shared-database RLS matrix and the 6-test shared-A vs. dedicated-enterprise-B isolation suite. `fileParallelism: false` keeps the live suites from racing on shared roles, RLS DDL and fixtures |
| Offline cross-tenant suite | `npm test -- tests/tenancy/cross-tenant.spec.ts` | Passed | Passed | 2026-12-06; 7 tests with Company A shared and Company B enterprise fixtures; guessed order, customer and product IDs, identity fields in tool input, token company switching, access after removal, resource URIs, KV note and settings keys |
| Live shared and dedicated cross-tenant suite | `npm test` with live Neon URLs in `.dev.vars` | Passed | Passed | 2026-12-06; 6 tests; seeds A in the shared database and B in the dedicated database, drops the `WHERE` clause, misroutes A to B's database, rejects an unknown `orderId` argument, and proves a B cursor never returns B's order to A |
| Cross-tenant RLS matrix | `npm test` with live Neon URLs in `.dev.vars` | Passed | Passed | 2026-12-06; 7 tests; the suite derives the connector password from the owner connection, so it ran against live Neon with no credential skip |
| Tenant business-plane RLS | `npm test` | 0 tests | 0 tests | `tests/tenancy/live-database-rls.spec.ts` is discovered but registers no cases without explicit `RLS_TEST_CONNECTOR_URL` and `RLS_TEST_ENTERPRISE_CONNECTOR_URL`; it is the one empty/0-test file, not a skipped test |
| Isolation after member removal or demotion | `npm test` | Passed | Passed | `tests/tenancy/tenant-context.spec.ts` and `tests/tenancy/cross-tenant.spec.ts`; the request resolver re-checks membership on every call and the auth integration test drops access after removal |

Notes for the person filling this in:

- Latest full run: 7 test files passed, 1 file was empty (0 tests), 66 tests passed, 0 failed and 0 skipped. Both live Neon suites ran and passed: the 7-test shared-database RLS matrix and the 6-test shared-A vs. dedicated-enterprise-B isolation suite.
- `tests/tenancy/live-shared-rls.spec.ts` and `tests/tenancy/live-databases.spec.ts` need the live owner URLs in `.dev.vars` and derive the connector password from the owner connection when no connector URL is provided.
- `tests/tenancy/live-database-rls.spec.ts` requires explicit `RLS_TEST_CONNECTOR_URL` and `RLS_TEST_ENTERPRISE_CONNECTOR_URL`; without them it registers no test cases, so it shows as an empty/0-test file rather than a pass.
- Run the live suites once against the shared database and once against the dedicated enterprise database. The business-plane suite reads `RLS_TEST_OWNER_URL` / `RLS_TEST_CONNECTOR_URL` for shared and `ENTERPRISE_DATABASE_URL` / `RLS_TEST_ENTERPRISE_CONNECTOR_URL` for enterprise.
- `fileParallelism: false` in `vitest.config.ts` is required: the live files change shared roles and toggle RLS on shared tables, so parallel files race with PostgreSQL `tuple concurrently updated` errors.
- Record failures with the attempt that crossed the line, not just the test name. A cross-tenant leak fails the step outright.

## References

- [Neon: multitenancy](https://neon.com/docs/guides/multitenancy)
- [PostgreSQL: row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [PostgreSQL: schemas](https://www.postgresql.org/docs/current/ddl-schemas.html)
- [Better Auth: organization plugin](https://better-auth.com/docs/plugins/organization)
- [Better Auth: SSO plugin](https://better-auth.com/docs/plugins/sso)
- [Cloudflare Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/)
- [Cloudflare Workers KV](https://developers.cloudflare.com/kv/)
