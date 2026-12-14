import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/db";
import {
  inviteMemberInputSchema,
  listUserCompanies,
  removeMemberInputSchema,
} from "../../src/organization";
import {
  getCompanySettings,
  updateCompanySettings,
  updateCompanySettingsInputSchema,
  type SettingsCache,
} from "../../src/settings";
import type { TenantContext } from "../../src/tenant";

type Call = { sql: string; params: unknown[] };

class ScriptedDatabase implements Queryable {
  readonly calls: Call[] = [];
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

class MemoryCache implements SettingsCache {
  readonly values = new Map<string, string>();
  gets = 0;
  puts = 0;
  deletes = 0;

  async get(key: string): Promise<string | null> {
    this.gets += 1;
    return this.values.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.puts += 1;
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.deletes += 1;
    this.values.delete(key);
  }
}

type CompanyRow = {
  id: string;
  name: string;
  slug: string;
  role: string;
  tier: string | null;
};

function fakeD1(rows: CompanyRow[]): {
  db: D1Database;
  calls: Array<{ sql: string; params: unknown[] }>;
} {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          calls.push({ sql, params });
          return {
            async all() {
              return { results: rows, success: true, meta: {} };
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

function settingsDatabase(
  row: Record<string, unknown> | null,
): ScriptedDatabase {
  return new ScriptedDatabase((sql) => {
    if (sql.includes("FROM app.company_settings")) {
      return row ? [row] : [];
    }
    return [];
  });
}

describe("company settings", () => {
  it("returns defaults, caches them under the tenant key and uses Neon", async () => {
    const cache = new MemoryCache();
    const db = settingsDatabase(null);

    const settings = await getCompanySettings(context(), { database: db }, cache);

    expect(settings).toEqual({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 0,
      updatedAt: null,
      source: "defaults",
      cacheScope: "private",
    });
    expect(cache.values.has("org:org-a:settings")).toBe(true);
    expect(db.calls.map((call) => call.sql)).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      expect.stringContaining("FROM app.company_settings"),
      "COMMIT",
    ]);
    expect(db.calls[2].params).toEqual(["org-a"]);
  });

  it("serves a valid cache entry without opening the database", async () => {
    const cache = new MemoryCache();
    cache.values.set(
      "org:org-a:settings",
      JSON.stringify({
        version: 1,
        currency: "EUR",
        fiscalYearStart: 4,
        salesThreshold: 5000,
        updatedAt: "2026-12-05T10:00:00.000Z",
      }),
    );
    const db = settingsDatabase(null);

    const settings = await getCompanySettings(context(), { database: db }, cache);

    expect(settings).toMatchObject({
      currency: "EUR",
      fiscalYearStart: 4,
      salesThreshold: 5000,
      source: "cache",
      cacheScope: "private",
    });
    expect(db.calls).toEqual([]);
  });

  it("drops a malformed cache entry and falls back to the database row", async () => {
    const cache = new MemoryCache();
    cache.values.set("org:org-a:settings", "not-json");
    const db = settingsDatabase({
      currency: "GBP",
      fiscalYearStart: "7",
      salesThreshold: "1250.50",
      updatedAt: new Date("2026-12-05T10:00:00.000Z"),
    });

    const settings = await getCompanySettings(context(), { database: db }, cache);

    expect(settings).toMatchObject({
      currency: "GBP",
      fiscalYearStart: 7,
      salesThreshold: 1250.5,
      source: "database",
    });
    expect(cache.deletes).toBeGreaterThan(0);
  });

  it("updates only supplied fields under the caller's company and refreshes the cache", async () => {
    const cache = new MemoryCache();
    const db = new ScriptedDatabase((sql) => {
      if (sql.includes("INSERT INTO app.company_settings")) {
        return [
          {
            currency: "EUR",
            fiscalYearStart: 1,
            salesThreshold: 0,
            updatedAt: new Date("2026-12-05T10:00:00.000Z"),
          },
        ];
      }
      return [];
    });

    const result = await updateCompanySettings(
      context(),
      { database: db },
      { currency: "EUR" },
      cache,
    );

    expect(result).toEqual({
      currency: "EUR",
      fiscalYearStart: 1,
      salesThreshold: 0,
      updatedAt: "2026-12-05T10:00:00.000Z",
      cacheUpdated: true,
      cacheScope: "private",
    });

    const upsert = db.calls.find((call) =>
      call.sql.includes("INSERT INTO app.company_settings"),
    );
    expect(upsert?.params).toEqual(["org-a", "EUR", null, null]);
    expect(upsert?.sql).toContain("ON CONFLICT (org_id)");
    expect(cache.deletes).toBeGreaterThan(0);
    expect(cache.puts).toBeGreaterThan(0);
    expect(cache.values.get("org:org-a:settings")).toContain('"currency":"EUR"');
  });

  it("validates every settings input and rejects tenant identifiers", () => {
    expect(
      updateCompanySettingsInputSchema.safeParse({ currency: "PKR" }).success,
    ).toBe(true);
    expect(
      updateCompanySettingsInputSchema.safeParse({ fiscalYearStart: 7 }).success,
    ).toBe(true);
    expect(
      updateCompanySettingsInputSchema.safeParse({ salesThreshold: 0 }).success,
    ).toBe(true);

    const rejected = [
      {},
      { currency: "usd" },
      { currency: "US" },
      { currency: "USDX" },
      { fiscalYearStart: 0 },
      { fiscalYearStart: 13 },
      { fiscalYearStart: 1.5 },
      { salesThreshold: -1 },
      { salesThreshold: Number.NaN },
      { currency: "USD", orgId: "org-b" },
      { currency: "USD", organizationId: "org-b" },
      { currency: "USD", userId: "user-b" },
    ];
    for (const value of rejected) {
      expect(updateCompanySettingsInputSchema.safeParse(value).success).toBe(
        false,
      );
    }
  });
});

describe("company listing", () => {
  it("lists only the signed-in user's companies and marks the token's company", async () => {
    const fake = fakeD1([
      {
        id: "org-a",
        name: "Alpha Corp",
        slug: "alpha",
        role: "admin",
        tier: "shared",
      },
      {
        id: "org-b",
        name: "Beta Ltd",
        slug: "beta",
        role: "member",
        tier: "enterprise",
      },
      {
        id: "org-c",
        name: "Gamma Inc",
        slug: "gamma",
        role: "member",
        tier: null,
      },
    ]);

    const result = await listUserCompanies(fake.db, context());

    expect(result).toEqual({
      companies: [
        {
          id: "org-a",
          name: "Alpha Corp",
          slug: "alpha",
          role: "admin",
          tier: "shared",
          isActive: true,
        },
        {
          id: "org-b",
          name: "Beta Ltd",
          slug: "beta",
          role: "member",
          tier: "enterprise",
          isActive: false,
        },
        {
          id: "org-c",
          name: "Gamma Inc",
          slug: "gamma",
          role: "member",
          tier: null,
          isActive: false,
        },
      ],
      count: 3,
      activeCompanyId: "org-a",
      switching: expect.stringContaining("never changes"),
      cacheScope: "private",
    });
    expect(fake.calls[0].params).toEqual(["user-a"]);
  });
});

describe("organization member input schemas", () => {
  it("accepts an email and role but rejects tenant identifiers", () => {
    expect(
      inviteMemberInputSchema.safeParse({ email: "new@example.com" }).success,
    ).toBe(true);
    expect(
      inviteMemberInputSchema.safeParse({
        email: "admin@example.com",
        role: "admin",
      }).success,
    ).toBe(true);

    const rejected = [
      {},
      { email: "not-an-email" },
      { email: "person@example.com", role: "owner" },
      { email: "person@example.com", orgId: "org-b" },
      { email: "person@example.com", organizationId: "org-b" },
      { email: "person@example.com", userId: "user-b" },
    ];
    for (const value of rejected) {
      expect(inviteMemberInputSchema.safeParse(value).success).toBe(false);
    }
  });

  it("normalizes the email for removal and rejects extra fields", () => {
    const parsed = removeMemberInputSchema.safeParse({
      email: "  Person@Example.com ",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.email).toBe("person@example.com");

    expect(
      removeMemberInputSchema.safeParse({
        email: "person@example.com",
        orgId: "org-b",
      }).success,
    ).toBe(false);
  });
});
