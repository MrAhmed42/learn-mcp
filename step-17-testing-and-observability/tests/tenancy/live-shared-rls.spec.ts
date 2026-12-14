import { env } from "cloudflare:workers";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type RequestAuth } from "../../src/server";

type TestEnv = Cloudflare.Env & {
  RLS_TEST_OWNER_URL?: string;
  RLS_TEST_CONNECTOR_URL?: string;
};

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

const workerEnv = env as TestEnv;
const ownerUrl = workerEnv.RLS_TEST_OWNER_URL?.trim() ?? "";
const providedConnectorUrl =
  workerEnv.RLS_TEST_CONNECTOR_URL?.trim() ?? "";

const TABLES = [
  "staging.flat_sales",
  "sales.customers",
  "sales.categories",
  "sales.products",
  "sales.orders",
  "sales.order_items",
] as const;

const TABLES_FOR_CLEANUP = [
  "staging.flat_sales",
  "sales.order_items",
  "sales.orders",
  "sales.products",
  "sales.categories",
  "sales.customers",
] as const;

const UPDATE_ROW_SQL: Record<(typeof TABLES)[number], string> = {
  "staging.flat_sales":
    "UPDATE staging.flat_sales SET quantity = quantity WHERE org_id = $1",
  "sales.customers":
    "UPDATE sales.customers SET name = name WHERE org_id = $1",
  "sales.categories":
    "UPDATE sales.categories SET name = name WHERE org_id = $1",
  "sales.products":
    "UPDATE sales.products SET name = name WHERE org_id = $1",
  "sales.orders":
    "UPDATE sales.orders SET customer_id = customer_id WHERE org_id = $1",
  "sales.order_items":
    "UPDATE sales.order_items SET quantity = quantity WHERE org_id = $1",
};

const DELETE_ROW_SQL: Record<(typeof TABLES)[number], string> = {
  "staging.flat_sales":
    "DELETE FROM staging.flat_sales WHERE org_id = $1",
  "sales.customers": "DELETE FROM sales.customers WHERE org_id = $1",
  "sales.categories": "DELETE FROM sales.categories WHERE org_id = $1",
  "sales.products": "DELETE FROM sales.products WHERE org_id = $1",
  "sales.orders": "DELETE FROM sales.orders WHERE org_id = $1",
  "sales.order_items": "DELETE FROM sales.order_items WHERE org_id = $1",
};

interface CompanyFixture {
  id: string;
  name: string;
  categoryId: string;
  categoryName: string;
  customerId: string;
  customerName: string;
  customerEmail: string;
  city: string;
  productId: string;
  productName: string;
  orderId: string;
  orderDate: string;
  unitPrice: string;
}

const suffix = crypto.randomUUID().slice(0, 8);

const orgA: CompanyFixture = {
  id: `rls-a-${suffix}`,
  name: "Alpha Org",
  categoryId: "CAT-A",
  categoryName: "Alpha Category",
  customerId: "C-A",
  customerName: "Alpha Customer",
  customerEmail: `alpha-${suffix}@example.test`,
  city: "Alpha City",
  productId: "P-A",
  productName: "Alpha Widget",
  orderId: "ORD-A",
  orderDate: "2025-12-01",
  unitPrice: "10.00",
};

const orgB: CompanyFixture = {
  id: `rls-b-${suffix}`,
  name: "Beta Org",
  categoryId: "CAT-B",
  categoryName: "Beta Category",
  customerId: "C-B",
  customerName: "Beta Customer",
  customerEmail: `beta-${suffix}@example.test`,
  city: "Beta City",
  productId: "P-B",
  productName: "Beta Widget",
  orderId: "ORD-B",
  orderDate: "2025-12-02",
  unitPrice: "20.00",
};

let owner: PgClient;
let connector: PgClient;
let connectorUrl = "";

const runIntegration = ownerUrl !== "";
const describeRls = runIntegration ? describe : describe.skip;

function authFor(company: CompanyFixture): RequestAuth {
  return {
    orgId: company.id,
    userId: `user-${company.id}`,
    organizationName: company.name,
    role: "admin",
    tier: "shared",
  };
}

function toolText(result: ToolResult): string {
  return result.content?.[0]?.text ?? "";
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  company: CompanyFixture = orgA,
): Promise<ToolResult> {
  const server = createServer(
    {
      DB: workerEnv.DB,
      HYPERDRIVE: { connectionString: connectorUrl },
      USER_STATE: workerEnv.USER_STATE,
    },
    authFor(company),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new McpClient({
    name: "step-07-shared-rls-matrix",
    version: "1.0.0",
  });

  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  } finally {
    await client.close();
    await server.close();
  }
}

type TenantAttempt = {
  error?: Error;
  rowCount?: number;
  rows?: Array<Record<string, unknown>>;
};

async function attemptAsTenant(
  sql: string,
  params: unknown[] = [],
): Promise<TenantAttempt> {
  await connector.query("BEGIN");
  await connector.query("SELECT set_config('app.tenant_id', $1, true)", [
    orgA.id,
  ]);
  try {
    const result = await connector.query(sql, params);
    return { rowCount: result.rowCount ?? 0, rows: result.rows };
  } catch (error) {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    await connector.query("ROLLBACK");
  }
}

async function insertAsOwner(
  sql: string,
  params: unknown[],
): Promise<void> {
  await owner.query(sql, params);
}

async function withOwnerRlsBypass(fn: () => Promise<void>): Promise<void> {
  for (const table of TABLES) {
    await owner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
  }
  try {
    await fn();
  } finally {
    for (const table of TABLES) {
      await owner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
  }
}

async function seedCompany(company: CompanyFixture): Promise<void> {
  await insertAsOwner(
    `INSERT INTO sales.categories (org_id, category_id, name)
     VALUES ($1, $2, $3)`,
    [company.id, company.categoryId, company.categoryName],
  );

  await insertAsOwner(
    `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      company.id,
      company.customerId,
      company.customerName,
      company.customerEmail,
      company.city,
    ],
  );

  await insertAsOwner(
    `INSERT INTO sales.products (
       org_id, product_id, name, category_id, list_price
     ) VALUES ($1, $2, $3, $4, $5)`,
    [
      company.id,
      company.productId,
      company.productName,
      company.categoryId,
      company.unitPrice,
    ],
  );

  await insertAsOwner(
    `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
     VALUES ($1, $2, $3, $4)`,
    [company.id, company.orderId, company.customerId, company.orderDate],
  );

  await insertAsOwner(
    `INSERT INTO sales.order_items (
       org_id, order_id, line_no, product_id, quantity, unit_price
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      company.id,
      company.orderId,
      1,
      company.productId,
      2,
      company.unitPrice,
    ],
  );

  await insertAsOwner(
    `INSERT INTO staging.flat_sales (
       org_id, order_id, order_date, customer_name, customer_email,
       customer_city, product_list, product_name, category, unit_price,
       quantity
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      company.id,
      company.orderId,
      company.orderDate,
      company.customerName,
      company.customerEmail,
      company.city,
      company.productName,
      company.productName,
      company.categoryName,
      company.unitPrice,
      2,
    ],
  );
}

async function cleanupCompanies(): Promise<void> {
  for (const table of TABLES_FOR_CLEANUP) {
    await owner.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [
      [orgA.id, orgB.id],
    ]);
  }
}



describeRls("Shared-database row-level security matrix", () => {
  beforeAll(async () => {
    // pg-cloudflare can emit a late "socket has been closed" error while its
    // read loop unwinds during end(). Query and connection failures still
    // surface through their own promises, so absorb the event here instead of
    // letting EventEmitter rethrow it as an unhandled rejection.
    const absorbSocketError = () => {};

    owner = new PgClient({ connectionString: ownerUrl });
    owner.on("error", absorbSocketError);
    await owner.connect();

    if (providedConnectorUrl) {
      connectorUrl = providedConnectorUrl;
    } else {
      const password = `rls_${crypto.randomUUID().replaceAll("-", "")}`;
      await owner.query(
        `ALTER ROLE stockroom_connector WITH PASSWORD '${password}'`,
      );
      const url = new URL(ownerUrl);
      url.username = "stockroom_connector";
      url.password = password;
      connectorUrl = url.toString();
    }

    connector = new PgClient({ connectionString: connectorUrl });
    connector.on("error", absorbSocketError);
    await connector.connect();

    await withOwnerRlsBypass(async () => {
      await seedCompany(orgA);
      await seedCompany(orgB);
    });
  });

  afterAll(async () => {
    try {
      if (owner) await withOwnerRlsBypass(cleanupCompanies);
    } finally {
      await connector?.end();
      await owner?.end();
    }
  });

  it("fails closed when the tenant setting is missing", async () => {
    for (const table of TABLES) {
      const result = await connector.query(
        `SELECT count(*)::int AS count FROM ${table}`,
      );
      expect(result.rows[0]?.count, table).toBe(0);
    }
  });

  it("blocks cross-tenant reads, updates and deletes on all six tables", async () => {
    for (const table of TABLES) {
      const selected = await attemptAsTenant(
        `SELECT count(*)::int AS count FROM ${table} WHERE org_id = $1`,
        [orgB.id],
      );
      expect(selected.error, `${table} SELECT`).toBeUndefined();
      expect(selected.rows?.[0]?.count, `${table} SELECT`).toBe(0);

      // The connector may only write orders and order items. On the other four
      // tables a cross-tenant write is blocked by the missing grant, which is
      // an even stronger guarantee than RLS; on the two writable tables it must
      // match zero rows and leave the other company's data untouched.
      for (const [action, sql] of [
        ["UPDATE", UPDATE_ROW_SQL[table]],
        ["DELETE", DELETE_ROW_SQL[table]],
      ] as const) {
        const result = await attemptAsTenant(sql, [orgB.id]);
        if (result.error) {
          expect(result.error.message, `${table} ${action}`).toMatch(
            /permission denied/i,
          );
        } else {
          expect(result.rowCount, `${table} ${action}`).toBe(0);
        }
      }
    }
  });

  it("refuses cross-tenant inserts on all six tables", async () => {
    const inserts = [
      {
        table: "staging.flat_sales",
        sql: `INSERT INTO staging.flat_sales (
                org_id, order_id, order_date, customer_name, customer_email,
                customer_city, product_list, product_name, category, unit_price,
                quantity
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        params: [
          orgB.id,
          `${orgB.orderId}-new`,
          orgB.orderDate,
          orgB.customerName,
          orgB.customerEmail,
          orgB.city,
          orgB.productName,
          orgB.productName,
          orgB.categoryName,
          orgB.unitPrice,
          1,
        ],
      },
      {
        table: "sales.customers",
        sql: `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
              VALUES ($1, $2, $3, $4, $5)`,
        params: [
          orgB.id,
          `${orgB.customerId}-new`,
          orgB.customerName,
          `new-${orgB.customerEmail}`,
          orgB.city,
        ],
      },
      {
        table: "sales.categories",
        sql: `INSERT INTO sales.categories (org_id, category_id, name)
              VALUES ($1, $2, $3)`,
        params: [orgB.id, `${orgB.categoryId}-new`, `${orgB.categoryName} New`],
      },
      {
        table: "sales.products",
        sql: `INSERT INTO sales.products (
                org_id, product_id, name, category_id, list_price
              ) VALUES ($1, $2, $3, $4, $5)`,
        params: [
          orgB.id,
          `${orgB.productId}-new`,
          `${orgB.productName} New`,
          orgB.categoryId,
          orgB.unitPrice,
        ],
      },
      {
        table: "sales.orders",
        sql: `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
              VALUES ($1, $2, $3, $4)`,
        params: [orgB.id, `${orgB.orderId}-new`, orgB.customerId, orgB.orderDate],
      },
      {
        table: "sales.order_items",
        sql: `INSERT INTO sales.order_items (
                org_id, order_id, line_no, product_id, quantity, unit_price
              ) VALUES ($1, $2, $3, $4, $5, $6)`,
        params: [
          orgB.id,
          orgB.orderId,
          99,
          orgB.productId,
          1,
          orgB.unitPrice,
        ],
      },
    ];

    for (const insert of inserts) {
      const result = await attemptAsTenant(insert.sql, insert.params);
      expect(result.error, `${insert.table} INSERT`).toBeDefined();
      expect(result.error?.message, `${insert.table} INSERT`).toMatch(
        /row-level security|permission denied/i,
      );
    }
  });

  it("keeps describe_schema, answer_business_question and compare_designs on the caller's tenant", async () => {
    const schema = await callTool("describe_schema", {});
    expect(schema.isError).not.toBe(true);
    expect(toolText(schema)).not.toContain(orgB.id);
    const schemaData = schema.structuredContent as {
      tables: Array<{ name: string; rowCount: number }>;
    };
    expect(
      schemaData.tables.find((table) => table.name === "products")?.rowCount,
    ).toBe(1);

    const answer = await callTool("answer_business_question", {
      question: "top_customers",
    });
    expect(answer.isError).not.toBe(true);
    expect(toolText(answer)).toContain(orgA.customerName);
    expect(toolText(answer)).not.toContain(orgB.customerName);

    const comparison = await callTool("compare_designs", {});
    expect(comparison.isError).not.toBe(true);
    const comparisonData = comparison.structuredContent as {
      staging: { rows: number };
      normalized: { customers: number };
    };
    expect(comparisonData.staging.rows).toBe(1);
    expect(comparisonData.normalized.customers).toBe(1);
    expect(toolText(comparison)).not.toContain(orgB.customerName);
  });

  it("does not return another company's orders or summary rows", async () => {
    for (const args of [
      { customerId: orgB.customerId },
      { productId: orgB.productId },
    ]) {
      const orders = await callTool("list_orders", args);
      expect(orders.isError).not.toBe(true);
      const data = orders.structuredContent as {
        orders: unknown[];
        hasMore: boolean;
      };
      expect(data.orders).toEqual([]);
      expect(data.hasMore).toBe(false);
    }

    const summary = await callTool("get_sales_summary", {
      groupBy: "product",
    });
    expect(summary.isError).not.toBe(true);
    const summaryData = summary.structuredContent as {
      rows: Array<{ name: string }>;
    };
    expect(summaryData.rows.map((row) => row.name)).toEqual([
      orgA.productName,
    ]);
    expect(toolText(summary)).not.toContain(orgB.productName);
  });

  it("refuses create_order when the customer or product belongs to another company", async () => {
    const otherCustomer = await callTool("create_order", {
      customerId: orgB.customerId,
      items: [{ productId: orgA.productId, quantity: 1 }],
    });
    expect(otherCustomer.isError).toBe(true);
    expect(toolText(otherCustomer)).toBe("Customer or product not found.");

    const otherProduct = await callTool("create_order", {
      customerId: orgA.customerId,
      items: [{ productId: orgB.productId, quantity: 1 }],
    });
    expect(otherProduct.isError).toBe(true);
    expect(toolText(otherProduct)).toBe("Customer or product not found.");
  });

  it("denies TRUNCATE and schema changes to the connector role", async () => {
    await expect(connector.query("TRUNCATE sales.orders")).rejects.toThrow(
      /permission denied/i,
    );
    await expect(
      connector.query("CREATE TABLE sales.rls_should_not_exist (id int)"),
    ).rejects.toThrow(/permission denied/i);
  });
});
