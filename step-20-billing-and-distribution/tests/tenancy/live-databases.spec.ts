import { env } from "cloudflare:workers";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServer,
  encodeOrderCursor,
  type RequestAuth,
} from "../../src/server";

type TestEnv = Cloudflare.Env & {
  RLS_TEST_OWNER_URL?: string;
  RLS_TEST_CONNECTOR_URL?: string;
  RLS_TEST_ENTERPRISE_OWNER_URL?: string;
  RLS_TEST_ENTERPRISE_CONNECTOR_URL?: string;
};

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

type CompanyFixture = {
  orgId: string;
  userId: string;
  organizationName: string;
  role: string;
  tier: "shared" | "enterprise";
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
};

const workerEnv = env as TestEnv;
const sharedOwnerUrl = workerEnv.RLS_TEST_OWNER_URL?.trim() ?? "";
const enterpriseOwnerUrl =
  workerEnv.RLS_TEST_ENTERPRISE_OWNER_URL?.trim() ?? "";
const providedSharedConnector =
  workerEnv.RLS_TEST_CONNECTOR_URL?.trim() ?? "";
const providedEnterpriseConnector =
  workerEnv.RLS_TEST_ENTERPRISE_CONNECTOR_URL?.trim() ?? "";

const suffix = crypto.randomUUID().slice(0, 8);

const companyA: CompanyFixture = {
  orgId: `live-a-${suffix}`,
  userId: `live-a-user-${suffix}`,
  organizationName: "Live Alpha Shared",
  role: "admin",
  tier: "shared",
  categoryId: "LIVE-CAT-A",
  categoryName: "Live Alpha Category",
  customerId: "LIVE-C-A",
  customerName: "Live Alpha Customer",
  customerEmail: `live-alpha-${suffix}@example.test`,
  city: "Alpha City",
  productId: "LIVE-P-A",
  productName: "Live Alpha Product",
  orderId: "LIVE-ORD-A",
  orderDate: "2026-01-10",
  unitPrice: "10.00",
};

const companyB: CompanyFixture = {
  orgId: `live-b-${suffix}`,
  userId: `live-b-user-${suffix}`,
  organizationName: "Live Beta Dedicated",
  role: "admin",
  tier: "enterprise",
  categoryId: "LIVE-CAT-B",
  categoryName: "Live Beta Category",
  customerId: "LIVE-C-B",
  customerName: "Live Beta Customer",
  customerEmail: `live-beta-${suffix}@example.test`,
  city: "Beta City",
  productId: "LIVE-P-B",
  productName: "Live Beta Product",
  orderId: "LIVE-ORD-B",
  orderDate: "2026-02-20",
  unitPrice: "20.00",
};

const sharedTables = [
  "staging.flat_sales",
  "sales.customers",
  "sales.categories",
  "sales.products",
  "sales.orders",
  "sales.order_items",
] as const;

let sharedOwner: PgClient | undefined;
let sharedConnector: PgClient | undefined;
let enterpriseOwner: PgClient | undefined;
let enterpriseConnector: PgClient | undefined;
let sharedConnectorUrl = providedSharedConnector;
let enterpriseConnectorUrl = providedEnterpriseConnector;

const runLive = sharedOwnerUrl !== "" && enterpriseOwnerUrl !== "";
const describeLive = runLive ? describe : describe.skip;

function authFor(company: CompanyFixture): RequestAuth {
  return {
    orgId: company.orgId,
    userId: company.userId,
    organizationName: company.organizationName,
    role: company.role,
    tier: company.tier,
  };
}

function toolText(result: ToolResult): string {
  return result.content?.[0]?.text ?? "";
}

function absorbSocketError(): void {}

async function connectOwner(connectionString: string): Promise<PgClient> {
  const client = new PgClient({ connectionString });
  client.on("error", absorbSocketError);
  await client.connect();
  return client;
}

async function connectConnector(connectionString: string): Promise<PgClient> {
  const client = new PgClient({ connectionString });
  client.on("error", absorbSocketError);
  await client.connect();
  return client;
}

async function connectorUrl(
  owner: PgClient,
  ownerUrl: string,
  provided: string,
  label: string,
): Promise<string> {
  if (provided) return provided;

  const password = `${label}_${crypto.randomUUID().replaceAll("-", "")}`;
  await owner.query(
    `ALTER ROLE stockroom_connector WITH PASSWORD '${password}'`,
  );
  const url = new URL(ownerUrl);
  url.username = "stockroom_connector";
  url.password = password;
  return url.toString();
}

async function withOwnerRlsBypass(
  owner: PgClient,
  fn: () => Promise<void>,
): Promise<void> {
  for (const table of sharedTables) {
    await owner.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
  }
  try {
    await fn();
  } finally {
    for (const table of sharedTables) {
      await owner.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
  }
}

async function seedCompany(
  owner: PgClient,
  company: CompanyFixture,
): Promise<void> {
  await owner.query(
    `INSERT INTO sales.categories (org_id, category_id, name)
     VALUES ($1, $2, $3)`,
    [company.orgId, company.categoryId, company.categoryName],
  );

  await owner.query(
    `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      company.orgId,
      company.customerId,
      company.customerName,
      company.customerEmail,
      company.city,
    ],
  );

  await owner.query(
    `INSERT INTO sales.products (
       org_id, product_id, name, category_id, list_price
     ) VALUES ($1, $2, $3, $4, $5)`,
    [
      company.orgId,
      company.productId,
      company.productName,
      company.categoryId,
      company.unitPrice,
    ],
  );

  await owner.query(
    `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
     VALUES ($1, $2, $3, $4)`,
    [company.orgId, company.orderId, company.customerId, company.orderDate],
  );

  await owner.query(
    `INSERT INTO sales.order_items (
       org_id, order_id, line_no, product_id, quantity, unit_price
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      company.orgId,
      company.orderId,
      1,
      company.productId,
      2,
      company.unitPrice,
    ],
  );

  await owner.query(
    `INSERT INTO staging.flat_sales (
       org_id, order_id, order_date, customer_name, customer_email,
       customer_city, product_list, product_name, category, unit_price,
       quantity
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      company.orgId,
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

async function cleanupCompanies(
  owner: PgClient,
  companies: CompanyFixture[],
): Promise<void> {
  for (const table of [
    "staging.flat_sales",
    "sales.order_items",
    "sales.orders",
    "sales.products",
    "sales.categories",
    "sales.customers",
  ]) {
    await owner.query(
      `DELETE FROM ${table} WHERE org_id = ANY($1::text[])`,
      [companies.map((company) => company.orgId)],
    );
  }
}

type TenantAttempt = {
  error?: Error;
  rowCount?: number;
  rows?: Array<Record<string, unknown>>;
};

async function attemptAsTenant(
  connector: PgClient,
  orgId: string,
  sql: string,
  params: unknown[] = [],
): Promise<TenantAttempt> {
  await connector.query("BEGIN");
  await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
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

async function callToolAgainst(
  company: CompanyFixture,
  connectionString: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const server = createServer(
    {
      DB: workerEnv.DB,
      HYPERDRIVE: { connectionString },
      USER_STATE: workerEnv.USER_STATE,
    },
    authFor(company),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new McpClient({
    name: "step-07-live-cross-tenant",
    version: "1.0.0",
  });

  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  try {
    return (await client.callTool({
      name,
      arguments: args,
    })) as ToolResult;
  } finally {
    await client.close();
    await server.close();
  }
}

describeLive("live cross-tenant isolation: shared A and dedicated B", () => {
  beforeAll(async () => {
    sharedOwner = await connectOwner(sharedOwnerUrl);
    enterpriseOwner = await connectOwner(enterpriseOwnerUrl);

    sharedConnectorUrl = await connectorUrl(
      sharedOwner,
      sharedOwnerUrl,
      providedSharedConnector,
      "shared",
    );
    enterpriseConnectorUrl = await connectorUrl(
      enterpriseOwner,
      enterpriseOwnerUrl,
      providedEnterpriseConnector,
      "enterprise",
    );

    sharedConnector = await connectConnector(sharedConnectorUrl);
    enterpriseConnector = await connectConnector(enterpriseConnectorUrl);

    await withOwnerRlsBypass(sharedOwner, () => seedCompany(sharedOwner!, companyA));
    await withOwnerRlsBypass(enterpriseOwner, () =>
      seedCompany(enterpriseOwner!, companyB),
    );
  });

  afterAll(async () => {
    try {
      if (sharedOwner) {
        await withOwnerRlsBypass(sharedOwner, () =>
          cleanupCompanies(sharedOwner!, [companyA]),
        );
      }
      if (enterpriseOwner) {
        await withOwnerRlsBypass(enterpriseOwner, () =>
          cleanupCompanies(enterpriseOwner!, [companyB]),
        );
      }
    } finally {
      await sharedConnector?.end();
      await enterpriseConnector?.end();
      await sharedOwner?.end();
      await enterpriseOwner?.end();
    }
  });

  it("fails closed with no tenant setting on both databases", async () => {
    const shared = await sharedConnector!.query(
      "SELECT count(*)::int AS count FROM sales.orders",
    );
    expect(shared.rows[0]?.count).toBe(0);

    const enterprise = await enterpriseConnector!.query(
      "SELECT count(*)::int AS count FROM sales.orders",
    );
    expect(enterprise.rows[0]?.count).toBe(0);
  });

  it("returns only A's rows for a shared query with the WHERE clause omitted", async () => {
    const result = await attemptAsTenant(
      sharedConnector!,
      companyA.orgId,
      "SELECT org_id, order_id FROM sales.orders ORDER BY order_id",
    );

    expect(result.error).toBeUndefined();
    const orderIds = (result.rows ?? []).map((row) => row.order_id);
    expect(orderIds).toContain(companyA.orderId);
    expect(orderIds).not.toContain(companyB.orderId);
  });

  it("returns zero rows when A's company is set on B's dedicated database", async () => {
    const selected = await attemptAsTenant(
      enterpriseConnector!,
      companyA.orgId,
      "SELECT org_id, order_id FROM sales.orders",
    );
    expect(selected.error).toBeUndefined();
    expect(selected.rows).toEqual([]);

    const updated = await attemptAsTenant(
      enterpriseConnector!,
      companyA.orgId,
      "UPDATE sales.orders SET customer_id = customer_id",
    );
    if (updated.error) {
      expect(updated.error.message).toMatch(/permission denied/i);
    } else {
      expect(updated.rowCount).toBe(0);
    }

    const ownRows = await attemptAsTenant(
      enterpriseConnector!,
      companyB.orgId,
      "SELECT org_id, order_id FROM sales.orders",
    );
    expect(ownRows.error).toBeUndefined();
    expect(ownRows.rows).toEqual([
      { org_id: companyB.orgId, order_id: companyB.orderId },
    ]);
  });

  it("returns zero rows when B's company is set on A's shared database", async () => {
    const result = await attemptAsTenant(
      sharedConnector!,
      companyB.orgId,
      "SELECT org_id, order_id FROM sales.orders",
    );
    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([]);
  });

  it("rejects a guessed B order, customer or product through A's tools", async () => {
    // list_orders has no orderId input. A guessed order ID sent as an unknown
    // argument must fail schema validation before any SQL runs.
    const guessedOrder = await callToolAgainst(
      companyA,
      sharedConnectorUrl,
      "list_orders",
      { orderId: companyB.orderId },
    );
    expect(guessedOrder.isError).toBe(true);
    expect(toolText(guessedOrder)).toContain('Unrecognized key: "orderId"');

    // A cursor is a keyset boundary, not an order lookup. A cursor built from
    // B's row can still page through A's earlier rows, but it must never return
    // B's order.
    const cursor = encodeOrderCursor({
      orderDate: companyB.orderDate,
      orderId: companyB.orderId,
    });
    const paged = await callToolAgainst(
      companyA,
      sharedConnectorUrl,
      "list_orders",
      { cursor },
    );
    expect(paged.isError).not.toBe(true);
    const pagedOrderIds = (
      (paged.structuredContent?.orders as Array<{ orderId?: string }>) ?? []
    ).map((order) => order.orderId);
    expect(pagedOrderIds).toContain(companyA.orderId);
    expect(pagedOrderIds).not.toContain(companyB.orderId);

    const byCustomer = await callToolAgainst(
      companyA,
      sharedConnectorUrl,
      "list_orders",
      { customerId: companyB.customerId },
    );
    expect(byCustomer.isError).not.toBe(true);
    expect(byCustomer.structuredContent).toMatchObject({ orders: [] });

    const byProduct = await callToolAgainst(
      companyA,
      sharedConnectorUrl,
      "list_orders",
      { productId: companyB.productId },
    );
    expect(byProduct.isError).not.toBe(true);
    expect(byProduct.structuredContent).toMatchObject({ orders: [] });

    const created = await callToolAgainst(
      companyA,
      sharedConnectorUrl,
      "create_order",
      {
        customerId: companyB.customerId,
        items: [{ productId: companyB.productId, quantity: 1 }],
      },
    );
    expect(created.isError).toBe(true);
    expect(toolText(created)).toBe("Customer or product not found.");
  });

  it("blocks A's tools even when the router wrongly opens B's database", async () => {
    const cursor = encodeOrderCursor({
      orderDate: companyB.orderDate,
      orderId: companyB.orderId,
    });

    const guessed = await callToolAgainst(
      companyA,
      enterpriseConnectorUrl,
      "list_orders",
      { cursor },
    );
    expect(guessed.isError).not.toBe(true);
    expect(guessed.structuredContent).toMatchObject({
      orders: [],
      hasMore: false,
    });

    const created = await callToolAgainst(
      companyA,
      enterpriseConnectorUrl,
      "create_order",
      {
        customerId: companyB.customerId,
        items: [{ productId: companyB.productId, quantity: 1 }],
      },
    );
    expect(created.isError).toBe(true);
    expect(toolText(created)).toBe("Customer or product not found.");
  });
});
