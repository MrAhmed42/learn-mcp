https://learn-mcp-step-17.mrahmed42.workers.dev/mcp

# Step 17 notes: testing and observability

## What this step adds

- Automated tests: unit tests for tools, auth, tenant resolution and
  observability; integration tests that drive every MCP tool through the real
  handler; cross-tenant tests that prove one company cannot read another's data.
- A 30-prompt tool-selection eval set (`evals/tool-selection.json`) and a runner
  (`scripts/eval-tools.ts`) that calls the server through the Claude Messages API
  MCP connector and writes results to `evals/results/`.
- Structured tool-call logging (`mcp.tool.call` JSON lines) with duration, status,
  outcome, error type and result size, and custom traces for tool calls, tenant
  transactions, queue consumers and the sales-report Workflow.
- CI at `.github/workflows/step-17-tests.yml`: type-check, all tests, widget
  bundle sanity check and `evals:dry` on every push and pull request.

## Tests

Run from `step-17-testing-and-observability`:

```bash
npm install
npm run typecheck   # wrangler types && tsc
npm test            # grouped runner: unit, tenancy, integration
npm run evals:dry   # validates all 30 eval cases without calling Claude
```

The `test` script uses `scripts/run-tests.mjs`. It groups `tests/unit` in one
Vitest process and runs each `tests/tenancy` and `tests/integration` file in its
own process, because the Cloudflare Vitest pool can report "Worker exited
unexpectedly" when several Miniflare Workers shut down in one run. Pass
`--only <substring>` to run one group locally, for example
`node scripts/run-tests.mjs --only security-hardening`.

Local results (2026-12-14, Node v24.17.0):

| Group | Files | Tests |
| --- | --- | --- |
| `tests/unit` | 13 | 100 |
| `tests/tenancy/cross-tenant.spec.ts` | 1 | 10 |
| `tests/tenancy/tenant-context.spec.ts` | 1 | 13 |
| `tests/tenancy/live-databases.spec.ts` | 1 | 6 |
| `tests/tenancy/live-shared-rls.spec.ts` | 1 | 7 |
| `tests/integration` (10 files) | 10 | 85 |

`npm test` passed end to end: 27 files, 221 tests passed, exit 0. Local
`.dev.vars` supplies `DATABASE_URL` and `ENTERPRISE_DATABASE_URL`, so the
`live-databases` and `live-shared-rls` suites ran against the step's Neon
branches and passed. `live-database-rls.spec.ts` skipped because it also needs
`RLS_TEST_CONNECTOR_URL`. In CI, where no database secrets are configured, all
`live-*` suites skip.

## Evals

`npm run evals:dry` validated exactly 30 cases covering all 30 tools, each with
expected tool, expected arguments and expected widget. The live run needs
`ANTHROPIC_API_KEY`, `EVAL_MCP_SERVER_URL` and `EVAL_MCP_AUTH_TOKEN`; it writes
`evals/results/automated-latest.{json,md}` and updates `evals/RESULTS.md`.
Manual client checks are recorded in `evals/RESULTS.md` after signing in to the
deployed server in claude.ai, Claude Desktop and ChatGPT.

## Deploy

- Worker: `learn-mcp-step-17`
- Live MCP endpoint: https://learn-mcp-step-17.mrahmed42.workers.dev/mcp
- Secrets set with `wrangler secret put` in the step folder:
  `BETTER_AUTH_SECRET` (same as step 16, so tokens stay compatible) and a fresh
  random 32-byte `CONFIRMATION_SECRET` generated for this step.
- `BETTER_AUTH_URL` is a plain var in `wrangler.jsonc` and matches the deployed
  origin.
- Workflow name is `generate_sales_report_step17`, so it does not take runs from
  earlier steps.
- Post-deploy checks: `/api/auth/ok` returned `{"ok":true}`, `/api/auth/jwks`
  returned an Ed25519 key, and `/mcp` without a token returned HTTP 401 with
  `missing authorization header`.

## Observability

See `OBSERVABILITY.md` for the log schema, Workers Logs queries, trace span
names and the first checks for a bug report. Tool arguments, tokens and secrets
are never logged.
