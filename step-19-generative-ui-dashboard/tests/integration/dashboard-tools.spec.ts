import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Client as McpClient, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Queryable } from "../../src/db";
import { createServer, type RequestAuth, type ServerEnv } from "../../src/server";

class FakeDb implements Queryable {
  async query(sql: string): Promise<Record<string, unknown>[]> {
    if (sql.includes("FROM app.company_settings")) return [{ currency: "USD" }];
    if (sql.includes("count(DISTINCT o.order_id)::int AS orders") && sql.includes("count(DISTINCT o.customer_id)::int AS customers")) {
      return [{ orders: 2, customers: 1, units: 4, revenue: 120 }];
    }
    if (sql.includes("GROUP BY 1") && sql.includes("to_char(date_trunc('month'")) {
      return [{ label: "2025-11", revenue: 120, orders: 2 }];
    }
    if (sql.includes("FROM sales.order_items oi") && sql.includes("p.name AS name") && sql.includes("c.name AS category")) {
      return [{ name: "Mug", category: "Goods", units: 4, revenue: 120 }];
    }
    if (sql.includes("FROM sales.reports")) {
      return [{ report_id: "rep_1", status: "completed", current_step: "published", title: "Monthly report", period_start: "2025-11-01", period_end: "2025-11-30", grand_total: 120, currency: "USD", summary: "Done" }];
    }
    return [];
  }
  async close(): Promise<void> {}
}

function tenant(role: "owner" | "admin" | "member" = "member"): RequestAuth {
  return {
    orgId: "org_1",
    userId: "user_1",
    role,
    tier: "shared",
    organizationName: "Acme",
    scopes: role === "member" ? ["stockroom:read", "stockroom:write"] : ["stockroom:read", "stockroom:write", "stockroom:admin"],
  };
}

async function connect(serverTenant: RequestAuth, db: Queryable = new FakeDb()) {
  const server = createServer(
    { ...(workerEnv as unknown as ServerEnv), DB: workerEnv.DB, BETTER_AUTH_SECRET: "x".repeat(32), database: db, USE_TEST_EMBEDDER: "true" } as unknown as ServerEnv,
    serverTenant,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "dashboard-test", version: "0.0.1" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

describe("compose_dashboard tool", () => {
  it("registers compose_dashboard with a dashboard widget", async () => {
    const client = await connect(tenant("member"));
    const tools = await client.listTools();
    const tool = tools.tools.find((entry) => entry.name === "compose_dashboard");
    expect(tool).toBeDefined();
    const meta = (tool?._meta ?? {}) as Record<string, unknown>;
    const ui = (meta.ui ?? {}) as Record<string, unknown>;
    expect(ui.resourceUri).toBe("ui://stockroom/dashboard.html");
  });

  it("returns a composed monthly review payload", async () => {
    const client = await connect(tenant("member"));
    const result = await client.callTool({
      name: "compose_dashboard",
      arguments: { intent: "monthly_review", dateFrom: "2025-11-01", dateTo: "2025-11-30" },
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.intent).toBe("monthly_review");
    expect(structured.cacheScope).toBe("private");
    const tiles = structured.tiles as Array<Record<string, unknown>>;
    expect(tiles.map((tile) => tile.kind)).toEqual(["kpi", "chart", "table", "report"]);
  });

  it("rejects policy lookup without a question", async () => {
    const client = await connect(tenant("member"));
    const result = await client.callTool({ name: "compose_dashboard", arguments: { intent: "policy_lookup" } });
    expect(result.isError).toBe(true);
  });
});
