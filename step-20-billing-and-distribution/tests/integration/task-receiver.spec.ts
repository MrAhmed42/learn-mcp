import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import {
  McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { Queryable } from "../../src/db";
import {
  startSalesReportTask,
  type ReportToolsEnv,
} from "../../src/report-tools";
import {
  buildTaskDetail,
  createTaskResult,
  monthsInPeriod,
  registerTaskHandlers,
  supportsTasks,
  TASKS_EXTENSION_ID,
  type TaskReportRow,
} from "../../src/tasks";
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

interface StoredReport extends Record<string, unknown> {
  org_id: string;
  report_id: string;
  user_id: string;
  status: string;
  current_step: string;
}

class FakeReportDb implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  readonly reports: StoredReport[] = [];

  seed(row: Partial<StoredReport> & Pick<StoredReport, "org_id" | "report_id">) {
    this.reports.push({
      user_id: "user-starter",
      status: "running",
      current_step: "record-start",
      year: 2025,
      period_start: "2025-01-01",
      period_end: "2025-12-31",
      title: "Sales report",
      summary: null,
      report: null,
      grand_total: 0,
      currency: "USD",
      error: null,
      refusal_reason: null,
      created_at: "2026-12-10T00:00:00.000Z",
      updated_at: "2026-12-10T00:00:00.000Z",
      ...row,
    });
  }

  find(orgId: string, reportId: string): StoredReport | undefined {
    return this.reports.find(
      (row) => row.org_id === orgId && row.report_id === reportId,
    );
  }

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    const statement = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(statement)) return [];
    if (sql.includes("set_config")) return [];
    if (sql.includes("app.company_settings")) return [{ currency: "USD" }];

    if (sql.includes("INSERT INTO sales.reports")) {
      const [orgId, reportId, userId, year, periodStart, periodEnd, title, currency] =
        params;
      if (!this.find(String(orgId), String(reportId))) {
        this.seed({
          org_id: String(orgId),
          report_id: String(reportId),
          user_id: String(userId),
          year: Number(year),
          period_start: String(periodStart),
          period_end: String(periodEnd),
          title: String(title),
          currency: String(currency),
        });
      }
      return [];
    }

    if (sql.includes("UPDATE sales.reports")) {
      const orgId = String(params[0] ?? "");
      const reportId = String(params[1] ?? "");
      const row = this.find(orgId, reportId);
      if (row) {
        if (sql.includes("current_step = 'cancelled'")) {
          row.status = "refused";
          row.current_step = "cancelled";
          row.refusal_reason = String(params[2] ?? "");
        } else if (sql.includes("current_step = $3")) {
          row.current_step = String(params[2] ?? row.current_step);
        }
      }
      return [];
    }

    if (sql.includes("FROM sales.reports")) {
      const orgId = String(params[0] ?? "");
      const reportId = String(params[1] ?? "");
      const row = this.find(orgId, reportId);
      return row ? [{ ...row }] : [];
    }

    return [];
  }

  async close(): Promise<void> {}
}

class FakeWorkflow {
  readonly created: Array<{ id?: string; params?: unknown }> = [];
  readonly sentEvents: Array<{ instanceId: string; type: string; payload: unknown }> = [];
  readonly terminated: string[] = [];
  private readonly statuses = new Map<string, string>();

  setStatus(instanceId: string, status: string) {
    this.statuses.set(instanceId, status);
  }

  async create(options: { id?: string; params?: unknown } = {}) {
    this.created.push(options);
    if (options.id) this.statuses.set(options.id, "running");
    return { id: options.id ?? "" };
  }

  async get(instanceId: string) {
    return {
      status: async () => ({
        status: this.statuses.get(instanceId) ?? "running",
      }),
      terminate: async () => {
        this.terminated.push(instanceId);
        this.statuses.set(instanceId, "terminated");
      },
      sendEvent: async (event: { type: string; payload: unknown }) => {
        this.sentEvents.push({ instanceId, ...event });
      },
    };
  }
}

function tenant(overrides: Partial<ResolvedTenant> = {}): ResolvedTenant {
  return {
    orgId: "org-a",
    userId: "user-starter",
    role: "member",
    tier: "shared",
    organizationName: "Org A",
    ...overrides,
  };
}

function seeded() {
  const db = new FakeD1();
  const reportDb = new FakeReportDb();
  const workflow = new FakeWorkflow();
  db.members.set("org-a:user-starter", "member");
  db.members.set("org-a:user-approver", "admin");
  db.routing.add("org-a");
  const toolsEnv: ReportToolsEnv = {
    DB: db as unknown as D1Database,
    database: reportDb,
    GENERATE_SALES_REPORT: workflow as unknown as Workflow,
    USER_STATE: { idFromName: (n) => ({ toString: () => n }), get: () => ({ consumeReportRun: async (limit = 20) => ({ allowed: true, planId: "pro", status: "active", used: 1, limit, remaining: Math.max(0, limit - 1) }), fetch: async () => new Response(JSON.stringify({ allowed: true, planId: "pro", status: "active", used: 0, limit: 500, remaining: 500 }), { status: 200, headers: { "content-type": "application/json" } }) }) },
  };
  return { db, reportDb, workflow, toolsEnv };
}

async function withTaskServer<T>(
  toolsEnv: ReportToolsEnv,
  requestTenant: ResolvedTenant,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const server = new McpServer({ name: "tasks-test", version: "1.0.0" });
  registerTaskHandlers(server, toolsEnv, requestTenant);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "tasks-test", version: "1.0.0" });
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

const taskDetailSchema = z.object({
  taskId: z.string(),
  status: z.enum([
    "working",
    "input_required",
    "completed",
    "failed",
    "cancelled",
  ]),
  statusMessage: z.string().optional(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.number().nullable(),
  pollIntervalMs: z.number().optional(),
  inputRequests: z.record(z.string(), z.unknown()).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

const emptySchema = z.object({});

function fakeContext(extensions: Record<string, unknown> | null): ServerContext {
  return {
    mcpReq: {
      envelope:
        extensions === null
          ? undefined
          : {
              "io.modelcontextprotocol/clientCapabilities": { extensions },
            },
    },
  } as unknown as ServerContext;
}

function row(overrides: Partial<TaskReportRow> = {}): TaskReportRow {
  return {
    org_id: "org-a",
    report_id: "report-1",
    user_id: "user-starter",
    year: 2025,
    period_start: "2025-01-01",
    period_end: "2025-12-31",
    title: "Sales report",
    status: "running",
    current_step: "count-order-lines",
    summary: null,
    report: null,
    grand_total: 0,
    currency: "USD",
    error: null,
    refusal_reason: null,
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

describe("step-14 Tasks tool creation", () => {
  it("returns a task result for a client that supports Tasks and pre-records the row", async () => {
    const { toolsEnv, workflow, reportDb } = seeded();
    const result = await startSalesReportTask(
      toolsEnv,
      tenant(),
      { startDate: "2025-01-01", endDate: "2025-12-31" },
      true,
    );

    const task = result as unknown as {
      resultType: string;
      taskId: string;
      status: string;
    };
    expect(task.resultType).toBe("task");
    expect(task.taskId).toEqual(expect.stringMatching(/^report-/));
    expect(task.status).toBe("working");

    // The row exists before the workflow starts, so tasks/get resolves.
    expect(reportDb.find("org-a", task.taskId)).toMatchObject({
      org_id: "org-a",
      report_id: task.taskId,
      user_id: "user-starter",
      status: "running",
    });

    expect(workflow.created).toHaveLength(1);
    const params = workflow.created[0].params as {
      requiresConfirmation?: boolean;
      periodStart: string;
      periodEnd: string;
      periodEndExclusive: string;
    };
    expect(workflow.created[0].id).toBe(task.taskId);
    expect(params.requiresConfirmation).toBe(false);
    expect(params.periodStart).toBe("2025-01-01");
    expect(params.periodEnd).toBe("2025-12-31");
    expect(params.periodEndExclusive).toBe("2026-01-01");
  });

  it("asks for confirmation when the range is longer than 12 months", async () => {
    const { toolsEnv } = seeded();
    const result = await startSalesReportTask(
      toolsEnv,
      tenant(),
      { startDate: "2025-01-01", endDate: "2026-06-30" },
      true,
    );
    const task = result as unknown as { resultType: string; statusMessage?: string };
    expect(task.resultType).toBe("task");
    expect(task.statusMessage).toMatch(/confirm/i);
  });

  it("returns the synchronous fallback for clients without the Tasks extension", async () => {
    const { toolsEnv, workflow } = seeded();
    const result = await startSalesReportTask(
      toolsEnv,
      tenant(),
      { startDate: "2025-01-01", endDate: "2025-03-31" },
      false,
    );

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "running",
      startDate: "2025-01-01",
      endDate: "2025-03-31",
      requiresConfirmation: false,
    });
    expect(result.structuredContent?.reportId).toEqual(
      expect.stringMatching(/^report-/),
    );
    expect(workflow.created).toHaveLength(1);
  });

  it("refuses an over-12-month range when the client cannot receive a confirmation", async () => {
    const { toolsEnv, workflow } = seeded();
    const result = await startSalesReportTask(
      toolsEnv,
      tenant(),
      { startDate: "2025-01-01", endDate: "2026-06-30" },
      false,
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: expect.stringMatching(/more than 12 months/i),
    });
    expect(workflow.created).toHaveLength(0);
  });

  it("rejects impossible dates, reversed ranges and ranges over 60 months", async () => {
    const { toolsEnv, workflow } = seeded();
    const cases = [
      { startDate: "2026-02-30", endDate: "2026-03-01" },
      { startDate: "2025-06-01", endDate: "2025-01-01" },
      { startDate: "2020-01-01", endDate: "2026-01-01" },
    ];
    for (const input of cases) {
      const result = await startSalesReportTask(toolsEnv, tenant(), input, true);
      expect(result.isError).toBe(true);
    }
    expect(workflow.created).toHaveLength(0);
  });

  it("refuses to start when the starter is no longer a member", async () => {
    const { toolsEnv, db, workflow } = seeded();
    db.members.delete("org-a:user-starter");
    const result = await startSalesReportTask(
      toolsEnv,
      tenant(),
      { startDate: "2025-01-01", endDate: "2025-03-31" },
      true,
    );
    expect(result.isError).toBe(true);
    expect(workflow.created).toHaveLength(0);
  });
});

describe("step-14 Tasks receiver", () => {
  it("advertises the Tasks extension only when the request declares it", () => {
    expect(
      supportsTasks(fakeContext({ [TASKS_EXTENSION_ID]: {} })),
    ).toBe(true);
    expect(supportsTasks(fakeContext({}))).toBe(false);
    expect(supportsTasks(fakeContext(null))).toBe(false);
  });

  it("calculates inclusive months", () => {
    expect(monthsInPeriod("2025-01-01", "2025-12-31")).toBe(12);
    expect(monthsInPeriod("2025-01-01", "2026-01-31")).toBe(13);
    expect(monthsInPeriod("2025-03-01", "2025-02-01")).toBeNull();
  });

  it("returns input_required while the Workflow waits for size confirmation", async () => {
    const { toolsEnv, reportDb, workflow } = seeded();
    reportDb.seed({
      org_id: "org-a",
      report_id: "report-1",
      current_step: "wait-for-size-confirmation",
    });
    workflow.setStatus("report-1", "waiting");

    await withTaskServer(toolsEnv, tenant(), async (client) => {
      const result = await client.request(
        { method: "tasks/get", params: { taskId: "report-1" } },
        taskDetailSchema,
      );
      expect(result.status).toBe("input_required");
      const request = result.inputRequests?.["confirm-report-size"] as {
        method?: string;
        params?: { message?: string };
      };
      expect(request.method).toBe("elicitation/create");
      expect(request.params?.message).toMatch(/confirm/i);
    });
  });

  it("completes a task with the published report", async () => {
    const { toolsEnv, reportDb } = seeded();
    reportDb.seed({
      org_id: "org-a",
      report_id: "report-1",
      status: "published",
      current_step: "publish-report",
      summary: "Short summary",
      report: { reportId: "report-1", grandTotal: 125.5 },
      grand_total: 125.5,
    });

    await withTaskServer(toolsEnv, tenant(), async (client) => {
      const result = await client.request(
        { method: "tasks/get", params: { taskId: "report-1" } },
        taskDetailSchema,
      );
      expect(result.status).toBe("completed");
      expect(result.result).toMatchObject({
        structuredContent: { reportId: "report-1" },
      });
    });
  });

  it("refuses a task ID from another company", async () => {
    const { toolsEnv, reportDb } = seeded();
    reportDb.seed({
      org_id: "org-b",
      report_id: "report-b",
      user_id: "user-b",
      current_step: "wait-for-size-confirmation",
    });

    await withTaskServer(toolsEnv, tenant(), async (client) => {
      await expect(
        client.request(
          { method: "tasks/get", params: { taskId: "report-b" } },
          taskDetailSchema,
        ),
      ).rejects.toThrow(/not found/i);

      await expect(
        client.request(
          { method: "tasks/cancel", params: { taskId: "report-b" } },
          emptySchema,
        ),
      ).rejects.toThrow(/not found/i);
    });
  });

  it("sends an approved confirmation event to the Workflow", async () => {
    const { toolsEnv, reportDb, workflow } = seeded();
    reportDb.seed({
      org_id: "org-a",
      report_id: "report-1",
      current_step: "wait-for-size-confirmation",
    });
    workflow.setStatus("report-1", "waiting");

    await withTaskServer(toolsEnv, tenant(), async (client) => {
      await client.request(
        {
          method: "tasks/update",
          params: {
            taskId: "report-1",
            inputResponses: {
              "confirm-report-size": { action: "accept", content: { confirm: true } },
            },
          },
        },
        emptySchema,
      );
    });

    expect(workflow.sentEvents).toHaveLength(1);
    expect(workflow.sentEvents[0]).toMatchObject({
      instanceId: "report-1",
      type: "size-confirmation",
      payload: { approved: true, confirmedByUserId: "user-starter" },
    });
    expect(reportDb.find("org-a", "report-1")?.status).toBe("running");
  });

  it("cancels the task when the starter was removed while it waited", async () => {
    const { toolsEnv, reportDb, workflow, db } = seeded();
    reportDb.seed({
      org_id: "org-a",
      report_id: "report-1",
      current_step: "wait-for-size-confirmation",
    });
    workflow.setStatus("report-1", "waiting");
    db.members.delete("org-a:user-starter");

    await withTaskServer(toolsEnv, tenant(), async (client) => {
      await client.request(
        {
          method: "tasks/update",
          params: {
            taskId: "report-1",
            inputResponses: {
              "confirm-report-size": { action: "accept", content: { confirm: true } },
            },
          },
        },
        emptySchema,
      );

      const result = await client.request(
        { method: "tasks/get", params: { taskId: "report-1" } },
        taskDetailSchema,
      );
      expect(result.status).toBe("cancelled");
      expect(result.statusMessage).toMatch(/no longer a member/i);
    });

    expect(workflow.sentEvents).toHaveLength(0);
    expect(workflow.terminated).toEqual(["report-1"]);
    expect(reportDb.find("org-a", "report-1")).toMatchObject({
      status: "refused",
      current_step: "cancelled",
    });
  });

  it("lets the starter cancel a task and terminates the Workflow", async () => {
    const { toolsEnv, reportDb, workflow } = seeded();
    reportDb.seed({ org_id: "org-a", report_id: "report-1" });

    await withTaskServer(toolsEnv, tenant(), async (client) => {
      await client.request(
        { method: "tasks/cancel", params: { taskId: "report-1" } },
        emptySchema,
      );
      const result = await client.request(
        { method: "tasks/get", params: { taskId: "report-1" } },
        taskDetailSchema,
      );
      expect(result.status).toBe("cancelled");
      expect(result.statusMessage).toMatch(/cancelled by the user/i);
    });

    expect(workflow.terminated).toEqual(["report-1"]);
    expect(reportDb.find("org-a", "report-1")).toMatchObject({
      status: "refused",
      current_step: "cancelled",
    });
  });

  it("refuses cancellation from someone other than the starter or an admin", async () => {
    const { toolsEnv, reportDb, workflow } = seeded();
    reportDb.seed({ org_id: "org-a", report_id: "report-1" });

    await withTaskServer(
      toolsEnv,
      tenant({ userId: "user-approver", role: "member" }),
      async (client) => {
        await expect(
          client.request(
            { method: "tasks/cancel", params: { taskId: "report-1" } },
            emptySchema,
          ),
        ).rejects.toThrow(/only the user/i);
      },
    );
    expect(workflow.terminated).toHaveLength(0);
  });
});

describe("step-14 Task status mapping", () => {
  it("maps waiting-for-manager to working and a refused row to cancelled", () => {
    expect(
      buildTaskDetail(
        row({ status: "waiting_for_approval", current_step: "wait-for-manager-approval" }),
        { status: "waiting" },
      ),
    ).toMatchObject({ status: "working" });

    expect(
      buildTaskDetail(
        row({
          status: "refused",
          current_step: "cancelled",
          refusal_reason: "The user declined.",
        }),
        { status: "terminated" },
      ),
    ).toMatchObject({ status: "cancelled", statusMessage: "The user declined." });
  });

  it("maps an errored row and Workflow to failed", () => {
    expect(
      buildTaskDetail(
        row({ status: "errored", error: "Boom" }),
        { status: "errored" },
      ),
    ).toMatchObject({
      status: "failed",
      error: { code: -32603, message: "Boom" },
    });
  });

  it("reports page progress in the status message", () => {
    expect(
      buildTaskDetail(row({ current_step: "read-orders-page-2" }), {
        status: "running",
      }),
    ).toMatchObject({ status: "working", statusMessage: "Reading orders (page 3)." });
  });

  it("builds a flat CreateTaskResult", () => {
    expect(createTaskResult("report-1", false)).toMatchObject({
      resultType: "task",
      taskId: "report-1",
      status: "working",
      ttlMs: null,
      pollIntervalMs: 1500,
    });
  });
});
