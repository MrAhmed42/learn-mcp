/**
 * Request-scoped tenant context.
 *
 * The company, user, role and tier are resolved once per request from the
 * verified token and the live D1 membership and routing rows. Tools, resources,
 * prompts and background handlers receive this context instead of trusting any
 * company or user ID supplied by the model.
 */

export const TENANT_TIERS = ["shared", "enterprise"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export const DATABASE_BINDINGS = [
  "HYPERDRIVE",
  "HYPERDRIVE_ENTERPRISE",
] as const;
export type DatabaseBindingName = (typeof DATABASE_BINDINGS)[number];

/** The one tenant context every request-scoped handler receives. */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: TenantTier;
}

/** The resolved context plus the display name used in tool output. */
export interface ResolvedTenant extends TenantContext {
  organizationName: string;
}

/** The tenant identity carried by queue messages, Workflow runs, tasks and events. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export class TenantResolutionError extends Error {
  constructor(
    readonly code: "invalid_token" | "membership" | "routing" | "configuration",
    message: string,
  ) {
    super(message);
    this.name = "TenantResolutionError";
  }
}

export class TenantEnvelopeError extends Error {
  constructor(message = "Invalid tenant envelope.") {
    super(message);
    this.name = "TenantEnvelopeError";
  }
}

const MAX_ID_LENGTH = 128;
const MAX_ROLE_LENGTH = 64;
const MAX_REQUEST_ID_LENGTH = 128;

/** The allowlisted database binding for each tier. */
export const BINDING_BY_TIER: Readonly<Record<TenantTier, DatabaseBindingName>> =
  Object.freeze({
    shared: "HYPERDRIVE",
    enterprise: "HYPERDRIVE_ENTERPRISE",
  });

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function assertOrgId(orgId: unknown): asserts orgId is string {
  if (!isNonEmptyString(orgId, MAX_ID_LENGTH)) {
    throw new Error("Tenant orgId must be a non-empty string.");
  }
}

export function isTenantTier(value: unknown): value is TenantTier {
  return (
    typeof value === "string" &&
    (TENANT_TIERS as readonly string[]).includes(value)
  );
}

export function isDatabaseBindingName(
  value: unknown,
): value is DatabaseBindingName {
  return (
    typeof value === "string" &&
    (DATABASE_BINDINGS as readonly string[]).includes(value)
  );
}

/**
 * Builds a tenant-scoped KV/cache key such as `org:org_123:settings`.
 * Parts may not contain `:`, so `tenantKey(ctx, "a", "b")` and
 * `tenantKey(ctx, "a:b")` cannot produce the same key by accident.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  assertOrgId(ctx.orgId);

  if (parts.length === 0) return `org:${ctx.orgId}`;

  for (const part of parts) {
    if (!isNonEmptyString(part, MAX_ID_LENGTH) || part.includes(":")) {
      throw new Error(
        "Tenant key parts must be non-empty strings without colons.",
      );
    }
  }

  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * Builds a tenant-prefixed Durable Object name, with an optional scope such as
 * `drafts:user_123`. The company prefix is always present.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId">,
  scope?: string,
): string {
  assertOrgId(ctx.orgId);

  if (scope === undefined) return `org:${ctx.orgId}`;
  if (!isNonEmptyString(scope, MAX_REQUEST_ID_LENGTH)) {
    throw new Error("Tenant object scope must be a non-empty string.");
  }

  return `org:${ctx.orgId}:${scope}`;
}

/** Creates the envelope background work carries and later re-checks. */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  if (!isNonEmptyString(ctx.orgId, MAX_ID_LENGTH)) {
    throw new TenantEnvelopeError("Tenant envelope orgId is invalid.");
  }
  if (!isNonEmptyString(ctx.userId, MAX_ID_LENGTH)) {
    throw new TenantEnvelopeError("Tenant envelope userId is invalid.");
  }
  if (!isNonEmptyString(requestId, MAX_REQUEST_ID_LENGTH)) {
    throw new TenantEnvelopeError("Tenant envelope requestId is invalid.");
  }

  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

/**
 * Validates an untrusted envelope shape. A valid envelope only proves which
 * company and user the work claims to act for; the handler must still re-check
 * membership and role before doing anything consequential.
 */
export function isTenantEnvelope(value: unknown): value is TenantEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.every(
      (key) => key === "orgId" || key === "userId" || key === "requestId",
    )
  ) {
    return false;
  }

  return (
    isNonEmptyString(record.orgId, MAX_ID_LENGTH) &&
    isNonEmptyString(record.userId, MAX_ID_LENGTH) &&
    isNonEmptyString(record.requestId, MAX_REQUEST_ID_LENGTH)
  );
}

export function assertTenantEnvelope(value: unknown): TenantEnvelope {
  if (!isTenantEnvelope(value)) {
    throw new TenantEnvelopeError();
  }
  return value;
}

interface TenantRow {
  role: string;
  organizationName: string;
  tier: string;
  databaseBinding: string;
}

export interface TenantResolverEnv {
  DB: D1Database;
}

/**
 * Validates the verified token's `sub` and `org_id`, then re-checks the live
 * membership, current role and tenant routing in D1 on every request. A removal
 * or demotion therefore takes effect on the next call, even if the token is
 * still unexpired.
 */
export async function resolveTenant(
  env: TenantResolverEnv,
  claims: Record<string, unknown>,
): Promise<ResolvedTenant> {
  const userId = claims.sub;
  const orgId = claims.org_id;

  if (
    !isNonEmptyString(userId, MAX_ID_LENGTH) ||
    !isNonEmptyString(orgId, MAX_ID_LENGTH)
  ) {
    throw new TenantResolutionError(
      "invalid_token",
      "The access token is missing a user or company subject.",
    );
  }

  let row: TenantRow | null;
  try {
    row = await env.DB.prepare(
      `SELECT m."role" AS role,
              o."name" AS organizationName,
              t."tier" AS tier,
              t."database_binding" AS databaseBinding
         FROM "member" m
         JOIN "organization" o ON o."id" = m."organizationId"
         JOIN tenant_routing t ON t."org_id" = m."organizationId"
        WHERE m."userId" = ? AND m."organizationId" = ?
        LIMIT 1`,
    )
      .bind(userId, orgId)
      .first<TenantRow>();
  } catch {
    throw new TenantResolutionError(
      "configuration",
      "The tenant registry could not be read.",
    );
  }

  if (!row) {
    throw new TenantResolutionError(
      "membership",
      "The user is no longer an active member of this company.",
    );
  }

  if (!isNonEmptyString(row.role, MAX_ROLE_LENGTH)) {
    throw new TenantResolutionError(
      "configuration",
      "The company membership has an invalid role.",
    );
  }

  if (!isTenantTier(row.tier)) {
    throw new TenantResolutionError(
      "configuration",
      "The company has an invalid tenant tier.",
    );
  }

  if (!isDatabaseBindingName(row.databaseBinding)) {
    throw new TenantResolutionError(
      "configuration",
      "The company has an invalid database binding.",
    );
  }

  if (BINDING_BY_TIER[row.tier] !== row.databaseBinding) {
    throw new TenantResolutionError(
      "configuration",
      "The company's tier and database binding do not match.",
    );
  }

  return {
    orgId,
    userId,
    role: row.role,
    tier: row.tier,
    organizationName: row.organizationName,
  };
}
