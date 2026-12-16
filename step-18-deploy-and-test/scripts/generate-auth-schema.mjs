import { mkdir, writeFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import { authOptions } from "../src/auth.ts";

function fakeD1() {
  const result = () => ({ results: [], success: true, meta: { changes: 0, last_row_id: 0 } });
  const bound = {
    all: async () => result(),
    run: async () => result(),
    first: async () => null,
  };
  const prepared = { bind: () => bound };
  return {
    prepare: () => prepared,
    batch: async (statements) => statements.map(() => result()),
    exec: async () => ({ count: 0, duration: 0 }),
  };
}

const options = authOptions({
  DB: fakeD1(),
  BETTER_AUTH_SECRET: "schema-generation-placeholder-not-a-real-secret",
  BETTER_AUTH_URL: "http://localhost:8788",
});

const { compileMigrations } = await getMigrations(options, { throwOnUnsafe: false });
const sql = await compileMigrations();

await mkdir("migrations", { recursive: true });
await writeFile("migrations/0001_better_auth.sql", `${sql.trim()}\n`, "utf8");
console.log("Wrote migrations/0001_better_auth.sql");
