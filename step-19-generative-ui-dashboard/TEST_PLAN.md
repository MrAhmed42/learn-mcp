# Step 18 cross-client manual test plan

Run against **staging** first, then smoke-check production after deploy. Record pass/fail, date, account/org used, and notes in `NOTES.md`. Never paste tokens or secrets.

## Setup

- Server URL: staging `https://learn-mcp-step-18-staging.mrahmed42.workers.dev/mcp` (production after approval).
- Use a test company with known seeded data (shared tier) and, if available, an enterprise company for routing checks.
- Sign in as an admin user; repeat key read/denied cases as a member user.

## A. Claude.ai / Claude Desktop (primary)

| # | Area | Action | Expected | Pass |
|---|---|---|---|---|
| A1 | Connect | Add custom MCP server URL, complete OAuth sign-in/consent. | Connected; no auth loop; server listed. | [ ] |
| A2 | Tool discovery | Ask "what tools are available?" | Sales/tenant/report/import/policy/draft/event tools listed. | [ ] |
| A3 | Read (tenant) | Call `list_my_companies`. | Shows only the signed-in user's companies/active org context. | [ ] |
| A4 | Read (DB) | Call `describe_schema` or `answer_business_question` (monthly_revenue). | Tenant-scoped result; no other-company data. | [ ] |
| A5 | Widget: table | Ask to list recent orders (`list_orders`). | Orders table widget renders (or structured JSON fallback) with company rows. | [ ] |
| A6 | Widget: chart | Ask for sales summary by month (`get_sales_summary`). | Chart widget renders with grouped totals. | [ ] |
| A7 | Widget: order form | Ask to open order form (`open_order_form`). | Form shows company customers/products. | [ ] |
| A8 | Write + confirm | Trigger a guarded destructive/admin action as required by policy (e.g. remove member / destructive flow). | Confirmation/elicitation guard appears; cancel leaves no side effect. | [ ] |
| A9 | Write happy path | Create an order (`create_order`) as admin/member as allowed. | Order created; appears in `list_orders`; rate-limit respected. | [ ] |
| A10 | Draft flow | `add_to_draft` -> `view_draft` -> `submit_draft` or `clear_draft`. | Draft is per-user; submit creates order; clear empties. | [ ] |
| A11 | Background job | `bulk_import_orders` then `get_import_status`. | Import accepted, status progresses; bad rows reported, not fatal. | [ ] |
| A12 | Long task/report | Start/generate sales report task/tool; poll status if task-based. | Completes or returns task status; no timeout in single call. | [ ] |
| A13 | Retrieval | `search_sales_policy` / `find_products`. | Scoped results with citations/similarity; no cross-tenant docs. | [ ] |
| A14 | Access control | As member, attempt admin-only tool (e.g. `invite_member`/`update_company_settings` as configured). | Clear 403/denied error; no mutation. | [ ] |
| A15 | Errors | Call a tool with invalid input. | Clear recoverable error, no stack trace/secret leak. | [ ] |

## B. ChatGPT (custom MCP server)

Repeat the core flow; note client-specific UI differences.

| # | Area | Action | Expected | Pass |
|---|---|---|---|---|
| B1 | Connect | Add MCP server in ChatGPT Plugins/custom MCP; OAuth sign-in. | Connected. | [ ] |
| B2 | Tool discovery | List/use tools. | Tools callable. | [ ] |
| B3 | Read | `list_my_companies` / `answer_business_question`. | Correct tenant-scoped JSON/text. | [ ] |
| B4 | Widgets/fallback | `list_orders`, `get_sales_summary`, `open_order_form`. | Widget renders if supported; otherwise readable JSON fallback (no crash). | [ ] |
| B5 | Confirmation/guard | Attempt guarded/destructive action. | Guard/confirmation shown or clear two-step fallback; cancel safe. | [ ] |
| B6 | Write | `create_order` happy path. | Order created; verifiable by `list_orders`. | [ ] |
| B7 | Denied action | Member tries admin-only action. | Denied cleanly. | [ ] |
| B8 | Disconnect/reconnect | Reconnect server. | Re-auth works; no stale session leak. | [ ] |

## C. Regression / safety checks (both clients)

- [ ] No tool accepts a company/user ID input to switch tenant.
- [ ] Responses contain only the active company's data.
- [ ] Rate limit returns a clear wait/retry message.
- [ ] Logs show `mcp.tool.call` entries with outcome/errorType (no args/secrets).

## Evidence to capture

- Screenshots: `claude.png`, `chatgpt.png` in step folder (crop private data).
- Notes: date, environment URL, pass/fail table summary, any client differences.
