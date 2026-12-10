https://learn-mcp-step-12.mrahmed42.workers.dev/mcp

# Step 12 Notes — Background Work with Queues

## Live endpoint
- MCP: https://learn-mcp-step-12.mrahmed42.workers.dev/mcp
- Worker: `learn-mcp-step-12` (Cloudflare Workers), redeployed 2026-12-10 (Version ID `d4ad07e2-2001-414d-8409-c9208d4fd6a3`)
- Queues: `order-imports` and `order-imports-dlq` created in the same Cloudflare account.
- Auth: shares the `learn-mcp-step-07-auth` D1 database; `BETTER_AUTH_SECRET` uploaded (64 chars, swept from local `.dev.vars`, no newline, identical to step 11); `BETTER_AUTH_URL` is a var in `wrangler.jsonc`.

## What this step adds
- `bulk_import_orders(csv)` (`src/server.ts` → `startOrderImport` in `src/imports.ts`): parses CSV text, checks the header and size limits, writes a new row to `sales.imports`, then sends one message per batch to the `order-imports` queue and returns the `importId` immediately. Annotated non-read-only, non-destructive, not idempotent, closed-world; counts against the per-user write rate limit via `beginWriteTool`.
- `get_import_status(importId)` (read-only): returns `status`, `isFinished`, `isRefused`, `refusalReason`, `rowsDone`, `rowsFailed`, `batchesDone`, `totalBatches`, a capped row-by-row `failures` sample (up to 20), and a grouped `failureReasons` summary (up to 10 distinct reasons with counts) so an import with many bad rows reads cleanly instead of dumping every row. Scoped to the company (RLS plus an explicit `org_id` filter) **and** the starter's user ID (`started_by_user_id = $3`), so a cross-company **or same-company-other-user** import ID returns nothing (a dedicated test covers the same-company case).
- A Worker `queue()` consumer (`src/index.ts` → `handleQueueBatch`): the same Worker serves `/mcp` and `order-imports`, per the step rule that background work lives with the MCP server.

## Queue configuration (`wrangler.jsonc`)
- Create the queues once per Cloudflare account:
  `npx wrangler queues create order-imports` and `npx wrangler queues create order-imports-dlq`.
- Producer: binding `ORDER_IMPORTS` → queue `order-imports`.
- Consumer: queue `order-imports`, `max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "order-imports-dlq"`.
- `npx wrangler types` emits `ORDER_IMPORTS: Queue` in `worker-configuration.d.ts`. `ServerEnv`/`ImportEnv` keep it optional so unit tests can share the env without a queue; the producer throws a clear `ImportConfigurationError` (`ImportQueueError`-style recoverable message) when the binding is missing.

## CSV limits and message shape
- Limits (`src/imports.ts`): `MAX_IMPORT_ROWS = 500`, `MAX_CSV_BYTES = 64 * 1024`, `BATCH_SIZE = 50`. Required header columns `customer_id, product_id, quantity`; optional `order_date` (`YYYY-MM-DD`, defaults to today in the consumer). Unparseable CSV (unclosed quote, empty, duplicate/unknown/missing columns, too many rows/bytes) is rejected at the tool before anything is queued.
- Message body `ImportQueueMessage`: `{ kind: "order_import_batch", envelope: TenantEnvelope, importId, batchIndex, totalBatches, rows }`. The tenant envelope carries `orgId`/`userId`/`requestId`; the consumer re-checks authority from it, never from the tool input.

## Idempotent consumer
- Before doing work the consumer re-checks the **starter's current** membership and role in D1 (`resolveImportAuthority`, a LEFT JOIN of `member` and `tenant_routing`). If the user was removed or demoted (role not in `IMPORT_ALLOWED_ROLES = owner|admin|member`), it marks the import `refused` with a clear reason via `markImportRefused` and **acks** — a permanent failure is never retried.
- `withTenant` wraps each batch in one transaction. The batch is claimed exactly once with `INSERT INTO sales.import_batches ... ON CONFLICT DO NOTHING RETURNING batch_index`; a redelivery finds the row already present and no-ops, so orders and counters are never applied twice.
- Each row is claimed once in `sales.import_rows` by `(org_id, import_id, row_number)` with `ON CONFLICT ... DO NOTHING RETURNING row_number`, before the order is written; a redelivery or an overlapping batch skips a row already recorded and never double-counts it.
- Orders use a deterministic `order_id` of `IMP-<importId>-R<rowNumber>`, and both the order and its line use `ON CONFLICT ... DO NOTHING`, so even a partially applied batch replays safely.
- Per-row validation (unknown `customer_id`/`product_id`, quantity not a positive whole number, bad date) is recorded in `sales.import_failures` and counted, not thrown. A bad row never fails the batch.
- Final status when the claimed-batch count reaches `total_batches`: `completed_with_errors` if `rows_failed > 0`, else `completed`; otherwise `processing`.
- `handleQueueBatch` acks malformed/poison messages, and on a genuine database error calls `message.retry()`; after `max_retries` Cloudflare moves it to `order-imports-dlq`.
- Every write runs inside the tenant transaction with `set_config('app.tenant_id', ..., true)`, and the KV/DO/log naming rules from earlier steps are unchanged.

## Neon migration `db/migrations/0012_order_imports.sql` (additive only)
- New tables in `sales`: `imports` (job metadata + counters, `status` CHECK over `queued|processing|completed|completed_with_errors|refused`), `import_batches` (one row per processed batch), `import_failures` (per-row reason + raw row), both child tables `ON DELETE CASCADE` to `imports`.
- `GRANT SELECT, INSERT, UPDATE` to `stockroom_connector`; `REVOKE TRUNCATE` from the connector and PUBLIC (TRUNCATE ignores RLS).
- `ENABLE` + `FORCE` row-level security on all three tables, each with a `tenant_isolation` policy that has both `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)::text`.
- No existing table, row or policy is changed. Existing `SELECT` on customers/products and `INSERT` on orders/order_items (from migration 0006) are reused by the consumer.

## Neon migration `db/migrations/0013_import_rows.sql` (additive only)
- New table `sales.import_rows` keyed by `(org_id, import_id, row_number)`, the per-row idempotency key, with `status` (`imported|failed`), `order_id`, `reason`, `raw_row` and a `CHECK` that an imported row has an `order_id` and a failed row has a `reason`. It `ON DELETE CASCADE`s to `sales.imports`.
- Same least-privilege `GRANT SELECT, INSERT, UPDATE` to `stockroom_connector`, `REVOKE TRUNCATE`, and `ENABLE` + `FORCE` row-level security with a `tenant_isolation` policy (`USING` and `WITH CHECK`).
- Additive only: 0012's three tables and all existing business tables/rows are untouched.

## Incident: queue consumer retrying forever on a missing table (2026-12-10)
- **Symptom:** `npx wrangler tail` showed `(error) Order import batch failed; it will be retried error` on every `order-imports` batch. Imports stayed at `status = 'queued'` with `batchesDone: 0`.
- **Root cause:** migration `0013_import_rows.sql` had **never been applied** to the active shared (`HYPERDRIVE`) or enterprise (`HYPERDRIVE_ENTERPRISE`) Neon databases. `schema_migrations` stopped at `0012_order_imports.sql`, and `sales.import_rows` did not exist. The consumer's first write to that table failed with Postgres `42P01 relation "sales.import_rows" does not exist`, so the whole `withTenant` transaction rolled back (including the `import_batches` claim), leaving the import queued. The old catch block logged only `error.name` (`"Error"`), which hid the real SQL error and made it look like a transient retry.
- **Fix:** applied the existing, additive `0013_import_rows.sql` to both Neon branches with `npm run db:migrate:all` (no new branch, no data change), and made the `queue()` consumer log the full error: name, message, Postgres SQLSTATE `code`, `detail`, a repair `hint` for `42P01/42703/42501/42883`, the stack, and the `importId`/`batchIndex`/`orgId`/`userId`/`requestId` of the failed batch (`describeQueueError` in `src/imports.ts`).
- **After the fix:** `sales.import_rows` exists on both branches (8 expected columns), `ENABLE` + `FORCE` RLS and the `tenant_isolation` policy are present, and `0013_import_rows.sql` is recorded in `schema_migrations`. Existing table row counts were unchanged (`sales.orders` 153 shared / 96 enterprise, `order_items` 456 / 296, customers 20 / 12, products 35 / 23).
- **Stuck imports:** two imports created before the fix (`cf46d804-…` 8 rows, `d4e2abfb-…` 9 rows) remain `queued`; their queue messages already exhausted `max_retries` and sit in `order-imports-dlq`, and the CSV rows were never stored, so they cannot be replayed. Re-run those two CSVs after the fix (new imports work normally).


- D1 auth DB `learn-mcp-step-07-auth` (`71228bbd-1a46-45f4-8e18-b304b7ed2dc4`), identical `BETTER_AUTH_SECRET`.
- Hyperdrive `HYPERDRIVE` (`bd7a90309d424dfab9b89f212b3b84c4`) and `HYPERDRIVE_ENTERPRISE` (`e8376243fe1446879e9ae686bafe6206`), KV `TENANT_KV` (`58b528b52f9e487aa0c0c86912fd0462`), Durable Object `USER_STATE`/`UserState`, and the `AI` binding.
- All source, tests, scripts, migrations and widget code, then extended only for this step.

### Deviation: Neon branch
The step README asks for a new Neon branch `step-12` copied from step 11. This build reused the existing step-08 shared/enterprise Neon branches and Hyperdrive configs instead, the same deviation documented in step 11: no Neon API credentials were available here to create and wire a branch, and all steps 08–12 already share these branches/Hyperdrive configs to stay within the Neon free-plan branch limit. This is non-destructive — migration 0012 only adds three new tables and touches no existing data. Wire a dedicated `step-12` branch before final submission if you have Neon access.

## Verification results
- Widget/asset build: `npm run build:widgets` PASS and every bundle is non-empty — `dist/widgets/order-form.html` (834,047 B), `orders-table.html` (830,614 B), `sales-chart.html` (829,391 B); `src/generated/widget-html.ts` 2,619,172 B.
- `npm run typecheck` PASS: `wrangler types` regenerated `worker-configuration.d.ts` (incl. `ORDER_IMPORTS: Queue`) and `tsc` reported 0 errors.
- Full suite: `npm test` PASS — 17 files passed, 1 skipped, **147/147 tests**. This includes all unit, integration and tenancy tests. (The 6 failures seen on the first run were test-harness wiring only: `retrieval.spec.ts`, `skills.spec.ts`, `live-databases.spec.ts` and `live-shared-rls.spec.ts` passed `globalThis.USER_STATE`/none instead of the real binding. They now import `env as workerEnv` from `cloudflare:workers` and pass `workerEnv.USER_STATE`; no production code was changed for this.)
- Import tests PASS (26): `tests/unit/imports.spec.ts` (CSV parse: BOM/CRLF/quoted fields/optional and missing `order_date`/unknown/duplicate columns/unclosed quote/empty/row limit/byte limit; `toBatches`; `isImportQueueMessage` accept+reject; `describeQueueError` keeps name/message/stack and surfaces SQLSTATE `42P01` with a migration hint) and `tests/integration/import-tools.spec.ts` (tool annotations; producer via MCP then consumer to completion with the tenant envelope on each message; idempotent redelivery; bad rows → `completed_with_errors`; removed member and demoted role → `refused` + ack; mid-import removal with two batches, where batch 0 imports then batch 1 is refused and acked; cross-tenant status returns null and a forged envelope writes nothing; **same-company different-user status returns null**; **many failures grouped by reason with the per-row sample capped**; transient DB error → retry, then success on redelivery).
  - The integration test uses a transactional in-memory `ImportRecorder implements Queryable` that snapshots on `BEGIN` and restores on `ROLLBACK`, so a mid-batch failure exercises the real `withTenant` rollback path.
- Migration: `0012_order_imports.sql` was already applied. `0013_import_rows.sql` was **missing** from both branches and is now applied with `npm run db:migrate:all` to the shared **and** enterprise branches; it is additive only and changes no existing table or row (verified by `schema_migrations`, the new `sales.import_rows` columns/RLS/policy, and unchanged row counts on the existing sales tables).
- Deploy: `npm run deploy` OK, Worker startup 637 ms, uploaded 8,584.07 KiB / 1,704.04 KiB gzip; Version ID `d4ad07e2-2001-414d-8409-c9208d4fd6a3`. Bindings: `ORDER_IMPORTS (order-imports)` producer + consumer, `USER_STATE`, `TENANT_KV`, `DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, and `BETTER_AUTH_URL` as a var. `BETTER_AUTH_SECRET` is still present as `secret_text` (`wrangler secret list`), set from `.dev.vars` with no surrounding quotes/newline.
- Live checks (post-deploy): `GET /` 200, `/login` 200, `/consent` 200, `/.well-known/oauth-protected-resource` 200 (resource `https://learn-mcp-step-12.mrahmed42.workers.dev/mcp`), `/.well-known/oauth-authorization-server` 200 (issuer = the Worker URL, so `BETTER_AUTH_URL` is clean), `/api/auth/get-session` 200 `null` (auth initialised with the secret), `GET /mcp` without a token → 401 with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-12.mrahmed42.workers.dev/.well-known/oauth-protected-resource/mcp"`.

## Client observations
- The client-facing auth surface is correct on the deployed Worker: protected-resource and authorization-server metadata both point at `https://learn-mcp-step-12.mrahmed42.workers.dev`, `/mcp` challenges an unauthenticated GET with a bearer 401, and CORS headers are present on every route (needed by the MCP Apps widgets iframe).
- `get_import_status` is a read-only, no-argument-beyond-`importId` tool, so a client cannot widen it to another company or another user; the same-company-other-user test proves the scoping holds even inside one tenant.
- The in-app Claude and ChatGPT import pass (valid CSV, a CSV with a couple of bad rows, then `get_import_status` → `completed` / `completed_with_errors` with reasons, and the widget cards) still has to be run by the learner in their own clients: this session could verify the HTTP/OAuth surface and the automated tests, but cannot drive the Claude/ChatGPT UI or capture `claude.png` / `chatgpt.png`.

## Looking ahead: how `bulk_import_orders` would work with file uploads
In this step the CSV travels as text inside the tool call, so it passes through the model's context and is capped at 64 KB / 500 rows. To upload larger files, `bulk_import_orders` would instead **not receive the bytes at all**. It would:
1. Create the `sales.imports` record as today, then mint a short-lived **pre-signed `PUT` URL** for a Cloudflare **R2** bucket (bound in `wrangler.jsonc`) at a tenant-scoped key `org:<orgId>:imports/<importId>.csv`, built from the verified company ID — never from tool input.
2. Return that upload target (URL + required headers + expiry) to the client instead of the `importId` alone, and the client `PUT`s the file directly over HTTPS, so the bytes bypass the model context entirely.
3. Enqueue the same `order-imports` batch messages once the upload completes (or have the tool enqueue after a client callback/`input_required` step). The consumer downloads the object from R2 using `org:<orgId>:…`, re-checks that the import belongs to that company and starter, then runs the existing validation, per-row `import_rows` claim and idempotent order writes unchanged.
4. Enforce a per-object size limit and lifecycle rule so abandoned uploads expire. Row/byte limits and the idempotent consumer stay; only the transport changes. RLS/tenant scoping is unaffected because the object key is built from the same verified `orgId`.

## Remaining manual steps (learner)
1. Re-run the two CSVs behind the pre-fix stuck imports (`cf46d804-…`, `d4e2abfb-…`); their messages are already in `order-imports-dlq`, so they will not resume on their own. New imports after the 0013 migration work normally.
2. Test locally with the MCP Inspector against `/mcp` if desired (bad rows should report, not fail the batch).
3. In Claude and ChatGPT: import a small valid CSV, import one with a couple of bad rows, and call `get_import_status` to show `completed` / `completed_with_errors` with reasons.
4. Save `claude.png` and `chatgpt.png` in this step folder, then tag `step-12-done` and push from GitHub Desktop.

## Cloudflare dashboard
- Worker → `learn-mcp-step-12` → **Queues** → `order-imports` shows produced and consumed messages; `order-imports-dlq` shows any messages that exhausted `max_retries: 3` (it currently holds the two pre-fix batches described above).
