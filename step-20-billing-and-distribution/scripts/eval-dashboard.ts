import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Expected = { tool: string; arguments?: Record<string, unknown>; widget?: string | null };
type Case = { id: string; persona: string; prompt: string; expected: Expected };
type EvalFile = { description?: string; model?: string; cases: Case[] };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const path = join(root, "evals", "dashboard.json");
const raw = await readFile(path, "utf8");
const file = JSON.parse(raw) as EvalFile;
const cases = file.cases ?? [];
const intents = new Set<string>();
const errors: string[] = [];

if (cases.length < 20) errors.push(`expected at least 20 cases, got ${cases.length}`);
const ids = new Set<string>();
for (const entry of cases) {
  if (!entry.id || ids.has(entry.id)) errors.push(`duplicate or missing id: ${entry.id}`);
  ids.add(entry.id);
  if (!entry.prompt?.trim()) errors.push(`${entry.id}: missing prompt`);
  if (entry.expected?.tool !== "compose_dashboard") errors.push(`${entry.id}: expected tool must be compose_dashboard`);
  if (entry.expected?.widget !== "ui://stockroom/dashboard.html") errors.push(`${entry.id}: expected widget must be ui://stockroom/dashboard.html`);
  const intent = String(entry.expected?.arguments?.intent ?? "");
  if (!intent) errors.push(`${entry.id}: missing intent`);
  intents.add(intent);
}

const required = [
  "sales_overview","revenue_trend","top_products","top_customers","recent_orders",
  "draft_review","import_status","report_status","monthly_review","policy_lookup",
];
for (const intent of required) {
  if (!intents.has(intent)) errors.push(`missing intent coverage: ${intent}`);
}

console.log(`dashboard eval cases: ${cases.length}`);
console.log(`intents covered: ${[...intents].sort().join(", ")}`);
if (errors.length > 0) {
  console.error("dashboard eval mapping invalid:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log("dashboard eval mapping: OK");
