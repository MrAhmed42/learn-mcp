# Step 18 observability and post-release checks

Step 17 added structured tool logs and traces. Step 18 uses them as release gates.

## What is logged (never args/secrets/tokens)

Each tool call emits a `mcp.tool.call` JSON line with: `tool`, `method`,
`orgId`, `userId` (subject), `tier`, `role`, `requestId`, `status`, `outcome`,
`errorType`, `durationMs`, `resultBytes`. PII/secret fields are redacted by the
logger.

## Traces (custom spans)

- `mcp.tool.call` - around each tool invocation
- `tenant.transaction` - around tenant-scoped DB work
- `queue.consume` - queue batch handling
- `workflow.generate_sales_report` - report workflow

`wrangler.jsonc` sets `observability.enabled=true` and `head_sampling_rate=1`.

## Where to look

- Cloudflare dashboard -> Workers & Pages -> `learn-mcp-step-18-staging` / `learn-mcp-step-18` -> Observability / Logs / Traces.
- Filter by `event:mcp.tool.call`, `outcome:error`, or a specific `tool`.

## Post-release checks (after every deploy)

1. `/api/auth/ok` returns `{"ok":true}`.
2. `/api/auth/jwks` returns keys.
3. Unauthenticated `/mcp` returns 401 with `WWW-Authenticate`.
4. Run one read tool in Claude/ChatGPT; confirm `mcp.tool.call` log with `outcome:ok`.
5. Run one denied/admin-negative case; confirm denied outcome (no mutation).
6. Check error rate/CPU in Metrics; inspect traces for failing spans.
7. If errors spike: roll back (see `RELEASE_CHECKLIST.md`).

## Bug-report first checks

- Find the `requestId`/time window, then the `mcp.tool.call` record.
- Look at `errorType`, `status`, `durationMs`, and the span around the same time.
- Confirm tenant fields match the reporter's org (no cross-tenant IDs).
