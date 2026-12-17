import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import { embed, toVectorLiteral, type EmbeddingEnv } from "../src/embeddings.ts";
import {
  POLICY_ABSTAIN_MESSAGE,
  POLICY_SEARCH_SQL,
  POLICY_SIMILARITY_THRESHOLD,
  DEFAULT_POLICY_LIMIT,
} from "../src/retrieval-config.ts";
import { COMPANY_A_POLICY, COMPANY_B_POLICY, splitNumberedRules } from "../src/policy-documents.ts";

type OrgKey = "company-a" | "company-b";
interface EvalCase { id: string; org: OrgKey; question: string; expected?: { document: string; line: number }; abstain?: boolean; }
interface EvalFile { thresholds: { foundInTop3: number; abstention: number }; cases: EvalCase[]; }
interface PassageRow { document: string; line: number; text: string; similarity: number; }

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
  const env = process.env[name]?.trim();
  if (env) return env;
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
function asNumber(value: unknown): number { const n = typeof value === "number" ? value : Number(value); return Number.isFinite(n) ? n : 0; }
function round4(n: number): number { return Math.round(n * 10000) / 10000; }
function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

async function searchLive(
  databaseUrl: string, orgId: string, question: string, embeddingEnv: EmbeddingEnv,
): Promise<PassageRow[]> {
  const [vector] = await embed([question], embeddingEnv);
  if (!vector) throw new Error("No embedding returned for question.");
  const sql = neon(databaseUrl);
  const rows = await sql.transaction([
    sql`SELECT set_config('app.tenant_id', ${orgId}, true)`,
    sql.query(POLICY_SEARCH_SQL, [orgId, toVectorLiteral(vector), DEFAULT_POLICY_LIMIT]),
  ]);
  const resultRows = (rows[1] as Array<Record<string, unknown>>) ?? [];
  return resultRows
    .map((row) => ({ document: String(row.document ?? ""), line: Math.trunc(asNumber(row.line)), text: String(row.text ?? ""), similarity: round4(asNumber(row.similarity)) }))
    .filter((p) => p.similarity >= POLICY_SIMILARITY_THRESHOLD);
}

// Offline/CI mode: rank the known fixtures in memory with the same embedding+threshold logic.
// This proves the eval harness, threshold, and deterministic embedder without needing Neon secrets.
async function searchOffline(org: OrgKey, question: string, embeddingEnv: EmbeddingEnv): Promise<PassageRow[]> {
  const fixture = org === "company-a" ? COMPANY_A_POLICY : COMPANY_B_POLICY;
  const rules = splitNumberedRules(fixture.content);
  const texts = [question, ...rules.map((r) => r.text)];
  const vectors = await embed(texts, embeddingEnv);
  const q = vectors[0];
  return rules
    .map((rule, i) => ({ document: fixture.document, line: rule.line, text: rule.text, similarity: round4(cosine(q, vectors[i + 1])) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, DEFAULT_POLICY_LIMIT)
    .filter((p) => p.similarity >= POLICY_SIMILARITY_THRESHOLD);
}

async function main(): Promise<void> {
  const evalFile = JSON.parse(await readFile(join(projectRoot, "evals", "retrieval.json"), "utf8")) as EvalFile;
  const useTest = (await resolveValue("USE_TEST_EMBEDDER")) ?? "true";
  const embeddingEnv: EmbeddingEnv = {
    USE_TEST_EMBEDDER: useTest,
    CLOUDFLARE_ACCOUNT_ID: await resolveValue("CLOUDFLARE_ACCOUNT_ID"),
    CLOUDFLARE_API_TOKEN: await resolveValue("CLOUDFLARE_API_TOKEN"),
  };

  const orgA = readArg("--org-a") ?? (await resolveValue("POLICY_ORG_A"));
  const orgB = readArg("--org-b") ?? (await resolveValue("POLICY_ORG_B"));
  const sharedUrl = await resolveValue("DATABASE_URL");
  const enterpriseUrl = (await resolveValue("ENTERPRISE_DATABASE_URL")) ?? sharedUrl;
  const companyBTier = ((await resolveValue("COMPANY_B_TIER")) ?? "enterprise").toLowerCase();
  const companyBUrl = companyBTier === "enterprise" ? (enterpriseUrl ?? sharedUrl) : sharedUrl;

  const live = Boolean(orgA && orgB && sharedUrl);
  const forcedOffline = process.argv.includes("--offline");
  const mode: "live" | "offline" = (live && !forcedOffline) ? "live" : "offline";

  console.log(`Retrieval eval mode=${mode} embedder=${useTest === "true" || useTest === "1" ? "deterministic-test" : "real-bge-m3"}`);
  console.log(`Threshold=${POLICY_SIMILARITY_THRESHOLD} topK=${DEFAULT_POLICY_LIMIT}`);
  if (mode === "offline") console.log("Note: offline mode scores the in-memory policy fixtures (no Neon). Set DATABASE_URL+POLICY_ORG_A+POLICY_ORG_B for live DB eval.");
  console.log("");

  const targetFor = (org: OrgKey) => org === "company-a"
    ? { orgId: orgA as string, databaseUrl: sharedUrl as string }
    : { orgId: orgB as string, databaseUrl: (companyBUrl as string) };

  let answerable = 0, foundTop3 = 0, offtopic = 0, abstainedCorrect = 0;
  const failures: string[] = [];

  for (const c of evalFile.cases) {
    const passages = mode === "live"
      ? await searchLive(targetFor(c.org).databaseUrl, targetFor(c.org).orgId, c.question, embeddingEnv)
      : await searchOffline(c.org, c.question, embeddingEnv);
    const top = passages[0];

    if (c.abstain) {
      offtopic += 1;
      const ok = passages.length === 0;
      if (ok) abstainedCorrect += 1; else failures.push(`${c.id}: expected abstain but got ${passages.map((p)=>`${p.document}:${p.line}@${p.similarity}`).join(", ")}`);
      console.log(`${ok ? "PASS" : "FAIL"} [abstain] ${c.id} (${c.org}) -> ${ok ? "abstained" : "NOT abstained"}`);
      continue;
    }

    answerable += 1;
    const expected = c.expected!;
    const hit = passages.some((p) => p.document === expected.document && p.line === expected.line);
    if (hit) foundTop3 += 1; else failures.push(`${c.id}: expected ${expected.document}:${expected.line} in top ${DEFAULT_POLICY_LIMIT}, got ${passages.map((p)=>`${p.document}:${p.line}@${p.similarity}`).join(", ") || "(none)"}`);
    const topStr = top ? `${top.document}:${top.line}@${top.similarity}` : "(none)";
    console.log(`${hit ? "PASS" : "FAIL"} [top3]    ${c.id} (${c.org}) -> top ${topStr}`);
  }

  const recall = answerable === 0 ? 1 : foundTop3 / answerable;
  const abstentionAcc = offtopic === 0 ? 1 : abstainedCorrect / offtopic;
  const minFoundArg = readArg("--min-found");
  const minAbstainArg = readArg("--min-abstain");
  const recallTarget = minFoundArg ? Number(minFoundArg) : evalFile.thresholds.foundInTop3;
  const abstainTarget = minAbstainArg ? Number(minAbstainArg) : evalFile.thresholds.abstention;
  const recallOk = recall + 1e-9 >= recallTarget;
  const abstainOk = abstentionAcc + 1e-9 >= abstainTarget;

  console.log("");
  console.log(`found-in-top-3: ${foundTop3}/${answerable} = ${(recall * 100).toFixed(1)}% (target >= ${(evalFile.thresholds.foundInTop3 * 100).toFixed(0)}%)`);
  console.log(`abstention:     ${abstainedCorrect}/${offtopic} = ${(abstentionAcc * 100).toFixed(1)}% (target >= ${(evalFile.thresholds.abstention * 100).toFixed(0)}%)`);

  if (!recallOk || !abstainOk) {
    console.log("\nFAILURES:"); for (const f of failures) console.log(`- ${f}`);
    console.log(`\n(Threshold ${POLICY_SIMILARITY_THRESHOLD} defined in src/retrieval-config.ts; tune with real-model eval before changing.)`);
    process.exitCode = 1;
  } else {
    console.log("\nOK: retrieval eval passed.");
  }
}

await main();
