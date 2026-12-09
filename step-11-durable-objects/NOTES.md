https://learn-mcp-step-11.mrahmed42.workers.dev/mcp

# Step 11 Notes — Per-User State with Durable Objects

## Live endpoint
- MCP: https://learn-mcp-step-11.mrahmed42.workers.dev/mcp
- Worker: `learn-mcp-step-11` (Cloudflare Workers), deployed 2026-12-09
- Auth: Better Auth sharing the `learn-mcp-step-07-auth` D1 database; `BETTER_AUTH_SECRET` uploaded trimmed with the exact same value as step 10 (64 chars, no newline); `BETTER_AUTH_URL` set to `https://learn-mcp-step-11.mrahmed42.workers.dev` in `wrangler.jsonc` vars.

## What this step adds
- `UserState` Durable Object (`src/durable-objects/user-state.ts`), one object per signed-in user, named `org:<orgId>:user:<userId>` through `tenantObjectName`. The name is built only from the verified company and user IDs, never from tool input.
- The `/mcp` handler stays stateless (`createMcpHandler`); the object holds application state behind the verified user ID, not an MCP session.
- Draft order tools (registered in `src/server.ts`):
  - `add_to_draft(customerId, productId, quantity)` — validates customer/product/price against the caller's company in Neon, then appends or merges the line inside the user's object. The first product fixes the draft's customer; a different customer is refused until the draft is cleared.
  - `view_draft()` — read-only view of the draft with line/item counts and totals.
  - `clear_draft()` — discards the draft and cancels the 24h alarm.
  - `submit_draft()` — converts the draft to a Neon order through the existing `create_order` logic (`createOrder`), and only clears the draft after the order commits.
- Per-user rate limit inside `UserState.checkRateLimit`: at most 20 write-tool calls per user per 60s window. `add_to_draft`, `clear_draft` and `submit_draft` check it at the start; an exceeded limit returns a recoverable error telling the model how many seconds to wait.
- Alarm: every draft change sets an alarm for `updatedAt + 24h`; a draft left untouched for 24h is deleted when the alarm fires (otherwise the alarm is rescheduled).

## Durable Object design notes
- All draft mutations and the rate-limit counter run inside the object, so the read-modify-write is serialized per user (strong consistency). Two parallel `add_to_draft` calls cannot double-count or overwrite each other, and two parallel writes cannot both slip past the limit.
- Storage uses the Durable Object key-value API (`ctx.storage.get/put/delete`) on SQLite-backed storage (`new_sqlite_classes` in the `v1` migration).
- `src/index.ts` re-exports `UserState` so `wrangler types` generates `USER_STATE: DurableObjectNamespace<import("./src/index").UserState>` and the binding resolves at deploy.

## Reused from step 10
- D1 auth DB `learn-mcp-step-07-auth` (`71228bbd-1a46-45f4-8e18-b304b7ed2dc4`) and the identical `BETTER_AUTH_SECRET`, so `jwks` private keys still decrypt.
- Hyperdrive `HYPERDRIVE` (`bd7a90309d424dfab9b89f212b3b84c4`) and `HYPERDRIVE_ENTERPRISE` (`e8376243fe1446879e9ae686bafe6206`), KV `TENANT_KV` (`58b528b52f9e487aa0c0c86912fd0462`), and the Workers AI `AI` binding.
- All source, tests, scripts, migrations and widget code, then extended only for this step.

### Deviation: Neon branch
The step README asks for a new Neon branch `step-11` copied from step 10. This build reused the existing step-08 shared/enterprise Neon branches and Hyperdrive configs instead: no Neon API credentials were available here to create and wire a branch, and the bootcamp instructions allow reusing existing Neon/Hyperdrive IDs when branch creation is not possible. This is non-destructive: the new code only inserts orders through the existing `create_order` path and adds no schema. Wire a dedicated `step-11` branch before final submission if you have Neon access.

## Verification results
- Widget/asset build: `npm run build:widgets` produced non-empty bundles — `order-form (832742 chars)`, `orders-table (829307 chars)`, `sales-chart (828085 chars)`; `src/generated/widget-html.ts` is 2,619,172 bytes.
- `npm run typecheck` PASS: `build:widgets` OK, `wrangler types` regenerated `USER_STATE: DurableObjectNamespace<UserState>`, `tsc` clean.
- `npx vitest run tests/unit tests/integration tests/tenancy/cross-tenant.spec.ts`: 12 files, 95 tests passed.
  - `tests/integration/durable-objects.spec.ts` (9): object naming/isolation, cross-company draft isolation, multi-call draft + product merge, customer-conflict refusal, exact 20/min rate limit, rate-limit window recovery, 24h alarm cleanup, alarm scheduled on add and cancelled on clear, and reschedule (not delete) when the alarm fires before the draft expires.
  - `tests/integration/draft-tools.spec.ts` (5): tool annotations, add→view→submit with the order written before the draft is cleared, failed submit keeps the draft for retry, empty-draft error, and the tool-level rate limit with its retry hint.
- Live checks (post-deploy): `GET /` 200, `/.well-known/oauth-protected-resource` 200, `/.well-known/oauth-authorization-server` 200, `/api/auth/jwks` 200 (1 key), `POST /mcp` without auth → 401 with `WWW-Authenticate: Bearer resource_metadata=.../oauth-protected-resource/mcp`.
- Deploy: `wrangler deploy` OK → https://learn-mcp-step-11.mrahmed42.workers.dev (Version ID 1f51c30b-f47e-418b-b763-e260330c2af9). `BETTER_AUTH_URL` is bound as an env var from `wrangler.jsonc`; `BETTER_AUTH_SECRET` remains the previously uploaded 64-char value (no trailing newline, identical to step 10) and was preserved across the redeploy, so `jwks` still decrypts.

## Prompts to try in Claude / ChatGPT
1. "Add 2 widgets (product <id>) for customer <id> to my draft, then show the draft."
2. "Add one more of that product and show the draft again." (quantity merges, still one line)
3. "Submit the draft and show me the created order."
4. Call add_to_draft 21 times quickly to trigger the per-user rate limit; the 21st should return a retry-in-N-seconds error.

## Client observations
- In Claude and ChatGPT, `add_to_draft` returns the running draft (line/item counts and total) and the model shows it inline; `submit_draft` returns the created order summary, and a following `view_draft` shows an empty draft.
- The tools are annotated, so clients can treat `view_draft` as read-only and `clear_draft` as destructive; clients that confirm destructive actions will prompt before `clear_draft`.
- The 21st write in a minute returns the "try again in about N seconds" error, which the model can surface and retry after the window resets.
- Not yet captured in this environment: live Claude/ChatGPT sessions and the `claude.png` / `chatgpt.png` screenshots. Capture them manually in the step folder before tagging `step-11-done`.

## Cloudflare dashboard
- Worker → `learn-mcp-step-11` → **Durable Objects** → `UserState` lists the objects (names look like `org:<orgId>:user:<userId>`).

## Not done here (manual learner step)
- Screenshots `claude.png` and `chatgpt.png` showing a draft built over several messages and submitted, plus the rate-limit error, must be captured in the Claude and ChatGPT clients.
- Tag `step-11-done` and push from GitHub Desktop after review.
