https://learn-mcp-step-15.mrahmed42.workers.dev/mcp

# Step 15 Notes: Events

## What This Step Adds

Step 15 adds business event notifications (`order.created` and `sales.threshold_reached`) using the MCP Events extension (`io.modelcontextprotocol/events`) alongside a `list_recent_events` fallback tool and event subscription support so clients can observe meaningful business changes without polling every tool repeatedly.

- `src/events.ts` — defines `order.created` and `sales.threshold_reached` payloads and tenant envelopes, publishes events through the `stockroom-events` queue (with direct KV fallback if needed), consumes queue batches idempotently by `eventId`, and stores per-company recent events under `org:<orgId>:events:recent` in KV
- `src/durable-objects/user-state.ts` — stores per-user event subscriptions and threshold-sent tracking state inside each tenant-scoped user Durable Object
- `src/server.ts` — emits `order.created` after successful order creation/draft submission, evaluates monthly sales thresholds to emit `sales.threshold_reached`, and exposes `subscribe_to_events` and `list_recent_events`
- `src/index.ts` — routes `stockroom-events` queue messages to the events queue consumer while preserving existing queue and HTTP/MCP handling

## Event Payloads, Routing & Guardrails

- **Event types and small payloads:**
  - `order.created`: carries `orderId`, `orderTotal`, `currency`, `customerName`, and `itemCount` (no full personal data or sensitive records)
  - `sales.threshold_reached`: carries month, total, and threshold details
- **Tenant envelope & isolation:** Every event carries `{ orgId, userId, requestId }`, scopes storage and recent-event reads to the caller's verified organization (`org:<orgId>:events:recent`), and filters/delivers within the same company without accepting raw `orgId` or `userId` arguments from tool callers.
- **Non-blocking delivery & deduplication:** Events publish through the `stockroom-events` queue so slow or non-push clients never block `create_order`, while every event carries a unique `eventId` (and deterministic threshold tracking) so duplicate deliveries are ignored.

## Reliability Fix & Verification

During live testing, queue messages appeared on `stockroom-events`, but newly created order events were occasionally missing on immediate `list_recent_events` polls due to non-atomic KV read/modify/write races, swallowed write failures after queue acks, and dropping valid tenant-scoped events when a `tenant_routing` lookup row was missing or failed.

- Updated `publishEvent` in `src/events.ts` to fall back to direct KV append if `EVENTS.send` fails or is unbound.
- Updated `appendRecentEvent` to merge/deduplicate by `eventId` (newest-first), retry/verify KV writes, re-merge concurrent updates, and throw on failed writes rather than reporting success.
- Updated `handleEventsQueueBatch` so valid tenant-scoped events are still persisted even if a `tenant_routing` lookup is missing/invalid, and messages retry on storage failure instead of acking a lost write.
- Verified with unit and integration tests covering event payloads, queue fallback, consumer persistence/merge behavior, duplicate `eventId` deduplication, and cross-company isolation.

## Deployment & Smoke Checks

- Worker: `learn-mcp-step-15` (`https://learn-mcp-step-15.mrahmed42.workers.dev`)
- Reused existing shared infrastructure and the existing Neon branch/database from `step-8` / `step-14-tasks` (no new Neon branch created), and kept `BETTER_AUTH_SECRET` aligned with the shared D1 auth setup (`BETTER_AUTH_URL` set to `https://learn-mcp-step-15.mrahmed42.workers.dev`).
- Verified `GET /` returns `200`, `npm run build:widgets` produces non-empty widget bundles, `npx tsc --noEmit` passes, and redeployed `learn-mcp-step-15` (and redeployed `step-14-tasks` so its `generate_sales_report` Workflow ownership remained intact).

## Client Support & Artifacts

Per the MCP Events extension (`io.modelcontextprotocol/events`) and client support matrix notes as of late 2026, native push delivery is not yet exposed in Claude or ChatGPT in this setup, so both clients verify events via `list_recent_events` after subscribing and placing orders.

- Claude screenshot: `step-15-events/claude.png` (showing `order.created` event `0b8ed8c9-0848-4565-8aac-da42332a736c` for order `ORD-4d3ea653-6e69-44ef-8737-9a23f191af03` with envelope and payload)
- ChatGPT screenshot: `step-15-events/chatgpt.png` (showing `list_recent_events` returning `order.created` event `0b8ed8c9-0848-4565-8aac-da42332a736c` for order `ORD-4d3ea653-6e69-44ef-8737-9a23f191af03` with payload)
- Project defence video (up to 5 minutes): `[https://youtu.be/wIsedFdgohI]`