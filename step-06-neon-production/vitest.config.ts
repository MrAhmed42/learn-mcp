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

// The integration test needs the owner URL to seed two companies, and prefers a
// connector URL for the checks themselves. Without one it creates a temporary
// password for stockroom_connector from the owner connection.
const ownerUrl = readLocalVar("DATABASE_URL");
const connectorUrl =
  readLocalVar("RLS_TEST_CONNECTOR_URL") || configuredConnectorUrl;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          RLS_TEST_OWNER_URL: ownerUrl,
          RLS_TEST_CONNECTOR_URL: connectorUrl,
        },
      },
    }),
  ],
  test: {
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
