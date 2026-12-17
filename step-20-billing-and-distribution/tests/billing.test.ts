import { describe, expect, it } from "vitest";
import { applyStripeEvent } from "../src/billing";

function makeDb(state: any) {
  return {
    async query(sql: string, params: any[] = []) {
      const s = sql.toLowerCase();
      if (s.includes("insert into company_billing")) {
        const org = params[0];
        if (!state.billing[org]) state.billing[org] = { org_id: org, plan_id: "free", status: "active", stripe_customer_id: null, stripe_subscription_id: null, stripe_price_id: null, checkout_session_id: null, current_period_end: null, last_event_created: 0, last_event_id: null, updated_at: new Date().toISOString() };
        return [];
      }
      if (s.includes("select org_id, plan_id, status") && s.includes("from company_billing")) {
        const org = params[0];
        return state.billing[org] ? [state.billing[org]] : [];
      }
      if (s.includes("from billing_webhook_events where event_id")) {
        const id = params[0];
        return state.events[id] ? [{ event_id: id }] : [];
      }
      if (s.startsWith("update company_billing set")) {
        const [org, plan, status, cust, sub, price, periodEnd, created, eventId] = params;
        const row = state.billing[org];
        row.plan_id = plan; row.status = status;
        if (cust) row.stripe_customer_id = cust;
        if (sub) row.stripe_subscription_id = sub;
        if (price) row.stripe_price_id = price;
        if (periodEnd) row.current_period_end = periodEnd;
        row.last_event_created = created; row.last_event_id = eventId; row.updated_at = new Date().toISOString();
        return [];
      }
      if (s.includes("insert into billing_webhook_events")) {
        const [id, type, org, created] = params;
        if (!state.events[id]) state.events[id] = { event_id: id, event_type: type, org_id: org, event_created: created };
        return [];
      }
      throw new Error("unexpected sql: " + sql);
    },
  } as any;
}

describe("billing webhook idempotency/order", () => {
  it("dedupes duplicate event ids and ignores stale older events", async () => {
    const state = { billing: {}, events: {} as Record<string, any> };
    const db = makeDb(state);
    const base = { orgId: "org_A", stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1", stripePriceId: "price_pro" };
    const newer = await applyStripeEvent(db, { id: "evt_new", type: "checkout.session.completed", created: 200, planId: "pro", status: "active", ...base } as any);
    expect(newer.applied).toBe(true);
    expect(state.billing["org_A"].plan_id).toBe("pro");

    const dup = await applyStripeEvent(db, { id: "evt_new", type: "checkout.session.completed", created: 200, planId: "pro", status: "active", ...base } as any);
    expect(dup.applied).toBe(false);
    expect(dup.reason).toBe("duplicate_event");

    const stale = await applyStripeEvent(db, { id: "evt_old", type: "customer.subscription.updated", created: 100, planId: "free", status: "active", ...base, stripePriceId: "price_free" } as any);
    expect(stale.applied).toBe(false);
    expect(stale.reason).toBe("stale_event");
    expect(state.billing["org_A"].plan_id).toBe("pro");
  });
});
