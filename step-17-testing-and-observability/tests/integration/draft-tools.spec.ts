import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import type { Queryable } from "../../src/db";
import { createServer, type RequestAuth, type ServerEnv } from "../../src/server";
import { WRITE_LIMIT } from "../../src/durable-objects/user-state";

interface Product {
  name: string;
  list_price: number;
}

/**
 * Answers the fixed SQL the draft tools run, against in-memory customer and
 * product maps, and records the order rows written by `submit_draft`. It lets
 * the tools exercise the real `withTenant` + `createOrder` code without Neon.
 */
class SalesRecorder implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  readonly customers = new Map<string, string>();
  readonly products = new Map<string, Product>();
  readonly insertedOrders: Array<{ orderId: string; customerId: string }> = [];
  readonly insertedLines: Array<{
    orderId: string;
    productId: string;
    quantity: number;
    unitPrice: number;
  }> = [];

  customer(id: string, name: string): this {
    this.customers.set(id, name);
    return this;
  }

  removeCustomer(id: string): this {
    this.customers.delete(id);
    return this;
  }

  product(id: string, name: string, listPrice: number): this {
    this.products.set(id, { name, list_price: listPrice });
    return this;
  }

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    const statement = sql.trim();

    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(statement)) return [];
    if (sql.includes("set_config")) {
      return [{ set_config: String(params[0] ?? "") }];
    }
    if (sql.includes("INSERT INTO sales.orders")) {
      this.insertedOrders.push({
        orderId: String(params[1]),
        customerId: String(params[2]),
      });
      return [{ order_date: String(params[3] ?? "") }];
    }
    if (sql.includes("INSERT INTO sales.order_items")) {
      const orderId = String(params[1]);
      const productIds = params[3] as string[];
      const quantities = params[4] as number[];
      const unitPrices = params[5] as number[];
      for (let index = 0; index < productIds.length; index += 1) {
        this.insertedLines.push({
          orderId,
          productId: productIds[index],
          quantity: quantities[index],
          unitPrice: unitPrices[index],
        });
      }
      return [];
    }
    if (sql.includes("sales.customers")) {
      const id = String(params[1] ?? "");
      const name = this.customers.get(id);
      return name === undefined ? [] : [{ customer_id: id, name }];
    }
    if (sql.includes("sales.products")) {
      const second = params[1];
      if (Array.isArray(second)) {
        return second.flatMap((raw) => {
          const id = String(raw);
          const product = this.products.get(id);
          return product
            ? [
                {
                  product_id: id,
                  name: product.name,
                  list_price: product.list_price,
                },
              ]
            : [];
        });
      }
      const id = String(second ?? "");
      const product = this.products.get(id);
      return product
        ? [
            {
              product_id: id,
              name: product.name,
              list_price: product.list_price,
            },
          ]
        : [];
    }
    return [];
  }

  async close(): Promise<void> {}
}

function seededRecorder(): SalesRecorder {
  return new SalesRecorder()
    .customer("cust-1", "Northwind")
    .product("prod-1", "Widget", 10)
    .product("prod-2", "Gadget", 5);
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

async function withDraftClient<T>(
  orgId: string,
  userId: string,
  recorder: SalesRecorder,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const server = createServer(
    {
      DB: {} as D1Database,
      TENANT_KV: {} as KVNamespace,
      REQUIRE_CONFIRMATIONS: "false",
      database: recorder,
      USER_STATE: workerEnv.USER_STATE,
    } as ServerEnv,
    tenant(orgId, userId),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "draft-tools-test", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function payloadOf(result: { structuredContent?: unknown }): any {
  return result.structuredContent;
}

describe("draft-order tools", () => {
  it("advertises write and read annotations on each draft tool", async () => {
    await withDraftClient("org-annotations", "user-1", seededRecorder(), async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      expect(byName.get("add_to_draft")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(byName.get("view_draft")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(byName.get("clear_draft")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(byName.get("submit_draft")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    });
  });

  it("adds lines, views the running total, and submits to Neon before clearing", async () => {
    const recorder = seededRecorder();
    await withDraftClient("org-flow", "user-1", recorder, async (client) => {
      const added = await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "cust-1", productId: "prod-1", quantity: 2 },
      });
      expect(added.isError).not.toBe(true);
      expect(payloadOf(added)).toMatchObject({ lineCount: 1, total: 20 });

      await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "cust-1", productId: "prod-2", quantity: 1 },
      });
      const viewed = await client.callTool({
        name: "view_draft",
        arguments: {},
      });
      expect(payloadOf(viewed)).toMatchObject({
        lineCount: 2,
        itemCount: 3,
        total: 25,
      });

      const submitted = await client.callTool({
        name: "submit_draft",
        arguments: {},
      });
      expect(submitted.isError).not.toBe(true);
      const submittedPayload = payloadOf(submitted);
      expect(submittedPayload.order.orderTotal).toBe(25);
      expect(submittedPayload.items).toHaveLength(2);
      expect(recorder.insertedOrders).toHaveLength(1);
      expect(recorder.insertedLines).toHaveLength(2);
      expect(recorder.insertedOrders[0]?.customerId).toBe("cust-1");

      // The draft is cleared only after the order was written.
      const after = await client.callTool({ name: "view_draft", arguments: {} });
      expect(payloadOf(after)).toMatchObject({ lineCount: 0, total: 0 });
      expect(payloadOf(after).draft).toBeNull();
    });
  });

  it("keeps the draft when the order cannot be saved, so it can be retried", async () => {
    const recorder = seededRecorder();
    await withDraftClient("org-submit-fails", "user-1", recorder, async (client) => {
      await client.callTool({
        name: "add_to_draft",
        arguments: { customerId: "cust-1", productId: "prod-1", quantity: 1 },
      });

      // The customer disappears between building and submitting the draft.
      recorder.removeCustomer("cust-1");
      const failed = await client.callTool({
        name: "submit_draft",
        arguments: {},
      });
      expect(failed.isError).toBe(true);
      expect(recorder.insertedOrders).toHaveLength(0);

      // The draft survives a failed submit.
      const kept = await client.callTool({ name: "view_draft", arguments: {} });
      expect(payloadOf(kept)).toMatchObject({ lineCount: 1, total: 10 });

      // Once the customer is back, the same draft submits and then clears.
      recorder.customer("cust-1", "Northwind");
      const submitted = await client.callTool({
        name: "submit_draft",
        arguments: {},
      });
      expect(submitted.isError).not.toBe(true);
      expect(recorder.insertedOrders).toHaveLength(1);

      const after = await client.callTool({ name: "view_draft", arguments: {} });
      expect(payloadOf(after).draft).toBeNull();
    });
  });

  it("returns a clear error when submitting an empty draft", async () => {
    await withDraftClient("org-empty", "user-1", seededRecorder(), async (client) => {
      const result = await client.callTool({
        name: "submit_draft",
        arguments: {},
      });
      expect(result.isError).toBe(true);
      const text = (result.content?.[0] as { text?: string } | undefined)?.text;
      expect(text).toMatch(/no draft order to submit/i);
    });
  });

  it("stops at the per-user write limit with a retry hint", async () => {
    await withDraftClient("org-rate-limit", "user-1", seededRecorder(), async (client) => {
      for (let i = 0; i < WRITE_LIMIT; i += 1) {
        const result = await client.callTool({
          name: "clear_draft",
          arguments: {},
        });
        expect(result.isError).not.toBe(true);
      }

      const blocked = await client.callTool({
        name: "clear_draft",
        arguments: {},
      });
      expect(blocked.isError).toBe(true);
      const text = (blocked.content?.[0] as { text?: string } | undefined)?.text;
      expect(text).toMatch(/rate limit reached/i);
      expect(text).toMatch(/try again in about \d+ second/i);

      // Reads are not write tools, so viewing the draft still works.
      const viewed = await client.callTool({
        name: "view_draft",
        arguments: {},
      });
      expect(viewed.isError).not.toBe(true);
    });
  });
});
