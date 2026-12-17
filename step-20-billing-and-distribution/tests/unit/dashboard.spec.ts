import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/db";
import {
  DASHBOARD_INTENTS,
  INTENT_TO_TOOLS,
  INTENT_TO_WIDGETS,
  composeDashboard,
  composeDashboardInputSchema,
} from "../../src/dashboard";
import type { RequestAuth, ServerEnv } from "../../src/server";

class FakeDb implements Queryable {
  constructor(private readonly rows: Record<string, unknown>[]) {}
  async query(sql: string): Promise<Record<string, unknown>[]> {
    if (sql.includes("FROM app.company_settings")) return [{ currency: "USD" }];
    if (sql.includes("FROM sales.reports")) {
      return [{ report_id: "rep_1", status: "waiting_for_approval", current_step: "review", title: "Q4 report", period_start: "2025-10-01", period_end: "2025-12-31", grand_total: 1234, currency: "USD", summary: "Summary text" }];
    }
    if (sql.includes("FROM sales.imports")) {
      return [{ import_id: "imp_1", status: "completed_with_errors", total_rows: 10, rows_done: 8, rows_failed: 2, refusal_reason: null }];
    }
    if (sql.includes("FROM sales.import_failures")) return [{ reason: "Unknown product", count: 2 }];
    if (sql.includes("FROM sales.orders") && sql.includes("customer_name")) {
      return [{ order_id: "o1", order_date: "2025-12-01", customer_name: "Acme", total: 50 }];
    }
    if (sql.includes("count(DISTINCT o.order_id)::int AS orders") && sql.includes("count(DISTINCT o.customer_id)::int AS customers")) {
      return [{ orders: 3, customers: 2, units: 7, revenue: 250 }];
    }
    if (sql.includes("GROUP BY 1") && sql.includes("to_char(date_trunc('month'")) {
      return [{ label: "2025-12", revenue: 250, orders: 3 }];
    }
    if (sql.includes("FROM sales.order_items oi") && sql.includes("p.name AS name") && sql.includes("c.name AS category")) {
      return [{ name: "Mug", category: "Goods", units: 5, revenue: 100 }];
    }
    if (sql.includes("cu.city AS city")) {
      return [{ name: "Acme", city: "NYC", orders: 2, revenue: 200 }];
    }
    return this.rows;
  }
  async close(): Promise<void> {}
}

const tenant: RequestAuth = {
  orgId: "org_1",
  userId: "user_1",
  role: "admin",
  tier: "shared",
  organizationName: "Acme",
  scopes: ["stockroom:read", "stockroom:write", "stockroom:admin"],
};

function env(db: Queryable): ServerEnv {
  return {
    DB: {} as D1Database,
    BETTER_AUTH_SECRET: "x".repeat(32),
    database: db,
    USE_TEST_EMBEDDER: "true",
  } as unknown as ServerEnv;
}

describe("dashboard", () => {
  it("covers all 10 intents in mapping", () => {
    expect(DASHBOARD_INTENTS).toHaveLength(10);
    for (const intent of DASHBOARD_INTENTS) {
      expect(INTENT_TO_TOOLS[intent].length).toBeGreaterThan(0);
      expect(INTENT_TO_WIDGETS[intent].length).toBeGreaterThan(0);
    }
  });

  it("requires question for policy lookup", () => {
    expect(composeDashboardInputSchema.safeParse({ intent: "policy_lookup" }).success).toBe(false);
    expect(composeDashboardInputSchema.safeParse({ intent: "policy_lookup", question: "discounts" }).success).toBe(true);
  });

  it("builds a sales overview payload", async () => {
    const payload = await composeDashboard(env(new FakeDb([])), tenant, { intent: "sales_overview", dateFrom: "2025-01-01", dateTo: "2025-12-31" });
    expect(payload.intent).toBe("sales_overview");
    expect(payload.organizationName).toBe("Acme");
    expect(payload.cacheScope).toBe("private");
    expect(payload.tiles.map((tile) => tile.kind)).toEqual(["kpi", "chart"]);
  });

  it("builds recent orders table", async () => {
    const payload = await composeDashboard(env(new FakeDb([])), tenant, { intent: "recent_orders", limit: 5 });
    expect(payload.tiles[0]?.kind).toBe("table");
    if (payload.tiles[0]?.kind === "table") {
      expect(payload.tiles[0].rows[0]?.Customer).toBe("Acme");
    }
  });

  it("builds report and import status tiles", async () => {
    const report = await composeDashboard(env(new FakeDb([])), tenant, { intent: "report_status" });
    expect(report.tiles[0]?.kind).toBe("report");
    const imports = await composeDashboard(env(new FakeDb([])), tenant, { intent: "import_status" });
    expect(imports.tiles[0]?.kind).toBe("table");
    if (imports.tiles[0]?.kind === "table") {
      expect(imports.tiles[0].rows[0]?.Import).toBe("imp_1");
    }
  });
});
