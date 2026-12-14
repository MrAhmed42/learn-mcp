import { describe, expect, it } from "vitest";
import { appendRecentEvent, handleEventsQueueBatch, makeEvent, ORDER_CREATED } from "../../src/events";

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      async get(key: string) { return store.get(key) ?? null; },
      async put(key: string, value: string) { store.set(key, value); },
      async delete(key: string) { store.delete(key); },
      async list() { return { keys: [], list_complete: true, cursor: "" }; },
    } as unknown as KVNamespace,
  };
}

describe("events queue consumer", () => {
  it("stores a valid order.created event even when tenant routing row is missing", async () => {
    const { kv, store } = fakeKv();
    const event = makeEvent(ORDER_CREATED, { orgId: "org-missing", userId: "user-1", requestId: "req-1" }, {
      orderId: "ord-1", orderTotal: 10, currency: "USD", customerName: "Acme", itemCount: 1,
    }, "evt-1");
    const acked: string[] = [];
    const retried: string[] = [];

    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => {
            if (sql.includes('FROM "member"')) return { role: "owner" };
            if (sql.includes("FROM tenant_routing")) return null;
            return null;
          },
        }),
      }),
    } as unknown as D1Database;

    await handleEventsQueueBatch({ DB: db, TENANT_KV: kv } as any, {
      messages: [{ body: event, ack() { acked.push(event.eventId); }, retry() { retried.push(event.eventId); } }],
    } as any);

    expect(acked).toEqual(["evt-1"]);
    expect(retried).toEqual([]);
    expect(store.get("org:org-missing:events:recent")).toContain("ord-1");
  });

  it("merges concurrent appends so a newer event does not erase an existing one", async () => {
    const { kv } = fakeKv();
    const e1 = makeEvent(ORDER_CREATED, { orgId: "org-a", userId: "u1", requestId: "r1" }, { orderId: "ord-1", orderTotal: 10, currency: "USD", customerName: "A", itemCount: 1 }, "evt-1");
    const e2 = makeEvent(ORDER_CREATED, { orgId: "org-a", userId: "u1", requestId: "r2" }, { orderId: "ord-2", orderTotal: 20, currency: "USD", customerName: "B", itemCount: 1 }, "evt-2");
    await appendRecentEvent(kv, "org-a", e1);
    // Simulate stale writer overwriting with only e2 by forcing a read race: manually set stale base then append.
    const staleOnlyE2 = JSON.stringify([e2]);
    // Write stale state (lost e1) then append e1 again through helper which should merge.
    await kv.put("org:org-a:events:recent", staleOnlyE2);
    const res = await appendRecentEvent(kv, "org-a", e1);
    const ids = res.events.map((e) => e.eventId);
    expect(ids).toContain("evt-1");
    expect(ids).toContain("evt-2");
  });
});
