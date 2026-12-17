import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

function readLocalVar(name: string): string {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;

  try {
    const file = readFileSync(`${process.cwd()}/.dev.vars`, "utf8");
    for (const line of file.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (match?.[1] !== name) continue;
      const value = match[2]?.trim() ?? "";
      return value.replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {
    // No .dev.vars is normal for unit tests.
  }
  return "";
}

// The Hyperdrive binding makes the Workers test pool insist on a local
// connection string, even for tests that only use D1 or inject a recorder. Use
// the learner's configured connector URL when there is one, and a placeholder
// otherwise. `configuredConnectorUrl` stays empty if nothing was set, so the
// RLS test can derive a connector URL from the owner connection instead of
// treating the placeholder as real.
const configuredConnectorUrl = readLocalVar(
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
);
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
  configuredConnectorUrl ||
  "postgres://stockroom:stockroom@127.0.0.1:5432/stockroom_test";

// Step 07 adds a second Hyperdrive binding for the dedicated enterprise
// database. The test pool needs a local connection string for that binding too,
// even though the copied step-06 tests only inject a recorder. Use the
// learner's configured URL when there is one and a placeholder otherwise.
const configuredEnterpriseConnectorUrl = readLocalVar(
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
);
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
  configuredEnterpriseConnectorUrl ||
  "postgres://stockroom:stockroom@127.0.0.1:5432/stockroom_enterprise_test";

// Member tools create Better Auth organization invitations and remove
// memberships directly, so the test Worker needs the same auth secret and base
// URL the OAuth tests use. Fall back to a local-only pair when .dev.vars is
// absent.
const testAuthSecret =
  readLocalVar("BETTER_AUTH_SECRET") ||
  "local-test-secret-at-least-32-characters-long";
const testAuthUrl = readLocalVar("BETTER_AUTH_URL") || "http://localhost:8788";

// The integration test needs the owner URL to seed two companies, and prefers a
// connector URL for the checks themselves. Without one it creates a temporary
// password for stockroom_connector from the owner connection.
const ownerUrl = readLocalVar("DATABASE_URL");
const connectorUrl = readLocalVar("RLS_TEST_CONNECTOR_URL");

// The tenant RLS test checks the same fail-closed rules on the dedicated
// enterprise database when one is configured. Leave these empty to skip it.
const enterpriseOwnerUrl = readLocalVar("ENTERPRISE_DATABASE_URL");
const enterpriseConnectorUrl = readLocalVar(
  "RLS_TEST_ENTERPRISE_CONNECTOR_URL",
);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: testAuthSecret,
          BETTER_AUTH_URL: testAuthUrl,
          RLS_TEST_OWNER_URL: ownerUrl,
          RLS_TEST_CONNECTOR_URL: connectorUrl,
          RLS_TEST_ENTERPRISE_OWNER_URL: enterpriseOwnerUrl,
          RLS_TEST_ENTERPRISE_CONNECTOR_URL: enterpriseConnectorUrl,
        },
      },
    }),
  ],
  test: {
    // Avoid vitest inspector/coverage inspector contention in cloudflare-pool workers.
    inspector: {
      enabled: false,
    },
    // The live Neon suites alter shared roles, force/disable RLS on shared
    // tables and seed temporary fixtures. Running files in parallel makes those
    // DDL and fixture writes race, which surfaces as "tuple concurrently
    // updated". Keep the files sequential so each live suite owns the database
    // for its lifetime.
    fileParallelism: false,
    maxConcurrency: 1,
    testTimeout: 30000,
    hookTimeout: 60000,
    teardownTimeout: 120000,
    retry: 0,
  },
});
