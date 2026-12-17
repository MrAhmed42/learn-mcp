import type {
  CallToolResult,
  InputRequiredResult,
  RequestStateCodec,
  ServerContext,
} from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withTenant, type DatabaseEnv } from "./db";
import {
  ensureCompanyBilling,
  getPlan,
  upgradeUrl,
  type PlanId,
} from "./billing";
import { getCompanyState, type UserStateEnv } from "./durable-objects/user-state";
import {
  APPROVAL_EVENT_TYPE,
  type GenerateSalesReportParams,
} from "./generate-sales-report-workflow";
import { getMemberRole } from "./generate-sales-report-workflow";
import {
  createTaskResult,
  supportsTasks,
  TASK_STATUS_URI,
} from "./tasks";
import {
  confirmationTokenSchema,
  confirmCostlyAction,
  createConfirmationCodec,
  type ConfirmationPayload,
  type ToolPrincipal,
} from "./security";
import type { ResolvedTenant } from "./tenant";
import { createTenantEnvelope } from "./tenant";

export const startSalesReportInputSchema = z.strictObject({
  year: z.number().int().min(1900).max(2100),
  confirmationToken: confirmationTokenSchema,
});

export const generateSalesReportInputSchema = z.strictObject({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  confirmationToken: confirmationTokenSchema,
});

export const getReportStatusInputSchema = z.strictObject({
  reportId: z.string().min(1).max(128),
});

export const approveReportInputSchema = z.strictObject({
  reportId: z.string().min(1).max(128),
  confirmationToken: z.string().min(1).max(4096).optional(),
});

const startSalesReportOutputSchema = z.object({
  reportId: z.string(),
  runId: z.string(),
  status: z.literal("running"),
  year: z.number().int(),
  periodStart: z.string(),
  periodEnd: z.string(),
});

const computedTotalsSchema = z.object({
  orderLineCount: z.number().int(),
  orderCount: z.number().int(),
  grandTotal: z.number(),
  monthlyTotals: z.array(z.object({ month: z.string(), total: z.number() })),
  productTotals: z.array(
    z.object({
      productId: z.string(),
      productName: z.string(),
      quantity: z.number().int(),
      total: z.number(),
    }),
  ),
  customerTotals: z.array(
    z.object({
      customerId: z.string(),
      customerName: z.string(),
      total: z.number(),
    }),
  ),
});

const salesReportDocumentSchema = z.object({
  reportId: z.string(),
  title: z.string(),
  year: z.number().int(),
  periodStart: z.string(),
  periodEnd: z.string(),
  currency: z.string(),
}).extend(computedTotalsSchema.shape);

const getReportStatusOutputSchema = z.object({
  reportId: z.string(),
  status: z.enum(["running", "waiting_for_approval", "published", "refused", "errored"]),
  currentStep: z.string(),
  isFinished: z.boolean(),
  year: z.number().int(),
  periodStart: z.string(),
  periodEnd: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
  report: salesReportDocumentSchema.nullable(),
  grandTotal: z.number(),
  currency: z.string(),
  error: z.string().nullable(),
  refusalReason: z.string().nullable(),
  approvedByUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable(),
});

const approveReportOutputSchema = z.object({
  reportId: z.string(),
  accepted: z.boolean(),
  status: z.literal("approval_sent"),
  eventType: z.literal(APPROVAL_EVENT_TYPE),
});

export interface ReportToolsEnv extends DatabaseEnv {
  DB: D1Database;
  GENERATE_SALES_REPORT?: Workflow;
  USER_STATE?: DurableObjectNamespace<any>;
  BILLING_PUBLIC_BASE_URL?: string;
  BETTER_AUTH_URL?: string;
  BETTER_AUTH_SECRET?: string;
  CONFIRMATION_SECRET?: string;
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function enforceReportQuota(env: ReportToolsEnv, tenant: ResolvedTenant): Promise<CallToolResult | null> {
  try {
    const billing = await withTenant(tenant as any, env, (db) => ensureCompanyBilling(db, tenant.orgId));
    const plan = await withTenant(tenant as any, env, (db) => getPlan(db, billing.planId));
    if (billing.status === "canceled" || billing.status === "unpaid" || billing.status === "incomplete_expired") {
      return toolError(`This company's subscription is ${billing.status}. Upgrade to continue: ${upgradeUrl(env as any, tenant.orgId)}`);
    }
    const ns = (env as any).USER_STATE as DurableObjectNamespace<any> | undefined;
    if (!ns) return toolError("Per-company usage state is not configured (USER_STATE binding missing).");
    const decision = await getCompanyState({ USER_STATE: ns } as any, tenant as any).consumeReportRun(plan.monthlyReportRuns);
    if (!decision.allowed) {
      return toolError(`Plan limit reached for ${plan.name}: ${decision.used}/${decision.limit} report runs used this month. Upgrade to continue: ${upgradeUrl(env as any, tenant.orgId)}`);
    }
    return null;
  } catch (error) {
    return databaseError(error);
  }
}

async function currentPlanId(
  env: ReportToolsEnv,
  tenant: ResolvedTenant,
): Promise<PlanId> {
  const billing = await withTenant(tenant, env, (db) =>
    ensureCompanyBilling(db, tenant.orgId),
  );
  return billing.planId;
}

async function confirmReportCost(
  env: ReportToolsEnv,
  tenant: ResolvedTenant,
  ctx: ServerContext | undefined,
  codec: RequestStateCodec<ConfirmationPayload> | undefined,
  tool: string,
  args: Record<string, unknown>,
  description: string,
): Promise<CallToolResult | InputRequiredResult | null> {
  if (!ctx || !codec) return null;
  let message: string;
  try {
    const billing = await withTenant(tenant, env, (db) =>
      ensureCompanyBilling(db, tenant.orgId),
    );
    const plan = await withTenant(tenant, env, (db) =>
      getPlan(db, billing.planId),
    );
    const share =
      plan.monthlyReportRuns > 0
        ? ` (${Math.round((1 / plan.monthlyReportRuns) * 100)}% of the monthly allowance)`
        : "";
    message = `${description} This consumes 1 of ${plan.monthlyReportRuns} ${plan.name} plan report runs this month${share}.`;
  } catch (error) {
    return databaseError(error);
  }

  const confirmation = await confirmCostlyAction({
    codec,
    ctx,
    principal: tenant as ToolPrincipal,
    tool,
    args,
    word: "RUN",
    message,
  });
  return confirmation.ok ? null : confirmation.result;
}

function ok(payload: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function databaseError(error: unknown): CallToolResult {
  console.error(
    "Sales report error",
    error instanceof Error ? error.name : "UnknownError",
  );
  return toolError(
    "The sales report operation failed. Try again; if it keeps failing, check the Neon migration and Cloudflare Workflows binding.",
  );
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableString(value: unknown): string | null {
  const text = asString(value);
  return text === "" ? null : text;
}

function asNumber(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function timestamp(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value !== "") return value;
  return null;
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return asString(value).slice(0, 10);
}

function noReport(reportId: string): CallToolResult {
  return toolError(
    `No report with ID "${reportId}" was found for this company. Check the reportId returned by start_sales_report.`,
  );
}

async function memberRole(
  env: ReportToolsEnv,
  orgId: string,
  userId: string,
): Promise<string | null> {
  return getMemberRole(env, orgId, userId);
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parseDateOnly(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

function monthsInclusive(start: Date, end: Date): number {
  return (
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - start.getUTCMonth()) +
    1
  );
}

/**
 * Starts the date-range report as a durable task. The report row is written
 * before the Workflow is created, so `tasks/get` for the returned task ID
 * always resolves, as the Tasks spec requires. Clients without the Tasks
 * extension get the older synchronous "running" result and poll it with
 * `get_report_status`.
 */
export async function startSalesReportTask(
  env: ReportToolsEnv,
  tenant: ResolvedTenant,
  input: { startDate: string; endDate: string; confirmationToken?: string },
  tasksSupported: boolean,
  ctx?: ServerContext,
  codec?: RequestStateCodec<ConfirmationPayload>,
  tool = "generate_sales_report",
): Promise<CallToolResult | InputRequiredResult> {
  const workflow = env.GENERATE_SALES_REPORT;
  if (!workflow) {
    return toolError(
      "The GENERATE_SALES_REPORT Workflow binding is not configured. Add it in wrangler.jsonc and try again.",
    );
  }

  const start = parseDateOnly(input.startDate);
  const end = parseDateOnly(input.endDate);
  if (!start || !end) {
    return toolError(
      "Use real calendar dates in YYYY-MM-DD format, for example 2025-01-01.",
    );
  }
  if (end.getTime() < start.getTime()) {
    return toolError("The end date must be on or after the start date.");
  }
  const months = monthsInclusive(start, end);
  if (months > 60) {
    return toolError(
      "A report can cover at most 60 months. Choose a shorter period and try again.",
    );
  }
  const requiresConfirmation = months > 12;
  const costly = months >= 12;

  let starterRole: string | null;
  try {
    starterRole = await memberRole(env, tenant.orgId, tenant.userId);
  } catch {
    return toolError(
      "Could not re-check your company membership. Try again; if it keeps failing, check the D1 auth tables.",
    );
  }
  if (starterRole === null) {
    return toolError(
      "403 Forbidden: your company membership is no longer active.",
    );
  }

  if (costly) {
    const costConfirmation = await confirmReportCost(
      env,
      tenant,
      ctx,
      codec,
      tool,
      input as unknown as Record<string, unknown>,
      `You are about to start a ${months}-month sales report (${input.startDate} to ${input.endDate}) for your company.`,
    );
    if (costConfirmation) return costConfirmation;
  }

  let currency = "USD";
  try {
    currency = await withTenant(tenant, env, async (db) => {
      const rows = await db.query(
        `SELECT currency FROM app.company_settings WHERE org_id = $1 LIMIT 1`,
        [tenant.orgId],
      );
      const value = asString(rows[0]?.currency).trim().toUpperCase();
      return /^[A-Z]{3}$/.test(value) ? value : "USD";
    });
  } catch (error) {
    return databaseError(error);
  }

  const reportId = `report-${crypto.randomUUID()}`;
  const periodStart = input.startDate;
  const periodEnd = input.endDate;
  const periodEndExclusive = new Date(end.getTime() + DAY_MS)
    .toISOString()
    .slice(0, 10);
  const params: GenerateSalesReportParams = {
    envelope: createTenantEnvelope(tenant, crypto.randomUUID()),
    reportId,
    year: start.getUTCFullYear(),
    periodStart,
    periodEnd,
    periodEndExclusive,
    title: `Sales report ${periodStart} to ${periodEnd}`,
    currency,
    requiresConfirmation,
    requiredPlanId: await currentPlanId(env, tenant),
  };

  const quotaErr = await enforceReportQuota(env, tenant);
  if (quotaErr) return quotaErr;

  // Write the row first: the Tasks spec forbids returning a task ID that
  // `tasks/get` cannot resolve. The Workflow's own INSERT is idempotent.
  try {
    await withTenant(tenant, env, async (db) => {
      await db.query(
        `INSERT INTO sales.reports (
           org_id, report_id, user_id, year, period_start, period_end,
           title, status, current_step, currency
         ) VALUES (
           $1, $2, $3, $4, $5::date, $6::date, $7, 'running',
           'record-start', $8
         )
         ON CONFLICT (org_id, report_id) DO NOTHING`,
        [
          tenant.orgId,
          reportId,
          tenant.userId,
          params.year,
          periodStart,
          periodEnd,
          params.title,
          currency,
        ],
      );
    });
  } catch (error) {
    return databaseError(error);
  }

  try {
    await workflow.create({ id: reportId, params });
  } catch (error) {
    console.error(
      "Could not start generate_sales_report",
      error instanceof Error ? error.name : "UnknownError",
    );
    try {
      await withTenant(tenant, env, async (db) => {
        await db.query(
          `UPDATE sales.reports
              SET status = 'errored',
                  current_step = 'start-failed',
                  error = $3,
                  updated_at = now()
            WHERE org_id = $1 AND report_id = $2`,
          [
            tenant.orgId,
            reportId,
            "The sales report Workflow could not be started.",
          ],
        );
      });
    } catch {
      // The row will be reconciled by the next run; the tool still errors.
    }
    return toolError(
      "The sales report Workflow could not be started. Check the GENERATE_SALES_REPORT binding and try again.",
    );
  }

  if (tasksSupported) {
    return createTaskResult(
      reportId,
      requiresConfirmation,
    ) as unknown as CallToolResult;
  }

  return ok({
    reportId,
    runId: reportId,
    status: "running",
    startDate: periodStart,
    endDate: periodEnd,
    requiresConfirmation,
  });
}

export function registerReportTools(
  server: McpServer,
  env: ReportToolsEnv,
  tenant: ResolvedTenant,
  codec: RequestStateCodec<ConfirmationPayload> = createConfirmationCodec(env),
): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report for a date range",
      description:
        "Starts a durable report for the signed-in company's orders between startDate and endDate (inclusive, YYYY-MM-DD). When the client supports the MCP Tasks extension this returns a task to poll with tasks/get; otherwise it returns a running reportId for get_report_status. A range of 12 months or more first asks the user to confirm the monthly report-run cost. No company or user ID can be supplied.",
      inputSchema: generateSalesReportInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
    },
    async (input, ctx: ServerContext) =>
      startSalesReportTask(
        env,
        tenant,
        input,
        supportsTasks(ctx),
        ctx,
        codec,
        "generate_sales_report",
      ),
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a durable year-end sales report",
      description:
        "Starts a durable Cloudflare Workflow that reads one year of the signed-in company's orders in pages, computes totals by month, product and customer, saves a report, then waits for an admin's approval before publishing. Returns a reportId immediately. No company or user ID can be supplied.",
      inputSchema: startSalesReportInputSchema,
      outputSchema: startSalesReportOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, confirmationToken }, ctx: ServerContext) => {
      const workflow = env.GENERATE_SALES_REPORT;
      if (!workflow) {
        return toolError(
          "The GENERATE_SALES_REPORT Workflow binding is not configured. Add it in wrangler.jsonc and try again.",
        );
      }

      let starterRole: string | null;
      try {
        starterRole = await memberRole(env, tenant.orgId, tenant.userId);
      } catch {
        return toolError(
          "Could not re-check your company membership. Try again; if it keeps failing, check the D1 auth tables.",
        );
      }
      if (starterRole === null) {
        return toolError(
          "403 Forbidden: your company membership is no longer active.",
        );
      }

      const costConfirmation = await confirmReportCost(
        env,
        tenant,
        ctx,
        codec,
        "start_sales_report",
        { year, confirmationToken },
        `You are about to start a year-long ${year} sales report for your company.`,
      );
      if (costConfirmation) return costConfirmation;

      let currency = "USD";
      try {
        currency = await withTenant(tenant, env, async (db) => {
          const rows = await db.query(
            `SELECT currency FROM app.company_settings WHERE org_id = $1 LIMIT 1`,
            [tenant.orgId],
          );
          const value = asString(rows[0]?.currency).trim().toUpperCase();
          return /^[A-Z]{3}$/.test(value) ? value : "USD";
        });
      } catch (error) {
        return databaseError(error);
      }

      const quotaErr = await enforceReportQuota(env, tenant);
      if (quotaErr) return quotaErr;
      const reportId = `report-${crypto.randomUUID()}`;
      const periodStart = `${year}-01-01`;
      const periodEnd = `${year}-12-31`;
      const periodEndExclusive = `${year + 1}-01-01`;
      const params: GenerateSalesReportParams = {
        envelope: createTenantEnvelope(tenant, crypto.randomUUID()),
        reportId,
        year,
        periodStart,
        periodEnd,
        periodEndExclusive,
        title: `${year} Sales Report`,
        currency,
        requiredPlanId: await currentPlanId(env, tenant),
      };

      try {
        await workflow.create({ id: reportId, params });
      } catch (error) {
        console.error(
          "Could not start generate_sales_report",
          error instanceof Error ? error.name : "UnknownError",
        );
        return toolError(
          "The sales report Workflow could not be started. Check the GENERATE_SALES_REPORT binding and try again.",
        );
      }

      const payload = {
        reportId,
        runId: reportId,
        status: "running" as const,
        year,
        periodStart,
        periodEnd,
      };
      return ok(payload);
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a durable sales report",
      description:
        "Returns one report run in the signed-in user's company: currentStep, status, any error or refusal, and when published a short summary and full report. Read-only. Runs belonging to another company return not found. Call with the reportId returned by start_sales_report.",
      inputSchema: getReportStatusInputSchema,
      outputSchema: getReportStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId: rawReportId }) => {
      const reportId = rawReportId.trim();
      if (reportId === "") return noReport(reportId);

      let row: Record<string, unknown> | null;
      try {
        row = await withTenant(tenant, env, async (db) => {
          const rows = await db.query(
            `SELECT org_id, report_id, user_id, year, period_start, period_end,
                    title, status, current_step, summary, report, grand_total,
                    currency, error, refusal_reason, approved_by_user_id,
                    created_at, updated_at, published_at
               FROM sales.reports
              WHERE org_id = $1 AND report_id = $2
              LIMIT 1`,
            [tenant.orgId, reportId],
          );
          return rows[0] ?? null;
        });
      } catch (error) {
        return databaseError(error);
      }

      if (!row) return noReport(reportId);

      const status = asString(row.status);
      const isFinished = status === "published" || status === "refused" || status === "errored";
      const payload = {
        reportId: asString(row.report_id) || reportId,
        status,
        currentStep: asString(row.current_step) || "unknown",
        isFinished,
        year: Math.trunc(asNumber(row.year)),
        periodStart: dateOnly(row.period_start),
        periodEnd: dateOnly(row.period_end),
        title: asString(row.title),
        summary: nullableString(row.summary),
        report: status === "published" ? (row.report ?? null) : null,
        grandTotal: asNumber(row.grand_total),
        currency: asString(row.currency) || "USD",
        error: nullableString(row.error),
        refusalReason: nullableString(row.refusal_reason),
        approvedByUserId: nullableString(row.approved_by_user_id),
        createdAt: timestamp(row.created_at) ?? "",
        updatedAt: timestamp(row.updated_at) ?? "",
        publishedAt: timestamp(row.published_at),
      };
      return ok(payload);
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Sends the approval event for one sales report in the signed-in admin's company. Only a current admin can approve. The Workflow re-checks in the database that the approver is still an admin and the report's starter is still a member right before publishing; if either has lost the right, the run ends as refused.",
      inputSchema: approveReportInputSchema,
      outputSchema: approveReportOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reportId: rawReportId }) => {
      const reportId = rawReportId.trim();
      if (reportId === "") return noReport(reportId);

      const workflow = env.GENERATE_SALES_REPORT;
      if (!workflow) {
        return toolError(
          "The GENERATE_SALES_REPORT Workflow binding is not configured. Add it in wrangler.jsonc and try again.",
        );
      }

      if (tenant.role !== "admin") {
        return toolError("403 Forbidden: Admin role required to approve reports.");
      }

      let approverRole: string | null;
      try {
        approverRole = await memberRole(env, tenant.orgId, tenant.userId);
      } catch {
        return toolError(
          "Could not re-check your admin membership. Try again; if it keeps failing, check the D1 auth tables.",
        );
      }
      if (approverRole !== "admin") {
        return toolError("403 Forbidden: Admin role required to approve reports.");
      }

      let runInfo: { userId: string; status: string } | null;
      try {
        runInfo = await withTenant(tenant, env, async (db) => {
          const rows = await db.query(
            `SELECT user_id, status
               FROM sales.reports
              WHERE org_id = $1 AND report_id = $2
              LIMIT 1`,
            [tenant.orgId, reportId],
          );
          const first = rows[0];
          if (!first) return null;
          return {
            userId: asString(first.user_id),
            status: asString(first.status),
          };
        });
      } catch (error) {
        return databaseError(error);
      }

      if (!runInfo) return noReport(reportId);
      if (runInfo.status !== "waiting_for_approval") {
        return toolError(
          runInfo.status === "published"
            ? "That report has already been published."
            : `That report is not waiting for approval (status: ${runInfo.status || "unknown"}).`,
        );
      }

      let starterRole: string | null;
      try {
        starterRole = await memberRole(env, tenant.orgId, runInfo.userId);
      } catch {
        return toolError(
          "Could not re-check the report starter's membership. Try again; if it keeps failing, check the D1 auth tables.",
        );
      }
      if (starterRole === null) {
        return toolError(
          "The user who started this report is no longer a member of the company, so it was not published.",
        );
      }

      try {
        const instance = await workflow.get(reportId);
        await instance.sendEvent({
          type: APPROVAL_EVENT_TYPE,
          payload: {
            approverUserId: tenant.userId,
            approvedAt: new Date().toISOString(),
            approvalEventId: crypto.randomUUID(),
          },
        });
      } catch (error) {
        console.error(
          "Could not send sales report approval",
          error instanceof Error ? error.name : "UnknownError",
        );
        return toolError(
          "The approval event could not be sent. Check get_report_status; if the report is still waiting, try again.",
        );
      }

      const payload = {
        reportId,
        accepted: true,
        status: "approval_sent" as const,
        eventType: APPROVAL_EVENT_TYPE,
      };
      return ok(payload);
    },
  );
}
