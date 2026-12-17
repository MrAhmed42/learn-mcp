import type { Queryable } from "./db";

export type PlanId = "free" | "pro" | "team";

export interface BillingPlan {
  planId: PlanId;
  name: string;
  monthlyToolCalls: number;
  monthlyReportRuns: number;
  stripePriceId: string | null;
}

export interface CompanyBilling {
  orgId: string;
  planId: PlanId;
  status: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  checkoutSessionId: string | null;
  currentPeriodEnd: string | null;
  lastEventCreated: number;
  lastEventId: string | null;
  updatedAt: string;
}

export interface BillingEnv {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_FREE?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  BILLING_PUBLIC_BASE_URL?: string;
  BETTER_AUTH_URL?: string;
}

export const PLAN_LIMITS: Record<PlanId, { name: string; monthlyToolCalls: number; monthlyReportRuns: number }> = {
  free: { name: "Free", monthlyToolCalls: 60, monthlyReportRuns: 2 },
  pro: { name: "Pro", monthlyToolCalls: 500, monthlyReportRuns: 20 },
  team: { name: "Team", monthlyToolCalls: 2000, monthlyReportRuns: 100 },
};

export const PLAN_ORDER: PlanId[] = ["free", "pro", "team"];

export function planAtLeast(current: PlanId, required: PlanId): boolean {
  return PLAN_ORDER.indexOf(current) >= PLAN_ORDER.indexOf(required);
}

export function isPlanId(v: unknown): v is PlanId {
  return v === "free" || v === "pro" || v === "team";
}

export function planForPriceId(env: BillingEnv, priceId: string | null | undefined): PlanId | null {
  if (!priceId) return null;
  if (env.STRIPE_PRICE_PRO && priceId === env.STRIPE_PRICE_PRO) return "pro";
  if (env.STRIPE_PRICE_TEAM && priceId === env.STRIPE_PRICE_TEAM) return "team";
  if (env.STRIPE_PRICE_FREE && priceId === env.STRIPE_PRICE_FREE) return "free";
  return null;
}

export function priceIdForPlan(env: BillingEnv, planId: PlanId): string | null {
  if (planId === "pro") return env.STRIPE_PRICE_PRO?.trim() || null;
  if (planId === "team") return env.STRIPE_PRICE_TEAM?.trim() || null;
  return env.STRIPE_PRICE_FREE?.trim() || null;
}

export function upgradeUrl(env: BillingEnv, orgId: string): string {
  const base = (env.BILLING_PUBLIC_BASE_URL?.trim() || env.BETTER_AUTH_URL?.trim() || "").replace(/\/$/, "");
  const u = new URL((base || "https://example.invalid") + "/billing/upgrade");
  u.searchParams.set("org", orgId);
  return u.toString();
}

function asString(v: unknown): string { return typeof v === "string" ? v : v == null ? "" : String(v); }
function asInt(v: unknown): number { const n = typeof v === "number" ? v : Number(v ?? 0); return Number.isFinite(n) ? Math.trunc(n) : 0; }

export async function ensureCompanyBilling(db: Queryable, orgId: string): Promise<CompanyBilling> {
  await db.query(
    `INSERT INTO company_billing (org_id, plan_id, status)
     VALUES ($1, 'free', 'active')
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );
  return getCompanyBilling(db, orgId);
}

export async function getCompanyBilling(db: Queryable, orgId: string): Promise<CompanyBilling> {
  const rows = await db.query(
    `SELECT org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, stripe_price_id,
            checkout_session_id, current_period_end, last_event_created, last_event_id, updated_at
       FROM company_billing WHERE org_id = $1 LIMIT 1`,
    [orgId],
  );
  const r = rows[0];
  if (!r) {
    return {
      orgId, planId: "free", status: "active", stripeCustomerId: null, stripeSubscriptionId: null,
      stripePriceId: null, checkoutSessionId: null, currentPeriodEnd: null, lastEventCreated: 0, lastEventId: null,
      updatedAt: new Date().toISOString(),
    };
  }
  const planId = isPlanId(r.plan_id) ? r.plan_id : "free";
  return {
    orgId: asString(r.org_id),
    planId,
    status: asString(r.status) || "active",
    stripeCustomerId: asString(r.stripe_customer_id) || null,
    stripeSubscriptionId: asString(r.stripe_subscription_id) || null,
    stripePriceId: asString(r.stripe_price_id) || null,
    checkoutSessionId: asString(r.checkout_session_id) || null,
    currentPeriodEnd: r.current_period_end ? new Date(asString(r.current_period_end)).toISOString() : null,
    lastEventCreated: asInt(r.last_event_created),
    lastEventId: asString(r.last_event_id) || null,
    updatedAt: r.updated_at ? new Date(asString(r.updated_at)).toISOString() : new Date().toISOString(),
  };
}

export async function getPlan(db: Queryable, planId: PlanId): Promise<BillingPlan> {
  const rows = await db.query(
    `SELECT plan_id, name, monthly_tool_calls, monthly_report_runs, stripe_price_id
       FROM billing_plans WHERE plan_id = $1 LIMIT 1`,
    [planId],
  );
  const r = rows[0];
  const fallback = PLAN_LIMITS[planId];
  if (!r) return { planId, name: fallback.name, monthlyToolCalls: fallback.monthlyToolCalls, monthlyReportRuns: fallback.monthlyReportRuns, stripePriceId: null };
  return {
    planId,
    name: asString(r.name) || fallback.name,
    monthlyToolCalls: asInt(r.monthly_tool_calls) || fallback.monthlyToolCalls,
    monthlyReportRuns: asInt(r.monthly_report_runs) || fallback.monthlyReportRuns,
    stripePriceId: asString(r.stripe_price_id) || null,
  };
}

export async function recordCheckoutSession(db: Queryable, input: {
  checkoutSessionId: string; orgId: string; planId: PlanId; stripePriceId: string | null; createdByUserId: string;
}): Promise<void> {
  await db.query(
    `INSERT INTO billing_checkout_sessions (checkout_session_id, org_id, plan_id, stripe_price_id, status, created_by_user_id)
     VALUES ($1,$2,$3,$4,'created',$5)
     ON CONFLICT (checkout_session_id) DO UPDATE SET org_id=EXCLUDED.org_id, plan_id=EXCLUDED.plan_id, status='created', updated_at=now()`,
    [input.checkoutSessionId, input.orgId, input.planId, input.stripePriceId, input.createdByUserId],
  );
  await db.query(
    `UPDATE company_billing SET checkout_session_id=$2, updated_at=now() WHERE org_id=$1`,
    [input.orgId, input.checkoutSessionId],
  );
}

export async function getCheckoutSessionOrg(db: Queryable, checkoutSessionId: string): Promise<{ orgId: string; planId: PlanId } | null> {
  const rows = await db.query(
    `SELECT org_id, plan_id FROM billing_checkout_sessions WHERE checkout_session_id=$1 LIMIT 1`,
    [checkoutSessionId],
  );
  const r = rows[0];
  if (!r) return null;
  const planId = isPlanId(r.plan_id) ? r.plan_id : "free";
  return { orgId: asString(r.org_id), planId };
}

export interface StripeEventResult {
  applied: boolean;
  reason: string;
  orgId?: string;
  planId?: PlanId;
}

export async function applyStripeEvent(db: Queryable, event: {
  id: string; type: string; created: number; orgId: string; planId: PlanId | null;
  stripeCustomerId?: string | null; stripeSubscriptionId?: string | null; stripePriceId?: string | null;
  currentPeriodEnd?: string | null; status?: string | null;
}): Promise<StripeEventResult> {
  // Dedupe by event_id
  const existing = await db.query(`SELECT event_id FROM billing_webhook_events WHERE event_id=$1 LIMIT 1`, [event.id]);
  if (existing.length > 0) {
    return { applied: false, reason: "duplicate_event", orgId: event.orgId };
  }

  await ensureCompanyBilling(db, event.orgId);
  const current = await getCompanyBilling(db, event.orgId);

  // Ignore stale events older than already-applied plan change.
  if (event.created < current.lastEventCreated) {
    await db.query(
      `INSERT INTO billing_webhook_events (event_id, event_type, org_id, event_created) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [event.id, event.type, event.orgId, event.created],
    );
    return { applied: false, reason: "stale_event", orgId: event.orgId, planId: current.planId };
  }
  // Same timestamp but different event id already applied later? treat as stale if we have a last_event_id and created not greater
  if (event.created === current.lastEventCreated && current.lastEventId && current.lastEventId !== event.id) {
    await db.query(
      `INSERT INTO billing_webhook_events (event_id, event_type, org_id, event_created) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [event.id, event.type, event.orgId, event.created],
    );
    return { applied: false, reason: "stale_event", orgId: event.orgId, planId: current.planId };
  }

  const nextPlan = event.planId ?? current.planId;
  const nextStatus = event.status ?? (event.type === "customer.subscription.deleted" ? "canceled" : current.status);
  const effectivePlan: PlanId = (event.type === "customer.subscription.deleted" || nextStatus === "canceled" || nextStatus === "unpaid") ? "free" : nextPlan;

  await db.query(
    `UPDATE company_billing SET
       plan_id=$2,
       status=$3,
       stripe_customer_id=COALESCE($4, stripe_customer_id),
       stripe_subscription_id=COALESCE($5, stripe_subscription_id),
       stripe_price_id=COALESCE($6, stripe_price_id),
       current_period_end=COALESCE($7::timestamptz, current_period_end),
       last_event_created=$8,
       last_event_id=$9,
       updated_at=now()
     WHERE org_id=$1`,
    [event.orgId, effectivePlan, nextStatus, event.stripeCustomerId ?? null, event.stripeSubscriptionId ?? null, event.stripePriceId ?? null, event.currentPeriodEnd ?? null, event.created, event.id],
  );
  await db.query(
    `INSERT INTO billing_webhook_events (event_id, event_type, org_id, event_created) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [event.id, event.type, event.orgId, event.created],
  );
  if (event.stripeSubscriptionId || event.stripeCustomerId) {
    // no-op; stored above
  }
  return { applied: true, reason: "applied", orgId: event.orgId, planId: effectivePlan };
}

export async function stripeFetch(env: BillingEnv, path: string, init?: RequestInit): Promise<Response> {
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured.");
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${key}`);
  if (!headers.has("Content-Type") && init?.body) headers.set("Content-Type", "application/x-www-form-urlencoded");
  return fetch(`https://api.stripe.com${path}`, { ...init, headers });
}

export async function createCheckoutSession(env: BillingEnv, input: {
  orgId: string; planId: PlanId; customerEmail?: string; successUrl: string; cancelUrl: string;
}): Promise<{ id: string; url: string }> {
  const priceId = priceIdForPlan(env, input.planId);
  if (!priceId) throw new Error(`No Stripe price configured for plan ${input.planId}. Set STRIPE_PRICE_${input.planId.toUpperCase()}.`);
  const body = new URLSearchParams();
  body.set("mode", "subscription");
  body.set("line_items[0][price]", priceId);
  body.set("line_items[0][quantity]", "1");
  body.set("success_url", input.successUrl);
  body.set("cancel_url", input.cancelUrl);
  body.set("client_reference_id", input.orgId);
  body.set("metadata[org_id]", input.orgId);
  body.set("metadata[plan_id]", input.planId);
  body.set("subscription_data[metadata][org_id]", input.orgId);
  body.set("subscription_data[metadata][plan_id]", input.planId);
  if (input.customerEmail) body.set("customer_email", input.customerEmail);
  const res = await stripeFetch(env, "/v1/checkout/sessions", { method: "POST", body });
  const data = await res.json() as any;
  if (!res.ok) throw new Error(data?.error?.message || "Stripe checkout session creation failed.");
  return { id: asString(data.id), url: asString(data.url) };
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyStripeSignature(payload: string, header: string | null, secret: string | undefined): Promise<boolean> {
  const sec = secret?.trim();
  if (!sec || !header) return false;
  const parts = header.split(",").map((p) => p.trim());
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  const v1s = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || v1s.length === 0) return false;
  // tolerate 5 min
  const age = Math.abs(Date.now() / 1000 - Number(t));
  if (!Number.isFinite(age) || age > 300) return false;
  const expected = await hmacSha256Hex(sec, `${t}.${payload}`);
  return v1s.some((v) => timingSafeEqual(v, expected));
}

export type StripeWebhookEvent = {
  id: string; type: string; created: number; data: { object: any };
};

export function parseStripeEvent(payload: string): StripeWebhookEvent {
  const obj = JSON.parse(payload);
  if (!obj || typeof obj !== "object" || typeof obj.id !== "string" || typeof obj.type !== "string") {
    throw new Error("Invalid Stripe event payload.");
  }
  return { id: obj.id, type: obj.type, created: asInt(obj.created), data: { object: obj.data?.object ?? {} } };
}
