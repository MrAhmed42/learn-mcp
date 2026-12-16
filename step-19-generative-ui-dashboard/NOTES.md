https://learn-mcp-step-19.mrahmed42.workers.dev/mcp

# Step 19 notes

## What I built

- Added `src/dashboard.ts` with a strict `compose_dashboard` tool that maps 10 plain-language intents (`sales_overview`, `revenue_trend`, `top_products`, `top_customers`, `recent_orders`, `draft_review`, `import_status`, `report_status`, `monthly_review`, `policy_lookup`) to live, tenant-scoped data and composable widget tiles.
- Refactored widgets into a small shared library (`src/widgets/components.tsx`) and added `src/widgets/dashboard/*` as the intent-driven Dashboard widget. Existing SalesChart/OrdersTable were adjusted to reuse the shared components.
- Wired the dashboard to live sources: Neon sales data via `withTenant(...)`, per-user draft state via the `USER_STATE` Durable Object, latest import status from `sales.imports`/`sales.import_failures`, latest report status from `sales.reports`, and company policy lookup via `searchSalesPolicy` + embeddings.
- Updated `monthly-sales-review` skill to use `compose_dashboard` as the primary monthly-review path and to explain widget selection.
- Added `evals/dashboard.json` (20 realistic prompt -> expected tool/intent/widget mappings) and `scripts/eval-dashboard.ts` (`npm run evals:dashboard:dry`).

## Tenant and security checks

- `compose_dashboard` takes only intent/window/limit/question inputs; no company or user ID is accepted.
- All SQL runs through `withTenant(...)` with the verified request tenant; import rows are filtered to the signed-in user (`started_by_user_id`) and draft reads use the tenant-scoped Durable Object name.
- Data is returned as `cacheScope: "private"` and includes an untrusted-text notice; names/policy/report/event text are rendered as data, never instructions.
- Reused step-18 bindings/IDs (same D1/Hyperdrive/KV/Queue/DO/Workflow/AI, same Neon step-8 branch). No new Neon branch and no destructive SQL/data cleanup.

## Verification

- `npm run build:widgets` produced non-empty `dist/widgets/*.html` and regenerated `src/generated/widget-html.ts` (dashboard module script present, `#root` present, error guard present).
- `npm run typecheck` passed.
- `npm run evals:dashboard:dry` passed (20 cases, all 10 intents covered).
- `npx vitest run tests/unit/dashboard.spec.ts tests/integration/dashboard-tools.spec.ts` passed (8 tests).
- `npm test` (full suite) passed 102+ tests across many files but the Cloudflare vitest pool emitted worker crash/unhandled-exit errors before a clean final summary in this shell; targeted dashboard tests and typecheck passed after the same code state.
- Deployed `learn-mcp-step-19` (version `71ba16a3-c25c-4dd7-b7a6-3fdb0be6a7d6`). `/mcp` responds `401 missing authorization header` to an unauthenticated initialize probe (auth gate working, not a 500 config error).

## Manual client checks still needed

- Connect Claude and ChatGPT to `https://learn-mcp-step-19.mrahmed42.workers.dev/mcp` and confirm "how did we do last quarter?" / "show me last quarter's sales forecast" render the Dashboard widget with live company data.
- Capture `claude.png` and `chatgpt.png` in this step folder.
- Record client rendering differences (Claude vs ChatGPT) after the manual checks.

## Generative UI vs fixed UI

- Fixed UI hard-codes screens and navigation; generative UI keeps approved widget parts (KPI/table/chart/form/report) and lets the model choose and compose them from the user's intent.
- The server stays the source of truth for data, tenant isolation, auth, and tool behavior; the model only selects/fills the approved UI surface from structured tool results.
