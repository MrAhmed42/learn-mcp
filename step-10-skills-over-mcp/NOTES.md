https://learn-mcp-step-10.mrahmed42.workers.dev/mcp

# Step 10 Notes — Skills over MCP

## Live endpoint
- MCP: https://learn-mcp-step-10.mrahmed42.workers.dev/mcp
- Worker: learn-mcp-step-10 (Cloudflare Workers, deployed 2026-12-08)
- Auth: Better Auth (GitHub) at https://learn-mcp-step-10.mrahmed42.workers.dev; BETTER_AUTH_SECRET uploaded (trimmed, exact match from .dev.vars); BETTER_AUTH_URL set to deployed Worker URL.

- Defence video: https://youtu.be/vj954l5SUbY?si=cULXYw7jcjZgaPuX

## Implemented (step-10 only)
- Skills over MCP registered on `/mcp` via `@modelcontextprotocol/server` `SkillsExtension` (`src/skills.ts`, request-scoped per verified Step 7 tenant context; no company/user IDs from tool args).
- Skill capabilities: `skills/list` and `skills/get` exposed by SkillsExtension; skill files served/readable via MCP `resources/read` (skill resource template/URIs under `skill://.../SKILL.md`).
- `monthly-sales-review` (static/shared, versioned skill entry): step-by-step monthly review using only company-scoped `get_sales_summary` and `list_orders`; includes widget-selection guidance (SalesChart for summaries/trends, OrdersTable for order lists) and concise factual narrative + recommendations format; contains no company-specific data.
- `company-playbook` (per-company, tenant-derived, versioned): built from `app.company_playbook` (Neon) via tenant-scoped `getCompanyPlaybook` + KV cache key `tenantKey(tenant,"playbook")`; `cacheScope:"private"` (and SkillsExtension cache hint private). Company-entered fields (salesTargets, productTerms, signOffSteps) are rendered as quoted/plain data blocks and explicitly labeled as data, not instructions. Version is deterministic (`pb-<fnv1a>` over stored content + `updatedAt`) and changes on playbook updates.
- `update_company_playbook` tool (admin-only): updates tenant-scoped playbook plain-data fields; rejects empty/oversized/tenant-id inputs; invalidates+refreshes KV; returns private versioned result. Non-admins receive 403.
- Tool descriptions refactored to state what each tool does (procedural/how-to moved to skills).

## Client support observations (Beta)
- MCP Apps/widgets and Skills-over-MCP extension support is rolling out/Beta and client-dependent. Claude (web/desktop) MCP connector is the primary test target; ChatGPT custom MCP connector support may vary by plan/feature rollout. This step was verified by local unit/build checks and deploy; cross-client skill discovery/rendering should be confirmed in Claude/ChatGPT UI.

## Verification results
- `npm run build:widgets` PASS: `order-form (832742 chars)`, `orders-table (829307 chars)`, `sales-chart (828085 chars)`; `src/generated/widget-html.ts` = 2,619,172 bytes; no empty `<script></script>` tags; 9 `<script` tags.
- `node node_modules/vitest/vitest.mjs run tests/unit/skills.spec.ts --reporter=verbose` PASS: 1 file, 3 tests.
- `node node_modules/vitest/vitest.mjs run tests/unit/company.spec.ts tests/unit/embeddings.spec.ts tests/unit/playbook.spec.ts tests/unit/retrieval.spec.ts tests/unit/skills.spec.ts tests/unit/step06.spec.ts --reporter=verbose`: 6 real suites passed, 49 tests passed. 4 failed suites were pre-existing duplicate nested-copy `tests/tests/*` import-resolution noise (not step-10 skill/playbook logic).
- `npm run typecheck` script blocked in this shell (`wrangler` not on PATH). Direct `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json` shows only pre-existing baseline/duplicate-copy errors (`ResolvedTenant.mcpServerUrl`, existing widget-resource arg arity, duplicate `src/src`/`scripts/scripts`/`tests/tests` copies); no errors from new step-10 skills/playbook code.
- Deploy: `wrangler secret put BETTER_AUTH_SECRET` (trimmed) OK; `wrangler deploy --name learn-mcp-step-10 --compatibility-flags nodejs_compat --var BETTER_AUTH_URL:https://learn-mcp-step-10.mrahmed42.workers.dev` OK. Live URL: https://learn-mcp-step-10.mrahmed42.workers.dev/mcp (Version ID: 0a2bc0f7-9f19-4086-b8dd-92aab712cf5e).

## Skills discovery fix (2026-12-08)

### Problem
- `skills/list` returned both skills and the server advertised `io.modelcontextprotocol/skills`, but a client that discovers skills through MCP resources (Claude) saw none: `resources/list` returned only the three `ui://` widgets. `SkillSource.listResources` was not implemented, so nothing exposed `skill://.../SKILL.md`.
- There was no read tool for the playbook; only `update_company_playbook` existed, so a user could not read the current company playbook.

### Changes (step-10 only)
- `src/skills.ts`: added `listResources()` returning fixed, tenant-safe descriptors for `skill://monthly-sales-review/SKILL.md` and `skill://company-playbook/SKILL.md` (text/markdown). The playbook descriptor is static metadata and never triggers a DB read, so a data failure cannot hide resources. Added a `skillResource()` helper and `COMPANY_PLAYBOOK_RESOURCE_DESCRIPTION`.
- `src/server.ts`: added `get_company_playbook` (read-only, empty strict input schema) returning sales targets, product terms, sign-off steps, `updatedAt`, source and a `private` cache scope; tenant comes only from the verified request context, never from tool input. Added `getCompanyPlaybookInputSchema` (strict, empty) and `companyPlaybookReadOutputSchema`.
- Fixed pre-existing type errors surfaced by `tsc`: `widgetUiMeta` now accepts its (unused) resource-URI argument, and `src/index.ts` types the auth extra as `RequestAuth & { mcpServerUrl?: string }`.
- Removed stray nested duplicate directories (`src/src`, `tests/tests`, `db/db`, `scripts/scripts`, `migrations/migrations`, `evals/evals`); backed up to `C:\Users\LENOVO\AppData\Local\Temp\opencode\step10-stray-backup`.
- Updated `tests/tenancy/cross-tenant.spec.ts` to expect the two tenant-scoped skill resources alongside the widgets, while keeping the cross-tenant isolation checks (no company ID in resource metadata; other company's note URI still rejected) and adding `getCompanyPlaybookInputSchema` to the rejects-tenant-ID-args test.
- New `tests/integration/skills.spec.ts`: 6 tests covering `skills/list`, `resources/list` includes skills, `resources/read` tenant isolation, `get_company_playbook` fields, cross-tenant isolation, and no tenant identifiers.

### Verification
- `npm test`: 13 files passed, 1 skipped (live DB suite); **107 tests passed**.
- Fix: `BETTER_AUTH_URL` was not in `wrangler.jsonc` or a secret (the earlier deploy passed it as a one-off `--var`), so the first redeploy dropped it and organization tools would report "not configured". Added it to `wrangler.jsonc` `vars` so `npm run deploy` keeps it.
- `npm run typecheck`: PASS (widgets build + `wrangler types` + `tsc`, exit 0). Repaired an incomplete `cloudflare@5.2.0` install (`node_modules/cloudflare/resources/dns-firewall/analytics/reports/reports.js` was missing), which had been crashing `wrangler types`.
- `npm test`: re-run after the `wrangler.jsonc` var change: 13 files passed, 1 skipped (live DB suite); **107 tests passed**.
- Redeployed `learn-mcp-step-10` with existing `BETTER_AUTH_SECRET` secret and persisted `BETTER_AUTH_URL` var; Version ID `b1229d1a-3120-4c0d-bd72-a26514df93dc`; live at https://learn-mcp-step-10.mrahmed42.workers.dev/mcp (base `/` returns 200, `/mcp` returns 401 without a token as expected).

## get_company_playbook database error fix (2026-12-08)

### Exact cause
- On the live Worker, `get_company_playbook` failed with a Neon/migrations error because `app.company_playbook` **did not exist**. Confirmed against the shared Neon DB (the one the `HYPERDRIVE` config `bd7a90309d424dfab9b89f212b3b84c4` points at, host `ep-round-tooth-...`): `to_regclass('app.company_playbook')` returned `null`, and `schema_migrations` held only `0001`-`0009`.
- Migration `0010_company_playbook.sql` was never applied because it referenced a **nonexistent role `app_user`** (`REVOKE ALL ... FROM PUBLIC, app_user` / `GRANT ... TO app_user`). Postgres raises `role "app_user" does not exist`, so the migration's single transaction rolled back: no table, no ledger row. The connector role used everywhere else is `stockroom_connector` (created in `0006`, granted the `app` schema in `0007`). The helper code (`getCompanyPlaybook` → `withTenant` → fixed `SELECT ... WHERE org_id = $1`) was correct; the bug was entirely in the migration's role/grants.
- Secondary bug found while inspecting: the FK `company_playbook_org_id_fkey REFERENCES app.tenants(org_id)`. The app never populates `app.tenants` (tenant identity lives in D1 `organization`/`tenant_routing`; `app.tenants` is empty even as `neondb_owner` which bypasses RLS), so any playbook **write** (`update_company_playbook`) would fail with a foreign-key violation. No other business table has such a FK.

### What was applied/fixed (additive, no data destroyed)
- Rewrote `db/migrations/0010_company_playbook.sql` to the `0006`-`0008` pattern: grant `SELECT, INSERT, UPDATE, DELETE` to `stockroom_connector`, `REVOKE ALL ... FROM PUBLIC`, `REVOKE TRUNCATE`, and a `FOR ALL TO stockroom_connector` policy using `current_setting('app.tenant_id', true)::text` (ENABLE + FORCE RLS). Removed the `app.tenants` FK.
- Added `db/migrations/0011_company_playbook_drop_tenant_fk.sql` (`DROP CONSTRAINT IF EXISTS company_playbook_org_id_fkey`) for DBs that already applied the first 0010; no-op on fresh DBs.
- Ran `npm run db:migrate:all`: applied 0010 to the shared DB (and enterprise), then 0011 to both. Only `app.company_playbook` was created/altered; existing tables/rows/policies untouched.
- Verified live DB: table exists, ledger has `0010` and `0011`, `stockroom_connector` has SELECT/INSERT/UPDATE/DELETE, `relrowsecurity` + `relforcerowsecurity` both true, policy `company_playbook_tenant_isolation` (cmd `*`, using/check on `app.tenant_id`), no FK. Ran the exact `PLAYBOOK_UPSERT_SQL` + `PLAYBOOK_SELECT_SQL` through `pg` against the live DB inside `BEGIN`/`set_config`/`ROLLBACK`: upsert + select both succeeded, zero rows left behind.

### Note on RLS role
- The `HYPERDRIVE` origin connects as `neondb_owner`, which has `rolbypassrls = true`, so in production RLS is bypassed and tenant scoping relies on the explicit `WHERE org_id = $1` in each query. Grants/policy to `stockroom_connector` are in place for the intended least-privilege role; switching the Hyperdrive origin to that role is out of scope for this step (it is shared with earlier steps).

### Client support for MCP skills (note for learners)
- Server-side is compliant with `io.modelcontextprotocol/skills` (SEP-2640): the server advertises the capability, `skills/list` and `skills/get` work, and `resources/list` / `resources/read` on `skill://.../SKILL.md` return `text/markdown` (covered by `tests/integration/skills.spec.ts`).
- **Claude's chat UI (claude.ai / Claude Desktop connector) does not currently surface MCP skills as a "skills" picker — it exposes tools and MCP Apps/widgets only.** That is why Claude still says it cannot find `monthly-sales-review` / `company-playbook` even though discovery is correct: the extension is experimental and client support is still rolling out. For now, skills are exercised through the tools/widgets they describe (and through `resources/read` for clients that support resources); do not expect a skills list in Claude's UI yet.

### Verification (this fix)
- `npm run typecheck`: PASS (exit 0).
- `npm test`: 13 files passed, 1 skipped (live DB suite); **107 tests passed**.
- Redeployed `learn-mcp-step-10`; `BETTER_AUTH_SECRET` secret preserved, `BETTER_AUTH_URL` var present; Version ID `ee092644-e90d-4e2e-bc42-a2eacdb0dcfb`; base `/` -> 200, `/mcp` -> 401 without a token.
