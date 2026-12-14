# Observability: where to look when something breaks

This Worker sends structured logs to **Workers Logs** and traces to **Cloudflare
traces**. For a `learn-mcp-step-17` deployment, open the Cloudflare dashboard,
choose **Workers & Pages → learn-mcp-step-17**, then **Logs** or **Observability**.

## What we log

Every MCP tool call writes one JSON line, plus an audit record. Neither contains
tool arguments, tokens, secrets, email bodies or raw customer/product text.

```json
{
  "event": "mcp.tool.call",
  "tool": "create_order",
  "orgId": "org_...",
  "userId": "user_...",
  "role": "member",
  "durationMs": 87,
  "status": 200,
  "outcome": "ok",
  "result": "ok",
  "resultBytes": 312
}
```

- `outcome` is `ok`, `error` or `denied`; `result` repeats it so a results table
  can group by either name.
- `errorType` is the error class name only (`TypeError`, `DatabaseConfigError`),
  never the message or stack. The existing `mcp.tool.error` line carries a
  secret-redacted message for the operator.
- `confirmation` is added when a tool asked for or accepted a typed
  confirmation (`required` / `accepted`).
- The audit record (`event: "mcp.audit"`) is separately appended to the
  company-scoped KV list `org:<orgId>:audit:recent` so a company can see who did
  what. It includes status and duration, never arguments.

### Useful Workers Logs queries

Filter by event and tool in the dashboard's Logs search:

```text
event = "mcp.tool.call" AND tool = "approve_report"
event = "mcp.tool.call" AND outcome = "error"
event = "mcp.tool.call" AND orgId = "org_..." AND durationMs > 1000
event = "mcp.tool.error"
```

Count errors per tool by grouping the `mcp.tool.call` lines on `tool` and
`outcome`. Because every line is JSON, the dashboard can search fields directly.

## Traces and custom spans

`src/observability.ts` wraps work in custom spans. A single tool call appears as:

- `mcp.tool <tool name>` — the whole tool handler, in `src/security.ts`.
- `db.tenant_transaction` — the Neon transaction opened by `withTenant`, with
  `db.tier` and `tenant.org_id`.
- `queue.consume` — one queue batch, with `queue.name` and `queue.batch_size`.
- `workflow.generate_sales_report` — the report Workflow run, with
  `workflow.name` and `tenant.org_id`.

Open a trace from a log line's request ID (or from **Observability → Traces**) to
follow one request from the MCP handler into Neon, a queue batch or the Workflow.
The step, retry and sleep structure inside the Workflow is still visible in the
Workflow's own run history.

## Metrics

The Worker exposes the standard Cloudflare metrics without extra code:

- **Requests**: total MCP and auth requests, split by status.
- **Errors**: 4xx/5xx responses. A burst of 401/403 is usually a token or scope
  problem; a burst of 500 is usually the database binding.
- **CPU time and duration**: watch the p95 duration when a tool starts scanning
  more rows.
- **Queue backlog and Workflow runs**: check the `order-imports` /
  `stockroom-events` queues and the `generate_sales_report_step17` Workflow when
  a background import or report stalls.
- **Workers AI**: embedding calls from `search_sales_policy` and
  `find_products`.

## First checks for a bug report

1. Search `mcp.tool.call` for the tool and company. Read `outcome`, `status` and
   `errorType`.
2. Open the request's trace and see whether it reached Neon, the queue or the
   Workflow.
3. For a denied call, check the token scopes and the member's live role. A
   removed or demoted member is refused on the next request.
4. For a background job, check the queue/Workflow run and then the audit list
   `org:<orgId>:audit:recent`.
5. Never paste a token, `.dev.vars` value or connection string into a log query
   or an issue.
