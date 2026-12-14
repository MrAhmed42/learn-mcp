import { Client } from "pg";
import { withSpan } from "./observability";
import {
  BINDING_BY_TIER,
  isTenantTier,
  type DatabaseBindingName,
  type TenantContext,
} from "./tenant";

export interface HyperdriveBinding {
  // Hyperdrive supplies the pooled connection string at run time. The Worker
  // never reads DATABASE_URL; that owner URL is only for offline scripts.
  connectionString?: string;
}

export interface DatabaseEnv {
  /** Shared-tier companies: one Neon database with forced row-level security. */
  HYPERDRIVE?: HyperdriveBinding;
  /** Enterprise tier: the company's dedicated Neon database. */
  HYPERDRIVE_ENTERPRISE?: HyperdriveBinding;
  // Injected by unit tests so the fixed SQL can run against a recorder instead
  // of a live Neon branch. It stands in for whichever tier the context selects,
  // so the BEGIN/set_config/COMMIT/ROLLBACK lifecycle can be asserted without a
  // network.
  database?: Queryable;
}

// The tools only ever run the fixed, parameterized SQL this step ships with.
// Keeping that behind a small query interface lets tests inject a recorder.
export interface Queryable {
  query(
    queryWithPlaceholders: string,
    params?: unknown[],
  ): Promise<Record<string, unknown>[]>;
  close?(): Promise<void>;
}

export class DatabaseConfigError extends Error {
  constructor(message = "The business database is not configured.") {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

export class RecordNotFoundError extends Error {
  constructor() {
    super("Customer or product not found.");
    this.name = "RecordNotFoundError";
  }
}

export interface ResolvedDatabase {
  /** The allowlisted binding the request used. Tools never see this. */
  name: DatabaseBindingName;
  connectionString: string;
}

const SET_TENANT_SQL = "SELECT set_config('app.tenant_id', $1, true)";

/**
 * Maps a tenant context to its allowlisted Hyperdrive binding. This is the only
 * place tier names become binding names; tool handlers receive a transaction
 * and never learn which database served it.
 */
export function resolveDatabase(
  ctx: Pick<TenantContext, "tier">,
  env: DatabaseEnv,
): ResolvedDatabase {
  if (!isTenantTier(ctx.tier)) {
    throw new DatabaseConfigError("The tenant tier is not allowlisted.");
  }

  const name = BINDING_BY_TIER[ctx.tier];
  const connectionString = env[name]?.connectionString?.trim();
  if (!connectionString) {
    throw new DatabaseConfigError(
      `The ${name} database binding is not configured.`,
    );
  }

  return { name, connectionString };
}

async function openSession(connectionString: string): Promise<Queryable> {
  // One client per tool execution. pg talks to Hyperdrive through Cloudflare's
  // sockets binding, so the connection is pooled by Hyperdrive, not by us.
  const client = new Client({ connectionString });
  // pg-cloudflare closes its TCP socket while its background read loop is still
  // waiting, so the read rejects with "This socket has been closed" after a
  // normal client.end(). Failed queries still reject their own promises, so this
  // listener only keeps that teardown race from becoming an unhandled rejection.
  client.on("error", () => {});
  await client.connect();

  return {
    async query(queryWithPlaceholders, params = []) {
      const result = await client.query(queryWithPlaceholders, params);
      return result.rows as Record<string, unknown>[];
    },
    async close() {
      await client.end();
    },
  };
}

async function runTenantTransaction<T>(
  orgId: string,
  session: Queryable,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  if (typeof orgId !== "string" || orgId.trim() === "") {
    throw new DatabaseConfigError("The tenant context is missing a company.");
  }

  try {
    await session.query("BEGIN");
    await session.query(SET_TENANT_SQL, [orgId]);
    const result = await fn(session);
    await session.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await session.query("ROLLBACK");
    } catch {
      // The original error is the useful one; a failed rollback must not hide it.
    }
    throw error;
  } finally {
    try {
      await session.close?.();
    } catch {
      // A close failure must not turn a committed write into a retryable error.
    }
  }
}

/**
 * Runs `fn` inside one transaction on the database selected by the tenant tier,
 * with the caller's company set transaction-locally.
 *
 * The company context is `set_config(..., true)`, so it lasts only for this
 * transaction and row-level security applies to every statement the callback
 * runs. The client is always closed, and a thrown error rolls the work back.
 */
export async function withTenant<T>(
  ctx: TenantContext,
  env: DatabaseEnv,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  return withSpan(
    "db.tenant_transaction",
    async () => {
      if (!isTenantTier(ctx.tier)) {
        throw new DatabaseConfigError("The tenant tier is not allowlisted.");
      }

      if (env.database) {
        return runTenantTransaction(ctx.orgId, env.database, fn);
      }

      const target = resolveDatabase(ctx, env);
      const session = await openSession(target.connectionString);
      return runTenantTransaction(ctx.orgId, session, fn);
    },
    {
      "db.tier": ctx.tier,
      "tenant.org_id": ctx.orgId,
    },
  );
}

/**
 * Step 06 compatibility wrapper for code that only has an organization ID.
 * New request-scoped code should use `withTenant`, which also routes the
 * enterprise tier and carries the rest of the tenant context.
 */
export async function forTenant<T>(
  env: DatabaseEnv,
  orgId: string,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  return withSpan(
    "db.tenant_transaction",
    async () => {
      if (env.database) {
        return runTenantTransaction(orgId, env.database, fn);
      }

      const connectionString = env.HYPERDRIVE?.connectionString?.trim();
      if (!connectionString) throw new DatabaseConfigError();

      const session = await openSession(connectionString);
      return runTenantTransaction(orgId, session, fn);
    },
    { "db.tier": "shared", "tenant.org_id": orgId },
  );
}
