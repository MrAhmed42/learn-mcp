import { Client } from "pg";

export interface DatabaseEnv {
  // Hyperdrive supplies the pooled connection string at run time. The Worker
  // never reads DATABASE_URL; that owner URL is only for offline scripts.
  HYPERDRIVE?: { connectionString?: string };
  // Injected by unit tests so the fixed SQL can run against a recorder instead
  // of a live Neon branch. It always stands in for the tenant session, so the
  // BEGIN/set_config/COMMIT/ROLLBACK lifecycle can be asserted without a network.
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
  constructor() {
    super("HYPERDRIVE is not configured.");
    this.name = "DatabaseConfigError";
  }
}

export class RecordNotFoundError extends Error {
  constructor() {
    super("Customer or product not found.");
    this.name = "RecordNotFoundError";
  }
}

const SET_TENANT_SQL =
  "SELECT set_config('app.tenant_id', $1, true)";

async function openSession(env: DatabaseEnv): Promise<Queryable> {
  if (env.database) return env.database;

  const connectionString = env.HYPERDRIVE?.connectionString?.trim();
  if (!connectionString) throw new DatabaseConfigError();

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

/**
 * Runs `fn` inside one transaction with the caller's company set locally.
 *
 * The company context is `set_config(..., true)`, so it lasts only for this
 * transaction and row-level security applies to every statement the callback
 * runs. The client is always closed, and a thrown error rolls the work back.
 */
export async function forTenant<T>(
  env: DatabaseEnv,
  orgId: string,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  const session = await openSession(env);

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
