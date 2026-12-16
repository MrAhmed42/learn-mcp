https://learn-mcp-step-18.mrahmed42.workers.dev/mcp

# Step 18 notes: deploy and cross-client testing

## What this step adds

- `wrangler.jsonc` environments: `dev` (`learn-mcp-step-18-dev`), `staging` (`learn-mcp-step-18-staging`), `production` (`learn-mcp-step-18`) with per-env `BETTER_AUTH_URL`/`APP_ENV` and per-env Workflow names (`generate_sales_report_step18_*`) so no earlier step Worker/run is touched.
- Reused bindings (no new Neon branch, no DB changes): D1 `learn-mcp-step-07-auth` (71228bbd-...), Hyperdrive shared `bd7a9030...` + enterprise `e8376243...` (caching disabled as before), KV `58b528b5...`, DO `USER_STATE`, Queues `order-imports` producer + `stockroom-events` producer, AI binding.
- npm scripts: `deploy:dev`, `deploy:staging`, `deploy:production` (`deploy` = production). Widget build runs before deploy.
- CI/CD: `.github/workflows/step-18-deploy.yml` runs typecheck + full tests (includes cross-tenant isolation) + widget bundle sanity + `evals:dry` on push/PR; on `main` push deploys staging, runs automated evals against staging (MCP connector) as a gate, then requires manual approval (GitHub `production` environment) before production deploy. Smoke-checks `/api/auth/ok` after deploys.
- Release/rollback: `RELEASE_CHECKLIST.md` (versioning, changelog, gradual rollout, rollback, post-release checks) and a practice rollback record below.
- Cross-client manual plan: `TEST_PLAN.md` (claude.ai/Desktop/ChatGPT, tools + confirmation guards + widget/JSON fallback). `OBSERVABILITY.md` documents logs/traces.

## Environments / secrets (per env, never committed)

Set per Worker environment with Wrangler (values trimmed, no trailing newlines):

```powershell
# staging (same BETTER_AUTH_SECRET as shared D1 auth; fresh CONFIRMATION_SECRET ok per env)
$env:CLOUDFLARE_API_TOKEN = (Get-Content -Raw .env).Trim()
npx wrangler secret put BETTER_AUTH_SECRET --env staging        # paste exact value from step-17 .dev.vars
npx wrangler secret put CONFIRMATION_SECRET --env staging       # random 32-byte hex
npx wrangler secret put BETTER_AUTH_URL --env staging           # https://learn-mcp-step-18-staging.mrahmed42.workers.dev
# production
npx wrangler secret put BETTER_AUTH_SECRET --env production
npx wrangler secret put CONFIRMATION_SECRET --env production
npx wrangler secret put BETTER_AUTH_URL --env production         # https://learn-mcp-step-18.mrahmed42.workers.dev (or custom domain)
```

CI secrets (GitHub repo/environment): `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `ANTHROPIC_API_KEY`, `EVAL_MCP_SERVER_URL` (staging /mcp), `EVAL_MCP_AUTH_TOKEN` (short-lived test token).

## Custom domain

Configure in Cloudflare Dashboard (Workers & Pages -> worker -> Triggers -> Custom Domains) for the production worker, e.g. `mcp.stockroom.example.com`. Then set `BETTER_AUTH_URL` secret/var to `https://mcp.stockroom.example.com` and uncomment the `routes` block in `wrangler.jsonc` production env. Keep TLS/HTTPS only.

## Tests / build (local)

- `npm run build:widgets` - 4 widgets built (order-form 440270, orders-table 437880, sales-chart 439583, task-status 440246 chars); `src/generated/widget-html.ts` = 1758213 bytes (non-empty, contains `<script`); dist/widget html files non-empty.
- `npm run typecheck` - pass (`wrangler types && tsc`).
- `npm test` - pass end to end (27 files, 221 tests, 6 skipped live-DB suites without RLS_TEST_CONNECTOR_URL). Cross-tenant isolation passed (`tests/tenancy/cross-tenant.spec.ts`).
- `npm run evals:dry` - 30 cases validated.

## Deploy verification

- Staging: https://learn-mcp-step-18-staging.mrahmed42.workers.dev/mcp (deploy with `npm run deploy:staging`). Smoke: `/api/auth/ok` 200 `{"ok":true}`, `/api/auth/jwks` returns Ed25519 key, unauth `/mcp` returns 401 + `WWW-Authenticate`.
- Production: https://learn-mcp-step-18.mrahmed42.workers.dev/mcp (deploy with `npm run deploy:production`, manual approval in CI). Same smoke checks.
- Practice rollback: upload a version (`npx wrangler versions upload --env staging`), deploy it, then `npx wrangler versions deploy <previous-version-id>@100% --env staging` and confirm `/api/auth/ok` + MCP 401. Record version ids/date here when executed.

## Cross-client manual results

Run `TEST_PLAN.md` against staging, then smoke production. Record evidence:

- claude.ai / Claude Desktop: [ ] connected, tools listed, widget render/fallback noted, confirmation guard verified.
- ChatGPT custom MCP: [ ] connected, tools listed, widget/JSON fallback noted, confirmation guard verified.
- Screenshots: `claude.png`, `chatgpt.png` (cropped, no secrets).

- Video:  (https://youtu.be/ioTuLuHrHzs)

## Safety notes

- No earlier step folders/deployments modified. No DB schema/data destructive changes; no new Neon branch.
- `BETTER_AUTH_SECRET` must match the value used by the shared `learn-mcp-step-07-auth` D1 (copied from step-17/.dev.vars) for every environment/Worker sharing that DB.
- `order-imports` consumer remains step-12 only; `stockroom-events` consumer remains step-15 only. This worker only produces.
