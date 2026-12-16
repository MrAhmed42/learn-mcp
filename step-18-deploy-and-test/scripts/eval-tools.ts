import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Step 17 eval runner: asks a real Claude model to answer each realistic
 * prompt with the Stockroom MCP server attached through the Claude API's MCP
 * connector, then checks which tool it called and with which arguments.
 *
 * Usage:
 *   npm run evals -- --dry-run        # validate the eval file, no API call
 *   npm run evals                     # run all cases (needs ANTHROPIC_API_KEY)
 *   npm run evals -- --limit 5        # run the first 5 cases
 *   npm run evals -- --case orders-list
 *
 * The server must be reachable and the token (if any) in EVAL_MCP_AUTH_TOKEN
 * must be an OAuth access token for a Stockroom company.
 */

interface Expected {
  tool: string;
  arguments?: Record<string, unknown>;
  widget?: string | null;
}

interface EvalCase {
  id: string;
  persona: string;
  prompt: string;
  expected: Expected;
}

interface EvalFile {
  description?: string;
  model?: string;
  cases: EvalCase[];
}

interface ToolUse {
  name: string;
  input: Record<string, unknown>;
  serverName?: string;
}

interface CaseResult {
  id: string;
  persona: string;
  prompt: string;
  expectedTool: string;
  expectedArguments: Record<string, unknown>;
  expectedWidget: string | null;
  actualTools: string[];
  actualArguments: Record<string, unknown> | null;
  pass: boolean;
  reason: string;
  durationMs: number;
}

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const evalPath = join(projectRoot, "evals", "tool-selection.json");
const resultsDir = join(projectRoot, "evals", "results");
const resultsPath = join(projectRoot, "evals", "RESULTS.md");

async function readDevVarsValue(name: string): Promise<string | undefined> {
  try {
    const text = await readFile(join(projectRoot, ".dev.vars"), "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const equals = line.indexOf("=");
      if (equals === -1) continue;
      if (line.slice(0, equals).trim() !== name) continue;
      return line.slice(equals + 1).trim().replace(/^["']+|["']+$/g, "");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function resolveValue(name: string): Promise<string | undefined> {
  return process.env[name]?.trim() || readDevVarsValue(name);
}

function readArg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1).trim() || undefined;
  const index = args.indexOf(name);
  if (index !== -1) {
    const value = args[index + 1]?.trim();
    if (value && !value.startsWith("--")) return value;
  }
  return undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.slice(2).includes(name);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function present(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function sameValue(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "number" && typeof actual === "string") {
    return Number(actual) === expected;
  }
  if (typeof expected === "number" && typeof actual === "number") {
    return expected === actual;
  }
  if (typeof expected === "string" && typeof actual === "string") {
    return expected.trim().toLowerCase() === actual.trim().toLowerCase();
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    return expected.every((item) =>
      actual.some((candidate) =>
        item && typeof item === "object"
          ? JSON.stringify(item) === JSON.stringify(candidate)
          : sameValue(item, candidate),
      ),
    );
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return matchArguments(
      expected as Record<string, unknown>,
      actual as Record<string, unknown>,
    ).pass;
  }
  return expected === actual;
}

function matchArguments(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
): { pass: boolean; reason: string } {
  for (const [key, value] of Object.entries(expected)) {
    if (value === "*") {
      if (!present(actual[key])) return { pass: false, reason: `missing argument ${key}` };
      continue;
    }
    if (!(key in actual)) return { pass: false, reason: `missing argument ${key}` };
    if (!sameValue(value, actual[key])) {
      return {
        pass: false,
        reason: `argument ${key} was ${JSON.stringify(actual[key])}, expected ${JSON.stringify(value)}`,
      };
    }
  }
  return { pass: true, reason: "arguments match" };
}

function widgetFor(tool: string): string | null {
  const known: Record<string, string | null> = {
    list_orders: "ui://stockroom/orders-table.html",
    get_sales_summary: "ui://stockroom/sales-chart.html",
    create_order: "ui://stockroom/order-form.html",
    open_order_form: "ui://stockroom/order-form.html",
    generate_sales_report: "ui://stockroom/task-status.html",
  };
  return known[tool] ?? null;
}

function validate(evalFile: EvalFile): string[] {
  const errors: string[] = [];
  if (!Array.isArray(evalFile.cases)) return ["cases must be an array"];
  if (evalFile.cases.length !== 30) {
    errors.push(`expected exactly 30 cases, found ${evalFile.cases.length}`);
  }
  const ids = new Set<string>();
  for (const [index, item] of evalFile.cases.entries()) {
    if (!item || typeof item !== "object") {
      errors.push(`case ${index} is not an object`);
      continue;
    }
    if (!item.id || typeof item.id !== "string") errors.push(`case ${index} has no id`);
    else if (ids.has(item.id)) errors.push(`duplicate id ${item.id}`);
    else ids.add(item.id);
    if (!item.prompt || typeof item.prompt !== "string") errors.push(`case ${item.id ?? index} has no prompt`);
    if (!item.expected?.tool) errors.push(`case ${item.id ?? index} has no expected.tool`);
  }
  return errors;
}

function summaryTable(results: CaseResult[]): string {
  const rows = results.map(
    (result) =>
      `| ${result.id} | ${result.expectedTool} | ${result.expectedWidget ?? "—"} | ${result.actualTools.join(", ") || "—"} | ${result.pass ? "pass" : "fail"} | ${result.reason} |`,
  );
  return [
    "| Case | Expected tool | Widget | Actual tool | Result | Notes |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

async function writeResults(results: CaseResult[], model: string): Promise<void> {
  await mkdir(resultsDir, { recursive: true });
  const passed = results.filter((result) => result.pass).length;
  const total = results.length;
  const generatedAt = new Date().toISOString();
  const durationMs = results.reduce((sum, result) => sum + result.durationMs, 0);

  const payload = {
    generatedAt,
    model,
    server: process.env.EVAL_MCP_SERVER_URL ?? "unknown",
    passed,
    total,
    passRate: total === 0 ? 0 : Math.round((passed / total) * 1000) / 1000,
    durationMs,
    results,
  };
  await writeFile(
    join(resultsDir, "automated-latest.json"),
    `${JSON.stringify(payload, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(resultsDir, "automated-latest.md"),
    [
      `# Automated eval results`,
      "",
      `- Generated: ${generatedAt}`,
      `- Model: ${model}`,
      `- Server: ${payload.server}`,
      `- Passed: ${passed}/${total}`,
      "",
      summaryTable(results),
      "",
    ].join("\n"),
    "utf8",
  );

  const section = [
    `## Automated run (Claude API + MCP connector)`,
    "",
    `Generated ${generatedAt} with \`${model}\`: **${passed}/${total} passed**.`,
    "",
    summaryTable(results),
    "",
  ].join("\n");

  try {
    const current = await readFile(resultsPath, "utf8");
    const marker = /<!-- automated:start -->[\s\S]*?<!-- automated:end -->/;
    if (marker.test(current)) {
      await writeFile(
        resultsPath,
        current.replace(marker, `<!-- automated:start -->\n${section}\n<!-- automated:end -->`),
        "utf8",
      );
    }
  } catch {
    // RESULTS.md is optional; the timestamped files above are the source of truth.
  }
}

async function callClaude(
  apiKey: string,
  model: string,
  serverUrl: string,
  token: string | undefined,
  prompt: string,
): Promise<ToolUse[]> {
  const beta = (await resolveValue("ANTHROPIC_MCP_BETA")) || "mcp-client-2025-04-04";
  const body = {
    model,
    max_tokens: 1024,
    messages: [{ role: "user", content: prompt }],
    mcp_servers: [
      {
        type: "url",
        url: serverUrl,
        name: "stockroom",
        ...(token ? { authorization_token: token } : {}),
      },
    ],
  };
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": beta,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Claude API returned ${response.status}: ${text.slice(0, 500)}`);
  }
  const data = (await response.json()) as { content?: Array<Record<string, unknown>> };
  const uses: ToolUse[] = [];
  for (const block of data.content ?? []) {
    const type = typeof block.type === "string" ? block.type : "";
    if (type !== "mcp_tool_use" && type !== "tool_use") continue;
    const name = typeof block.name === "string" ? block.name : "";
    if (!name) continue;
    uses.push({
      name,
      input: asObject(block.input),
      serverName: typeof block.server_name === "string" ? block.server_name : undefined,
    });
  }
  return uses;
}

async function main(): Promise<void> {
  const evalFile = JSON.parse(await readFile(evalPath, "utf8")) as EvalFile;
  const errors = validate(evalFile);
  if (errors.length > 0) {
    console.error("Eval file is invalid:");
    for (const error of errors) console.error(`  - ${error}`);
    process.exitCode = 1;
    return;
  }

  const cases = evalFile.cases.filter((item) => {
    const only = readArg("--case");
    return only ? item.id === only : true;
  });
  const limit = Number(readArg("--limit") ?? cases.length);
  const selected = cases.slice(0, Number.isFinite(limit) ? limit : cases.length);

  if (hasFlag("--dry-run")) {
    console.log(`Validated ${evalFile.cases.length} eval cases (${selected.length} selected).`);
    console.log("| Case | Tool | Widget |");
    console.log("| --- | --- | --- |");
    for (const item of selected) {
      console.log(`| ${item.id} | ${item.expected.tool} | ${item.expected.widget ?? "—"} |`);
    }
    return;
  }

  const apiKey = await resolveValue("ANTHROPIC_API_KEY");
  if (!apiKey) {
    console.error(
      "ANTHROPIC_API_KEY is not set. Add it to .dev.vars or the environment, or run with --dry-run.",
    );
    process.exitCode = 2;
    return;
  }
  const model = (await resolveValue("EVAL_MODEL")) || evalFile.model || "claude-sonnet-4-5";
  const serverUrl =
    (await resolveValue("EVAL_MCP_SERVER_URL")) || `${(await resolveValue("BETTER_AUTH_URL")) ?? ""}/mcp`;
  if (!/^https?:\/\//.test(serverUrl)) {
    console.error("EVAL_MCP_SERVER_URL must be the deployed /mcp URL. Set it in .dev.vars.");
    process.exitCode = 2;
    return;
  }
  const token = await resolveValue("EVAL_MCP_AUTH_TOKEN");
  console.log(`Running ${selected.length} evals against ${serverUrl} with ${model}...`);

  const results: CaseResult[] = [];
  for (const item of selected) {
    const started = Date.now();
    let tools: ToolUse[] = [];
    let pass = false;
    let reason = "";
    try {
      tools = await callClaude(apiKey, model, serverUrl, token, item.prompt);
      const actual = tools[0];
      if (!actual) {
        reason = "no MCP tool call (model answered in text)";
      } else if (actual.name !== item.expected.tool) {
        reason = `called ${actual.name} instead`;
      } else {
        const match = matchArguments(item.expected.arguments ?? {}, actual.input);
        pass = match.pass;
        reason = match.reason;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    const actualArguments = tools[0]?.input ?? null;
    const result: CaseResult = {
      id: item.id,
      persona: item.persona,
      prompt: item.prompt,
      expectedTool: item.expected.tool,
      expectedArguments: item.expected.arguments ?? {},
      expectedWidget: item.expected.widget ?? widgetFor(item.expected.tool),
      actualTools: tools.map((tool) => tool.name),
      actualArguments,
      pass,
      reason,
      durationMs: Date.now() - started,
    };
    results.push(result);
    console.log(`${pass ? "PASS" : "FAIL"} ${item.id} (${result.expectedTool}${pass ? "" : ` — ${reason}`})`);
  }

  await writeResults(results, model);
  const passed = results.filter((result) => result.pass).length;
  console.log(`\n${passed}/${results.length} passed. Results written to evals/results/ and evals/RESULTS.md.`);
  if (passed !== results.length && !hasFlag("--allow-fail")) {
    process.exitCode = 1;
  }
}

await main();

