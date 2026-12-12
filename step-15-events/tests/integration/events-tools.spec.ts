import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import type { Queryable } from "../../src/db";
import { createServer, type RequestAuth, type ServerEnv } from "../../src/server";
import { handleEventsQueueBatch, ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../../src/events";

interface Product {
  name: string;
  list_price: number;
}

class SalesRecorder implements Queryable {
  readonly customers = new Map<string, string>();
  readonly products = new Map<string, Product>();
  readonly orders: Array<{ orderId: string; customerId: string; orderDate: string; total: number; customerName: string; itemCount: number }> = [];

  customer(id: string, name: string): this { this.customers.set(id, name); return this; }
  product(id: string, name: string, listPrice: number): this { this.products.set(id, { name, list_price: listPrice }); return this; }

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const statement = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(statement)) return [];
    if (sql.includes("set_config")) return [{ set_config: String(params[0] ?? "") }];

    if (sql.includes("INSERT INTO sales.orders")) {
      const orderDate = String(params[3] ?? "2026-12-10");
      this.orders.push({ orderId: String(params[1]), customerId: String(params[2]), orderDate, total: 0, customerName: "", itemCount: 0 });
      return [{ order_date: orderDate }];
    }
    if (sql.includes("INSERT INTO sales.order_items")) {
      const orderId = String(params[1]);
      const productIds = params[3] as string[];
      const quantities = params[4] as number[];
      const unitPrices = params[5] as number[];
      const order = this.orders.find((o) => o.orderId === orderId);
      if (order) {
        order.itemCount = productIds.length;
        order.total = productIds.reduce((sum, _id, i) => sum + Number(quantities[i]) * Number(unitPrices[i]), 0);
      }
      return [];
    }
    if (sql.includes("FROM sales.customers")) {
      const id = String(params[1] ?? "");
      const name = this.customers.get(id);
      return name === undefined ? [] : [{ customer_id: id, name }];
    }
    if (sql.includes("FROM sales.products")) {
      const second = params[1];
      if (Array.isArray(second)) {
        return second.flatMap((raw) => {
          const id = String(raw);
          const product = this.products.get(id);
          return product ? [{ product_id: id, name: product.name, list_price: product.list_price }] : [];
        });
      }
      const id = String(second ?? "");
      const product = this.products.get(id);
      return product ? [{ product_id: id, name: product.name, list_price: product.list_price }] : [];
    }
    if (sql.includes("app.company_settings")) {
      return [{ currency: "USD", salesThreshold: 0 }];
    }
    if (sql.includes("COALESCE(SUM")) {
      return [{ total: 0 }];
    }
    return [];
  }
  async close(): Promise<void> {}
}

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

function tenant(orgId: string, userId: string): RequestAuth {
  return {
    orgId,
    orgSlug: orgId,
    organizationName: orgId,
    userId,
    role: "member",
    tier: "shared",
    status: "active",
    databaseStatus: "ready",
    claimedAt: null,
    claimStatus: "ready",
    resolutionSource: "kv",
  } as unknown as RequestAuth;
}

async function withClient<T>(env: ServerEnv, auth: RequestAuth, fn: (client: McpClient) => Promise<T>): Promise<T> {
  const server = createServer(env, auth);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "events-test", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try { return await fn(client); } finally { await client.close(); await server.close(); }
}

function payloadOf(result: { structuredContent?: unknown }): any { return result.structuredContent; }

describe("order.created events", () => {
  it("surfaces a newly created order in list_recent_events when queue send fails (fallback to KV)", async () => {
    const { kv } = fakeKv();
    const recorder = new SalesRecorder().customer("cust-1", "Acme").product("prod-1", "Widget", 10);
    const env = {
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ tier: "shared", databaseBinding: "HYPERDRIVE" }) }) }) } as unknown as D1Database,
      TENANT_KV: kv,
      database: recorder,
      USER_STATE: workerEnv.USER_STATE,
      EVENTS: { async send() { throw new Error("queue unavailable"); } } as unknown as Queue,
    } as ServerEnv;

    await withClient(env, tenant("org-a", "user-1"), async (client) => {
      const created = await client.callTool({
        name: "create_order",
        arguments: { customerId: "cust-1", items: [{ productId: "prod-1", quantity: 2 }] },
      });
      expect(created.isError).not.toBe(true);
      const createdPayload = payloadOf(created);
      expect(createdPayload.order.orderId).toBeTruthy();

      const listed = await client.callTool({ name: "list_recent_events", arguments: {} });
      expect(listed.isError).not.toBe(true);
      const listPayload = payloadOf(listed);
      expect(listPayload.events.some((e: any) => e.name === ORDER_CREATED && e.payload.orderId === createdPayload.order.orderId)).toBe(true);
      const evt = listPayload.events.find((e: any) => e.payload.orderId === createdPayload.order.orderId);
      expect(evt.eventId).toBeTruthy();
      expect(evt.envelope.orgId).toBe("org-a");
      expect(evt.envelope.userId).toBe("user-1");
      expect(evt.payload.orderTotal).toBe(20);
      expect(evt.payload.customerName).toBe("Acme");
    });
  });

  it("stores queue-delivered order.created events and shows them in list_recent_events", async () => {
    const { kv, store } = fakeKv();
    const recorder = new SalesRecorder().customer("cust-1", "Acme").product("prod-1", "Widget", 10);
    const sent: any[] = [];
    const env = {
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ tier: "shared", databaseBinding: "HYPERDRIVE" }) }) }) } as unknown as D1Database,
      TENANT_KV: kv,
      database: recorder,
      USER_STATE: workerEnv.USER_STATE,
      EVENTS: { async send(msg: any) { sent.push(msg); } } as unknown as Queue,
    } as ServerEnv;

    await withClient(env, tenant("org-a", "user-1"), async (client) => {
      const created = await client.callTool({
        name: "create_order",
        arguments: { customerId: "cust-1", items: [{ productId: "prod-1", quantity: 1 }] },
      });
      expect(created.isError).not.toBe(true);
      const orderId = payloadOf(created).order.orderId;
      expect(sent.length).toBeGreaterThanOrEqual(1);
      const orderEvent = sent.find((m) => m.name === ORDER_CREATED && m.payload.orderId === orderId);
      expect(orderEvent).toBeTruthy();

      // Simulate queue consumer delivery.
      const acked: string[] = [];
      const retried: string[] = [];
      await handleEventsQueueBatch(env, {
        messages: [{ body: orderEvent, ack() { acked.push(orderEvent.eventId); }, retry() { retried.push(orderEvent.eventId); } }],
      } as unknown as MessageBatch);

      expect(acked).toEqual([orderEvent.eventId]);
      expect(retried).toEqual([]);
      expect(store.get("org:org-a:events:recent")).toContain(orderId);

      const listed = await client.callTool({ name: "list_recent_events", arguments: {} });
      const events = payloadOf(listed).events;
      expect(events.some((e: any) => e.name === ORDER_CREATED && e.payload.orderId === orderId)).toBe(true);
    });
  });

  it("does not leak events across companies", async () => {
    const { kv } = fakeKv();
    const recorderA = new SalesRecorder().customer("cust-1", "Acme").product("prod-1", "Widget", 10);
    const recorderB = new SalesRecorder().customer("cust-1", "Beta").product("prod-1", "Gadget", 5);
    const makeEnv = (rec: SalesRecorder) => ({
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ tier: "shared", databaseBinding: "HYPERDRIVE" }) }) }) } as unknown as D1Database,
      TENANT_KV: kv,
      database: rec,
      USER_STATE: workerEnv.USER_STATE,
      EVENTS: undefined,
    } as ServerEnv);

    await withClient(makeEnv(recorderA), tenant("org-a", "user-a"), async (client) => {
      await client.callTool({ name: "create_order", arguments: { customerId: "cust-1", items: [{ productId: "prod-1", quantity: 1 }] } });
    });
    await withClient(makeEnv(recorderB), tenant("org-b", "user-b"), async (client) => {
      const listed = await client.callTool({ name: "list_recent_events", arguments: {} });
      const events = payloadOf(listed).events;
      expect(events).toHaveLength(0);
    });
  });
});
