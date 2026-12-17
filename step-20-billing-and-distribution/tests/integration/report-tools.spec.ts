import { describe, expect, it } from "vitest";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { Queryable } from "../../src/db";
import {
  registerReportTools,
  type ReportToolsEnv,
} from "../../src/report-tools";
import type { ResolvedTenant } from "../../src/tenant";

class FakeD1 {
  readonly members = new Map<string, string>();
  readonly routing = new Set<string>();

  prepare(sql: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async <T>(): Promise<T | null> => {
          const orgId = String(values[0] ?? "");
          if (sql.includes("FROM tenant_routing")) {
            return this.routing.has(orgId)
              ? ({ tier: "shared", databaseBinding: "HYPERDRIVE" } as T)
              : null;
          }
          if (sql.includes('FROM "member"')) {
            const userId = String(values[1] ?? "");
            const role = this.members.get(`${orgId}:${userId}`);
            return role === undefined ? null : ({ role } as T);
          }
          return null;
        },
      }),
    };
  }
}

interface StoredReport {
  org_id: string;
  report_id: string;
  user_id: string;
  status: string;
}

class FakeReportDb implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  readonly storedReports: StoredReport[] = [];
  readonly inserted: unknown[] = [];

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    const statement = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(statement)) return [];
    if (sql.includes("set_config")) return [];

    if (sql.includes("app.company_settings")) return [{ currency: "USD" }];

    if (sql.includes("FROM sales.reports")) {
      const orgId = String(params[0] ?? "");
      const reportId = String(params[1] ?? "");

      if (sql.includes("SELECT user_id, status")) {
        return this.storedReports
          .filter((row) => row.org_id === orgId && row.report_id === reportId)
          .map((row) => ({ user_id: row.user_id, status: row.status }));
      }

      if (sql.includes("SELECT org_id, report_id")) {
        return this.storedReports
          .filter((row) => row.org_id === orgId && row.report_id === reportId)
          .map((row) => fullStatusRow(row));
      }
    }

    return [];
  }

  async close(): Promise<void> {}
}

function fullStatusRow(row: StoredReport): Record<string, unknown> {
  return {
    org_id: row.org_id,
    report_id: row.report_id,
    user_id: row.user_id,
    year: 2025,
    period_start: "2025-01-01",
    period_end: "2025-12-31",
    title: "2025 Sales Report",
    status: row.status,
    current_step: row.status === "published" ? "publish-report" : "wait-for-manager-approval",
    summary: row.status === "published" ? "Short summary" : null,
    report: row.status === "published" ? salesReport(row.report_id) : null,
    grand_total: row.status === "published" ? 125.5 : 0,
    currency: "USD",
    error: null,
    refusal_reason: null,
    approved_by_user_id: row.status === "published" ? "user-approver" : null,
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
    published_at: row.status === "published" ? "2026-12-10T00:00:00.000Z" : null,
  };
}

function salesReport(reportId: string): Record<string, unknown> {
  return {
    reportId,
    title: "2025 Sales Report",
    year: 2025,
    periodStart: "2025-01-01",
    periodEnd: "2025-12-31",
    currency: "USD",
    orderLineCount: 1,
    orderCount: 1,
    grandTotal: 125.5,
    monthlyTotals: [{ month: "2025-01", total: 125.5 }],
    productTotals: [
      { productId: "P-1", productName: "Product", quantity: 1, total: 125.5 },
    ],
    customerTotals: [
      { customerId: "C-1", customerName: "Customer", total: 125.5 },
    ],
  };
}

class FakeWorkflow {
  readonly created: Array<{ id?: string; params?: unknown }> = [];
  readonly sentEvents: Array<{ instanceId: string; type: string; payload: unknown }> = [];
  readonly got: string[] = [];

  async create(options: { id?: string; params?: unknown } = {}) {
    this.created.push(options);
    return { id: options.id ?? "" };
  }

  async get(instanceId: string) {
    this.got.push(instanceId);
    return {
      sendEvent: async (event: { type: string; payload: unknown }) => {
        this.sentEvents.push({ instanceId, ...event });
      },
    };
  }
}

function tenant(overrides: Partial<ResolvedTenant> = {}): ResolvedTenant {
  return {
    orgId: "org-a",
    userId: "user-approver",
    role: "admin",
    tier: "shared",
    organizationName: "Org A",
    ...overrides,
  };
}

function env(db: FakeD1, reportDb: FakeReportDb, workflow: FakeWorkflow): ReportToolsEnv {
  return {
    DB: db as unknown as D1Database,
    database: reportDb,
    GENERATE_SALES_REPORT: workflow as unknown as Workflow,
    USER_STATE: { idFromName: (n) => ({ toString: () => n }), get: () => ({ consumeReportRun: async (limit = 20) => ({ allowed: true, planId: "pro", status: "active", used: 1, limit, remaining: Math.max(0, limit - 1) }), fetch: async () => new Response(JSON.stringify({ allowed: true, planId: "pro", status: "active", used: 0, limit: 500, remaining: 500 }), { status: 200, headers: { "content-type": "application/json" } }) }) },
  };
}

async function withClient<T>(
  toolsEnv: ReportToolsEnv,
  requestTenant: ResolvedTenant,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const server = new McpServer({ name: "report-tools-test", version: "1.0.0" });
  registerReportTools(server, toolsEnv, requestTenant);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "report-tools-test", version: "1.0.0" });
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

function payloadOf(result: { structuredContent?: unknown }): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

function textOf(result: { content?: unknown }): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return content?.[0]?.text ?? "";
}

function seeded() {
  const db = new FakeD1();
  const reportDb = new FakeReportDb();
  const workflow = new FakeWorkflow();
  db.members.set("org-a:user-starter", "member");
  db.members.set("org-a:user-approver", "admin");
  db.routing.add("org-a");
  return { db, reportDb, workflow, toolsEnv: env(db, reportDb, workflow) };
}

describe("step-13 report tools", () => {
  it("registers start, status and approval tools with tight schemas and annotations", async () => {
    const { toolsEnv } = seeded();
    await withClient(toolsEnv, tenant(), async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      expect(byName.get("start_sales_report")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(byName.get("get_report_status")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(byName.get("approve_report")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });

      for (const name of ["start_sales_report", "get_report_status", "approve_report"]) {
        const schema = byName.get(name)?.inputSchema as { properties?: Record<string, unknown> };
        const properties = Object.keys(schema.properties ?? {});
        expect(properties).not.toContain("orgId");
        expect(properties).not.toContain("userId");
        expect(properties).not.toContain("companyId");
      }
    });
  });

  it("starts a scoped Workflow instance with tenant envelope, report id, period and returns a run ID", async () => {
    const { toolsEnv, workflow } = seeded();
    await withClient(toolsEnv, tenant({ userId: "user-starter", role: "member" }), async (client) => {
      const result = await client.callTool({
        name: "start_sales_report",
        arguments: { year: 2025 },
      });
      expect(result.isError).not.toBe(true);
      const payload = payloadOf(result);
      expect(payload.reportId).toEqual(expect.stringMatching(/^report-/));
      expect(payload.runId).toBe(payload.reportId);
      expect(payload.status).toBe("running");

      expect(workflow.created).toHaveLength(1);
      const created = workflow.created[0] as {
        id?: string;
        params?: {
          envelope: { orgId: string; userId: string; requestId: string };
          reportId: string;
          year: number;
          periodStart: string;
          periodEnd: string;
          periodEndExclusive: string;
          currency: string;
        };
      };
      expect(created.id).toBe(payload.reportId);
      expect(created.params?.reportId).toBe(payload.reportId);
      expect(created.params?.envelope.orgId).toBe("org-a");
      expect(created.params?.envelope.userId).toBe("user-starter");
      expect(created.params?.envelope.requestId).toEqual(expect.any(String));
      expect(created.params?.periodStart).toBe("2025-01-01");
      expect(created.params?.periodEndExclusive).toBe("2026-01-01");
      expect(created.params?.currency).toBe("USD");
    });
  });

  it("rejects invalid years and extra company/user inputs", async () => {
    const { toolsEnv } = seeded();
    await withClient(toolsEnv, tenant(), async (client) => {
      const badYear = await client.callTool({
        name: "start_sales_report",
        arguments: { year: 2025.5 },
      });
      expect(badYear.isError).toBe(true);

      const extra = await client.callTool({
        name: "start_sales_report",
        arguments: { year: 2025, orgId: "org-b" },
      });
      expect(extra.isError).toBe(true);
    });
  });

  it("returns current step, error, summary and full report only in the caller's company", async () => {
    const { toolsEnv, reportDb } = seeded();
    reportDb.storedReports.push(
      { org_id: "org-a", report_id: "report-a", user_id: "user-starter", status: "published" },
      { org_id: "org-b", report_id: "report-b", user_id: "user-b", status: "published" },
    );

    await withClient(toolsEnv, tenant(), async (client) => {
      const own = await client.callTool({
        name: "get_report_status",
        arguments: { reportId: "report-a" },
      });
      expect(own.isError).not.toBe(true);
      expect(payloadOf(own)).toMatchObject({
        reportId: "report-a",
        status: "published",
        currentStep: "publish-report",
        isFinished: true,
        summary: "Short summary",
        error: null,
      });
      expect(payloadOf(own).report).toMatchObject({ reportId: "report-a", grandTotal: 125.5 });

      const other = await client.callTool({
        name: "get_report_status",
        arguments: { reportId: "report-b" },
      });
      expect(other.isError).toBe(true);
      expect(textOf(other)).toMatch(/found.*company/i);

      const queryParams = reportDb.calls
        .filter((call) => call.sql.includes("FROM sales.reports"))
        .map((call) => call.params);
      expect(queryParams.every((call) => call[0] === "org-a")).toBe(true);
    });
  });

  it("lets only a current admin send approval after checking the report starter remains a member", async () => {
    const { toolsEnv, reportDb, workflow } = seeded();
    reportDb.storedReports.push({
      org_id: "org-a",
      report_id: "report-1",
      user_id: "user-starter",
      status: "waiting_for_approval",
    });

    await withClient(toolsEnv, tenant(), async (client) => {
      const result = await client.callTool({
        name: "approve_report",
        arguments: { reportId: "report-1" },
      });
      expect(result.isError).not.toBe(true);
      expect(payloadOf(result)).toMatchObject({
        reportId: "report-1",
        accepted: true,
        status: "approval_sent",
        eventType: "approval",
      });
    });

    expect(workflow.got).toEqual(["report-1"]);
    expect(workflow.sentEvents).toHaveLength(1);
    expect(workflow.sentEvents[0]).toMatchObject({
      instanceId: "report-1",
      type: "approval",
      payload: { approverUserId: "user-approver" },
    });
    expect(workflow.sentEvents[0]?.payload).not.toHaveProperty("orgId");
    expect(workflow.sentEvents[0]?.payload).not.toHaveProperty("userId");
  });

  it("refuses approval for a member, a demoted admin, a removed approver, or a removed run starter", async () => {
    async function attempt(mutate: (db: FakeD1) => void, requestTenant = tenant()) {
      const { toolsEnv, reportDb, workflow, db } = seeded();
      reportDb.storedReports.push({
        org_id: "org-a",
        report_id: "report-1",
        user_id: "user-starter",
        status: "waiting_for_approval",
      });
      mutate(db);
      let result: { isError?: boolean } | undefined;
      await withClient(toolsEnv, requestTenant, async (client) => {
        result = await client.callTool({ name: "approve_report", arguments: { reportId: "report-1" } });
      });
      expect(result?.isError).toBe(true);
      expect(workflow.sentEvents).toHaveLength(0);
    }

    await attempt(() => undefined, tenant({ role: "member" }));
    await attempt((db) => db.members.set("org-a:user-approver", "member"));
    await attempt((db) => db.members.delete("org-a:user-approver"));
    await attempt((db) => db.members.delete("org-a:user-starter"));
  });

  it("does not reveal or approve another company's run", async () => {
    const { toolsEnv, reportDb, workflow } = seeded();
    reportDb.storedReports.push({
      org_id: "org-b",
      report_id: "report-b",
      user_id: "user-b",
      status: "waiting_for_approval",
    });

    await withClient(toolsEnv, tenant(), async (client) => {
      const result = await client.callTool({
        name: "approve_report",
        arguments: { reportId: "report-b" },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/found.*company/i);
    });
    expect(workflow.sentEvents).toHaveLength(0);
  });
});
