https://learn-mcp-step-20.mrahmed42.workers.dev/mcp

Step 20 billing and distribution (implementation in progress).

Implemented
- Added 3 company plans in Neon (`free`/`pro`/`team`) with monthly tool-call and report limits enforced server-side on every tool call (`src/billing.ts`, `src/security.ts`, `src/durable-objects/user-state.ts`).
- Added `get_my_plan` MCP App widget (`ui://stockroom/plan.html`, `src/widgets/plan/*`) showing plan, status, billing month, usage bars, and an external upgrade link. No checkout/payment form is rendered in chat or the widget.
- Added `upgrade_company_plan` (admin/owner only; token + D1 membership rechecked). It creates a Stripe test-mode Checkout Session (metadata includes `org_id`, `plan_id`, `user_id`), stores the session against the company, and returns an external hosted Checkout URL. URL-mode elicitation uses `inputRequired.elicitUrl(...)` with a plain-link fallback when elicitation is unsupported.
- Stripe webhook (`/webhooks/stripe`, `src/index.ts` + `src/webhook.ts`) verifies the Stripe signature, resolves the company from stored checkout session/customer/subscription records under tenant RLS (metadata is a hint only), dedupes `billing_webhook_events.event_id`, ignores stale older events, and only then applies plan/status changes.
- High-cost report actions require Step 16-style sealed confirmation bound to company/user/tool/args/expiry: `start_sales_report` always confirms (`RUN`) with usage/cost context; `generate_sales_report` confirms for 12+ month ranges. Queued import/report work carries `requiredPlanId` and stops on cancel/downgrade.
- Added billing migration `migrations/0006_billing.sql` and copied it to `db/migrations/0015_billing.sql` for `scripts/migrate.ts` (additive/idempotent, RLS + grants included).

Tests run (local)
- `npm run build:widgets; npx tsc --noEmit` passed.
- `node node_modules/vitest/vitest.mjs run tests/unit/billing-attacks.spec.ts tests/billing.test.ts tests/billing-concurrency.test.ts` passed (3 files, 11 tests).
- `tests/unit/billing-attacks.spec.ts` covers: non-admin upgrade refusal; cross-tenant checkout session metadata cannot update another tenant; duplicate webhook event applies once; stale event cannot overwrite newer state; canceled/downgraded plan halts queued import/report; 20 concurrent tool calls cannot exceed company limit.

Pending / manual
- Apply `db/migrations/0015_billing.sql` to the reused step-8 Neon branch (no destructive SQL).
- Load/push required secrets (`BETTER_AUTH_SECRET` must match step-19 trimmed; `BETTER_AUTH_URL` must match deployed step-20 URL; `CONFIRMATION_SECRET`; Stripe test-mode secret/price IDs/webhook secret) via Wrangler secrets; do not commit `.dev.vars`.
- Run full `npm test`, deploy `learn-mcp-step-20`, and verify `GET /mcp` returns the expected `401` auth gate (not `500`).
- Manual screenshots still needed: Claude `get_my_plan` widget, usage counter/limit, external Stripe Checkout upgrade, webhook-updated plan, rejected over-limit/cross-tenant attempt, and ChatGPT connector screenshots.
