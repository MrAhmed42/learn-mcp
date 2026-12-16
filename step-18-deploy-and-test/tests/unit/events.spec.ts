import { describe, expect, it } from "vitest";
import { appendRecentEvent, isStockroomEvent, makeEvent, ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../../src/events";

describe("stockroom events", () => {
  it("validates an order.created event", () => {
    const e = makeEvent(ORDER_CREATED, { orgId: "org_1", userId: "user_1", requestId: "req_1" }, {
      orderId: "ord-1", orderTotal: 10, currency: "USD", customerName: "Acme", itemCount: 2,
    }, "evt-1");
    expect(isStockroomEvent(e)).toBe(true);
  });

  it("rejects bad payloads", () => {
    expect(isStockroomEvent({ kind: "stockroom_event", eventId: "x", name: ORDER_CREATED, occurredAt: new Date().toISOString(), envelope: { orgId: "o", userId: "u", requestId: "r" }, payload: { nope: true } })).toBe(false);
  });

  it("dedupes by eventId when appending", async () => {
    const store = new Map<string, string>();
    const kv = {
      async get(key: string) { return store.get(key) ?? null; },
      async put(key: string, value: string) { store.set(key, value); },
    } as unknown as KVNamespace;
    const e = makeEvent(SALES_THRESHOLD_REACHED, { orgId: "org_1", userId: "user_1", requestId: "req_1" }, {
      month: "2026-12", totalSales: 100, threshold: 50, currency: "USD",
    }, "evt-deterministic");
    const a = await appendRecentEvent(kv, "org_1", e);
    const b = await appendRecentEvent(kv, "org_1", e);
    expect(a.appended).toBe(true);
    expect(b.appended).toBe(false);
    expect(b.events.length).toBe(1);
  });

  it("throws when KV put fails (so queue consumer can retry instead of acking loss)", async () => {
    const store = new Map<string, string>();
    const kv = {
      async get(key: string) { return store.get(key) ?? null; },
      async put() { throw new Error("KV rate limited"); },
    } as unknown as KVNamespace;
    const e = makeEvent(ORDER_CREATED, { orgId: "org_1", userId: "user_1", requestId: "req_1" }, {
      orderId: "ord-2", orderTotal: 10, currency: "USD", customerName: "Acme", itemCount: 1,
    }, "evt-2");
    await expect(appendRecentEvent(kv, "org_1", e)).rejects.toThrow(/rate limited/);
    expect(store.size).toBe(0);
  });
});
