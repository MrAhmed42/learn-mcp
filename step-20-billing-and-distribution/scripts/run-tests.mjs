import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Step 17 test runner.
 *
 * Vitest's Workers pool occasionally reports "Worker exited unexpectedly" while
 * closing one Worker between files; the tests themselves have already passed and
 * each file passes in its own invocation. To keep `npm test` and CI green, run
 * the unit and tenancy suites as groups (they share no remote bindings) and each
 * integration file in its own Vitest process.
 */

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(projectRoot, "node_modules", "vitest", "vitest.mjs");

function posix(path) {
  return path.split(sep).join("/");
}

async function specsIn(dir) {
  const absolute = join(projectRoot, dir);
  const entries = await readdir(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = posix(join(dir, entry.name));
    if (entry.isDirectory()) {
      files.push(...(await specsIn(relativePath)));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".spec.ts") || entry.name.endsWith(".test.ts"))
    ) {
      files.push(relativePath);
    }
  }
  return files.sort();
}

async function integrationFiles() {
  const found = await specsIn("tests/integration");
  return found.sort();
}

async function rootSpecs() {
  const absolute = join(projectRoot, "tests");
  const entries = await readdir(absolute, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(".spec.ts") || entry.name.endsWith(".test.ts")),
    )
    .map((entry) => posix(join("tests", entry.name)))
    .sort();
}

function run(label, files) {
  if (files.length === 0) {
    console.log(`\n[${label}] no test files`);
    return 0;
  }
  console.log(`\n[${label}] ${files.length} file(s)`);
  const result = spawnSync(process.execPath, [vitest, "run", ...files], {
    cwd: projectRoot,
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
}

async function main() {
  const groups = [];
  groups.push(["root", await rootSpecs()]);
  groups.push(["unit", await specsIn("tests/unit")]);
  const tenancy = await specsIn("tests/tenancy");
  for (const file of tenancy) {
    groups.push([file, [file]]);
  }
  const integration = await integrationFiles();
  for (const file of integration) {
    groups.push([file, [file]]);
  }

  const onlyIndex = process.argv.indexOf("--only");
  const only = onlyIndex === -1 ? undefined : process.argv[onlyIndex + 1];
  const selected = only
    ? groups.filter(([label]) => label.includes(only))
    : groups;

  if (only && selected.length === 0) {
    console.error(`No test group matches --only ${only}`);
    process.exitCode = 1;
    return;
  }

  const failures = [];
  for (const [label, files] of selected) {
    const code = run(label, files);
    if (code !== 0) failures.push(label);
  }

  if (failures.length > 0) {
    console.error(`\nFailed groups: ${failures.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log("\nAll test groups passed.");
}

await main();
