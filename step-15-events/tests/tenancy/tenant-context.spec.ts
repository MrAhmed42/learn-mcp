import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  DatabaseConfigError,
  resolveDatabase,
  withTenant,
  type Queryable,
} from "../../src/db";
import {
  businessQuestionInputSchema,
  compareDesignsInputSchema,
  createOrderInputSchema,
  createServer,
  describeSchemaInputSchema,
  listCompanyMembersInputSchema,
  listOrdersInputSchema,
  salesSummaryInputSchema,
  type RequestAuth,
} from "../../src/server";
import {
  TenantEnvelopeError,
  TenantResolutionError,
  assertTenantEnvelope,
  createTenantEnvelope,
  isTenantEnvelope,
  resolveTenant,
  tenantKey,
  tenantObjectName,
  type ResolvedTenant,
  type TenantContext,
} from "../../src/tenant";

type TenantRow = {
  role: string;
  organizationName: string;
  tier: string;
  databaseBinding: string;
};

type D1Call = { sql: string; params: unknown[] };

function fakeD1(read: () => TenantRow | null): {
  db: D1Database;
  calls: D1Call[];
} {
  const calls: D1Call[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          calls.push({ sql, params });
          return {
            async first() {
              return read();
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db, calls };
}

function context(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    orgId: "org-a",
    userId: "user-a",
    role: "admin",
    tier: "shared",
    ...overrides,
  };
}

class RecordingDatabase implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  closed = false;

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    return [];
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

async function callListCompanyMembers(tenant: RequestAuth): Promise<ToolResult> {
  const server = createServer(
    { DB: fakeD1(() => null).db, USER_STATE: (globalThis as any).USER_STATE ?? ({} as DurableObjectNamespace<any>) } as any,
    tenant,
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "tenant-test", version: "1.0.0" });

  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  try {
    return (await client.callTool({
      name: "list_company_members",
      arguments: {},
    })) as ToolResult;
  } finally {
    await client.close();
    await server.close();
  }
}

describe("tenant naming helpers", () => {
  it("prefixes every KV key with the company and rejects ambiguous parts", () => {
    const ctx = context();
    expect(tenantKey(ctx, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(ctx, "settings", "currency")).toBe(
      "org:org-a:settings:currency",
    );
    expect(tenantKey(ctx)).toBe("org:org-a");
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx, "drafts:user-a")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
  });

  it("builds tenant-prefixed Durable Object names with an optional scope", () => {
    const ctx = context();
    expect(tenantObjectName(ctx)).toBe("org:org-a");
    expect(tenantObjectName(ctx, "drafts:user-a")).toBe(
      "org:org-a:drafts:user-a",
    );
    expect(() => tenantObjectName(ctx, "")).toThrow();
    expect(() => tenantObjectName({ orgId: "" })).toThrow();
  });
});

describe("tenant envelope", () => {
  it("creates a valid envelope and preserves the supplied request id", () => {
    const envelope = createTenantEnvelope(context(), "request-123");
    expect(envelope).toEqual({
      orgId: "org-a",
      userId: "user-a",
      requestId: "request-123",
    });
    expect(isTenantEnvelope(envelope)).toBe(true);
    expect(assertTenantEnvelope(envelope)).toBe(envelope);
    expect(createTenantEnvelope(context()).requestId).toMatch(
      /^[0-9a-f-]{36}$/i,
    );
  });

  it("rejects missing, empty, extra and malformed fields", () => {
    const valid = createTenantEnvelope(context(), "request-123");
    const rejected = [
      null,
      [],
      {},
      { ...valid, orgId: "" },
      { ...valid, userId: " " },
      { ...valid, requestId: "" },
      { ...valid, extra: "smuggled" },
      { orgId: "org-a", userId: "user-a" },
      { orgId: "org-a", userId: "user-a", requestId: 123 },
    ];

    for (const value of rejected) {
      expect(isTenantEnvelope(value)).toBe(false);
      expect(() => assertTenantEnvelope(value)).toThrow(TenantEnvelopeError);
    }
  });
});

describe("resolveTenant", () => {
  const row: TenantRow = {
    role: "admin",
    organizationName: "Alpha Corp",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  it("re-checks live membership, current role and routing from D1", async () => {
    const fake = fakeD1(() => row);
    const tenant = await resolveTenant({ DB: fake.db }, {
      sub: "user-a",
      org_id: "org-a",
      // Forged claims must not win over the live database rows.
      role: "member",
      tier: "enterprise",
    });

    expect(tenant).toEqual<ResolvedTenant>({
      orgId: "org-a",
      userId: "user-a",
      role: "admin",
      tier: "shared",
      organizationName: "Alpha Corp",
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].params).toEqual(["user-a", "org-a"]);
  });

  it("rejects a token without a user or company subject", async () => {
    const fake = fakeD1(() => row);
    for (const claims of [
      { org_id: "org-a" },
      { sub: "user-a" },
      { sub: "", org_id: "org-a" },
      { sub: "user-a", org_id: 42 },
    ]) {
      const error = await resolveTenant({ DB: fake.db }, claims).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(TenantResolutionError);
      expect((error as TenantResolutionError).code).toBe("invalid_token");
    }
  });

  it("rejects a removed member on the next request", async () => {
    let current: TenantRow | null = row;
    const fake = fakeD1(() => current);
    const claims = { sub: "user-a", org_id: "org-a" };

    await expect(resolveTenant({ DB: fake.db }, claims)).resolves.toMatchObject({
      role: "admin",
    });

    current = null;

    const error = await resolveTenant({ DB: fake.db }, claims).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(TenantResolutionError);
    expect((error as TenantResolutionError).code).toBe("membership");
  });

  it("returns the demoted role, so an admin tool refuses the next call", async () => {
    let current: TenantRow | null = row;
    const fake = fakeD1(() => current);
    const claims = { sub: "user-a", org_id: "org-a" };

    const before = await resolveTenant({ DB: fake.db }, claims);
    expect(before.role).toBe("admin");

    current = { ...row, role: "member" };
    const after = await resolveTenant({ DB: fake.db }, claims);
    expect(after.role).toBe("member");

    const result = await callListCompanyMembers(after);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("403 Forbidden");
  });

  it("fails closed when the live registry row is missing or inconsistent", async () => {
    const missing = fakeD1(() => null);
    const missingError = await resolveTenant({ DB: missing.db }, {
      sub: "user-a",
      org_id: "org-a",
    }).catch((caught: unknown) => caught);
    expect(missingError).toBeInstanceOf(TenantResolutionError);
    expect((missingError as TenantResolutionError).code).toBe("membership");

    const mismatched = fakeD1(() => ({
      ...row,
      tier: "shared",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    }));
    const mismatchError = await resolveTenant({ DB: mismatched.db }, {
      sub: "user-a",
      org_id: "org-a",
    }).catch((caught: unknown) => caught);
    expect(mismatchError).toBeInstanceOf(TenantResolutionError);
    expect((mismatchError as TenantResolutionError).code).toBe("configuration");
  });
});

describe("tenant database router", () => {
  it("maps shared and enterprise tiers to allowlisted bindings", () => {
    const env = {
      HYPERDRIVE: { connectionString: "postgres://shared" },
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://enterprise" },
    };

    expect(resolveDatabase({ tier: "shared" }, env)).toEqual({
      name: "HYPERDRIVE",
      connectionString: "postgres://shared",
    });
    expect(resolveDatabase({ tier: "enterprise" }, env)).toEqual({
      name: "HYPERDRIVE_ENTERPRISE",
      connectionString: "postgres://enterprise",
    });
  });

  it("fails closed for an unknown tier or a missing binding", () => {
    expect(() =>
      resolveDatabase({ tier: "other" as never }, {
        HYPERDRIVE: { connectionString: "postgres://shared" },
      }),
    ).toThrow(DatabaseConfigError);

    expect(() =>
      resolveDatabase({ tier: "enterprise" }, {
        HYPERDRIVE: { connectionString: "postgres://shared" },
      }),
    ).toThrow(DatabaseConfigError);

    expect(() =>
      resolveDatabase({ tier: "shared" }, {
        HYPERDRIVE: { connectionString: "   " },
      }),
    ).toThrow(DatabaseConfigError);
  });

  it("runs both tiers through the same transaction lifecycle", async () => {
    for (const tier of ["shared", "enterprise"] as const) {
      const db = new RecordingDatabase();

      const result = await withTenant(context({ tier }), { database: db }, async (session) => {
        await session.query("SELECT 1 AS one");
        return tier;
      });

      expect(result).toBe(tier);
      expect(db.calls.map((call) => call.sql)).toEqual([
        "BEGIN",
        "SELECT set_config('app.tenant_id', $1, true)",
        "SELECT 1 AS one",
        "COMMIT",
      ]);
      expect(db.calls[1].params).toEqual(["org-a"]);
      expect(db.closed).toBe(true);
    }
  });
});

describe("tool input schemas", () => {
  it("rejects company and user identifiers on every tool", () => {
    const emptySchemas = [
      listCompanyMembersInputSchema,
      describeSchemaInputSchema,
      compareDesignsInputSchema,
      listOrdersInputSchema,
    ];

    for (const schema of emptySchemas) {
      expect(schema.safeParse({}).success).toBe(true);
      for (const key of ["orgId", "org_id", "organizationId", "userId"]) {
        expect(schema.safeParse({ [key]: "someone-else" }).success).toBe(false);
      }
    }

    const cases = [
      {
        schema: businessQuestionInputSchema,
        base: { question: "top_products" },
      },
      {
        schema: salesSummaryInputSchema,
        base: { groupBy: "month" },
      },
      {
        schema: createOrderInputSchema,
        base: {
          customerId: "C-001",
          items: [{ productId: "P-001", quantity: 1 }],
        },
      },
    ];

    for (const { schema, base } of cases) {
      expect(schema.safeParse(base).success).toBe(true);
      for (const key of ["orgId", "org_id", "organizationId", "userId"]) {
        expect(schema.safeParse({ ...base, [key]: "someone-else" }).success).toBe(
          false,
        );
      }
    }
  });
});

