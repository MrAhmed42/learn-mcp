-- Step 07, migration 0007: the business-plane tenant registry and settings.
--
-- Routing uses the D1 tenant_routing table because the server needs to know
-- which Neon database a company uses before it can open a Neon connection.
-- This migration adds the matching business-plane records that live inside the
-- selected database: one tenant row per company and one settings row per
-- company. The shared database holds many tenant rows; an enterprise database
-- normally holds one. Keep them in sync when provisioning or changing tiers.
--
-- Both tables carry `org_id` and use the same forced row-level security pattern
-- as 0006: the connector role can only see and write the company named by the
-- transaction-local `app.tenant_id`. A missing setting makes the policies fail
-- closed. The connector cannot TRUNCATE or change the schema.
--
-- The migration is idempotent and is applied to both the shared and dedicated
-- Neon databases by `npm run db:migrate:all`.

CREATE SCHEMA IF NOT EXISTS app;

CREATE TABLE IF NOT EXISTS app.tenants (
  org_id text NOT NULL PRIMARY KEY,
  tier text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding text NOT NULL CHECK (
    database_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (org_id <> '')
);

CREATE TABLE IF NOT EXISTS app.company_settings (
  org_id text NOT NULL PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD'
    CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL DEFAULT 1
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (org_id <> '')
);

-- The connector may read and update its own tenant and settings rows. It may
-- insert the first settings row for a company. It may not create tables or
-- truncate data.
GRANT USAGE ON SCHEMA app TO stockroom_connector;
REVOKE CREATE ON SCHEMA app FROM stockroom_connector, PUBLIC;

GRANT SELECT, INSERT, UPDATE ON
  app.tenants,
  app.company_settings
TO stockroom_connector;

REVOKE TRUNCATE ON
  app.tenants,
  app.company_settings
FROM stockroom_connector, PUBLIC;

ALTER TABLE app.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenants FORCE ROW LEVEL SECURITY;

ALTER TABLE app.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON app.tenants;
CREATE POLICY tenant_isolation ON app.tenants
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON app.company_settings;
CREATE POLICY tenant_isolation ON app.company_settings
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
