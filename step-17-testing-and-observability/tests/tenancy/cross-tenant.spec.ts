import { env } from "cloudflare:workers";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it } from "vitest";
import type { Queryable } from "../../src/db";
import {
  addPolicyDocumentInputSchema,
  findProductsInputSchema,
  searchSalesPolicyInputSchema,
} from "../../src/retrieval";
import {
  createOrderInputSchema,
  createServer,
  encodeOrderCursor,
  getCompanyPlaybookInputSchema,
  getCompanySettingsInputSchema,
  listCompanyMembersInputSchema,
  listMyCompaniesInputSchema,
  listOrdersInputSchema,
  salesSummaryInputSchema,
  type RequestAuth,
  type ServerEnv,
} from "../../src/server";
import { getCompanySettings } from "../../src/settings";
import {
  resolveTenant,
  tenantKey,
  TenantResolutionError,
  type TenantContext,
} from "../../src/tenant";

type TestEnv = Cloudflare.Env;

type CompanyFixture = {
  orgId: string;
  userId: string;
  organizationName: string;
  role: string;
  tier: "shared" | "enterprise";
  customerId: string;
  customerName: string;
  productId: string;
  productName: string;
  orderId: string;
  orderDate: string;
};

type ToolResult = Awaited<ReturnType<McpClient["callTool"]>>;

const workerEnv = env as TestEnv;
const suffix = crypto.randomUUID().slice(0, 8);

const companyA: CompanyFixture = {
  orgId: `cross-a-${suffix}`,
  userId: `cross-a-user-${suffix}`,
  organizationName: "Alpha Shared",
  role: "admin",
  tier: "shared",
  customerId: "CROSS-A-CUSTOMER",
  customerName: "Alpha Customer",
  productId: "CROSS-A-PRODUCT",
  productName: "Alpha Product",
  orderId: "CROSS-A-ORDER",
  orderDate: "2026-01-10",
};

const companyB: CompanyFixture = {
  orgId: `cross-b-${suffix}`,
  userId: `cross-b-user-${suffix}`,
  organizationName: "Beta Dedicated",
  role: "admin",
  tier: "enterprise",
  customerId: "CROSS-B-CUSTOMER",
  customerName: "Beta Customer",
  productId: "CROSS-B-PRODUCT",
  productName: "Beta Product",
  orderId: "CROSS-B-ORDER",
  orderDate: "2026-02-20",
};

const kvKeys = new Set<string>();

afterAll(async () => {
  await Promise.all([...kvKeys].map((key) => workerEnv.TENANT_KV.delete(key)));
});

class ScriptedDatabase implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  closed = false;

  constructor(
    private readonly respond: (
      sql: string,
      params: unknown[],
    ) => Record<string, unknown>[] = () => [],
  ) {}

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    return this.respond(sql, params);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class MembershipDatabase {
  readonly memberships = new Set<string>();

  constructor(...memberships: Array<[userId: string, orgId: string]>) {
    for (const [userId, orgId] of memberships) this.add(userId, orgId);
  }

  add(userId: string, orgId: string): void {
    this.memberships.add(`${userId}\u0000${orgId}`);
  }

  remove(userId: string, orgId: string): void {
    this.memberships.delete(`${userId}\u0000${orgId}`);
  }

  asD1(): D1Database {
    return {
      prepare: () => ({
        bind: (userId: string, orgId: string) => ({
          first: async () => {
            if (!this.memberships.has(`${userId}\u0000${orgId}`)) {
              return null;
            }
            return {
              role: "admin",
              organizationName:
                orgId === companyA.orgId
                  ? companyA.organizationName
                  : companyB.organizationName,
              tier: orgId === companyB.orgId ? "enterprise" : "shared",
              databaseBinding:
                orgId === companyB.orgId
                  ? "HYPERDRIVE_ENTERPRISE"
                  : "HYPERDRIVE",
            };
          },
        }),
      }),
    } as unknown as D1Database;
  }
}

function authFor(company: CompanyFixture): RequestAuth {
  return {
    orgId: company.orgId,
    userId: company.userId,
    organizationName: company.organizationName,
    role: company.role,
    tier: company.tier,
  };
}

function contextFor(company: CompanyFixture): TenantContext {
  return {
    orgId: company.orgId,
    userId: company.userId,
    role: company.role,
    tier: company.tier,
  };
}

async function withClientForAuth<T>(
  auth: RequestAuth,
  database: Queryable,
  d1: D1Database,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const server = createServer(
    {
      DB: d1,
      TENANT_KV: workerEnv.TENANT_KV,
      REQUIRE_CONFIRMATIONS: "false",
      USE_TEST_EMBEDDER: "true",
      database,
      USER_STATE: workerEnv.USER_STATE,
    } satisfies ServerEnv,
    auth,
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new McpClient({
    name: "step-07-cross-tenant",
    version: "1.0.0",
  });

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

async function withClient<T>(
  company: CompanyFixture,
  database: Queryable,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const memberships = new MembershipDatabase([
    company.userId,
    company.orgId,
  ]);
  return withClientForAuth(authFor(company), database, memberships.asD1(), fn);
}

async function withTokenClient<T>(
  memberships: MembershipDatabase,
  claims: Record<string, unknown>,
  database: Queryable,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const tenant = await resolveTenant({ DB: memberships.asD1() }, claims);
  return withClientForAuth(tenant, database, memberships.asD1(), fn);
}

async function callToolAs(
  company: CompanyFixture,
  database: Queryable,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  return withClient(company, database, (client) =>
    client.callTool({ name, arguments: args }),
  );
}

function toolText(result: ToolResult): string {
  return result.content?.[0]?.type === "text"
    ? result.content[0].text
    : "";
}

function setConfigCalls(database: ScriptedDatabase) {
  return database.calls.filter((call) =>
    call.sql.includes("set_config('app.tenant_id'"),
  );
}

function businessCalls(database: ScriptedDatabase) {
  return database.calls.filter(
    (call) =>
      !call.sql.startsWith("BEGIN") &&
      !call.sql.startsWith("COMMIT") &&
      !call.sql.startsWith("ROLLBACK") &&
      !call.sql.includes("set_config('app.tenant_id'"),
  );
}

describe("cross-tenant tool access without live databases", () => {
  it("refuses guessed order IDs, customers and products from another company", async () => {
    const database = new ScriptedDatabase();
    const guessedCursor = encodeOrderCursor({
      orderDate: companyB.orderDate,
      orderId: companyB.orderId,
    });

    const byCursor = await callToolAs(companyA, database, "list_orders", {
      cursor: guessedCursor,
    });
    expect(byCursor.isError).not.toBe(true);
    expect(byCursor.structuredContent).toMatchObject({
      orders: [],
      hasMore: false,
    });

    const byCustomer = await callToolAs(companyA, database, "list_orders", {
      customerId: companyB.customerId,
    });
    expect(byCustomer.isError).not.toBe(true);
    expect(byCustomer.structuredContent).toMatchObject({ orders: [] });

    const byProduct = await callToolAs(companyA, database, "list_orders", {
      productId: companyB.productId,
    });
    expect(byProduct.isError).not.toBe(true);
    expect(byProduct.structuredContent).toMatchObject({ orders: [] });

    const summary = await callToolAs(companyA, database, "get_sales_summary", {
      groupBy: "customer",
    });
    expect(summary.isError).not.toBe(true);
    expect(summary.structuredContent).toMatchObject({ rows: [] });

    const create = await callToolAs(companyA, database, "create_order", {
      customerId: companyB.customerId,
      items: [{ productId: companyB.productId, quantity: 1 }],
    });
    expect(create.isError).toBe(true);
    expect(toolText(create)).toBe("Customer or product not found.");

    const configCalls = setConfigCalls(database);
    expect(configCalls.length).toBeGreaterThan(0);
    for (const call of configCalls) {
      expect(call.params).toEqual([companyA.orgId]);
    }

    for (const call of businessCalls(database)) {
      expect(call.params[0], call.sql).toBe(companyA.orgId);
      expect(call.params, call.sql).not.toContain(companyB.orgId);
    }
  });

  it("rejects company and user IDs in every tool argument", () => {
    const schemas = [
      listCompanyMembersInputSchema,
      listMyCompaniesInputSchema,
      getCompanySettingsInputSchema,
      getCompanyPlaybookInputSchema,
    ];

    for (const schema of schemas) {
      expect(schema.safeParse({}).success).toBe(true);
      for (const key of [
        "orgId",
        "org_id",
        "organizationId",
        "companyId",
        "userId",
      ]) {
        expect(schema.safeParse({ [key]: companyB.orgId }).success).toBe(false);
      }
    }

    const argumentSchemas = [
      { schema: listOrdersInputSchema, input: { customerId: "C-1" } },
      {
        schema: salesSummaryInputSchema,
        input: { groupBy: "product" },
      },
      {
        schema: createOrderInputSchema,
        input: {
          customerId: "C-1",
          items: [{ productId: "P-1", quantity: 1 }],
        },
      },
    ];

    for (const { schema, input } of argumentSchemas) {
      expect(schema.safeParse(input).success).toBe(true);
      for (const key of [
        "orgId",
        "org_id",
        "organizationId",
        "companyId",
        "userId",
      ]) {
        expect(schema.safeParse({ ...input, [key]: companyB.orgId }).success).toBe(
          false,
        );
      }
    }
  });

  it("refuses a tool call that tries to switch company through its arguments", async () => {
    const database = new ScriptedDatabase();

    const switchedOrders = await callToolAs(companyA, database, "list_orders", {
      customerId: companyA.customerId,
      orgId: companyB.orgId,
    });
    expect(switchedOrders.isError).toBe(true);
    expect(toolText(switchedOrders)).toContain('Unrecognized key: "orgId"');

    const switchedCreate = await callToolAs(
      companyA,
      database,
      "create_order",
      {
        customerId: companyA.customerId,
        organizationId: companyB.orgId,
        items: [{ productId: companyA.productId, quantity: 1 }],
      },
    );
    expect(switchedCreate.isError).toBe(true);
    expect(toolText(switchedCreate)).toContain(
      'Unrecognized key: "organizationId"',
    );

    expect(database.calls).toEqual([]);
  });

  it("does not let a token switch to a company the user does not belong to", async () => {
    const memberships = new MembershipDatabase([
      companyA.userId,
      companyA.orgId,
    ]);
    const claimsForA = { sub: companyA.userId, org_id: companyA.orgId };

    await expect(
      resolveTenant({ DB: memberships.asD1() }, claimsForA),
    ).resolves.toMatchObject({ orgId: companyA.orgId });

    const forgedCompany = await resolveTenant(
      { DB: memberships.asD1() },
      { sub: companyA.userId, org_id: companyB.orgId },
    ).catch((error: unknown) => error);

    expect(forgedCompany).toBeInstanceOf(TenantResolutionError);
    expect((forgedCompany as TenantResolutionError).code).toBe("membership");
  });

  it("refuses tool and resource access after membership removal", async () => {
    const memberships = new MembershipDatabase([
      companyA.userId,
      companyA.orgId,
    ]);
    const claims = { sub: companyA.userId, org_id: companyA.orgId };
    const database = new ScriptedDatabase();

    const beforeRemoval = await withTokenClient(
      memberships,
      claims,
      database,
      (client) =>
        client.callTool({
          name: "list_orders",
          arguments: { customerId: companyA.customerId },
        }),
    );
    expect(beforeRemoval.isError).not.toBe(true);

    memberships.remove(companyA.userId, companyA.orgId);

    await expect(
      withTokenClient(memberships, claims, database, (client) =>
        client.callTool({
          name: "list_orders",
          arguments: { customerId: companyA.customerId },
        }),
      ),
    ).rejects.toMatchObject({ name: "TenantResolutionError", code: "membership" });

    await expect(
      withTokenClient(memberships, claims, database, (client) =>
        client.readResource({
          uri: `notes://${companyA.orgId}/note-1`,
        }),
      ),
    ).rejects.toMatchObject({ name: "TenantResolutionError", code: "membership" });
  });

  it("exposes only widget and tenant-scoped skill resources that cannot address another company", async () => {
    const database = new ScriptedDatabase();
    const widgetUris = [
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/task-status.html",
    ];
    const skillUris = [
      "skill://company-playbook/SKILL.md",
      "skill://monthly-sales-review/SKILL.md",
    ];
    const toolWidgets = new Map([
      ["list_orders", "ui://stockroom/orders-table.html"],
      ["get_sales_summary", "ui://stockroom/sales-chart.html"],
      ["create_order", "ui://stockroom/order-form.html"],
      ["generate_sales_report", "ui://stockroom/task-status.html"],
    ]);

    await withClient(companyA, database, async (client) => {
      const resources = await client.listResources();
      const uris = resources.resources.map((resource) => resource.uri).sort();
      expect(uris).toEqual([...widgetUris, ...skillUris].sort());
      for (const resource of resources.resources) {
        if (widgetUris.includes(resource.uri)) {
          expect(resource.mimeType).toBe("text/html;profile=mcp-app");
        } else {
          expect(skillUris).toContain(resource.uri);
          expect(resource.mimeType).toBe("text/markdown");
        }
      }
      // Resource metadata is fixed or tenant-scoped, never a company id.
      const serializedResources = JSON.stringify(resources.resources);
      expect(serializedResources).not.toContain(companyA.orgId);
      expect(serializedResources).not.toContain(companyB.orgId);

      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates).toMatchObject([
        { name: "io.modelcontextprotocol/skills", uriTemplate: "skill://{+path}" },
      ]);
      const serializedTemplates = JSON.stringify(templates.resourceTemplates);
      expect(serializedTemplates).not.toContain(companyA.orgId);
      expect(serializedTemplates).not.toContain(companyB.orgId);

      const tools = await client.listTools();
      for (const [name, uri] of toolWidgets) {
        expect(
          tools.tools.find((tool) => tool.name === name)?._meta,
        ).toMatchObject({ ui: { resourceUri: uri } });
      }

      for (const uri of widgetUris) {
        const resource = await client.readResource({ uri });
        expect(resource.contents[0]).toMatchObject({
          uri,
          mimeType: "text/html;profile=mcp-app",
        });
        expect(resource.contents[0]).toHaveProperty("text");
      }

      // The playbook skill is served for the verified tenant only: the fixed
      // URI never names a company, and its body carries no other company's id.
      const playbook = await client.readResource({
        uri: "skill://company-playbook/SKILL.md",
      });
      expect(playbook.contents[0]).toMatchObject({
        uri: "skill://company-playbook/SKILL.md",
        mimeType: "text/markdown",
      });
      const playbookText = String(
        (playbook.contents[0] as { text?: string }).text ?? "",
      );
      expect(playbookText).toContain("Company playbook");
      expect(playbookText).not.toContain(companyB.orgId);

      await expect(
        client.readResource({
          uri: `notes://${companyB.orgId}/note-1`,
        }),
      ).rejects.toThrow();
    });
  });

  it("never resolves another company's KV note or cached settings key", async () => {
    const noteB = tenantKey(contextFor(companyB), "notes", "note-1");
    const noteA = tenantKey(contextFor(companyA), "notes", "note-1");
    const settingsB = tenantKey(contextFor(companyB), "settings");
    const settingsA = tenantKey(contextFor(companyA), "settings");
    kvKeys.add(noteB);
    kvKeys.add(noteA);
    kvKeys.add(settingsB);
    kvKeys.add(settingsA);

    expect(noteA).not.toBe(noteB);
    expect(settingsA).not.toBe(settingsB);
    expect(noteA.startsWith(`org:${companyA.orgId}:`)).toBe(true);
    expect(settingsB.startsWith(`org:${companyB.orgId}:`)).toBe(true);

    await workerEnv.TENANT_KV.put(noteB, "beta-only-note");
    await workerEnv.TENANT_KV.put(
      settingsB,
      JSON.stringify({
        version: 1,
        currency: "BRL",
        fiscalYearStart: 6,
        salesThreshold: 999,
        updatedAt: "2026-02-20T00:00:00.000Z",
      }),
    );

    expect(await workerEnv.TENANT_KV.get(noteA)).toBeNull();
    expect(await workerEnv.TENANT_KV.get(noteB)).toBe("beta-only-note");

    const settings = await getCompanySettings(
      contextFor(companyA),
      { database: new ScriptedDatabase() },
      workerEnv.TENANT_KV,
    );

    expect(settings).toMatchObject({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
      source: "defaults",
      cacheScope: "private",
    });
    expect(settings).not.toMatchObject({ currency: "BRL" });
    expect(await workerEnv.TENANT_KV.get(settingsB)).toContain("BRL");
  });

  it("searches only the caller's policy passages and products", async () => {
    const database = new ScriptedDatabase((sql, params) => {
      if (sql.includes("FROM sales.policy_passages")) {
        if (params[0] === companyA.orgId) {
          return [
            {
              document: "Alpha Policy",
              line: "1",
              text: "Alpha-only discount rule.",
              similarity: "0.90",
            },
          ];
        }
        return [
          {
            document: "Beta Policy",
            line: "1",
            text: "Beta-only discount rule.",
            similarity: "0.90",
          },
        ];
      }
      if (sql.includes("FROM sales.products p")) {
        if (params[0] === companyA.orgId) {
          return [
            {
              product_id: "P-A",
              name: "Alpha Product",
              category: "Alpha",
              description: "Alpha-only product.",
              list_price: "10.00",
              similarity: "0.90",
            },
          ];
        }
        return [
          {
            product_id: "P-B",
            name: "Beta Product",
            category: "Beta",
            description: "Beta-only product.",
            list_price: "20.00",
            similarity: "0.90",
          },
        ];
      }
      return [];
    });

    const search = await callToolAs(
      companyA,
      database,
      "search_sales_policy",
      { question: "What discount can I offer?" },
    );
    expect(search.isError).not.toBe(true);
    expect(search.structuredContent).toMatchObject({
      abstained: false,
      passages: [{ document: "Alpha Policy", line: 1 }],
    });
    expect(JSON.stringify(search.structuredContent)).not.toContain("Beta");

    const products = await callToolAs(companyA, database, "find_products", {
      query: "something cold",
    });
    expect(products.isError).not.toBe(true);
    expect(products.structuredContent).toMatchObject({
      products: [{ productId: "P-A", name: "Alpha Product" }],
    });
    expect(JSON.stringify(products.structuredContent)).not.toContain("P-B");

    const retrievalCalls = database.calls.filter(
      (call) =>
        call.sql.includes("FROM sales.policy_passages") ||
        call.sql.includes("FROM sales.products p"),
    );
    expect(retrievalCalls.length).toBeGreaterThan(0);
    for (const call of retrievalCalls) {
      expect(call.params[0]).toBe(companyA.orgId);
      expect(call.params).not.toContain(companyB.orgId);
    }

    for (const call of setConfigCalls(database)) {
      expect(call.params).toEqual([companyA.orgId]);
    }
  });

  it("reserves add_policy_document for admins and stays in the caller's company", async () => {
    const member = { ...companyA, role: "member" };
    const database = new ScriptedDatabase();

    const denied = await callToolAs(member, database, "add_policy_document", {
      document: "Member Policy",
      content: "1. Members cannot add this.",
    });
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain("403 Forbidden");
    expect(database.calls).toEqual([]);

    const added = await callToolAs(companyA, database, "add_policy_document", {
      document: "Admin Policy",
      content: "1. Admins can add this.",
    });
    expect(added.isError).not.toBe(true);
    expect(added.structuredContent).toMatchObject({
      document: "Admin Policy",
      passages: 1,
      replaced: false,
    });

    const writes = database.calls.filter(
      (call) =>
        call.sql.includes("sales.policy_documents") ||
        call.sql.includes("sales.policy_passages"),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const call of writes) {
      expect(call.params[0]).toBe(companyA.orgId);
      expect(call.params).not.toContain(companyB.orgId);
    }
  });

  it("rejects company and user IDs in retrieval arguments", () => {
    const schemas = [
      { schema: searchSalesPolicyInputSchema, input: { question: "discount" } },
      { schema: findProductsInputSchema, input: { query: "cold storage" } },
      {
        schema: addPolicyDocumentInputSchema,
        input: {
          document: "Partner Policy",
          content: "1. Discounts: up to 10%.",
        },
      },
    ];

    for (const { schema, input } of schemas) {
      expect(schema.safeParse(input).success).toBe(true);
      for (const key of [
        "orgId",
        "org_id",
        "organizationId",
        "companyId",
        "userId",
      ]) {
        expect(schema.safeParse({ ...input, [key]: companyB.orgId }).success).toBe(
          false,
        );
      }
    }
  });
});
