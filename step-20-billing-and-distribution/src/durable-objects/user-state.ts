/**
 * Per-user state for the Stockroom MCP server.
 *
 * A `UserState` Durable Object is created per signed-in user, named
 * `org:<orgId>:user:<userId>`. Because every request for one name reaches the
 * same object, its reads and writes are strongly consistent: two parallel tool
 * calls cannot both slip past the rate limit, and a draft order built over
 * several messages is never lost or half-updated.
 *
 * The /mcp handler stays stateless (`createMcpHandler`). The object holds the
 * application state behind the verified user ID, not an MCP session. Cloudflare
 * recommends exactly this split in the handler docs.
 */

import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "../tenant";

/** How many write-tool calls a user may make per window. */
export const WRITE_LIMIT = 20;
/** The length of the rate-limit window. */
export const WRITE_WINDOW_MS = 60_000;
/** A draft left untouched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_KEY = "draft";
const RATE_KEY = "rate";
const EVENT_SUBS_KEY = "event-subscriptions";
const THRESHOLD_EVENTS_KEY = "threshold-events";

const USAGE_KEY = 'usage';
function currentMonth(): string { return new Date().toISOString().slice(0,7); }


export const DEFAULT_EVENT_SUBSCRIPTIONS = [
  "order.created",
  "sales.threshold_reached",
] as const;

export interface DraftLine {
  productId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface DraftOrder {
  customerId: string;
  customerName: string;
  items: DraftLine[];
  /** Epoch milliseconds of the last change, used to expire stale drafts. */
  updatedAt: number;
}

export interface DraftView {
  draft: DraftOrder | null;
  lineCount: number;
  itemCount: number;
  total: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  /** Calls left in the current window (0 when the call was rejected). */
  remaining: number;
  /** For a rejected call, milliseconds until the window resets. */
  retryAfterMs: number;
  /** Epoch milliseconds when the current window resets. */
  resetAt: number;
}

interface RateLimitState {
  windowStart: number;
  count: number;
}

export interface AddLineInput {
  customerId: string;
  customerName: string;
  line: DraftLine;
}

export type AddLineResult =
  | { ok: true; view: DraftView }
  | {
      ok: false;
      reason: "customer_conflict";
      currentCustomerId: string;
      currentCustomerName: string;
    };

export interface EventSubscriptions {
  events: string[];
  updatedAt: number;
}

export interface ThresholdEventRecord {
  month: string;
  threshold: number;
  eventId: string;
  sentAt: number;
}

export interface UsageSnapshot {
  month: string;
  toolCalls: number;
  reportRuns: number;
  updatedAt: number;
}

export interface UsageDecision {
  allowed: boolean;
  month: string;
  used: number;
  limit: number;
  remaining: number;
}


function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function draftView(draft: DraftOrder | null): DraftView {
  const items = draft?.items ?? [];
  return {
    draft,
    lineCount: items.length,
    itemCount: items.reduce((sum, line) => sum + line.quantity, 0),
    total: roundMoney(items.reduce((sum, line) => sum + line.lineTotal, 0)),
  };
}

/**
 * The Durable Object class. Public async methods are callable over RPC from the
 * tool handlers; each call runs on the single instance responsible for that
 * user, so the read-modify-write in `addLine` and `checkRateLimit` is serialized.
 */
export class UserState extends DurableObject<Env> {
  /**
   * Counts one write-tool call for the user. Returns whether the call is
   * allowed and, when it is not, how long to wait before trying again.
   */
  async checkRateLimit(
    limit: number = WRITE_LIMIT,
    windowMs: number = WRITE_WINDOW_MS,
  ): Promise<RateLimitDecision> {
    const now = Date.now();
    const state = (await this.ctx.storage.get<RateLimitState>(RATE_KEY)) ?? {
      windowStart: now,
      count: 0,
    };

    // Start a fresh window once the old one has elapsed.
    if (now - state.windowStart >= windowMs) {
      state.windowStart = now;
      state.count = 0;
    }

    const resetAt = state.windowStart + windowMs;

    if (state.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterMs: Math.max(0, resetAt - now),
        resetAt,
      };
    }

    state.count += 1;
    await this.ctx.storage.put(RATE_KEY, state);

    return {
      allowed: true,
      limit,
      remaining: limit - state.count,
      retryAfterMs: 0,
      resetAt,
    };
  }

  /** Returns the current draft as a display-ready view. Read-only. */
  async viewDraft(): Promise<DraftView> {
    const draft = (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
    return draftView(draft);
  }

  /** Returns the raw draft, used by `submit_draft` before it creates the order. */
  async getDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
  }

  /**
   * Adds one validated line to the draft. If the same product is already in the
   * draft, its quantity is increased instead of creating a duplicate line.
   *
   * An order has exactly one customer, so adding a product for a different
   * customer is refused; the caller must clear the draft first.
   */
  async addLine(input: AddLineInput): Promise<AddLineResult> {
    const now = Date.now();
    const existing = (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;

    if (
      existing &&
      existing.items.length > 0 &&
      existing.customerId !== input.customerId
    ) {
      return {
        ok: false,
        reason: "customer_conflict",
        currentCustomerId: existing.customerId,
        currentCustomerName: existing.customerName,
      };
    }

    const items = existing ? [...existing.items] : [];
    const index = items.findIndex(
      (line) => line.productId === input.line.productId,
    );

    if (index === -1) {
      items.push({ ...input.line });
    } else {
      const current = items[index];
      const quantity = current.quantity + input.line.quantity;
      items[index] = {
        ...current,
        quantity,
        lineTotal: roundMoney(current.unitPrice * quantity),
      };
    }

    const draft: DraftOrder = {
      customerId: input.customerId,
      customerName: input.customerName,
      items,
      updatedAt: now,
    };
    await this.ctx.storage.put(DRAFT_KEY, draft);
    // Extend the expiry every time the draft changes: a draft left untouched
    // for 24 hours is cleared by `alarm`.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);

    return { ok: true, view: draftView(draft) };
  }

  /** Removes the draft and cancels the clean-up alarm. */
  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Runs when the object's alarm fires. The alarm is used only to expire stale
   * drafts; if the draft changed since the alarm was scheduled, reschedule it.
   */
  async alarm(): Promise<void> {
    const draft = (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
    if (!draft) {
      return;
    }

    const expiresAt = draft.updatedAt + DRAFT_TTL_MS;
    const now = Date.now();
    if (now >= expiresAt) {
      await this.ctx.storage.delete(DRAFT_KEY);
      return;
    }

    await this.ctx.storage.setAlarm(expiresAt);
  }

  /** Returns the user's event subscriptions (defaults to both sales events). */
  async getEventSubscriptions(): Promise<EventSubscriptions> {
    const stored = await this.ctx.storage.get<EventSubscriptions>(EVENT_SUBS_KEY);
    if (stored && Array.isArray(stored.events)) return stored;
    return { events: [...DEFAULT_EVENT_SUBSCRIPTIONS], updatedAt: Date.now() };
  }

  /** Replaces the user's event subscriptions. */
  async setEventSubscriptions(events: string[]): Promise<EventSubscriptions> {
    const unique = [...new Set(events.filter((e) => typeof e === "string" && e.trim() !== ""))].sort();
    const next: EventSubscriptions = { events: unique, updatedAt: Date.now() };
    await this.ctx.storage.put(EVENT_SUBS_KEY, next);
    return next;
  }

  /** Records a threshold event if this month+threshold was not already sent. */
  async noteThresholdEvent(month: string, threshold: number, eventId: string): Promise<boolean> {
    const key = `${THRESHOLD_EVENTS_KEY}:${month}:${String(threshold)}`;
    const existing = await this.ctx.storage.get<ThresholdEventRecord>(key);
    if (existing) return false;
    await this.ctx.storage.put(key, { month, threshold, eventId, sentAt: Date.now() });
    return true;
  }

  async getUsage(): Promise<UsageSnapshot> {
    const month = currentMonth();
    const stored = await this.ctx.storage.get<UsageSnapshot>(USAGE_KEY);
    if (!stored || stored.month !== month) {
      return { month, toolCalls: 0, reportRuns: 0, updatedAt: Date.now() };
    }
    return stored;
  }

  /**
   * Atomically checks and consumes one tool-call unit for the company's month.
   * Serialized by the Durable Object's single-threaded execution model.
   */
  async checkAndConsumeToolCall(limit: number): Promise<UsageDecision> {
    const month = currentMonth();
    const stored = await this.ctx.storage.get<UsageSnapshot>(USAGE_KEY);
    const current: UsageSnapshot = (!stored || stored.month !== month)
      ? { month, toolCalls: 0, reportRuns: 0, updatedAt: Date.now() }
      : stored;
    if (current.toolCalls >= limit) {
      return { allowed: false, month, used: current.toolCalls, limit, remaining: 0 };
    }
    current.toolCalls += 1;
    current.updatedAt = Date.now();
    await this.ctx.storage.put(USAGE_KEY, current);
    return { allowed: true, month, used: current.toolCalls, limit, remaining: Math.max(0, limit - current.toolCalls) };
  }

  async consumeReportRun(limit: number): Promise<UsageDecision & { kind: "report" }> {
    const month = currentMonth();
    const stored = await this.ctx.storage.get<UsageSnapshot>(USAGE_KEY);
    const current: UsageSnapshot = (!stored || stored.month !== month)
      ? { month, toolCalls: 0, reportRuns: 0, updatedAt: Date.now() }
      : stored;
    if (current.reportRuns >= limit) {
      return { allowed: false, month, used: current.reportRuns, limit, remaining: 0, kind: "report" };
    }
    current.reportRuns += 1;
    current.updatedAt = Date.now();
    await this.ctx.storage.put(USAGE_KEY, current);
    return { allowed: true, month, used: current.reportRuns, limit, remaining: Math.max(0, limit - current.reportRuns), kind: "report" };
  }

  async getUsageSnapshot(): Promise<UsageSnapshot> {
    return this.getUsage();
  }
}

/**
 * The object name for a user. Built only from the verified company and user
 * IDs, never from tool input, so two users cannot resolve to the same object and
 * the same user ID in two companies gets two different objects.
 */
export function userStateObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
): string {
  if (!tenant.userId) {
    throw new Error("The tenant context is missing a user.");
  }
  return tenantObjectName(tenant, `user:${tenant.userId}`);
}

export interface UserStateEnv {
  USER_STATE: DurableObjectNamespace<UserState>;
}

/** Returns the signed-in user's Durable Object stub. */
export function getUserState(
  env: UserStateEnv,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const id = env.USER_STATE.idFromName(userStateObjectName(tenant));
  return env.USER_STATE.get(id);
}

/** The per-company Durable Object name. Used for plan usage counting (named by company ID only). */
export function companyStateObjectName(tenant: Pick<TenantContext, "orgId">): string {
  return tenantObjectName(tenant);
}

export function getCompanyState(
  env: UserStateEnv,
  tenant: Pick<TenantContext, "orgId">,
): DurableObjectStub<UserState> {
  const id = env.USER_STATE.idFromName(companyStateObjectName(tenant));
  return env.USER_STATE.get(id);
}
