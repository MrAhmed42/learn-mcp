import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/db";
import {
  DatabaseConfigError,
  RecordNotFoundError,
  forTenant,
} from "../../src/db";
import {
  createOrder,
  createOrderInputSchema,
  decodeOrderCursor,
  encodeOrderCursor,
  getSalesSummary,
  listOrders,
  listOrdersInputSchema,
  salesSummaryInputSchema,
} from "../../src/server";

type Call = { sql: string; params: unknown[] };

class ScriptedDatabase implements Queryable {
  readonly calls: Call[] = [];
  closed = false;

  constructor(
    private readonly handler: (
      sql: string,
      params: unknown[],
    ) => Record<string, unknown>[] = () => [],
  ) {}

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    return this.handler(sql, params);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe("Step 06 tenant transaction", () => {
  it("sets the tenant, commits, and always closes the session", async () => {
    const db = new ScriptedDatabase();

    const result = await forTenant({ database: db }, "org-a", async (session) => {
      expect(session).toBe(db);
      await session.query("SELECT 1 AS one");
      return 42;
    });

    expect(result).toBe(42);
    expect(db.calls.map((call) => call.sql)).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "SELECT 1 AS one",
      "COMMIT",
    ]);
    expect(db.calls[1].params).toEqual(["org-a"]);
    expect(db.closed).toBe(true);
  });

  it("rolls back on error, keeps the original error, and closes", async () => {
    const db = new ScriptedDatabase((sql) => {
      if (sql === "SELECT boom") throw new Error("boom");
      return [];
    });

    await expect(
      forTenant({ database: db }, "org-a", async (session) => {
        await session.query("SELECT boom");
      }),
    ).rejects.toThrow("boom");

    expect(db.calls.map((call) => call.sql)).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "SELECT boom",
      "ROLLBACK",
    ]);
    expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
    expect(db.closed).toBe(true);
  });

  it("fails without a Hyperdrive binding instead of falling back to a secret", async () => {
    await expect(
      forTenant({}, "org-a", async () => 1),
    ).rejects.toBeInstanceOf(DatabaseConfigError);
    await expect(
      forTenant({ HYPERDRIVE: {} }, "org-a", async () => 1),
    ).rejects.toBeInstanceOf(DatabaseConfigError);
  });
});

describe("Step 06 input validation", () => {
  it("accepts the documented list_orders input and applies the default limit", () => {
    const parsed = listOrdersInputSchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.limit).toBe(20);

    const valid = listOrdersInputSchema.safeParse({
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
      customerId: "C-001",
      productId: "P-001",
      limit: 50,
    });
    expect(valid.success).toBe(true);
  });

  it("rejects raw SQL, tenant identifiers, invalid dates, cursors and limits", () => {
    const rejected = [
      { sql: "SELECT * FROM sales.orders" },
      { orgId: "org-b" },
      { organizationId: "org-b" },
      { userId: "user-b" },
      { limit: 0 },
      { limit: 51 },
      { limit: 2.5 },
      { limit: "20" },
      { dateFrom: "2025-13-01" },
      { dateFrom: "2025-02-30" },
      { dateTo: "31-12-2025" },
      { dateFrom: "2025-12-31", dateTo: "2025-01-01" },
      { cursor: "not-a-cursor" },
      { customerId: "" },
      { productId: "" },
    ];
    for (const args of rejected) {
      expect(listOrdersInputSchema.safeParse(args).success).toBe(false);
    }
  });

  it("accepts each summary grouping and rejects anything else", () => {
    for (const groupBy of ["month", "product", "customer"] as const) {
      expect(salesSummaryInputSchema.safeParse({ groupBy }).success).toBe(true);
    }

    const rejected = [
      {},
      { groupBy: "year" },
      { groupBy: "month", sql: "SELECT 1" },
      { groupBy: "month", orgId: "org-b" },
      { groupBy: "month", userId: "user-b" },
      { groupBy: "month", dateFrom: "2025-02-30" },
      { groupBy: "product", dateFrom: "2025-12-31", dateTo: "2025-01-01" },
    ];
    for (const args of rejected) {
      expect(salesSummaryInputSchema.safeParse(args).success).toBe(false);
    }
  });

  it("accepts a small order and rejects unsafe or contradictory items", () => {
    const valid = createOrderInputSchema.safeParse({
      customerId: "C-001",
      orderDate: "2025-12-04",
      items: [
        { productId: "P-001", quantity: 2 },
        { productId: "P-002", quantity: 1 },
      ],
    });
    expect(valid.success).toBe(true);

    // Missing customer/items is allowed so the OrderForm can open and fetch options.
    expect(createOrderInputSchema.safeParse({}).success).toBe(true);
    expect(createOrderInputSchema.safeParse({ customerId: "C-001" }).success).toBe(true);

    const tooMany = Array.from({ length: 26 }, (_, index) => ({
      productId: `P-${index}`,
      quantity: 1,
    }));

    const rejected = [
      { customerId: "C-001", items: [] },
      { customerId: "C-001", items: tooMany },
      {
        customerId: "C-001",
        items: [
          { productId: "P-001", quantity: 1 },
          { productId: "P-001", quantity: 2 },
        ],
      },
      { customerId: "C-001", items: [{ productId: "P-001", quantity: 0 }] },
      { customerId: "C-001", items: [{ productId: "P-001", quantity: -1 }] },
      { customerId: "C-001", items: [{ productId: "P-001", quantity: 1.5 }] },
      { customerId: "C-001", items: [{ productId: "P-001", quantity: "1" }] },
      {
        customerId: "C-001",
        items: [{ productId: "P-001", quantity: 1, sql: "DROP TABLE" }],
      },
      {
        customerId: "C-001",
        orgId: "org-b",
        items: [{ productId: "P-001", quantity: 1 }],
      },
      {
        customerId: "C-001",
        userId: "user-b",
        items: [{ productId: "P-001", quantity: 1 }],
      },
      {
        customerId: "C-001",
        sql: "SELECT 1",
        items: [{ productId: "P-001", quantity: 1 }],
      },
      {
        customerId: "C-001",
        orderDate: "2025-02-30",
        items: [{ productId: "P-001", quantity: 1 }],
      },
      { customerId: "", items: [{ productId: "P-001", quantity: 1 }] },
    ];
    for (const args of rejected) {
      expect(createOrderInputSchema.safeParse(args).success).toBe(false);
    }
  });
});

describe("Step 06 list_orders", () => {
  const pageRows = [
    {
      order_id: "ORD-2025-12-03",
      order_date: "2025-12-03",
      customer_id: "C-002",
      customer_name: "Bilal Ahmed",
      item_count: "2",
      order_total: "100.00",
    },
    {
      order_id: "ORD-2025-12-02",
      order_date: "2025-12-02",
      customer_id: "C-001",
      customer_name: "Ayesha Khan",
      item_count: "3",
      order_total: "123.45",
    },
    {
      order_id: "ORD-2025-12-01",
      order_date: "2025-12-01",
      customer_id: "C-003",
      customer_name: "Chen Wei",
      item_count: "1",
      order_total: "9.99",
    },
  ];

  it("returns a page, a cursor for the next page, and mapped numbers", async () => {
    const db = new ScriptedDatabase(() => pageRows);

    const result = await listOrders(db, "org-a", { limit: 2 });

    expect(result.hasMore).toBe(true);
    expect(result.orders).toHaveLength(2);
    expect(result.orders[0]).toEqual({
      orderId: "ORD-2025-12-03",
      orderDate: "2025-12-03",
      customerId: "C-002",
      customerName: "Bilal Ahmed",
      itemCount: 2,
      orderTotal: 100,
    });
    expect(result.nextCursor).not.toBeNull();
    expect(decodeOrderCursor(result.nextCursor ?? "")).toEqual({
      orderDate: "2025-12-02",
      orderId: "ORD-2025-12-02",
    });
    expect(db.calls[0].params).toEqual(["org-a", 3]);
  });

  it("uses a strict keyset comparison and does not resend already-seen rows", async () => {
    const first = await listOrders(new ScriptedDatabase(() => pageRows), "org-a", {
      limit: 2,
    });
    const cursor = first.nextCursor;
    expect(cursor).not.toBeNull();

    const db = new ScriptedDatabase(() => []);
    const second = await listOrders(db, "org-a", { limit: 2, cursor: cursor ?? "" });

    expect(second.orders).toEqual([]);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
    expect(db.calls[0].sql).toContain(
      "(o.order_date, o.order_id) < ($2::date, $3)",
    );
    expect(db.calls[0].params).toEqual([
      "org-a",
      "2025-12-02",
      "ORD-2025-12-02",
      3,
    ]);
  });

  it("binds filters as parameters under the caller's org", async () => {
    const db = new ScriptedDatabase(() => []);
    await listOrders(db, "org-a", {
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
      customerId: "C-001",
      productId: "P-001",
      limit: 50,
    });

    const [call] = db.calls;
    expect(call.params).toEqual([
      "org-a",
      "2025-01-01",
      "2025-12-31",
      "C-001",
      "P-001",
      51,
    ]);
    expect(call.sql).toContain("o.org_id = $1");
    expect(call.sql).toContain("o.order_date >= $2::date");
    expect(call.sql).toContain("o.order_date <= $3::date");
    expect(call.sql).toContain("o.customer_id = $4");
    expect(call.sql).toContain("filter_item.product_id = $5");
    expect(call.sql).not.toMatch(/--|;/);
  });

  it("round-trips cursors without losing non-ASCII order ids", () => {
    const cursor = { orderDate: "2025-12-04", orderId: "ORD-订单-01" };
    expect(decodeOrderCursor(encodeOrderCursor(cursor))).toEqual(cursor);
    expect(decodeOrderCursor("")).toBeNull();
    expect(decodeOrderCursor("not-base64-json")).toBeNull();
  });
});

describe("Step 06 get_sales_summary", () => {
  it("summarizes by month with scoped aggregation", async () => {
    const db = new ScriptedDatabase(() => [
      { month: "2025-01", orders: "4", units: "40", revenue: "1234.56" },
    ]);

    const result = await getSalesSummary(db, "org-a", {
      groupBy: "month",
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
    });

    expect(result.count).toBe(1);
    expect(result.rows).toEqual([
      { month: "2025-01", orders: 4, units: 40, revenue: 1234.56 },
    ]);
    expect(db.calls[0].params).toEqual([
      "org-a",
      "2025-01-01",
      "2025-12-31",
    ]);
    expect(db.calls[0].sql).toContain("o.org_id = $1");
    expect(db.calls[0].sql).toContain("date_trunc('month'");
    expect(db.calls[0].sql).not.toMatch(/--|;/);
  });

  it("summarizes by product and customer without returning raw rows", async () => {
    const productDb = new ScriptedDatabase(() => [
      { product_id: "P-001", name: "Standing Desk", units: "5", revenue: "2100.00" },
    ]);
    const product = await getSalesSummary(productDb, "org-a", {
      groupBy: "product",
    });
    expect(product.rows).toEqual([
      {
        productId: "P-001",
        name: "Standing Desk",
        units: 5,
        revenue: 2100,
      },
    ]);
    expect(productDb.calls[0].params).toEqual(["org-a"]);
    expect(productDb.calls[0].sql).toContain("sales.order_items oi");
    expect(productDb.calls[0].sql).toContain("GROUP BY p.product_id");

    const customerDb = new ScriptedDatabase(() => [
      { customer_id: "C-001", name: "Ayesha Khan", orders: "3", revenue: "900.00" },
    ]);
    const customer = await getSalesSummary(customerDb, "org-a", {
      groupBy: "customer",
    });
    expect(customer.rows).toEqual([
      {
        customerId: "C-001",
        name: "Ayesha Khan",
        orders: 3,
        revenue: 900,
      },
    ]);
    expect(customerDb.calls[0].params).toEqual(["org-a"]);
    expect(customerDb.calls[0].sql).toContain("sales.customers cu");
    expect(customerDb.calls[0].sql).toContain("GROUP BY cu.customer_id");
  });
});

describe("Step 06 create_order", () => {
  function orderDatabase(options: {
    customer?: Record<string, unknown> | null;
    products?: Record<string, unknown>[];
  } = {}): ScriptedDatabase {
    return new ScriptedDatabase((sql) => {
      if (sql.includes("FROM sales.customers")) {
        return options.customer === null
          ? []
          : [options.customer ?? { customer_id: "C-001", name: "Ayesha Khan" }];
      }
      if (sql.includes("FROM sales.products")) {
        return (
          options.products ?? [
            {
              product_id: "P-001",
              name: "Standing Desk",
              list_price: "420.00",
            },
          ]
        );
      }
      if (sql.includes("INSERT INTO sales.orders")) {
        return [{ order_date: "2025-12-04" }];
      }
      return [];
    });
  }

  it("copies the stored list price into the order line inside one transaction", async () => {
    const db = orderDatabase({
      products: [
        { product_id: "P-001", name: "Standing Desk", list_price: "420.00" },
      ],
    });

    const result = await createOrder(db, "org-a", {
      customerId: "C-001",
      orderDate: "2025-12-04",
      items: [{ productId: "P-001", quantity: 2 }],
    });

    expect(result.order.orderId).toMatch(/^ORD-/);
    expect(result.order.orderDate).toBe("2025-12-04");
    expect(result.order.customerName).toBe("Ayesha Khan");
    expect(result.order.itemCount).toBe(1);
    expect(result.order.orderTotal).toBe(840);
    expect(result.items).toEqual([
      {
        productId: "P-001",
        name: "Standing Desk",
        quantity: 2,
        unitPrice: 420,
        lineTotal: 840,
      },
    ]);
    expect(result.total).toBe(840);

    const orderInsert = db.calls.find((call) =>
      call.sql.includes("INSERT INTO sales.orders"),
    );
    expect(orderInsert?.params.slice(0, 4)).toEqual([
      "org-a",
      result.order.orderId,
      "C-001",
      "2025-12-04",
    ]);

    const itemInsert = db.calls.find((call) =>
      call.sql.includes("INSERT INTO sales.order_items"),
    );
    // The price comes from the products read, not from the model, and the
    // insert copies that value into order_items.unit_price.
    expect(itemInsert?.params).toEqual([
      "org-a",
      result.order.orderId,
      [1],
      ["P-001"],
      [2],
      [420],
    ]);
    expect(itemInsert?.sql).toContain("line.unit_price");
    expect(itemInsert?.sql).toContain("unnest(");
    expect(itemInsert?.sql).not.toContain("p.list_price");
  });

  it("rejects a customer from another company with one generic message", async () => {
    const db = orderDatabase({ customer: null });

    const error = await createOrder(db, "org-a", {
      customerId: "C-other",
      items: [{ productId: "P-001", quantity: 1 }],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecordNotFoundError);
    expect((error as Error).message).toBe("Customer or product not found.");
    expect((error as Error).message).not.toContain("C-other");
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].params).toEqual(["org-a", "C-other"]);
  });

  it("rejects a product from another company without leaking its id or creating an order", async () => {
    const db = orderDatabase({ products: [] });

    const error = await createOrder(db, "org-a", {
      customerId: "C-001",
      items: [{ productId: "P-other", quantity: 1 }],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RecordNotFoundError);
    expect((error as Error).message).toBe("Customer or product not found.");
    expect((error as Error).message).not.toContain("P-other");
    expect(
      db.calls.some((call) => call.sql.includes("INSERT INTO sales.orders")),
    ).toBe(false);
  });
});
