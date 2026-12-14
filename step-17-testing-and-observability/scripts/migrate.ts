import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(projectRoot, "db", "migrations");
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

      return line
        .slice(equals + 1)
        .trim()
        .replace(/^["']+|["']+$/g, "");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function resolveDatabaseUrl(name: string): Promise<string> {
  const fromEnvironment = process.env[name]?.trim();
  if (fromEnvironment) return fromEnvironment;

  const fromDevVars = await readDevVarsValue(name);
  if (fromDevVars) return fromDevVars;

  throw new Error(
    `${name} is not set. Add it to .dev.vars or set the environment variable before running the migration.`,
  );
}

// The Neon HTTP driver sends one SQL statement per query and batches them with
// transaction(). Split the file so multi-statement migrations still run inside
// a single transaction. This small splitter keeps semicolons inside strings,
// quoted identifiers, comments and Postgres dollar-quoted blocks intact.
function splitStatements(source: string): string[] {
  const statements: string[] = [];
  let current = "";
  let index = 0;
  let state: "normal" | "single" | "double" | "line-comment" | "block-comment" =
    "normal";
  let dollarTag: string | null = null;

  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];

    if (dollarTag) {
      if (source.startsWith(dollarTag, index)) {
        current += dollarTag;
        index += dollarTag.length;
        dollarTag = null;
        continue;
      }
      current += char;
      index += 1;
      continue;
    }

    if (state === "line-comment") {
      current += char;
      index += 1;
      if (char === "\n") state = "normal";
      continue;
    }

    if (state === "block-comment") {
      if (char === "*" && next === "/") {
        current += "*/";
        index += 2;
        state = "normal";
      } else {
        current += char;
        index += 1;
      }
      continue;
    }

    if (state === "single") {
      current += char;
      index += 1;
      if (char === "'" && next === "'") {
        current += next;
        index += 1;
      } else if (char === "'") {
        state = "normal";
      }
      continue;
    }

    if (state === "double") {
      current += char;
      index += 1;
      if (char === '"' && next === '"') {
        current += next;
        index += 1;
      } else if (char === '"') {
        state = "normal";
      }
      continue;
    }

    if (char === "-" && next === "-") {
      current += "--";
      index += 2;
      state = "line-comment";
      continue;
    }

    if (char === "/" && next === "*") {
      current += "/*";
      index += 2;
      state = "block-comment";
      continue;
    }

    if (char === "'") {
      current += char;
      index += 1;
      state = "single";
      continue;
    }

    if (char === '"') {
      current += char;
      index += 1;
      state = "double";
      continue;
    }

    if (char === "$") {
      const match = /^\$[A-Za-z_0-9]*\$/.exec(source.slice(index));
      if (match) {
        dollarTag = match[0];
        current += dollarTag;
        index += dollarTag.length;
        continue;
      }
    }

    if (char === ";") {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = "";
      index += 1;
      continue;
    }

    current += char;
    index += 1;
  }

  const statement = current.trim();
  if (statement) statements.push(statement);
  return statements;
}

async function migrateDatabase(
  label: string,
  databaseUrl: string,
): Promise<void> {
  const sql = neon(databaseUrl);

  console.log(`\n[${label}] Applying database migrations...`);

  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `;

  const appliedRows = await sql`SELECT version FROM schema_migrations`;
  const applied = new Set(appliedRows.map((row) => String(row.version)));

  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  if (files.length === 0) {
    console.log(`[${label}] No migrations found in ${migrationsDir}`);
  }

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`[${label}] skip  ${file} (already applied)`);
      continue;
    }

    const contents = await readFile(join(migrationsDir, file), "utf8");
    const statements = splitStatements(contents);
    if (statements.length === 0) {
      console.log(`[${label}] skip  ${file} (empty)`);
      continue;
    }

    // Each migration and its version record run in one transaction, so a failed
    // migration is never marked as applied. The D1 auth database is untouched.
    await sql.transaction([
      ...statements.map((statement) => sql.query(statement)),
      sql`INSERT INTO schema_migrations (version) VALUES (${file})`,
    ]);

    console.log(`[${label}] apply ${file}`);
  }

  console.log(`[${label}] Migrations complete.`);
}

async function main(): Promise<void> {
  // `npm run db:migrate` applies the shared database. `db:migrate:all` also
  // requires the dedicated enterprise database, so a learner cannot forget it
  // and later discover that the schemas have drifted.
  const all = process.argv.includes("--all");
  const targets: Array<{ label: string; url: string }> = [
    { label: "shared", url: await resolveDatabaseUrl("DATABASE_URL") },
  ];

  if (all) {
    targets.push({
      label: "enterprise",
      url: await resolveDatabaseUrl("ENTERPRISE_DATABASE_URL"),
    });
  }

  const seen = new Set<string>();
  for (const target of targets) {
    if (seen.has(target.url)) {
      console.log(`[${target.label}] skip (same database as a previous target)`);
      continue;
    }
    seen.add(target.url);
    await migrateDatabase(target.label, target.url);
  }
}

await main();
