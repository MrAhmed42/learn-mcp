import { env } from "cloudflare:workers";
import { Client as PgClient } from "pg";
import { describe, expect, it } from "vitest";

type TestEnv = Cloudflare.Env & {
  RLS_TEST_OWNER_URL?: string;
  RLS_TEST_CONNECTOR_URL?: string;
  RLS_TEST_ENTERPRISE_OWNER_URL?: string;
  RLS_TEST_ENTERPRISE_CONNECTOR_URL?: string;
};

type DatabaseTarget = {
  label: string;
  ownerUrl: string;
  connectorUrl: string;
  tier: "shared" | "enterprise";
  binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
};

const workerEnv = env as TestEnv;

function target(
  label: string,
  ownerUrl: string | undefined,
  connectorUrl: string | undefined,
  tier: DatabaseTarget["tier"],
  binding: DatabaseTarget["binding"],
): DatabaseTarget | null {
  const owner = ownerUrl?.trim() ?? "";
  const connector = connectorUrl?.trim() ?? "";
  return owner && connector ? { label, ownerUrl: owner, connectorUrl: connector, tier, binding } : null;
}

const targets = [
  target(
    "shared",
    workerEnv.RLS_TEST_OWNER_URL,
    workerEnv.RLS_TEST_CONNECTOR_URL,
    "shared",
    "HYPERDRIVE",
  ),
  target(
    "enterprise",
    workerEnv.RLS_TEST_ENTERPRISE_OWNER_URL,
    workerEnv.RLS_TEST_ENTERPRISE_CONNECTOR_URL,
    "enterprise",
    "HYPERDRIVE_ENTERPRISE",
  ),
].filter((value): value is DatabaseTarget => value !== null);

async function connect(url: string): Promise<PgClient> {
  const client = new PgClient({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  return client;
}

async function forceRls(owner: PgClient, force: boolean): Promise<void> {
  const verb = force ? "FORCE" : "NO FORCE";
  await owner.query(`ALTER TABLE app.tenants ${verb} ROW LEVEL SECURITY`);
  await owner.query(`ALTER TABLE app.company_settings ${verb} ROW LEVEL SECURITY`);
}

async function cleanup(
  owner: PgClient,
  orgIds: string[],
): Promise<void> {
  await forceRls(owner, false);
  try {
    await owner.query("DELETE FROM app.company_settings WHERE org_id = ANY($1::text[])", [orgIds]);
    await owner.query("DELETE FROM app.tenants WHERE org_id = ANY($1::text[])", [orgIds]);
  } finally {
    await forceRls(owner, true);
  }
}

describe.skipIf(targets.length === 0)("tenant business-plane RLS", () => {
  for (const database of targets) {
    it(`fails closed without app.tenant_id and blocks destructive commands on ${database.label}`, async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const orgA = `tenant-rls-a-${suffix}`;
      const orgB = `tenant-rls-b-${suffix}`;
      const owner = await connect(database.ownerUrl);
      const connector = await connect(database.connectorUrl);

      try {
        await forceRls(owner, false);
        try {
          await owner.query(
            `INSERT INTO app.tenants (org_id, tier, database_binding)
             VALUES ($1, $3, $4), ($2, $3, $4)`,
            [orgA, orgB, database.tier, database.binding],
          );
          await owner.query(
            `INSERT INTO app.company_settings (org_id, currency)
             VALUES ($1, 'USD'), ($2, 'USD')`,
            [orgA, orgB],
          );
        } finally {
          await forceRls(owner, true);
        }

        // With no transaction-local tenant, the policy sees NULL and returns no
        // rows instead of raising or leaking the first company's row.
        const noTenant = await connector.query(
          "SELECT org_id FROM app.company_settings ORDER BY org_id",
        );
        expect(noTenant.rows).toEqual([]);

        await connector.query("BEGIN");
        await connector.query("SELECT set_config('app.tenant_id', $1, true)", [
          orgA,
        ]);
        const tenantRows = await connector.query(
          "SELECT org_id FROM app.company_settings ORDER BY org_id",
        );
        expect(tenantRows.rows.map((row) => String(row.org_id))).toEqual([orgA]);

        const crossTenantWrite = connector
          .query(
            `INSERT INTO app.company_settings (org_id, currency)
             VALUES ($1, 'USD')`,
            [orgB],
          )
          .then(
            () => null,
            (error: unknown) => error,
          );
        const crossTenantError = await crossTenantWrite;
        expect(crossTenantError).toBeInstanceOf(Error);
        await connector.query("ROLLBACK");

        await expect(
          connector.query("TRUNCATE app.company_settings"),
        ).rejects.toThrow();

        await expect(
          connector.query(
            "ALTER TABLE app.company_settings ADD COLUMN rls_probe text",
          ),
        ).rejects.toThrow();
      } finally {
        await cleanup(owner, [orgA, orgB]);
        await owner.end();
        await connector.end();
      }
    });
  }
});
