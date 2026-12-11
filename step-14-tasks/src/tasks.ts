import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { withTenant, type DatabaseEnv } from "./db";
import {
  APPROVAL_WAIT_NAME,
  CONFIRMATION_INPUT_KEY,
  CONFIRMATION_WAIT_NAME,
  getMemberRole,
  markReportCancelled,
  PUBLISH_STEP_NAME,
  SLEEP_STEP_NAME,
  type ReportEnv,
} from "./generate-sales-report-workflow";
import type { ResolvedTenant } from "./tenant";

/**
 * The Tasks extension identifier. The server advertises it in
 * `capabilities.extensions`, and a 2026-era client declares it per request in
 * `_meta["io.modelcontextprotocol/clientCapabilities"]`.
 */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

/** URI of the MCP Apps widget that renders a report task's progress and result. */
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";

/** Poll interval the server suggests to task clients, in milliseconds. */
const TASK_POLL_INTERVAL_MS = 1500;

export type TaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskBase {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}

export type DetailedTask =
  | (TaskBase & { status: "working" })
  | (TaskBase & { status: "input_required"; inputRequests: InputRequests })
  | (TaskBase & { status: "completed"; result: Record<string, unknown> })
  | (TaskBase & {
      status: "failed";
      error: { code: number; message: string; data?: unknown };
    })
  | (TaskBase & { status: "cancelled" });

export type GetTaskResult = DetailedTask & { resultType: "complete" };

export interface CreateTaskResult extends TaskBase {
  resultType: "task";
}

export type InputRequests = Record<string, InputRequest>;
export type InputResponses = Record<string, InputResponse>;

export interface ElicitRequest {
  method: "elicitation/create";
  params: {
    message: string;
    requestedSchema: Record<string, unknown>;
    mode?: "form" | "url";
  };
}

export interface ElicitResult {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

export type InputRequest = ElicitRequest;
export type InputResponse = ElicitResult;

export interface TasksEnv extends DatabaseEnv {
  DB: D1Database;
  GENERATE_SALES_REPORT?: Workflow;
}

export interface TaskReportRow {
  org_id: string;
  report_id: string;
  user_id: string;
  year: number;
  period_start: string;
  period_end: string;
  title: string;
  status: string;
  current_step: string;
  summary: string | null;
  report: unknown;
  grand_total: number;
  currency: string;
  error: string | null;
  refusal_reason: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
}

const taskIdParamsSchema = z.strictObject({
  taskId: z.string().min(1).max(128),
});

const taskUpdateParamsSchema = z.strictObject({
  taskId: z.string().min(1).max(128),
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return asString(value).slice(0, 10);
}

function timestamp(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value !== "") return value;
  return null;
}

/**
 * Reads the task's report row scoped to the caller's company. The company comes
 * from the verified token, never from tool input, so a guessed task ID from
 * another company is indistinguishable from one that does not exist.
 */
async function loadReportTask(
  env: TasksEnv,
  tenant: ResolvedTenant,
  taskId: string,
): Promise<TaskReportRow | null> {
  return withTenant(tenant, env, async (db) => {
    const rows = await db.query(
      `SELECT org_id, report_id, user_id, year, period_start, period_end,
              title, status, current_step, summary, report, grand_total,
              currency, error, refusal_reason, created_at, updated_at
         FROM sales.reports
        WHERE org_id = $1 AND report_id = $2
        LIMIT 1`,
      [tenant.orgId, taskId],
    );
    const row = rows[0];
    return row ? (row as unknown as TaskReportRow) : null;
  });
}

async function workflowStatus(
  env: TasksEnv,
  taskId: string,
): Promise<InstanceStatus | null> {
  if (!env.GENERATE_SALES_REPORT) return null;
  try {
    const instance = await env.GENERATE_SALES_REPORT.get(taskId);
    return await instance.status();
  } catch {
    // The instance may already have been cleaned up. The database row still
    // tells us the durable outcome, so status simply falls back to it.
    return null;
  }
}

async function terminateTask(env: TasksEnv, taskId: string): Promise<void> {
  if (!env.GENERATE_SALES_REPORT) return;
  try {
    const instance = await env.GENERATE_SALES_REPORT.get(taskId);
    await instance.terminate();
  } catch {
    // Terminating an already-finished instance is harmless.
  }
}

/** Counts the inclusive calendar months in a report period. */
export function monthsInPeriod(
  periodStart: string,
  periodEnd: string,
): number | null {
  const start = /^(\d{4})-(\d{2})-(\d{2})$/.exec(periodStart);
  const end = /^(\d{4})-(\d{2})-(\d{2})$/.exec(periodEnd);
  if (!start || !end) return null;
  const months =
    (Number(end[1]) - Number(start[1])) * 12 +
    (Number(end[2]) - Number(start[2])) +
    1;
  return months > 0 ? months : null;
}

function workingMessage(currentStep: string): string {
  if (currentStep.startsWith("read-orders-page-")) {
    const page = Number(currentStep.slice("read-orders-page-".length)) + 1;
    return `Reading orders (page ${page}).`;
  }
  switch (currentStep) {
    case SLEEP_STEP_NAME:
      return "Preparing the report.";
    case "count-order-lines":
      return "Counting order lines.";
    case "compute-totals":
      return "Computing totals.";
    case APPROVAL_WAIT_NAME:
      return "Waiting for a manager to approve the report.";
    case PUBLISH_STEP_NAME:
      return "Publishing the report.";
    default:
      return "Working.";
  }
}

function confirmationRequests(row: TaskReportRow): InputRequests {
  const months =
    monthsInPeriod(dateOnly(row.period_start), dateOnly(row.period_end)) ?? 0;
  return {
    [CONFIRMATION_INPUT_KEY]: {
      method: "elicitation/create",
      params: {
        message: `This report covers ${months} months of orders (${dateOnly(row.period_start)} to ${dateOnly(row.period_end)}). Confirm you want to run it.`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Run this larger report",
              description:
                "Select true to run the report, or false to cancel it.",
            },
          },
          required: ["confirm"],
        },
      },
    },
  };
}

function completedResult(row: TaskReportRow): Record<string, unknown> {
  const summary = asString(row.summary);
  const report = row.report;
  const result: CallToolResult = {
    content: [{ type: "text", text: summary || "The report is published." }],
  };
  if (report !== null && typeof report === "object" && !Array.isArray(report)) {
    result.structuredContent = report as Record<string, unknown>;
  }
  return result as unknown as Record<string, unknown>;
}

/**
 * Maps a Workflow instance and its database row onto a Tasks detailed status.
 * The Workflow's own status is the source of truth for `input_required` and
 * cancellation; the row carries the durable outcome, timestamps and report.
 */
export function buildTaskDetail(
  task: TaskReportRow,
  workflow: InstanceStatus | null,
): DetailedTask {
  const createdAt = timestamp(task.created_at) ?? new Date().toISOString();
  const lastUpdatedAt = timestamp(task.updated_at) ?? createdAt;
  const base: TaskBase = {
    taskId: asString(task.report_id),
    status: "working",
    createdAt,
    lastUpdatedAt,
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
  const rowStatus = asString(task.status);
  const currentStep = asString(task.current_step) || "unknown";
  const instanceStatus = workflow?.status;

  if (instanceStatus === "waiting" && currentStep === CONFIRMATION_WAIT_NAME) {
    return {
      ...base,
      status: "input_required",
      statusMessage: "Waiting for you to confirm the size of this report.",
      inputRequests: confirmationRequests(task),
    };
  }

  if (rowStatus === "published") {
    return {
      ...base,
      status: "completed",
      statusMessage: asString(task.summary) || "The report is published.",
      result: completedResult(task),
    };
  }

  if (instanceStatus === "terminated" || rowStatus === "refused") {
    return {
      ...base,
      status: "cancelled",
      statusMessage: asString(task.refusal_reason) || "The task was cancelled.",
    };
  }

  if (instanceStatus === "errored" || rowStatus === "errored") {
    const message = asString(task.error) || "The report could not be generated.";
    return {
      ...base,
      status: "failed",
      statusMessage: message,
      error: { code: -32603, message },
    };
  }

  if (
    rowStatus === "waiting_for_approval" ||
    (instanceStatus === "waiting" && currentStep === APPROVAL_WAIT_NAME)
  ) {
    return {
      ...base,
      status: "working",
      statusMessage: "Waiting for a manager to approve the report.",
    };
  }

  return {
    ...base,
    status: "working",
    statusMessage: workingMessage(currentStep),
  };
}

function isElicitResponse(value: unknown): value is ElicitResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.action === "accept" ||
    record.action === "decline" ||
    record.action === "cancel"
  );
}

async function handleTaskGet(
  env: TasksEnv,
  tenant: ResolvedTenant,
  taskId: string,
): Promise<GetTaskResult> {
  const row = await loadReportTask(env, tenant, taskId);
  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Task not found for this company.",
    );
  }
  const workflow = await workflowStatus(env, taskId);
  const detail = buildTaskDetail(row, workflow);
  return { resultType: "complete", ...detail };
}

async function handleTaskUpdate(
  env: TasksEnv,
  tenant: ResolvedTenant,
  params: { taskId: string; inputResponses: Record<string, unknown> },
): Promise<{ resultType: "complete" }> {
  const row = await loadReportTask(env, tenant, params.taskId);
  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Task not found for this company.",
    );
  }

  if (asString(row.user_id) !== tenant.userId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Only the user who started this task can answer it.",
    );
  }

  // Authority at run time: the user may have been removed while the task
  // waited. The company was resolved for this request, but re-check the
  // starter's membership against D1 before sending any answer.
  let currentRole: string | null;
  try {
    currentRole = await getMemberRole(env, tenant.orgId, tenant.userId);
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Could not re-check your company membership.",
    );
  }
  if (currentRole === null) {
    const reason =
      "The user who started this task is no longer a member of the company, so it was cancelled.";
    await terminateTask(env, params.taskId);
    await markReportCancelled(env as ReportEnv, tenant.orgId, params.taskId, reason);
    return { resultType: "complete" };
  }

  const instance = await workflowStatus(env, params.taskId);
  const waitingForConfirmation =
    instance?.status === "waiting" &&
    asString(row.current_step) === CONFIRMATION_WAIT_NAME;
  if (!waitingForConfirmation) {
    // The answer arrived too late, or the task already moved on. Acknowledge
    // idempotently instead of putting an invalid event on the Workflow.
    return { resultType: "complete" };
  }

  const response = params.inputResponses[CONFIRMATION_INPUT_KEY];
  if (!isElicitResponse(response)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Missing or invalid input response for "${CONFIRMATION_INPUT_KEY}".`,
    );
  }

  const approved =
    response.action === "accept" && response.content?.confirm === true;

  if (!env.GENERATE_SALES_REPORT) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "The report Workflow is not configured.",
    );
  }

  try {
    const instance = await env.GENERATE_SALES_REPORT.get(params.taskId);
    await instance.sendEvent({
      type: "size-confirmation",
      payload: {
        approved,
        confirmedByUserId: tenant.userId,
        confirmedAt: new Date().toISOString(),
        confirmationEventId: crypto.randomUUID(),
      },
    });
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "The confirmation could not be sent to the Workflow.",
    );
  }

  if (!approved) {
    await markReportCancelled(
      env as ReportEnv,
      tenant.orgId,
      params.taskId,
      "The user declined the larger report, so it was not run.",
    );
  }

  return { resultType: "complete" };
}

async function handleTaskCancel(
  env: TasksEnv,
  tenant: ResolvedTenant,
  taskId: string,
): Promise<{ resultType: "complete" }> {
  const row = await loadReportTask(env, tenant, taskId);
  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Task not found for this company.",
    );
  }

  const starterId = asString(row.user_id);
  if (starterId !== tenant.userId && tenant.role !== "admin") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Only the user who started this task or an admin can cancel it.",
    );
  }

  await terminateTask(env, taskId);
  if (asString(row.status) !== "published") {
    await markReportCancelled(
      env as ReportEnv,
      tenant.orgId,
      taskId,
      "Cancelled by the user.",
    );
  }
  return { resultType: "complete" };
}

/**
 * Registers the three Tasks extension request handlers on the low-level server.
 *
 * `tasks/get` and `tasks/cancel` are spec methods that the 2026 era reuses for
 * extensions, so they are registered with the three-argument
 * `setRequestHandler(method, { params }, handler)` form, which both validates
 * params and marks the method as a custom-schema method the era gate allows.
 * `tasks/update` is not a spec method, so it is era-blind.
 */
export function registerTaskHandlers(
  server: McpServer,
  env: TasksEnv,
  tenant: ResolvedTenant,
): void {
  server.server.setRequestHandler(
    "tasks/get",
    { params: taskIdParamsSchema },
    async ({ taskId }) =>
      (await handleTaskGet(env, tenant, taskId)) as unknown as Record<
        string,
        unknown
      >,
  );

  server.server.setRequestHandler(
    "tasks/update",
    { params: taskUpdateParamsSchema },
    async (params, ctx) => {
      // The 2026 wire codec lifts `inputResponses` out of `params` into the
      // per-request context, so read both places for portability.
      const inputResponses = (ctx.mcpReq.inputResponses ??
        params.inputResponses ??
        {}) as Record<string, unknown>;
      return handleTaskUpdate(env, tenant, {
        taskId: params.taskId,
        inputResponses,
      });
    },
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    { params: taskIdParamsSchema },
    async ({ taskId }) => handleTaskCancel(env, tenant, taskId),
  );
}

const CLIENT_CAPABILITIES_META_KEY =
  "io.modelcontextprotocol/clientCapabilities";

/**
 * True when the client declared the Tasks extension for this 2026-era request.
 * The SDK lifts the reserved `_meta` keys into `envelope`, so the capabilities
 * sit under their public meta key rather than a `clientCapabilities` property.
 */
export function supportsTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as
    | Record<string, unknown>
    | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  const extensions = capabilities?.extensions;
  return Boolean(extensions && extensions[TASKS_EXTENSION_ID]);
}

/** Builds the CreateTaskResult a task-capable client receives from the tool. */
export function createTaskResult(
  taskId: string,
  requiresConfirmation: boolean,
): CreateTaskResult {
  const now = new Date().toISOString();
  return {
    resultType: "task",
    taskId,
    status: "working",
    statusMessage: requiresConfirmation
      ? "Waiting for you to confirm the size of this report."
      : "Working.",
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

