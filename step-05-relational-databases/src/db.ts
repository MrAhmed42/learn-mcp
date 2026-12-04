import { neon } from "@neondatabase/serverless";

export interface DatabaseEnv {
  DATABASE_URL?: string;
}

// The tools only ever run the fixed, parameterized SQL this step ships with.
// Keeping that behind a small query interface lets tests inject a recorder
// without a live Neon branch.
export interface Queryable {
  query(
    queryWithPlaceholders: string,
    params?: unknown[],
  ): Promise<Record<string, unknown>[]>;
}

export type Database = ReturnType<typeof neon>;

export function getDatabase(env: DatabaseEnv): Queryable {
  const connectionString = env.DATABASE_URL?.trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();

  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured. Add it to .dev.vars for local development or set it with `wrangler secret put DATABASE_URL` before deploying.",
    );
  }

  return neon(connectionString) as unknown as Queryable;
}
