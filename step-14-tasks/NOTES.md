https://learn-mcp-step-14.mrahmed42.workers.dev/mcp

# Step 14 Notes: Long-Running Work with Tasks

## What This Step Adds

`generate_sales_report` now supports the `io.modelcontextprotocol/tasks` extension and returns a task handle immediately when the client declares Tasks support, running the job on the Step 13 Cloudflare Workflow while the client drives it via `tasks/get`, `tasks/update`, and `tasks/cancel`. Step 13's `start_sales_report`, `get_report_status`, and `approve_report` remain registered as fallbacks for clients without Tasks support.

* `src/tasks.ts` — implements the Tasks receiver (`supportsTasks`, status mapping, and `tasks/get`, `tasks/update`, and `tasks/cancel` handlers)
* `src/generate-sales-report-workflow.ts` — records page progress in the report row for `tasks/get` and waits up to 24 hours on a `size-confirmation` event for reports spanning more than 12 months
* `src/report-tools.ts` — registers `generate_sales_report` with `ui://stockroom/task-status.html` and starts the Workflow
* `src/widgets/task-status/` — renders a widget that polls `get_report_status` to display running status, current step, and published totals

## Behaviour and Guardrails

* Tenant context (company, user, role) always comes from the verified token; no tool accepts a company or user ID.
* Task lookups are scoped to the caller's company, refusing cross-company task IDs identically to unknown IDs.
* Before completing a consequential write, the Workflow re-checks that the starter is still a company member and stops/marks the report refused or cancelled if removed while waiting.
* Only the task starter or a company admin can cancel a task.
* Date ranges over 60 months, reversed ranges, and invalid dates are rejected.
* Reports over 12 months transition to `input_required` with an elicitation form on Tasks-capable clients, or are refused upfront with a clear message on clients without Tasks support.
* `sales.reports` uses `status = 'refused'` with `current_step = 'cancelled'` and a refusal reason for cancellations without requiring a schema change.

## Tests

From `step-14-tasks/`:
* `npm run typecheck` passes cleanly.
* `npx vitest run tests/integration/task-receiver.spec.ts` passes (19 tests).
* `npm test` passes (130 tests across 14 files, 1 skipped), with expected Miniflare worker teardown warnings during pool cleanup and zero test failures.

The integration suite exercises the MCP server over an in-memory transport with fake D1, report DB, and Workflow bindings across task creation, confirmation, fallback behavior, cross-tenant refusal, approval via `tasks/update`, cancellation, mid-run member removal, and status mapping.

## Deployment & Smoke Checks

* Worker: `learn-mcp-step-14` (`https://learn-mcp-step-14.mrahmed42.workers.dev`)
* `BETTER_AUTH_SECRET` was uploaded from local secret values (matching shared auth expectations); database access uses Hyperdrive bindings at runtime without needing a separate DB URL secret.
* Smoke checks passed: `GET /` returns `200`, unauthenticated `POST /mcp` returns `401` as expected, OAuth metadata endpoints return valid JSON, and `/api/auth/ok` returns `{"ok":true}`.

## Client Support & Remaining Manual Steps

Per the bootcamp notes and MCP client matrix, Claude supports Tasks on Pro, Max, and Ultra plans (rolling out to Team and Enterprise), while ChatGPT support has been rolling out. Without Tasks support, the server falls back to synchronous/polling behavior and `get_report_status` so reports still run and finish (without a standard task handle or `input_required` elicitation flow).

* Capture and commit `step-14-tasks/claude.png` and `step-14-tasks/chatgpt.png` from signed-in sessions showing a report task running and finishing (or client support status if unavailable).
* Commit `step-14-tasks/`, create/push tag `step-14-done` to `origin` (never opening a PR to upstream), and update the submission form.

## Operational Notes

* `generate_sales_report` is account-scoped in Cloudflare Workflows, so deploying `learn-mcp-step-14` moved that Workflow name from `learn-mcp-step-13` (meaning new `generate_sales_report` instances now run under Step 14).
* Reused the existing Neon database/branch and Hyperdrive bindings rather than creating a new Neon branch; verify `.dev.vars` and Hyperdrive configs stay aligned with the intended branch.