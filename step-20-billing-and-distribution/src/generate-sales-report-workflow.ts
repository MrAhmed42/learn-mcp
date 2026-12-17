import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { withTenant, type DatabaseEnv } from "./db";
import { withSpan } from "./observability";
import {
  BINDING_BY_TIER,
  isDatabaseBindingName,
  isTenantEnvelope,
  isTenantTier,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const REPORT_PAGE_SIZE = 500;
export const APPROVAL_EVENT_TYPE = "approval";
export const APPROVAL_WAIT_NAME = "wait-for-manager-approval";
export const PUBLISH_STEP_NAME = "publish-report";
export const SLEEP_STEP_NAME = "settle-before-reading";
export const SLEEP_DURATION = "1 second";
export const CONFIRMATION_EVENT_TYPE = "size-confirmation";
export const CONFIRMATION_WAIT_NAME = "wait-for-size-confirmation";
export const CONFIRMATION_INPUT_KEY = "confirm-report-size";
export const CONFIRMATION_TIMEOUT = "24 hours";
export const CONFIRMATION_STEP_NAME = "record-confirmation-wait";

const MAX_REASON_LENGTH = 500;
const MAX_ID_LENGTH = 128;
const WORKFLOW_ERROR_MESSAGE =
  "A workflow step failed; check Cloudflare Workflows logs for details.";

const STEP_RETRY = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

export interface ReportEnv extends DatabaseEnv {
  DB: D1Database;
}

export interface GenerateSalesReportParams {
  envelope: TenantEnvelope;
  reportId: string;
  year: number;
  periodStart: string;
  periodEnd: string;
  periodEndExclusive: string;
  title: string;
  currency: string;
  /**
   * Set by the Tasks tool when the period is larger than a year. The Workflow
   * records `input_required` and waits for a `size-confirmation` event before
   * doing any of the expensive reading work.
   */
  requiresConfirmation?: boolean;
  /** The plan at start time; a later downgrade stops the queued run. */
  requiredPlanId?: import("./billing").PlanId;
}

export interface ReportSourceLine {
  orderId: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
}

export interface MonthlyTotal {
  month: string;
  total: number;
}

export interface ProductTotal {
  productId: string;
  productName: string;
  quantity: number;
  total: number;
}

export interface CustomerTotal {
  customerId: string;
  customerName: string;
  total: number;
}

export interface ComputedReportTotals {
  orderLineCount: number;
  orderCount: number;
  grandTotal: number;
  monthlyTotals: MonthlyTotal[];
  productTotals: ProductTotal[];
  customerTotals: CustomerTotal[];
}

export interface SalesReportDocument extends ComputedReportTotals {
  reportId: string;
  title: string;
  year: number;
  periodStart: string;
  periodEnd: string;
  currency: string;
}

export type RecordStartResult =
  | { ok: true }
  | { ok: false; reason: string };

export type SaveDraftResult =
  | { ok: true }
  | { ok: false; reason: string };

export type PublishReportResult =
  | { published: true }
  | { published: false; reason: string };

export interface ApprovalPayload {
  approverUserId: string;
  approvedAt: string;
  approvalEventId: string;
}

export interface SizeConfirmationPayload {
  approved: boolean;
  confirmedByUserId: string;
  confirmedAt: string;
  confirmationEventId: string;
}

export type GenerateSalesReportOutput =
  | { reportId: string; status: "published"; summary: string | null }
  | { reportId: string; status: "refused"; reason: string }
  | { reportId: string; status: "errored"; error: string };

export class ReportRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ReportRefusedError";
  }
}

interface ReportAccumulator {
  orderLineCount: number;
  orderIds: Set<string>;
  grandTotalCents: number;
  monthlyCents: Map<string, number>;
  productTotals: Map<
    string,
    { productName: string; quantity: number; totalCents: number }
  >;
  customerTotals: Map<string, { customerName: string; totalCents: number }>;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function safeReason(reason: string): string {
  const trimmed = reason.trim() || "The report cannot be completed.";
  return truncate(trimmed, MAX_REASON_LENGTH);
}

function isNonEmptyString(value: unknown, maxLength = MAX_ID_LENGTH): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function centsToMoney(cents: number): number {
  return Math.round(cents) / 100;
}

export function toCents(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? Math.round(numeric * 100) : 0;
}

export function createReportAccumulator(): ReportAccumulator {
  return {
    orderLineCount: 0,
    orderIds: new Set<string>(),
    grandTotalCents: 0,
    monthlyCents: new Map<string, number>(),
    productTotals: new Map<
      string,
      { productName: string; quantity: number; totalCents: number }
    >(),
    customerTotals: new Map<string, { customerName: string; totalCents: number }>(),
  };
}

function integerQuantity(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? Math.max(0, Math.trunc(numeric)) : 0;
}

export function addReportLine(
  accumulator: ReportAccumulator,
  line: ReportSourceLine,
): void {
  const quantity = integerQuantity(line.quantity);
  const unitPriceCents = Math.max(0, toCents(line.unitPrice));
  const revenueCents = unitPriceCents * quantity;
  const orderDate = line.orderDate.slice(0, 10);
  const month = orderDate.slice(0, 7);
  const productName = line.productName || line.productId;
  const customerName = line.customerName || line.customerId;

  accumulator.orderLineCount += 1;
  accumulator.orderIds.add(line.orderId);
  accumulator.grandTotalCents += revenueCents;
  accumulator.monthlyCents.set(
    month,
    (accumulator.monthlyCents.get(month) ?? 0) + revenueCents,
  );

  const product = accumulator.productTotals.get(line.productId) ?? {
    productName,
    quantity: 0,
    totalCents: 0,
  };
  product.quantity += quantity;
  product.totalCents += revenueCents;
  accumulator.productTotals.set(line.productId, product);

  const customer = accumulator.customerTotals.get(line.customerId) ?? {
    customerName,
    totalCents: 0,
  };
  customer.totalCents += revenueCents;
  accumulator.customerTotals.set(line.customerId, customer);
}

export function finalizeReport(accumulator: ReportAccumulator): ComputedReportTotals {
  const monthlyTotals: MonthlyTotal[] = [...accumulator.monthlyCents.entries()]
    .map(([month, totalCents]) => ({ month, total: centsToMoney(totalCents) }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const productTotals: ProductTotal[] = [...accumulator.productTotals.entries()]
    .map(([productId, total]) => ({
      productId,
      productName: total.productName,
      quantity: total.quantity,
      total: centsToMoney(total.totalCents),
    }))
    .sort((a, b) => a.productId.localeCompare(b.productId));

  const customerTotals: CustomerTotal[] = [...accumulator.customerTotals.entries()]
    .map(([customerId, total]) => ({
      customerId,
      customerName: total.customerName,
      total: centsToMoney(total.totalCents),
    }))
    .sort((a, b) => a.customerId.localeCompare(b.customerId));

  return {
    orderLineCount: accumulator.orderLineCount,
    orderCount: accumulator.orderIds.size,
    grandTotal: centsToMoney(accumulator.grandTotalCents),
    monthlyTotals,
    productTotals,
    customerTotals,
  };
}

export function aggregateReportLines(lines: ReportSourceLine[]): ComputedReportTotals {
  const accumulator = createReportAccumulator();
  for (const line of lines) addReportLine(accumulator, line);
  return finalizeReport(accumulator);
}

export function shortSummary(report: SalesReportDocument): string {
  return [
    `${report.title}: ${report.orderCount} orders`,
    `${report.orderLineCount} order lines`,
    `${report.grandTotal} ${report.currency}`,
    `${report.monthlyTotals.length} months`,
    `${report.productTotals.length} products`,
    `${report.customerTotals.length} customers`,
  ].join("; ");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function mapSourceLine(row: Record<string, unknown>): ReportSourceLine {
  return {
    orderId: asString(row.order_id),
    orderDate: asString(row.order_date).slice(0, 10),
    customerId: asString(row.customer_id),
    customerName: asString(row.customer_name),
    productId: asString(row.product_id),
    productName: asString(row.product_name),
    quantity: integerQuantity(row.quantity),
    unitPrice: asNumber(row.unit_price),
  };
}

interface OrganizationRouting {
  tier: TenantContext["tier"];
  databaseBinding: string;
}

async function getOrganizationRouting(
  env: { DB: D1Database },
  orgId: string,
): Promise<OrganizationRouting | null> {
  const row = await env.DB.prepare(
    `SELECT t."tier" AS tier, t."database_binding" AS databaseBinding
       FROM tenant_routing t
      WHERE t."org_id" = ?
      LIMIT 1`,
  )
    .bind(orgId)
    .first<{ tier: string; databaseBinding: string }>();

  if (!row) return null;
  if (!isTenantTier(row.tier)) return null;
  if (!isDatabaseBindingName(row.databaseBinding)) return null;
  if (BINDING_BY_TIER[row.tier] !== row.databaseBinding) return null;

  return { tier: row.tier, databaseBinding: row.databaseBinding };
}

export async function getMemberRole(
  env: { DB: D1Database },
  orgId: string,
  userId: string,
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT m."role" AS role
       FROM "member" m
      WHERE m."organizationId" = ? AND m."userId" = ?
      LIMIT 1`,
  )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!row || !isNonEmptyString(row.role, 64)) return null;
  return row.role;
}

export type ReportAuthorityResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; tenant: TenantContext | null; reason: string };

export async function resolveReportTenant(
  env: { DB: D1Database },
  envelope: TenantEnvelope,
  memberUserId = envelope.userId,
): Promise<ReportAuthorityResult> {
  if (!isTenantEnvelope(envelope)) {
    return { ok: false, tenant: null, reason: "Invalid tenant envelope." };
  }

  const routing = await getOrganizationRouting(env, envelope.orgId);
  if (!routing) {
    return {
      ok: false,
      tenant: null,
      reason: "The company is no longer configured for sales reports.",
    };
  }

  const partialTenant: TenantContext = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "none",
    tier: routing.tier,
  };

  const role = await getMemberRole(env, envelope.orgId, memberUserId);
  if (role === null) {
    return {
      ok: false,
      tenant: partialTenant,
      reason:
        memberUserId === envelope.userId
          ? "The user who started this report is no longer a member of the company, so it was not published."
          : "The approver is no longer a member of the company, so it was not published.",
    };
  }

  return {
    ok: true,
    tenant: { ...partialTenant, role },
  };
}

function routingTenant(
  envelope: TenantEnvelope,
  routing: OrganizationRouting,
): TenantContext {
  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "none",
    tier: routing.tier,
  };
}

export async function markReportRefused(
  env: ReportEnv,
  params: GenerateSalesReportParams,
  reason: string,
): Promise<void> {
  const routing = await getOrganizationRouting(env, params.envelope.orgId);
  if (!routing) return;

  const tenant = routingTenant(params.envelope, routing);
  await withTenant(
    tenant,
    env,
    async (db) => {
      await db.query(
        `UPDATE sales.reports
            SET status = 'refused',
                current_step = 'refused',
                refusal_reason = $3,
                error = NULL,
                updated_at = now()
          WHERE org_id = $1
            AND report_id = $2
            AND status <> 'published'`,
        [params.envelope.orgId, params.reportId, safeReason(reason)],
      );
    },
  );
}

/**
 * Marks a task as cancelled. It reuses the `refused` status (the step 14 schema
 * has no `cancelled` value) and records `current_step = 'cancelled'`, which the
 * Tasks receiver maps to a `cancelled` task. An errored or published report is
 * never overwritten.
 */
export async function markReportCancelled(
  env: ReportEnv,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  const routing = await getOrganizationRouting(env, orgId);
  if (!routing) return;

  const tenant: TenantContext = {
    orgId,
    userId: "system",
    role: "none",
    tier: routing.tier,
  };
  await withTenant(tenant, env, async (db) => {
    await db.query(
      `UPDATE sales.reports
          SET status = 'refused',
              current_step = 'cancelled',
              refusal_reason = $3,
              error = NULL,
              updated_at = now()
        WHERE org_id = $1
          AND report_id = $2
          AND status NOT IN ('published', 'refused', 'errored')`,
      [orgId, reportId, safeReason(reason)],
    );
  });
}

export async function markReportErrored(
  env: ReportEnv,
  params: GenerateSalesReportParams,
  currentStep: string,
  message = WORKFLOW_ERROR_MESSAGE,
): Promise<void> {
  const routing = await getOrganizationRouting(env, params.envelope.orgId);
  if (!routing) return;

  const tenant = routingTenant(params.envelope, routing);
  await withTenant(
    tenant,
    env,
    async (db) => {
      await db.query(
        `UPDATE sales.reports
            SET status = 'errored',
                current_step = $3,
                error = $4,
                updated_at = now()
          WHERE org_id = $1
            AND report_id = $2
            AND status NOT IN ('published', 'refused')`,
        [params.envelope.orgId, params.reportId, currentStep, truncate(message, MAX_REASON_LENGTH)],
      );
    },
  );
}

export async function ensureBillingActive(
  env: ReportEnv,
  params: GenerateSalesReportParams,
  tenant: TenantContext,
): Promise<void> {
  try {
    const { getCompanyBilling, isPlanId, planAtLeast } = await import("./billing");
    const billing = await withTenant(tenant, env, async (db) => getCompanyBilling(db as any, tenant.orgId));
    if (billing.status === "canceled" || billing.status === "unpaid" || billing.status === "incomplete_expired") {
      const reason = `The company's plan is ${billing.status}, so this report was stopped.`;
      await markReportRefused(env, params, reason);
      throw new ReportRefusedError(reason);
    }
    const required = params.requiredPlanId;
    if (required && isPlanId(required) && !planAtLeast(billing.planId, required)) {
      const reason = `The company downgraded from ${required} to ${billing.planId}, so this report was stopped.`;
      await markReportRefused(env, params, reason);
      throw new ReportRefusedError(reason);
    }
  } catch (error) {
    if (error instanceof ReportRefusedError) throw error;
    throw new ReportRefusedError(
      "Billing status could not be re-checked, so this report was stopped.",
    );
  }
}

async function ensureReportAuthority(
  env: ReportEnv,
  params: GenerateSalesReportParams,
): Promise<TenantContext> {
  const authority = await resolveReportTenant(env, params.envelope);
  if (!authority.ok) {
    await markReportRefused(
      env,
      params,
      authority.reason,
    );
    throw new ReportRefusedError(authority.reason);
  }
  await ensureBillingActive(env, params, authority.tenant);
  return authority.tenant;
}

/**
 * Records which Workflow step is running so `tasks/get` can report meaningful
 * progress. It only touches rows that are still running.
 */
async function recordProgress(
  db: { query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]> },
  params: GenerateSalesReportParams,
  stepName: string,
): Promise<void> {
  await db.query(
    `UPDATE sales.reports
        SET current_step = $3,
            updated_at = now()
      WHERE org_id = $1
        AND report_id = $2
        AND status = 'running'`,
    [params.envelope.orgId, params.reportId, stepName],
  );
}

function countOrderLines(
  env: ReportEnv,
  tenant: TenantContext,
  params: GenerateSalesReportParams,
  stepName: string,
): Promise<number> {
  return withTenant(tenant, env, async (db) => {
    await recordProgress(db, params, stepName);
    const rows = await db.query(
      `SELECT COUNT(*)::int AS total
         FROM sales.order_items oi
         JOIN sales.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        WHERE oi.org_id = $1
          AND o.order_date >= $2::date
          AND o.order_date < $3::date`,
      [params.envelope.orgId, params.periodStart, params.periodEndExclusive],
    );
    return integerQuantity(rows[0]?.total);
  });
}

function readOrdersPage(
  env: ReportEnv,
  tenant: TenantContext,
  params: GenerateSalesReportParams,
  offset: number,
  stepName: string,
): Promise<ReportSourceLine[]> {
  return withTenant(tenant, env, async (db) => {
    await recordProgress(db, params, stepName);
    const rows = await db.query(
      `SELECT oi.order_id AS order_id,
              o.order_date::text AS order_date,
              o.customer_id AS customer_id,
              COALESCE(c.name, o.customer_id) AS customer_name,
              oi.product_id AS product_id,
              COALESCE(p.name, oi.product_id) AS product_name,
              oi.quantity AS quantity,
              oi.unit_price::text AS unit_price
         FROM sales.order_items oi
         JOIN sales.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         LEFT JOIN sales.customers c
           ON c.org_id = oi.org_id AND c.customer_id = o.customer_id
         LEFT JOIN sales.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        WHERE oi.org_id = $1
          AND o.order_date >= $2::date
          AND o.order_date < $3::date
        ORDER BY oi.order_id ASC, oi.line_no ASC
        LIMIT $4 OFFSET $5`,
      [
        params.envelope.orgId,
        params.periodStart,
        params.periodEndExclusive,
        REPORT_PAGE_SIZE,
        offset,
      ],
    );
    return rows.map(mapSourceLine);
  });
}

function assertParams(params: GenerateSalesReportParams): void {
  if (!isTenantEnvelope(params.envelope)) throw new Error("Invalid tenant envelope.");
  if (!isNonEmptyString(params.reportId)) throw new Error("Invalid report ID.");
  if (!Number.isInteger(params.year) || params.year < 1900 || params.year > 2100) {
    throw new Error("Invalid report year.");
  }
  if (!isNonEmptyString(params.periodStart)) throw new Error("Invalid period start.");
  if (!isNonEmptyString(params.periodEnd)) throw new Error("Invalid period end.");
  if (!isNonEmptyString(params.periodEndExclusive)) {
    throw new Error("Invalid period end boundary.");
  }
  if (!isNonEmptyString(params.title, 200)) throw new Error("Invalid report title.");
  if (!/^[A-Z]{3}$/.test(params.currency)) throw new Error("Invalid currency.");
  if (
    params.requiresConfirmation !== undefined &&
    typeof params.requiresConfirmation !== "boolean"
  ) {
    throw new Error("Invalid confirmation flag.");
  }
}

export async function publishReport(
  env: ReportEnv,
  params: GenerateSalesReportParams,
  approverUserId: string,
): Promise<PublishReportResult> {
  const { envelope, reportId } = params;
  const approver = approverUserId.trim();

  const findRunState = async (): Promise<string | null> => {
    const routing = await getOrganizationRouting(env, envelope.orgId);
    if (!routing) return null;
    const tenant = routingTenant(envelope, routing);
    return withTenant(tenant, env, async (db) => {
      const rows = await db.query(
        `SELECT status FROM sales.reports
          WHERE org_id = $1 AND report_id = $2
          LIMIT 1`,
        [envelope.orgId, reportId],
      );
      return rows.length === 0 ? null : asString(rows[0]?.status);
    });
  };

  const runState = await findRunState();
  if (runState === "published") return { published: true };

  if (!isNonEmptyString(approver)) {
    const reason =
      "Approval did not name a valid approver, so the report was not published.";
    await markReportRefused(env, params, reason);
    return { published: false, reason };
  }

  const starterRole = await getMemberRole(
    env,
    envelope.orgId,
    envelope.userId,
  );
  if (starterRole === null) {
    const reason =
      "The user who started this report is no longer a member of the company, so it was not published.";
    await markReportRefused(env, params, reason);
    return { published: false, reason };
  }

  const approverRole = await getMemberRole(env, envelope.orgId, approver);
  if (approverRole !== "admin") {
    const reason =
      approverRole === null
        ? "The approver is no longer a member of the company, so it was not published."
        : "The approver is no longer an admin of this company, so the report was not published.";
    await markReportRefused(env, params, reason);
    return { published: false, reason };
  }

  if (runState !== "waiting_for_approval") {
    const reason =
      runState === null
        ? "The report run could not be found, so it was not published."
        : "The report is no longer waiting for approval.";
    await markReportRefused(env, params, reason);
    return { published: false, reason };
  }

  const routing = await getOrganizationRouting(env, envelope.orgId);
  if (!routing) {
    const reason = "The company is no longer configured for sales reports.";
    await markReportRefused(env, params, reason);
    return { published: false, reason };
  }

  const tenant = routingTenant(envelope, routing);
  const updateResult = await withTenant(tenant, env, async (db) => {
    const updated = await db.query(
      `UPDATE sales.reports
          SET status = 'published',
              current_step = '${PUBLISH_STEP_NAME}',
              approved_by_user_id = $3,
              approved_at = now(),
              published_at = now(),
              error = NULL,
              refusal_reason = NULL,
              updated_at = now()
        WHERE org_id = $1
          AND report_id = $2
          AND status = 'waiting_for_approval'
        RETURNING report_id`,
      [envelope.orgId, reportId, approver],
    );
    if (updated.length > 0) return "updated";

    const rows = await db.query(
      `SELECT status FROM sales.reports
        WHERE org_id = $1 AND report_id = $2
        LIMIT 1`,
      [envelope.orgId, reportId],
    );
    return rows[0]?.status === "published" ? "already" : "missed";
  });

  if (updateResult === "missed") {
    const reason = "The report could not be marked published.";
    await markReportRefused(env, params, reason);
    return { published: false, reason };
  }
  return { published: true };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  GenerateSalesReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<GenerateSalesReportParams>>,
    step: WorkflowStep,
  ): Promise<GenerateSalesReportOutput> {
    return withSpan(
      "workflow.generate_sales_report",
      () => this.runReport(event, step),
      {
        "workflow.name": "generate_sales_report_step17",
        "tenant.org_id": event.payload?.envelope?.orgId ?? "unknown",
      },
    );
  }

  private async runReport(
    event: Readonly<WorkflowEvent<GenerateSalesReportParams>>,
    step: WorkflowStep,
  ): Promise<GenerateSalesReportOutput> {
    const params = event.payload;
    assertParams(params);
    const { reportId, envelope } = params;
    let currentStep = "record-start";

    try {
      const started = await step.do<RecordStartResult>(
        "record-start",
        STEP_RETRY,
        async () => {
          const authority = await resolveReportTenant(this.env, envelope);
          if (!authority.ok) {
            await markReportRefused(this.env, params, authority.reason);
            return { ok: false, reason: authority.reason };
          }

          await withTenant(authority.tenant, this.env, async (db) => {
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
                envelope.orgId,
                reportId,
                envelope.userId,
                params.year,
                params.periodStart,
                params.periodEnd,
                params.title,
                params.currency,
              ],
            );
          });
          return { ok: true };
        },
      );

      if (!started.ok) {
        return { reportId, status: "refused", reason: started.reason };
      }

      if (params.requiresConfirmation) {
        currentStep = CONFIRMATION_STEP_NAME;
        await step.do(
          CONFIRMATION_STEP_NAME,
          STEP_RETRY,
          async () => {
            const authority = await resolveReportTenant(this.env, envelope);
            if (!authority.ok) {
              await markReportCancelled(
                this.env,
                envelope.orgId,
                reportId,
                authority.reason,
              );
              throw new ReportRefusedError(authority.reason);
            }
            await withTenant(authority.tenant, this.env, async (db) => {
              await recordProgress(db, params, CONFIRMATION_WAIT_NAME);
            });
          },
        );

        currentStep = CONFIRMATION_WAIT_NAME;
        const confirmationEvent = await step.waitForEvent<SizeConfirmationPayload>(
          CONFIRMATION_WAIT_NAME,
          { type: CONFIRMATION_EVENT_TYPE, timeout: CONFIRMATION_TIMEOUT },
        );

        if (!confirmationEvent) {
          const reason =
            "The confirmation did not arrive in time, so the report was not run.";
          await markReportCancelled(this.env, envelope.orgId, reportId, reason);
          return { reportId, status: "refused", reason };
        }

        if (confirmationEvent.payload?.approved !== true) {
          const reason =
            "The request for the larger report was declined, so it was not run.";
          await markReportCancelled(this.env, envelope.orgId, reportId, reason);
          return { reportId, status: "refused", reason };
        }
      }

      currentStep = SLEEP_STEP_NAME;
      await step.sleep(SLEEP_STEP_NAME, SLEEP_DURATION);

      currentStep = "count-order-lines";
      const totalOrderLines = await step.do<number>(
        "count-order-lines",
        STEP_RETRY,
        async () => {
          const tenant = await ensureReportAuthority(this.env, params);
          return countOrderLines(
            this.env,
            tenant,
            params,
            "count-order-lines",
          );
        },
      );

      const pageCount = Math.ceil(totalOrderLines / REPORT_PAGE_SIZE);
      const accumulator = createReportAccumulator();

      for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
        const stepName = `read-orders-page-${pageIndex}`;
        currentStep = stepName;
        const lines = await step.do<ReportSourceLine[]>(
          stepName,
          STEP_RETRY,
          async () => {
            const tenant = await ensureReportAuthority(this.env, params);
            return readOrdersPage(
              this.env,
              tenant,
              params,
              pageIndex * REPORT_PAGE_SIZE,
              stepName,
            );
          },
        );
        for (const line of lines) addReportLine(accumulator, line);
      }

      currentStep = "compute-totals";
      const totals = await step.do<ComputedReportTotals>(
        "compute-totals",
        async () => {
          const tenant = await ensureReportAuthority(this.env, params);
          await withTenant(tenant, this.env, async (db) => {
            await recordProgress(db, params, "compute-totals");
          });
          return finalizeReport(accumulator);
        },
      );

      const report: SalesReportDocument = {
        reportId,
        title: params.title,
        year: params.year,
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
        currency: params.currency,
        ...totals,
      };
      const summary = shortSummary(report);

      currentStep = "save-draft";
      const saved = await step.do<SaveDraftResult>(
        "save-draft",
        STEP_RETRY,
        async () => {
          const authority = await resolveReportTenant(this.env, envelope);
          if (!authority.ok) {
            await markReportRefused(this.env, params, authority.reason);
            return { ok: false, reason: authority.reason };
          }

          await withTenant(authority.tenant, this.env, async (db) => {
            await db.query(
              `UPDATE sales.reports
                  SET status = 'waiting_for_approval',
                      current_step = '${APPROVAL_WAIT_NAME}',
                      summary = $3,
                      report = $4::jsonb,
                      grand_total = $5,
                      order_line_count = $6,
                      order_count = $7,
                      error = NULL,
                      refusal_reason = NULL,
                      updated_at = now()
                WHERE org_id = $1
                  AND report_id = $2
                  AND status IN ('running', 'waiting_for_approval')`,
              [
                envelope.orgId,
                reportId,
                summary,
                JSON.stringify(report),
                totals.grandTotal,
                totals.orderLineCount,
                totals.orderCount,
              ],
            );
          });
          return { ok: true };
        },
      );

      if (!saved.ok) {
        return { reportId, status: "refused", reason: saved.reason };
      }

      currentStep = APPROVAL_WAIT_NAME;
      const approvalEvent = await step.waitForEvent<ApprovalPayload>(
        APPROVAL_WAIT_NAME,
        { type: APPROVAL_EVENT_TYPE, timeout: "24 hours" },
      );

      currentStep = PUBLISH_STEP_NAME;
      const published = await step.do<PublishReportResult>(
        PUBLISH_STEP_NAME,
        STEP_RETRY,
        async () => {
          const approval = approvalEvent.payload;
          const approverUserId =
            typeof approval?.approverUserId === "string"
              ? approval.approverUserId.trim()
              : "";
          return publishReport(this.env, params, approverUserId);
        },
      );

      if (!published.published) {
        return { reportId, status: "refused", reason: published.reason };
      }
      return { reportId, status: "published", summary };
    } catch (error) {
      if (error instanceof ReportRefusedError) {
        return { reportId, status: "refused", reason: error.message };
      }

      console.error(
        "generate_sales_report failed",
        currentStep,
        error instanceof Error ? error.name : "UnknownError",
      );

      try {
        await step.do("record-workflow-error", async () => {
          await markReportErrored(this.env, params, currentStep);
        });
      } catch (markError) {
        console.error(
          "generate_sales_report failed to record error",
          markError instanceof Error ? markError.name : "UnknownError",
        );
      }

      return { reportId, status: "errored", error: WORKFLOW_ERROR_MESSAGE };
    }
  }
}
