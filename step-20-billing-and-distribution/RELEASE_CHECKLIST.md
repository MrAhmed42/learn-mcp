# Step 18 release checklist

Use this checklist for every Stockroom MCP release. The goal is a boring
deploy: tested on staging, gated by evals, rolled out safely, and easy to undo.

## 1. Versioning and changelog

- Pick the version (semver): patch = fix, minor = backward-compatible tool/feature, major = breaking schema/auth/behavior change.
- Update `package.json` version and add a `CHANGELOG.md` entry (date, version, what changed, migration notes, known issues).
- Confirm no secrets changed meaning in code; only rotated values in Wrangler secrets.
- Confirm `wrangler.jsonc` Worker names/envs still point to step-18 only (no earlier step overwritten).

## 2. Pre-merge gates (CI)

- `npm ci`
- `npm run typecheck`
- `npm test` (includes cross-tenant isolation suites in `tests/tenancy/`)
- Widget bundle sanity check (`src/generated/widget-html.ts` not empty)
- `npm run evals:dry` (all eval cases valid)

All must pass on the PR/push before merge.

## 3. Staging deploy

- Merge to `main` (or run the staging workflow). CI deploys `learn-mcp-step-18-staging`.
- Ensure staging secrets exist (same `BETTER_AUTH_SECRET` as the shared D1 auth DB; own `CONFIRMATION_SECRET`; `BETTER_AUTH_URL` = staging URL).
- Smoke check:
  - `GET https://learn-mcp-step-18-staging.mrahmed42.workers.dev/api/auth/ok` -> `{"ok":true}`
  - `GET .../api/auth/jwks` returns keys
  - Unauth `POST .../mcp` returns 401
- Run the cross-client manual test plan (`TEST_PLAN.md`) against staging.
- Run automated evals against staging: `npm run evals` with `EVAL_MCP_SERVER_URL` pointing at staging `/mcp` and a short-lived test token. Record results in `evals/RESULTS.md`.

## 4. Production approval gate

- Production deploy requires manual approval in GitHub Actions (`production` environment reviewers).
- Approve only when: staging smoke passed, cross-tenant tests passed, eval pass rate did not drop vs previous recorded run, and manual test plan critical items passed.

## 5. Production deploy (gradual rollout)

- Deploy `learn-mcp-step-18` (production env). Wrangler keeps versions; prefer gradual rollout:
  - `npx wrangler versions upload --env production` (upload new version)
  - `npx wrangler versions deploy --env production` / use dashboard gradual rollout (e.g. 10% -> 50% -> 100%) while watching metrics.
- Confirm `BETTER_AUTH_URL` is the production URL (or custom domain) and secrets are set per environment.

## 6. Post-release watch (first 15-30 min)

- Workers Logs (Observability): filter `event:mcp.tool.call`, check `outcome:error` rate, `errorType`, slow `durationMs`.
- Traces: inspect spans `mcp.tool.call`, `tenant.transaction`, `queue.consume`, `workflow.generate_sales_report` for failures.
- Metrics/analytics: requests, error rate (4xx/5xx), CPU time, queue backlog/failures.
- Auth sanity: `/api/auth/ok`, `/api/auth/jwks`, MCP 401 unauth.
- Run a quick manual smoke in Claude and ChatGPT (list tools, one read tool, one guarded write confirmation/cancel path).

## 7. Rollback

Rollback immediately if error rate spikes, auth breaks, cross-tenant signal appears, or a core tool/regression fails.

- Identify last good version: `npx wrangler versions list --env production`.
- Roll back: `npx wrangler versions deploy <version-id>@100% --env production` (or Cloudflare dashboard Rollback).
- Do NOT roll back database schema destructively. Migrations are additive/idempotent; app rollback must be compatible with existing rows.
- Verify after rollback: `/api/auth/ok`, `/mcp` auth challenge, one read tool, logs show errors cleared.
- Record incident: version, symptom, rollback time, root cause, follow-up.

## 8. Practice rollback (required once per release cycle)

- Deploy a known-good staging version, note version id.
- Upload/deploy a canary, then roll back to the noted version.
- Confirm the rolled-back version serves `/api/auth/ok` and MCP 401 correctly.
- Record evidence in `NOTES.md`.
