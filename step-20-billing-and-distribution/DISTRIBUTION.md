# DISTRIBUTION.md

## Directory checklist (Claude Connectors / ChatGPT plugin)

- [ ] Server name/description: "Stockroom Sales MCP" - sales/orders/reporting tools for Stockroom tenant companies.
- [ ] Public `/mcp` URL (HTTPS, Streamable HTTP): `https://learn-mcp-step-20.mrahmed42.workers.dev/mcp`
- [ ] OAuth works (Better Auth): sign-in, consent, token issuance, scoped tenant-bound access.
- [ ] Tool annotations/descriptions accurate; destructive/high-impact actions require confirmation.
- [ ] No secrets in repo/logs; `.dev.vars.example` only.
- [ ] Privacy policy + terms published (draft below).
- [ ] Test account / reviewer access plan provided (below).
- [ ] Screenshots for Claude and ChatGPT showing real usage (plan/usage limit + get_my_plan after upgrade).

## Privacy policy (draft)

Stockroom Sales MCP processes account identity (user, company membership, role) and business data the signed-in user submits (orders, products, customers, reports, policy documents, imports). Data is stored in Cloudflare/Neon infrastructure configured by the operator. OAuth tokens are used only to authorize MCP requests. We do not sell personal data. Billing is handled by Stripe Checkout on Stripe-hosted pages; card data never passes through chat or this MCP server. Logs contain operational metadata (tool name, tenant/user IDs, status, timing) and exclude secrets and raw sensitive payloads. Contact: support@stockroom.example (replace before submission).

## Terms (draft)

Use is limited to authorized company members. You are responsible for data entered into the service. The service is provided as-is during evaluation; availability and limits depend on plan. Abuse, unauthorized access, or attempts to bypass tenant isolation or billing limits are prohibited. Paid plans are billed via Stripe; plan changes apply after Stripe confirmation.

## Reviewer test account plan

- Provide reviewer a test company + member account (owner/admin) on staging/production URL.
- Pre-seed demo sales data in that company (existing step 8/9 seed).
- Stripe: test mode only; reviewer uses Stripe test card 4242 4242 4242 4242.
- Reviewer steps: connect `/mcp`, sign in, call `get_my_plan`, run a few tools, hit limit (or use low-limit test company), request upgrade (receives Stripe Checkout URL outside chat), complete test checkout, then call `get_my_plan` again.

## Directory screenshots (to capture)

- `claude.png`: Claude showing usage/plan limit reached and `get_my_plan` after test-mode upgrade.
- `chatgpt.png`: ChatGPT showing same flow.
- Capture after deployment; crop out secrets/tokens/PII.

## What's still missing before real submission

- Final public privacy policy + terms URLs (hosted).
- Production Stripe products/prices/keys/webhook secret configured as secrets.
- Real support/contact email and branding.
- Reviewer credentials handed off securely (not in repo).
- Verified end-to-end screenshots from Claude and ChatGPT against deployed URL.
- Confirm directory-specific metadata/icon requirements in current Claude/OpenAI submission forms.
