import {
  applyStripeEvent,
  ensureCompanyBilling,
  getCheckoutSessionOrg,
  planForPriceId,
  type BillingEnv,
  type PlanId,
  type StripeEventResult,
  type StripeWebhookEvent,
} from "./billing";
import { withTenant, type DatabaseEnv } from "./db";
import type { TenantContext } from "./tenant";

export interface WebhookEnv extends BillingEnv, DatabaseEnv {
  DB: D1Database;
}

type Tier = "shared" | "enterprise";

interface WebhookDetails {
  hintedOrg: string | null;
  checkoutSessionId: string | null;
  subscriptionId: string | null;
  customerId: string | null;
  priceId: string | null;
  status: string | null;
  currentPeriodEnd: string | null;
}

export interface ResolvedWebhookTenant {
  orgId: string;
  tier: Tier;
  planId: PlanId | null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function tierFromRow(value: unknown): Tier {
  return value === "enterprise" ? "enterprise" : "shared";
}

function systemContext(orgId: string, tier: Tier): TenantContext {
  return { orgId, userId: "stripe-webhook", role: "system", tier };
}

export function readWebhookDetails(event: StripeWebhookEvent): WebhookDetails {
  const obj = (event.data.object ?? {}) as Record<string, unknown>;
  const metadata = (obj.metadata ?? {}) as Record<string, unknown>;
  const items = obj.items as { data?: Array<{ price?: { id?: unknown } }> } | undefined;
  const lines = obj.lines as { data?: Array<{ price?: { id?: unknown } }> } | undefined;
  const plan = obj.plan as { id?: unknown } | undefined;
  const priceId =
    asString(items?.data?.[0]?.price?.id) ??
    asString(lines?.data?.[0]?.price?.id) ??
    asString(plan?.id);

  return {
    hintedOrg: asString(metadata.org_id) ?? asString(obj.client_reference_id),
    checkoutSessionId:
      event.type === "checkout.session.completed"
        ? asString(obj.id)
        : asString(obj.checkout_session) ??
          (obj.object === "checkout.session" ? asString(obj.id) : null),
    subscriptionId:
      obj.object === "subscription" ? asString(obj.id) : asString(obj.subscription),
    customerId: asString(obj.customer),
    priceId,
    status: asString(obj.status),
    currentPeriodEnd:
      typeof obj.current_period_end === "number"
        ? new Date(obj.current_period_end * 1000).toISOString()
        : null,
  };
}

/**
 * Stripe metadata is only a hint for finding the right tenant database. The
 * stored checkout session or billing record must confirm the same company under
 * that tenant's row-level security, so metadata alone cannot move another
 * company's billing state.
 */
export async function resolveWebhookTenant(
  env: WebhookEnv,
  event: StripeWebhookEvent,
  details: WebhookDetails,
): Promise<ResolvedWebhookTenant | null> {
  if (details.hintedOrg) {
    const trow = await env.DB.prepare(
      `SELECT tier FROM tenant_routing WHERE org_id = ? LIMIT 1`,
    )
      .bind(details.hintedOrg)
      .first<{ tier: string }>();
    if (!trow) return null;
    const tier = tierFromRow(trow.tier);

    if (details.checkoutSessionId) {
      const record = await withTenant(
        systemContext(details.hintedOrg, tier),
        env,
        (db) => getCheckoutSessionOrg(db, details.checkoutSessionId!),
      );
      if (!record || record.orgId !== details.hintedOrg) return null;
      return { orgId: record.orgId, tier, planId: record.planId };
    }

    if (details.subscriptionId || details.customerId) {
      const billing = await withTenant(
        systemContext(details.hintedOrg, tier),
        env,
        (db) => ensureCompanyBilling(db, details.hintedOrg!),
      );
      if (
        details.subscriptionId &&
        billing.stripeSubscriptionId &&
        billing.stripeSubscriptionId !== details.subscriptionId
      ) {
        return null;
      }
      if (
        details.customerId &&
        billing.stripeCustomerId &&
        billing.stripeCustomerId !== details.customerId
      ) {
        return null;
      }
      return { orgId: details.hintedOrg, tier, planId: null };
    }
    return null;
  }

  const orgRows = await env.DB.prepare(
    `SELECT org_id, tier FROM tenant_routing`,
  ).all<{ org_id: string; tier: string }>();

  for (const row of orgRows.results ?? []) {
    const tier = tierFromRow(row.tier);
    try {
      const billing = await withTenant(systemContext(row.org_id, tier), env, (db) =>
        ensureCompanyBilling(db, row.org_id),
      );
      if (
        details.subscriptionId &&
        billing.stripeSubscriptionId === details.subscriptionId
      ) {
        return { orgId: row.org_id, tier, planId: null };
      }
      if (
        details.customerId &&
        billing.stripeCustomerId === details.customerId
      ) {
        return { orgId: row.org_id, tier, planId: null };
      }
      if (
        details.checkoutSessionId &&
        billing.checkoutSessionId === details.checkoutSessionId
      ) {
        const record = await withTenant(
          systemContext(row.org_id, tier),
          env,
          (db) => getCheckoutSessionOrg(db, details.checkoutSessionId!),
        );
        if (record && record.orgId === row.org_id) {
          return { orgId: row.org_id, tier, planId: record.planId };
        }
      }
    } catch {
      // An unavailable tenant database must not stop other tenants.
    }
  }
  return null;
}

export async function processStripeWebhook(
  env: WebhookEnv,
  event: StripeWebhookEvent,
): Promise<{ received: true; ignored?: string } & Partial<StripeEventResult>> {
  const details = readWebhookDetails(event);
  const resolved = await resolveWebhookTenant(env, event, details);
  if (!resolved) return { received: true, ignored: "unresolved_org" };

  const planId = planForPriceId(env, details.priceId) ?? resolved.planId;
  const result = await withTenant(systemContext(resolved.orgId, resolved.tier), env, (db) =>
    applyStripeEvent(db, {
      id: event.id,
      type: event.type,
      created: event.created,
      orgId: resolved.orgId,
      planId,
      stripeCustomerId: details.customerId,
      stripeSubscriptionId: details.subscriptionId,
      stripePriceId: details.priceId,
      currentPeriodEnd: details.currentPeriodEnd,
      status: details.status,
    }),
  );
  return { received: true, ...result };
}
