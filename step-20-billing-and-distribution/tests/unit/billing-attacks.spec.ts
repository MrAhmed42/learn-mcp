import { describe, expect, it } from "vitest";
import {
  confirmCostlyAction,
  createConfirmationCodec,
} from "../../src/security";
import { processStripeWebhook } from "../../src/webhook";
import {
  PLAN_WIDGET_URI,
  readMyPlan,
  upgradeCompanyPlan,
} from "../../src/billing-tools";
import { PLAN_HTML } from "../../src/generated/widget-html";
import { UserState } from "../../src/durable-objects/user-state";
import { ensureBillingActive } from "../../src/generate-sales-report-workflow";
import { billingAllowsImport } from "../../src/imports";
import type { StripeWebhookEvent } from "../../src/billing";

type BillingRow = {
  org_id: string;
  plan_id: string;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  checkout_session_id: string | null;
  current_period_end: string | null;
  last_event_created: number;
  last_event_id: string | null;
  updated_at: string;
};

function billingRow(org: string): BillingRow {
  return {
    org_id: org,
    plan_id: "free",
    status: "active",
    stripe_customer_id: null,
    stripe_subscription_id: null,
    stripe_price_id: null,
    checkout_session_id: null,
    current_period_end: null,
    last_event_created: 0,
    last_event_id: null,
    updated_at: new Date().toISOString(),
  };
}

function makeNeon(seed?: { orgs?: string[] }) {
  const state = {
    currentOrg: "" as string,
    billing: {} as Record<string, BillingRow>,
    sessions: {} as Record<string, { org: string; planId: string }>,
    events: {} as Record<string, { event_id: string; org_id: string }>,
  };
  for (const org of seed?.orgs ?? []) state.billing[org] = billingRow(org);

  const db = {
    async query(sql: string, params: any[] = []) {
      const s = sql.toLowerCase();
      if (s === "begin" || s === "commit" || s === "rollback") return [];
      if (s.includes("set_config")) {
        state.currentOrg = String(params[0]);
        return [];
      }
      if (s.includes("from billing_checkout_sessions where checkout_session_id")) {
        const session = state.sessions[String(params[0])];
        if (!session || session.org !== state.currentOrg) return [];
        return [{ org_id: session.org, plan_id: session.planId }];
      }
      if (s.includes("insert into company_billing")) {
        if (!state.billing[state.currentOrg]) {
          state.billing[state.currentOrg] = billingRow(state.currentOrg);
        }
        return [];
      }
      if (s.includes("from company_billing where org_id")) {
        const row = state.billing[state.currentOrg];
        return row ? [row] : [];
      }
      if (s.includes("from billing_webhook_events where event_id")) {
        const id = String(params[0]);
        return state.events[`${state.currentOrg}:${id}`]
          ? [{ event_id: id }]
          : [];
      }
      if (s.startsWith("update company_billing set")) {
        const row = state.billing[state.currentOrg];
        if (!row) return [];
        const [org, plan, status, cust, sub, price, periodEnd, created, eventId] =
          params;
        row.org_id = String(org);
        row.plan_id = String(plan);
        row.status = String(status);
        row.stripe_customer_id = cust ?? null;
        row.stripe_subscription_id = sub ?? null;
        row.stripe_price_id = price ?? null;
        row.current_period_end = periodEnd ?? null;
        row.last_event_created = Number(created);
        row.last_event_id = String(eventId);
        return [];
      }
      if (s.includes("insert into billing_webhook_events")) {
        const [id, , org] = params;
        state.events[`${state.currentOrg}:${String(id)}`] = {
          event_id: String(id),
          org_id: String(org),
        };
        return [];
      }
      if (s.includes("from billing_plans where plan_id")) {
        const limits: Record<string, [number, number]> = {
          free: [60, 2],
          pro: [500, 20],
          team: [2000, 100],
        };
        const [calls, reports] = limits[String(params[0])] ?? [60, 2];
        return [
          {
            plan_id: params[0],
            name: String(params[0]),
            monthly_tool_calls: calls,
            monthly_report_runs: reports,
            stripe_price_id: null,
          },
        ];
      }
      if (s.includes("update sales.reports")) return [];
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return { state, db };
}

function makeD1(
  orgs: Record<string, "shared" | "enterprise">,
  roles: Record<string, string> = {},
) {
  return {
    prepare(sql: string) {
      if (sql.includes("FROM tenant_routing")) {
        return {
          async all() {
            return {
              results: Object.entries(orgs).map(([org, tier]) => ({
                org_id: org,
                tier,
              })),
            };
          },
          async first() {
            return null;
          },
          bind(org: string) {
            return {
              async first() {
                const tier = orgs[org];
                return tier ? { tier } : null;
              },
            };
          },
        };
      }
      if (sql.includes('FROM "member"')) {
        return {
          bind(org: string, user: string) {
            return {
              async first() {
                const role = roles[`${org}:${user}`];
                return role ? { role } : null;
              },
            };
          },
        };
      }
      return {
        bind() {
          return { async first() { return null; } };
        },
        async first() {
          return null;
        },
        async all() {
          return { results: [] };
        },
      };
    },
  } as any;
}

function tenant(orgId: string, role = "admin") {
  return {
    orgId,
    userId: `user-${orgId}`,
    role,
    tier: "shared" as const,
    organizationName: orgId,
  };
}

function webhookEvent(input: {
  id: string;
  orgHint: string;
  sessionId: string;
  created: number;
  priceId?: string;
  status?: string;
}): StripeWebhookEvent {
  return {
    id: input.id,
    type: "checkout.session.completed",
    created: input.created,
    data: {
      object: {
        id: input.sessionId,
        object: "checkout.session",
        client_reference_id: input.orgHint,
        metadata: { org_id: input.orgHint },
        status: input.status ?? "complete",
        items: { data: input.priceId ? [{ price: { id: input.priceId } }] : [] },
      },
    },
  } as StripeWebhookEvent;
}

function requestContext(orgId: string, userId: string) {
  return {
    http: { authInfo: { extra: { orgId, userId } } },
    mcpReq: {
      requestState: () => undefined,
      inputResponses: undefined,
      envelope: {},
    },
  } as any;
}

describe("step-20 billing attacks", () => {
  it("refuses an upgrade from a non-admin", async () => {
    const { state, db } = makeNeon({ orgs: ["org_A"] });
    state.sessions.cs_A = { org: "org_A", planId: "pro" };
    const env = {
      DB: makeD1({ org_A: "shared" }, { "org_A:user-org_A": "member" }),
      database: db,
      BETTER_AUTH_SECRET: "local-test-secret-at-least-32-characters-long",
    } as any;
    const codec = createConfirmationCodec(env);
    const result = await upgradeCompanyPlan(
      env,
      tenant("org_A", "member"),
      { plan: "pro" },
      requestContext("org_A", "user-org_A"),
      codec,
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("403 Forbidden");
  });

  it("does not let checkout metadata for company B update company B from company A's session", async () => {
    const { state, db } = makeNeon({ orgs: ["org_A", "org_B"] });
    state.sessions.cs_A = { org: "org_A", planId: "pro" };
    const env = {
      DB: makeD1({ org_A: "shared", org_B: "shared" }),
      database: db,
      STRIPE_PRICE_PRO: "price_pro",
    } as any;
    const result = await processStripeWebhook(
      env,
      webhookEvent({
        id: "evt_cross",
        orgHint: "org_B",
        sessionId: "cs_A",
        created: 300,
        priceId: "price_pro",
      }),
    );
    expect(result.ignored).toBe("unresolved_org");
    expect(state.billing.org_B.plan_id).toBe("free");
    expect(state.billing.org_A.plan_id).toBe("free");
  });

  it("applies a duplicate event id only once", async () => {
    const { state, db } = makeNeon({ orgs: ["org_A"] });
    state.sessions.cs_A = { org: "org_A", planId: "pro" };
    const env = {
      DB: makeD1({ org_A: "shared" }),
      database: db,
      STRIPE_PRICE_PRO: "price_pro",
    } as any;
    const event = webhookEvent({
      id: "evt_once",
      orgHint: "org_A",
      sessionId: "cs_A",
      created: 200,
      priceId: "price_pro",
    });
    const first = await processStripeWebhook(env, event);
    const second = await processStripeWebhook(env, event);
    expect(first.reason).toBe("applied");
    expect(second.reason).toBe("duplicate_event");
    expect(state.billing.org_A.plan_id).toBe("pro");
  });

  it("ignores a stale event that would undo a newer plan change", async () => {
    const { state, db } = makeNeon({ orgs: ["org_A"] });
    state.sessions.cs_A = { org: "org_A", planId: "pro" };
    const env = {
      DB: makeD1({ org_A: "shared" }),
      database: db,
      STRIPE_PRICE_PRO: "price_pro",
      STRIPE_PRICE_FREE: "price_free",
    } as any;
    await processStripeWebhook(
      env,
      webhookEvent({
        id: "evt_new",
        orgHint: "org_A",
        sessionId: "cs_A",
        created: 200,
        priceId: "price_pro",
      }),
    );
    const stale = await processStripeWebhook(
      env,
      webhookEvent({
        id: "evt_old",
        orgHint: "org_A",
        sessionId: "cs_A",
        created: 100,
        priceId: "price_free",
      }),
    );
    expect(stale.reason).toBe("stale_event");
    expect(state.billing.org_A.plan_id).toBe("pro");
  });

  it("stops queued work after cancellation or downgrade", async () => {
    const { state, db } = makeNeon({ orgs: ["org_A"] });
    const env = { DB: makeD1({ org_A: "shared" }), database: db } as any;
    state.billing.org_A.status = "canceled";
    const canceledImport = await billingAllowsImport(env, tenant("org_A"));
    expect(canceledImport.ok).toBe(false);
    await expect(
      ensureBillingActive(
        env,
        { envelope: {}, reportId: "report-1", orgId: "org_A" } as any,
        tenant("org_A"),
      ),
    ).rejects.toThrow("canceled");

    state.billing.org_A.status = "active";
    state.billing.org_A.plan_id = "free";
    const downgradedImport = await billingAllowsImport(
      env,
      tenant("org_A"),
      "pro",
    );
    expect(downgradedImport.ok).toBe(false);
    await expect(
      ensureBillingActive(
        env,
        {
          envelope: {},
          reportId: "report-2",
          requiredPlanId: "pro",
        } as any,
        tenant("org_A"),
      ),
    ).rejects.toThrow("downgraded");
  });
});

class FakeStorage {
  map = new Map<string, any>();
  async get(key: string) {
    return this.map.get(key);
  }
  async put(key: string, value: any) {
    this.map.set(key, value);
  }
}

class Serializer {
  blocked = false;
  queue: Array<() => void> = [];
  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.blocked) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.blocked = true;
    try {
      return await fn();
    } finally {
      this.blocked = false;
      this.queue.shift()?.();
    }
  }
}

describe("company usage concurrency", () => {
  it("allows exactly the plan limit under 20 concurrent calls", async () => {
    const object = Object.create(UserState.prototype) as any;
    object.ctx = { storage: new FakeStorage() };
    const serializer = new Serializer();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        serializer.run(() => object.checkAndConsumeToolCall(10)),
      ),
    );
    expect(results.filter((result: any) => result.allowed)).toHaveLength(10);
    expect(results.filter((result: any) => !result.allowed)).toHaveLength(10);
    expect(
      results
        .filter((result: any) => result.allowed)
        .map((result: any) => result.used)
        .sort((a: number, b: number) => a - b),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe("billing widget and high-cost confirmation", () => {
  it("ships a non-empty plan widget with a working shell", () => {
    expect(PLAN_WIDGET_URI).toBe("ui://stockroom/plan.html");
    expect(PLAN_HTML.length).toBeGreaterThan(20_000);
    expect(PLAN_HTML).toContain('id="root"');
    expect(PLAN_HTML).toContain("Widget error:");
  });

  it("returns private plan and usage data from get_my_plan", async () => {
    const { db } = makeNeon({ orgs: ["org_A"] });
    const env = {
      DB: makeD1({ org_A: "shared" }),
      database: db,
      USER_STATE: {
        idFromName: () => "id",
        get: () => ({
          getUsageSnapshot: async () => ({
            month: "2026-12",
            toolCalls: 7,
            reportRuns: 1,
            updatedAt: Date.now(),
          }),
        }),
      },
      BETTER_AUTH_URL: "https://learn-mcp-step-20.example.workers.dev",
    } as any;
    const result = await readMyPlan(env, tenant("org_A"));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      planId: "free",
      status: "active",
      toolCalls: 7,
      toolCallLimit: 60,
      reportRuns: 1,
      reportRunLimit: 2,
      cacheScope: "private",
    });
  });

  it("uses form-mode elicitation with a sealed state for high-cost work", async () => {
    const env = {
      BETTER_AUTH_SECRET: "local-test-secret-at-least-32-characters-long",
      CONFIRMATION_SECRET: "local-test-confirmation-secret-long-enough",
    } as any;
    const codec = createConfirmationCodec(env);
    const principal = tenant("org_A");
    const args = { year: 2026 };
    const ctx = {
      http: {
        authInfo: { extra: { orgId: principal.orgId, userId: principal.userId } },
      },
      mcpReq: {
        requestState: () => undefined,
        inputResponses: undefined,
        envelope: {
          "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
        },
      },
    } as any;

    const first = await confirmCostlyAction({
      codec,
      ctx,
      principal,
      tool: "start_sales_report",
      args,
      word: "RUN",
      message:
        "This consumes 1 of 2 report runs (50% of the monthly allowance).",
    });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    const requested = first.result as any;
    expect(requested.inputRequests.confirm).toBeTruthy();
    expect(requested.requestState).toBeTruthy();
    expect(JSON.stringify(requested)).toContain("Type RUN to confirm.");

    const decoded = await codec.verify(requested.requestState, ctx);
    const retry = {
      ...ctx,
      mcpReq: {
        ...ctx.mcpReq,
        requestState: () => decoded,
        inputResponses: {
          confirm: { action: "accept", content: { confirm: "RUN" } },
        },
      },
    } as any;
    const accepted = await confirmCostlyAction({
      codec,
      ctx: retry,
      principal,
      tool: "start_sales_report",
      args,
      word: "RUN",
      message: "This consumes 1 of 2 report runs.",
    });
    expect(accepted.ok).toBe(true);

    const otherUserCtx = {
      ...ctx,
      http: {
        authInfo: {
          extra: { orgId: principal.orgId, userId: "user-someone-else" },
        },
      },
      mcpReq: {
        ...ctx.mcpReq,
        requestState: () => undefined,
        inputResponses: undefined,
      },
    } as any;
    const stolen = await confirmCostlyAction({
      codec,
      ctx: otherUserCtx,
      principal: { ...principal, userId: "user-someone-else" },
      tool: "start_sales_report",
      args: { ...args, confirmationToken: requested.requestState },
      word: "RUN",
      message: "This consumes 1 of 2 report runs.",
    });
    expect(stolen.ok).toBe(false);
  });
});
