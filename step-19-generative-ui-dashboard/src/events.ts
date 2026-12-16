/**
 * Step 15: domain events for the sales server.
 *
 * Events are small, tenant-scoped facts about the business. They carry the
 * tenant envelope (org/user/request IDs) so a handler can re-check authority,
 * and they carry only IDs and business values a model can act on - never full
 * personal data (no email, phone, address, card, or free-form notes).
 *
 * Delivery is at-least-once through the `stockroom-events` queue, so every
 * consumer write is idempotent and every event has a stable ID.
 */

import { withTenant, type DatabaseEnv, type Queryable } from "./db";
import { BINDING_BY_TIER, assertTenantEnvelope, isDatabaseBindingName, isTenantTier, type TenantContext, type TenantEnvelope } from "./tenant";
import type { UserState } from "./durable-objects/user-state";

export const EVENTS_QUEUE = "stockroom-events";
export const ORDER_CREATED = "order.created" as const;
export const SALES_THRESHOLD_REACHED = "sales.threshold_reached" as const;

export type EventName = typeof ORDER_CREATED | typeof SALES_THRESHOLD_REACHED;

export interface OrderCreatedPayload {
  orderId: string;
  orderTotal: number;
  currency: string;
  customerName: string;
  itemCount: number;
}

export interface SalesThresholdReachedPayload {
  month: string; // YYYY-MM
  totalSales: number;
  threshold: number;
  currency: string;
}

export type EventPayload = OrderCreatedPayload | SalesThresholdReachedPayload;

export interface StockroomEvent {
  kind: "stockroom_event";
  eventId: string;
  name: EventName;
  occurredAt: string;
  envelope: TenantEnvelope;
  payload: EventPayload;
}

export interface EventsEnv extends DatabaseEnv {
  DB: D1Database;
  EVENTS?: Queue;
  TENANT_KV?: KVNamespace;
}

const MAX_RECENT = 50;
const MAX_ID = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStockroomEvent(value: unknown): value is StockroomEvent {
  if (!isRecord(value)) return false;
  if (value.kind !== "stockroom_event") return false;
  if (typeof value.eventId !== "string" || value.eventId.length === 0 || value.eventId.length > MAX_ID) return false;
  if (value.name !== ORDER_CREATED && value.name !== SALES_THRESHOLD_REACHED) return false;
  if (typeof value.occurredAt !== "string" || !value.occurredAt) return false;
  try { assertTenantEnvelope(value.envelope); } catch { return false; }
  if (!isRecord(value.payload)) return false;
  if (value.name === ORDER_CREATED) {
    const p = value.payload;
    return typeof p.orderId === "string" && typeof p.orderTotal === "number" && typeof p.currency === "string"
      && typeof p.customerName === "string" && typeof p.itemCount === "number";
  }
  const p = value.payload;
  return typeof p.month === "string" && typeof p.totalSales === "number" && typeof p.threshold === "number" && typeof p.currency === "string";
}

export function makeEvent(
  name: EventName,
  envelope: TenantEnvelope,
  payload: EventPayload,
  eventId = crypto.randomUUID(),
): StockroomEvent {
  return { kind: "stockroom_event", eventId, name, occurredAt: new Date().toISOString(), envelope, payload };
}

export function eventSummary(event: StockroomEvent): string {
  if (event.name === ORDER_CREATED) {
    const p = event.payload as OrderCreatedPayload;
    return `order.created: ${p.orderId} for ${p.customerName} (${p.orderTotal} ${p.currency})`;
  }
  const p = event.payload as SalesThresholdReachedPayload;
  return `sales.threshold_reached: ${p.month} total ${p.totalSales} ${p.currency} crossed threshold ${p.threshold}`;
}

/** Recent events are stored per company in KV so any user in the company can list them. */
export function recentEventsKey(orgId: string): string {
  return `org:${orgId}:events:recent`;
}

export async function readRecentEvents(
  kv: KVNamespace | undefined,
  orgId: string,
): Promise<StockroomEvent[]> {
  if (!kv) return [];
  try {
    const raw = await kv.get(recentEventsKey(orgId), "text");
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isStockroomEvent);
  } catch {
    return [];
  }
}

function mergeRecentEvents(
  preferred: StockroomEvent[],
  existing: StockroomEvent[],
): StockroomEvent[] {
  const byId = new Map<string, StockroomEvent>();
  for (const event of [...preferred, ...existing]) {
    if (!byId.has(event.eventId)) byId.set(event.eventId, event);
  }
  return [...byId.values()]
    .sort((a, b) => {
      const at = Date.parse(a.occurredAt);
      const bt = Date.parse(b.occurredAt);
      const aTime = Number.isFinite(at) ? at : 0;
      const bTime = Number.isFinite(bt) ? bt : 0;
      if (bTime !== aTime) return bTime - aTime;
      return a.eventId.localeCompare(b.eventId);
    })
    .slice(0, MAX_RECENT);
}

export async function appendRecentEvent(
  kv: KVNamespace | undefined,
  orgId: string,
  event: StockroomEvent,
): Promise<{ appended: boolean; events: StockroomEvent[] }> {
  if (!kv) {
    throw new Error("TENANT_KV binding is not configured; cannot store recent events.");
  }

  // KV is eventually consistent and same-key writes are rate-limited (~1/sec).
  // Read-modify-write can also lose updates under concurrency. Merge by eventId
  // and retry so a valid event is not dropped by a stale overwrite/race.
  for (let attempt = 0; attempt < 6; attempt++) {
    const current = await readRecentEvents(kv, orgId);
    if (current.some((e) => e.eventId === event.eventId)) {
      return { appended: false, events: current };
    }
    const next = mergeRecentEvents([event], current);
    try {
      await kv.put(recentEventsKey(orgId), JSON.stringify(next), { expirationTtl: 7 * 24 * 60 * 60 });
      const after = await readRecentEvents(kv, orgId);
      if (after.some((e) => e.eventId === event.eventId)) {
        // If a concurrent writer dropped unrelated events we had, fold them back in.
        const merged = mergeRecentEvents(after, next);
        if (merged.length !== after.length || merged.some((e, i) => e.eventId !== after[i]?.eventId)) {
          try {
            await kv.put(recentEventsKey(orgId), JSON.stringify(merged), { expirationTtl: 7 * 24 * 60 * 60 });
            const finalEvents = await readRecentEvents(kv, orgId);
            return { appended: true, events: finalEvents.some((e) => e.eventId === event.eventId) ? finalEvents : merged };
          } catch {
            // The event itself is present; best-effort preservation of siblings.
          }
        }
        return { appended: true, events: after };
      }
      // Our write was overwritten before it became visible; retry with merge.
    } catch (error) {
      if (attempt === 5) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
  }

  const events = await readRecentEvents(kv, orgId);
  if (events.some((e) => e.eventId === event.eventId)) return { appended: false, events };
  throw new Error(`Failed to persist event ${event.eventId} for org ${orgId} after retries.`);
}

export async function publishEvent(env: EventsEnv, event: StockroomEvent): Promise<void> {
  if (env.EVENTS) {
    try {
      await env.EVENTS.send(event);
      return;
    } catch (error) {
      // If the queue binding exists but the queue is unavailable, fall back to a
      // direct KV append so order creation still produces a visible event.
      console.error("stockroom event queue send failed; falling back to KV append", event.name, event.eventId, event.envelope.orgId, error);
    }
  }

  await appendRecentEvent(env.TENANT_KV, event.envelope.orgId, event);
}

function monthKey(dateIso: string): string {
  return dateIso.slice(0, 7);
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export async function maybeEmitSalesThresholdReached(
  env: EventsEnv,
  tenant: TenantContext,
  envelope: TenantEnvelope,
  orderDate: string,
  userState?: DurableObjectStub<UserState>,
): Promise<StockroomEvent | null> {
  const month = monthKey(orderDate);
  const monthStart = `${month}-01`;
  // next month start
  const [y, m] = month.split("-").map((v) => Number(v));
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;

  const result = await withTenant(tenant, env, async (db: Queryable) => {
    const settingsRows = await db.query(
      `SELECT currency, sales_threshold AS "salesThreshold" FROM app.company_settings WHERE org_id = $1 LIMIT 1`,
      [tenant.orgId],
    );
    const threshold = asNumber(settingsRows[0]?.salesThreshold);
    const currency = typeof settingsRows[0]?.currency === "string" && settingsRows[0].currency ? String(settingsRows[0].currency) : "USD";
    const totalRows = await db.query(
      `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total
         FROM sales.order_items oi
         JOIN sales.orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        WHERE oi.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`,
      [tenant.orgId, monthStart, next],
    );
    const totalSales = asNumber(totalRows[0]?.total);
    return { threshold, currency, totalSales };
  });

  if (!(result.threshold > 0) || result.totalSales < result.threshold) return null;

  // Dedupe per company+month+threshold using a deterministic event ID.
  const eventId = `evt-threshold-${tenant.orgId}-${month}-${String(result.threshold)}`;
  const event = makeEvent(SALES_THRESHOLD_REACHED, envelope, {
    month,
    totalSales: result.totalSales,
    threshold: result.threshold,
    currency: result.currency,
  }, eventId);

  // Also record in the caller's DO so the per-user state shows the last threshold sent.
  if (userState) {
    try {
      await userState.noteThresholdEvent(month, result.threshold, eventId);
    } catch {
      // Dedupe still holds via the deterministic event ID.
    }
  }

  await publishEvent(env, event);
  return event;
}

export async function emitOrderCreated(
  env: EventsEnv,
  tenant: TenantContext,
  envelope: TenantEnvelope,
  payload: OrderCreatedPayload,
  orderDate: string,
  userState?: DurableObjectStub<UserState>,
): Promise<StockroomEvent> {
  const event = makeEvent(ORDER_CREATED, envelope, payload);
  await publishEvent(env, event);
  // Threshold check runs after the order is committed; it publishes its own event.
  await maybeEmitSalesThresholdReached(env, tenant, envelope, orderDate, userState).catch(() => {});
  return event;
}

/** Queue consumer: store recent events (idempotent) for the company. */
export async function handleEventsQueueBatch(env: EventsEnv, batch: MessageBatch): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (!isStockroomEvent(body)) {
      console.warn("stockroom event dropped: invalid message shape");
      message.ack();
      continue;
    }
    try {
      // Re-check authority at run time: the acting user may have been removed
      // since the event was emitted. If membership is gone, drop the event.
      const member = await env.DB.prepare(
        `SELECT m."role" AS role
           FROM "member" m
          WHERE m."organizationId" = ? AND m."userId" = ?
          LIMIT 1`,
      )
        .bind(body.envelope.orgId, body.envelope.userId)
        .first<{ role: string }>();
      if (!member) {
        console.warn("stockroom event dropped: acting user is no longer a member", body.name, body.eventId, body.envelope.orgId);
        message.ack();
        continue;
      }

      // Best-effort routing check. The envelope was already validated and this
      // queue is internal to the worker; if routing lookup is unavailable/missing
      // we still persist the event so list_recent_events never misses a real
      // order. The read path remains tenant-scoped by the verified org.
      try {
        const row = await env.DB.prepare(
          `SELECT t."tier" AS tier, t."database_binding" AS databaseBinding
             FROM tenant_routing t WHERE t."org_id" = ? LIMIT 1`,
        ).bind(body.envelope.orgId).first<{ tier: string; databaseBinding: string }>();
        if (!row) {
          console.warn("stockroom event routing row missing; storing event anyway", body.name, body.eventId, body.envelope.orgId);
        } else if (!isTenantTier(row.tier) || !isDatabaseBindingName(row.databaseBinding) || BINDING_BY_TIER[row.tier] !== row.databaseBinding) {
          console.warn("stockroom event routing row invalid; storing event anyway", body.name, body.eventId, body.envelope.orgId, row);
        }
      } catch (routingError) {
        console.warn("stockroom event routing check failed; storing event anyway", body.name, body.eventId, body.envelope.orgId, routingError);
      }

      await appendRecentEvent(env.TENANT_KV, body.envelope.orgId, body);
      message.ack();
    } catch (error) {
      console.error("stockroom event delivery failed; will retry", body.name, body.eventId, body.envelope.orgId, error);
      message.retry();
    }
  }
}
