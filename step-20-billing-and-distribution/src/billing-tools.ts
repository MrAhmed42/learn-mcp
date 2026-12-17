import {
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createCheckoutSession,
  ensureCompanyBilling,
  getCompanyBilling,
  getPlan,
  recordCheckoutSession,
  upgradeUrl,
  type BillingEnv,
  type PlanId,
} from "./billing";
import { withTenant, type Queryable } from "./db";
import { getCompanyState, type UserStateEnv } from "./durable-objects/user-state";
import { getMemberRole } from "./generate-sales-report-workflow";
import {
  hashToolArgs,
  payloadMatches,
  supportsElicitation,
  type ConfirmationPayload,
  type ToolPrincipal,
} from "./security";
import type { ResolvedTenant } from "./tenant";

export const PLAN_WIDGET_URI = "ui://stockroom/plan.html";

export const getMyPlanInputSchema = z.strictObject({});

export const getMyPlanOutputSchema = z.object({
  planId: z.enum(["free", "pro", "team"]),
  planName: z.string(),
  status: z.string(),
  month: z.string(),
  toolCalls: z.number().int(),
  toolCallLimit: z.number().int(),
  toolCallsRemaining: z.number().int(),
  reportRuns: z.number().int(),
  reportRunLimit: z.number().int(),
  reportRunsRemaining: z.number().int(),
  upgradeUrl: z.string().url(),
  cacheScope: z.literal("private"),
});

export const upgradeCompanyPlanInputSchema = z.strictObject({
  plan: z.enum(["pro", "team"]),
});

export const upgradeCompanyPlanOutputSchema = z.object({
  planId: z.enum(["pro", "team"]),
  checkoutUrl: z.string().url(),
  cacheScope: z.literal("private"),
});

export interface BillingToolsEnv extends BillingEnv {
  DB: D1Database;
  USER_STATE?: UserStateEnv["USER_STATE"];
  database?: Queryable;
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function ok(payload: Record<string, unknown>, summary: string): CallToolResult {
  return {
    content: [{ type: "text", text: summary }],
    structuredContent: payload,
  };
}

function databaseError(error: unknown): CallToolResult {
  console.error(
    "Billing tool error",
    error instanceof Error ? error.name : "UnknownError",
  );
  return toolError(
    "The billing information could not be read. Try again; if it keeps failing, check the billing migration and bindings.",
  );
}

export async function readMyPlan(
  env: BillingToolsEnv,
  tenant: ResolvedTenant,
): Promise<CallToolResult> {
  try {
    const billing = await withTenant(tenant, env, (db) =>
      ensureCompanyBilling(db, tenant.orgId),
    );
    const plan = await withTenant(tenant, env, (db) =>
      getPlan(db, billing.planId),
    );
    const namespace = env.USER_STATE;
    if (!namespace) {
      return toolError(
        "Per-company usage state is not configured (USER_STATE binding missing).",
      );
    }
    const usage = await getCompanyState({ USER_STATE: namespace }, tenant).getUsageSnapshot();
    const payload = {
      planId: plan.planId,
      planName: plan.name,
      status: billing.status,
      month: usage.month,
      toolCalls: usage.toolCalls,
      toolCallLimit: plan.monthlyToolCalls,
      toolCallsRemaining: Math.max(0, plan.monthlyToolCalls - usage.toolCalls),
      reportRuns: usage.reportRuns,
      reportRunLimit: plan.monthlyReportRuns,
      reportRunsRemaining: Math.max(0, plan.monthlyReportRuns - usage.reportRuns),
      upgradeUrl: upgradeUrl(env, tenant.orgId),
      cacheScope: "private" as const,
    };
    return ok(
      payload,
      `${plan.name} plan (${billing.status}): ${usage.toolCalls}/${plan.monthlyToolCalls} tool calls and ${usage.reportRuns}/${plan.monthlyReportRuns} report runs used in ${usage.month}.`,
    );
  } catch (error) {
    return databaseError(error);
  }
}

async function assertCompanyAdmin(
  env: BillingToolsEnv,
  tenant: ResolvedTenant,
): Promise<CallToolResult | null> {
  if (tenant.role !== "owner" && tenant.role !== "admin") {
    return toolError(
      "403 Forbidden: only a company owner or admin can change the plan.",
    );
  }

  try {
    const role = await getMemberRole(env, tenant.orgId, tenant.userId);
    if (role !== "owner" && role !== "admin") {
      return toolError(
        "403 Forbidden: your current company role does not allow plan changes.",
      );
    }
  } catch {
    return toolError(
      "Could not re-check your company membership. Try again; if it keeps failing, check the D1 auth tables.",
    );
  }
  return null;
}

function expectedUpgradeState(
  ctx: ServerContext,
  principal: ToolPrincipal,
  argsHash: string,
): ConfirmationPayload {
  return {
    version: 1,
    orgId: principal.orgId,
    userId: principal.userId,
    tool: "upgrade_company_plan",
    argsHash,
  };
}

async function createUpgradeUrl(
  env: BillingToolsEnv,
  tenant: ResolvedTenant,
  planId: PlanId,
): Promise<{ url: string; sessionId: string | null }> {
  const publicUrl = upgradeUrl(env, tenant.orgId);
  const key = env.STRIPE_SECRET_KEY?.trim();
  const base = (env.BILLING_PUBLIC_BASE_URL?.trim() || env.BETTER_AUTH_URL?.trim() || "").replace(/\/$/, "");
  if (!key || !base) return { url: publicUrl, sessionId: null };

  const session = await createCheckoutSession(env, {
    orgId: tenant.orgId,
    planId,
    successUrl: `${base}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${base}/billing/cancel`,
  });
  await withTenant(tenant, env, (db) =>
    recordCheckoutSession(db, {
      checkoutSessionId: session.id,
      orgId: tenant.orgId,
      planId,
      stripePriceId: null,
      createdByUserId: tenant.userId,
    }),
  );
  return { url: session.url, sessionId: session.id };
}

export async function upgradeCompanyPlan(
  env: BillingToolsEnv,
  tenant: ResolvedTenant,
  input: { plan: PlanId },
  ctx: ServerContext,
  codec: RequestStateCodec<ConfirmationPayload>,
): Promise<CallToolResult | InputRequiredResult> {
  const denied = await assertCompanyAdmin(env, tenant);
  if (denied) return denied;

  const argsHash = await hashToolArgs(input);
  const expected = expectedUpgradeState(ctx, tenant, argsHash);
  const state = ctx.mcpReq.requestState<ConfirmationPayload>();

  if (state) {
    if (!payloadMatches(state, expected)) {
      return toolError(
        "403 Forbidden: the checkout confirmation does not match this company, user, tool and plan.",
      );
    }
    return ok(
      {
        planId: input.plan,
        checkoutUrl: upgradeUrl(env, tenant.orgId),
        cacheScope: "private" as const,
      },
      "Your checkout link was opened in the previous step. If you closed it, ask for a new link and try again. Nothing was charged in the chat.",
    );
  }

  let checkout: { url: string; sessionId: string | null };
  try {
    checkout = await createUpgradeUrl(env, tenant, input.plan);
  } catch (error) {
    console.error(
      "Stripe checkout error",
      error instanceof Error ? error.name : "UnknownError",
    );
    return toolError(
      "A secure checkout link could not be created. Try again, or use the public upgrade page from get_my_plan.",
    );
  }

  if (!supportsElicitation(ctx)) {
    return ok(
      {
        planId: input.plan,
        checkoutUrl: checkout.url,
        cacheScope: "private" as const,
      },
      `Open this secure link outside the chat to upgrade to ${input.plan}: ${checkout.url} No payment details are collected in the conversation.`,
    );
  }

  const requestState = await codec.mint(expected, ctx);
  return inputRequired({
    inputRequests: {
      upgrade: inputRequired.elicitUrl({
        message: `Open the secure checkout link to upgrade this company to ${input.plan}. Payment happens on Stripe's site, outside the chat.`,
        url: checkout.url,
      }),
    },
    requestState,
  }) as InputRequiredResult;
}
