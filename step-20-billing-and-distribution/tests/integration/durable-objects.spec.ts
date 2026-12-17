import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DRAFT_TTL_MS,
  getUserState,
  userStateObjectName,
  WRITE_LIMIT,
  WRITE_WINDOW_MS,
} from "../../src/durable-objects/user-state";

function tenant(orgId: string, userId: string) {
  return { orgId, userId, role: "member", tier: "shared" as const, organizationName: orgId };
}

const line = (productId: string, quantity: number, unitPrice = 10) => ({
  productId,
  name: `Product ${productId}`,
  quantity,
  unitPrice,
  lineTotal: Math.round(unitPrice * quantity * 100) / 100,
});

describe("UserState Durable Object", () => {
  it("names each object from the company and user, never tool input", () => {
    // Same user ID in two companies must resolve to two different objects.
    const a = userStateObjectName(tenant("org-a", "user-1"));
    const b = userStateObjectName(tenant("org-b", "user-1"));
    expect(a).toBe("org:org-a:user:user-1");
    expect(b).toBe("org:org-b:user:user-1");
    expect(a).not.toBe(b);
  });

  it("keeps one user's draft from leaking into another company's object", async () => {
    const userInA = getUserState(env, tenant("org-iso-a", "shared-user"));
    const userInB = getUserState(env, tenant("org-iso-b", "shared-user"));

    await userInA.clearDraft();
    await userInB.clearDraft();

    await userInA.addLine({
      customerId: "cust-a",
      customerName: "Customer A",
      line: line("prod-a", 1),
    });

    const viewB = await userInB.viewDraft();
    expect(viewB.draft).toBeNull();
    expect(viewB.itemCount).toBe(0);

    const viewA = await userInA.viewDraft();
    expect(viewA.draft?.customerId).toBe("cust-a");
    expect(viewA.itemCount).toBe(1);
  });

  it("builds a draft over several calls and merges repeated products", async () => {
    const stub = getUserState(env, tenant("org-draft", "user-1"));
    await stub.clearDraft();

    const first = await stub.addLine({
      customerId: "cust-1",
      customerName: "Northwind",
      line: line("prod-1", 2, 10),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await stub.addLine({
      customerId: "cust-1",
      customerName: "Northwind",
      line: line("prod-2", 1, 5),
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.view.lineCount).toBe(2);
    expect(second.view.total).toBe(25);

    const third = await stub.addLine({
      customerId: "cust-1",
      customerName: "Northwind",
      line: line("prod-1", 1, 10),
    });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    // prod-1 is merged, not duplicated.
    expect(third.view.lineCount).toBe(2);
    const prod1 = third.view.draft?.items.find((i) => i.productId === "prod-1");
    expect(prod1?.quantity).toBe(3);
    expect(prod1?.lineTotal).toBe(30);
    expect(third.view.total).toBe(35);
  });

  it("refuses to mix customers in one draft", async () => {
    const stub = getUserState(env, tenant("org-conflict", "user-1"));
    await stub.clearDraft();

    await stub.addLine({
      customerId: "cust-1",
      customerName: "First",
      line: line("prod-1", 1),
    });
    const conflict = await stub.addLine({
      customerId: "cust-2",
      customerName: "Second",
      line: line("prod-2", 1),
    });

    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.reason).toBe("customer_conflict");
    expect(conflict.currentCustomerId).toBe("cust-1");
  });

  it("enforces an exact per-user write rate limit", async () => {
    const stub = getUserState(env, tenant("org-rate", "user-1"));

    for (let i = 0; i < WRITE_LIMIT; i += 1) {
      const decision = await stub.checkRateLimit();
      expect(decision.allowed).toBe(true);
    }

    const blocked = await stub.checkRateLimit();
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(WRITE_WINDOW_MS);
  });

  it("recovers after the rate-limit window resets", async () => {
    const stub = getUserState(env, tenant("org-rate-recover", "user-1"));

    // Use up the whole window, then confirm the next call is refused.
    for (let i = 0; i < WRITE_LIMIT; i += 1) {
      expect((await stub.checkRateLimit()).allowed).toBe(true);
    }
    expect((await stub.checkRateLimit()).allowed).toBe(false);

    // Move the stored window start into the past so the next call falls in a
    // fresh window, like it would after waiting out the 60 seconds.
    await runInDurableObject(stub, async (_instance, state) => {
      const rate = await state.storage.get<{
        windowStart: number;
        count: number;
      }>("rate");
      if (!rate) throw new Error("expected rate-limit state");
      rate.windowStart = Date.now() - (WRITE_WINDOW_MS + 1000);
      await state.storage.put("rate", rate);
    });

    const recovered = await stub.checkRateLimit();
    expect(recovered.allowed).toBe(true);
    expect(recovered.remaining).toBe(WRITE_LIMIT - 1);
    expect(recovered.retryAfterMs).toBe(0);
  });

  it("clears a draft left untouched for 24 hours when the alarm fires", async () => {
    const stub = getUserState(env, tenant("org-alarm", "user-1"));
    await stub.clearDraft();
    await stub.addLine({
      customerId: "cust-1",
      customerName: "Northwind",
      line: line("prod-1", 1),
    });

    // Pretend the draft was last touched 25 hours ago.
    await runInDurableObject(stub, async (_instance, state) => {
      const draft = await state.storage.get<{ updatedAt: number }>("draft");
      if (!draft) throw new Error("expected a draft");
      draft.updatedAt = Date.now() - (DRAFT_TTL_MS + 60 * 60 * 1000);
      await state.storage.put("draft", draft);
    });

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const view = await stub.viewDraft();
    expect(view.draft).toBeNull();

    // After cleanup the alarm has fired and no longer needs to be set.
    const alarm = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBeNull();
  });

  it("schedules the 24h clean-up alarm on add and cancels it on clear", async () => {
    const stub = getUserState(env, tenant("org-alarm-schedule", "user-1"));
    await stub.clearDraft();

    await stub.addLine({
      customerId: "cust-1",
      customerName: "Northwind",
      line: line("prod-1", 1),
    });

    const scheduled = await runInDurableObject(stub, async (_instance, state) => {
      const alarm = await state.storage.getAlarm();
      const draft = await state.storage.get<{ updatedAt: number }>("draft");
      return { alarm, updatedAt: draft?.updatedAt ?? null };
    });
    expect(scheduled.updatedAt).not.toBeNull();
    expect(scheduled.alarm).toBe(scheduled.updatedAt! + DRAFT_TTL_MS);

    await stub.clearDraft();
    const afterClear = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(afterClear).toBeNull();
  });

  it("reschedules instead of clearing when the alarm fires before the draft expires", async () => {
    const stub = getUserState(env, tenant("org-alarm-reschedule", "user-1"));
    await stub.clearDraft();
    await stub.addLine({
      customerId: "cust-1",
      customerName: "Northwind",
      line: line("prod-1", 1),
    });

    // Force the alarm to fire early, while the draft is still fresh.
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const after = await runInDurableObject(stub, async (_instance, state) => {
      const draft = await state.storage.get<{ updatedAt: number }>("draft");
      const alarm = await state.storage.getAlarm();
      return { draft, alarm };
    });
    // The draft survives, and a new alarm is set for its real expiry.
    expect(after.draft).not.toBeNull();
    expect(after.alarm).toBe(after.draft!.updatedAt + DRAFT_TTL_MS);
  });
});
