import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import { embed, toVectorLiteral, type EmbeddingEnv } from "../src/embeddings.ts";
import { POLICY_SEARCH_SQL, DEFAULT_POLICY_LIMIT } from "../src/retrieval-config.ts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const devVarsPath = join(projectRoot, ".dev.vars");

async function readDevVarsValue(name: string): Promise<string | undefined> {
  try {
    const text = await readFile(devVarsPath, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const equals = line.indexOf("=");
      if (equals === -1) continue;
      if (line.slice(0, equals).trim() !== name) continue;
      return line.slice(equals + 1).trim().replace(/^["']+|["']+$/g, "");
    }
  } catch { return undefined; }
  return undefined;
}
async function resolveValue(name: string): Promise<string | undefined> {
  const fromEnvironment = process.env[name]?.trim();
  if (fromEnvironment) return fromEnvironment;
  return readDevVarsValue(name);
}
function readArg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1).trim() || undefined;
  const i = args.indexOf(name);
  if (i !== -1) { const v = args[i + 1]?.trim(); if (v && !v.startsWith("--")) return v; }
  return undefined;
}

async function runExplain(databaseUrl: string, orgId: string, question: string, embeddingEnv: EmbeddingEnv, mode: "seq" | "indexed") {
  const [vector] = await embed([question], embeddingEnv);
  if (!vector) throw new Error("No embedding.");
  const sql = neon(databaseUrl);
  // Force planner choices to demonstrate both plans without mutating schema.
  const setup = mode === "seq"
    ? [sql`SET LOCAL enable_indexscan = off`, sql`SET LOCAL enable_bitmapscan = off`]
    : [sql`SET LOCAL enable_seqscan = on`, sql`SET LOCAL enable_indexscan = on`, sql`SET LOCAL enable_bitmapscan = on`];

  const rows = await sql.transaction([
    sql`SELECT set_config('app.tenant_id', ${orgId}, true)`,
    ...setup,
    sql.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${POLICY_SEARCH_SQL}`, [orgId, toVectorLiteral(vector), DEFAULT_POLICY_LIMIT]),
  ]);
  const planRows = (rows[rows.length - 1] as Array<Record<string, unknown>>);
  return planRows.map((r) => String((r as any)["QUERY PLAN"] ?? Object.values(r)[0] ?? "")).join("\n");
}

async function main() {
  const orgA = readArg("--org-a") ?? (await resolveValue("POLICY_ORG_A"));
  const sharedUrl = await resolveValue("DATABASE_URL");
  if (!orgA || !sharedUrl) throw new Error("Need POLICY_ORG_A and DATABASE_URL (and CLOUDFLARE_ACCOUNT_ID/TOKEN or USE_TEST_EMBEDDER=true for the query vector)." );
  const embeddingEnv: EmbeddingEnv = {
    USE_TEST_EMBEDDER: (await resolveValue("USE_TEST_EMBEDDER")) ?? "true",
    CLOUDFLARE_ACCOUNT_ID: await resolveValue("CLOUDFLARE_ACCOUNT_ID"),
    CLOUDFLARE_API_TOKEN: await resolveValue("CLOUDFLARE_API_TOKEN"),
  };
  const question = "How much of a discount can I give without approval?";

  console.log("== BEFORE / tiny-table baseline (forced seq scan) ==");
  console.log(await runExplain(sharedUrl, orgA, question, embeddingEnv, "seq"));
  console.log("\n== AFTER / with HNSW index available ==");
  console.log(await runExplain(sharedUrl, orgA, question, embeddingEnv, "indexed"));
  console.log("\nNOTE: On small tables Postgres may still pick seq scan even with HNSW present; the forced seq-scan plan shows the baseline. On large tables the HNSW index scan wins (lower cost/latency) at the cost of approximate recall (tune hnsw.ef_search). RLS still filters by org_id.");
}

await main();

