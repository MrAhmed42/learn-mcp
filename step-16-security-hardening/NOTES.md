https://learn-mcp-step-16.mrahmed42.workers.dev/mcp

# Step 16 notes

## Status

Deployed and configured for the live Step 16 Worker.

- Live MCP URL: https://learn-mcp-step-16.mrahmed42.workers.dev/mcp
- Worker: learn-mcp-step-16 (deployed; secrets BETTER_AUTH_SECRET and CONFIRMATION_SECRET set)
- BETTER_AUTH_SECRET matches step 15 / shared learn-mcp-step-07-auth D1; CONFIRMATION_SECRET is a separate key for sealed confirmation tokens.
- Uses existing Neon step-15 branches/bindings (no new Neon branch created) and shared D1/KV/queues as configured in wrangler.jsonc.

## Audit summary (gaps found/fixed)

- **Token/audience + no passthrough:** Verified equireMcpAuth enforces issuer+audience (<base>/mcp) in src/index.ts; tenant comes only from verified claims (esolveTenant). No bearer token is passed to tool handlers or outbound services; handlers use bindings (Hyperdrive/AI/KV/DO/Queues/Workflows).
- **Per-tool scopes + 401/403:** installToolSecurity advertises/enforces stockroom:read|write|admin|events per tool (role ceiling + explicit token-scope narrowing). Missing/invalid auth -> 401 challenge; wrong scope/membership/company -> 403 JSON-RPC error (scope denied before handler; removed member denied on re-check).
- **Destructive confirmations:** emove_member, clear_draft, dd_policy_document, pprove_report require typed confirmation (REMOVE/CLEAR/REPLACE/APPROVE) via form-mode elicitation when supported, else sealed two-call token fallback. Token is HMAC-signed, 10-min TTL, bound to org+user+tool+args hash; missing/changed/expired/cross-user/cross-company retries refused. confirmationToken stripped before handlers.
- **Authority at run time / background work:** Queue/Workflow handlers re-check live membership+role before consequential actions; getMemberRole/esolveReportTenant gates used (imports refuse on removal/demotion mid-run; tasks/report publish/approval refuse removed/demoted actors). No scheduled handler; background work carries tenant envelope.
- **Input/output hardening + injection:** All tool schemas are strict Zod; wrapper rejects >128KiB input; tool results marked untrusted (_meta.stockroom/untrusted + notice) and widgets render via React text nodes (error innerHTML escaped). Injection test confirms order-note instruction cannot trigger a write.
- **Secrets/rate limits/audit:** Secrets not in code/logs/tool results (errors generic; edactSecrets on tool-error logs); .dev.vars ignored, .dev.vars.example placeholders only; rotation documented in SECURITY.md. Per-user write rate limit (20/min, DO) enforced before writes. Audit records (no args/secrets/PII) logged and bounded per-company in KV; pre-tenant 401/denials logged only.

## Tests / checks run

- 
pm run typecheck (wrangler types + tsc) — pass
- 
pm run build:widgets — pass
- 
px vitest run tests/unit/security.spec.ts tests/integration/security-hardening.spec.ts — 22/22 passed
- 
px vitest run tests/integration/auth.spec.ts tests/tenancy/cross-tenant.spec.ts tests/integration/import-tools.spec.ts tests/integration/task-receiver.spec.ts tests/integration/report-tools.spec.ts tests/unit/publish-report.spec.ts — 52 tests passed across targeted suites (Vitest reported a non-test worker-close timeout after success)
- 
pm run test (full suite) — still running locally at handoff (no failures observed before cutoff); rerun if you want a clean final full-suite line.

## Manual client checks (do after deploy)

1. Read-only token (stockroom:read) calling a write tool returns 403.
2. clear_draft in Claude prompts for typed CLEAR confirmation (form mode).
3. In ChatGPT custom MCP, destructive tool uses two-call sealed confirmation fallback.
4. Save claude.png / chatgpt.png in this folder (redact private data).
