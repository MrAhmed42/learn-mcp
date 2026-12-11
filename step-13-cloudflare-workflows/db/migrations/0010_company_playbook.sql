-- 0010_company_playbook.sql
-- Per-company sales playbook settings for Skills over MCP (Step 10).
-- Plain data only (never model instructions). Tenant-scoped via RLS like other
-- app tables. Additive/idempotent: safe to re-run.
--
-- The connector role is `stockroom_connector` (created in 0006, granted the app
-- schema in 0007). The first version of this migration granted/revoked against a
-- nonexistent `app_user` role, so it failed and rolled back as a whole: the table
-- was never created and `get_company_playbook` failed with
-- `relation "app.company_playbook" does not exist`. This version follows the
-- same grant + forced-RLS pattern as migrations 0007 and 0008.

CREATE SCHEMA IF NOT EXISTS app;

-- `org_id` is the primary key and is guarded by forced RLS. No foreign key to
-- `app.tenants`: that registry is not populated by the application, and the
-- other business tables (0006-0008) scope rows with `org_id` + RLS only. A FK
-- here would reject every playbook write with a foreign-key violation.
CREATE TABLE IF NOT EXISTS app.company_playbook (
  org_id text PRIMARY KEY,
  sales_targets text NOT NULL DEFAULT '',
  product_terms text NOT NULL DEFAULT '',
  sign_off_steps text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_playbook_sales_targets_len CHECK (char_length(sales_targets) <= 2000),
  CONSTRAINT company_playbook_product_terms_len CHECK (char_length(product_terms) <= 2000),
  CONSTRAINT company_playbook_sign_off_steps_len CHECK (char_length(sign_off_steps) <= 2000)
);

-- Least-privilege grants to the connector role, and no TRUNCATE. The schema
-- USAGE grant already exists from migration 0007.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.company_playbook
  TO stockroom_connector;

REVOKE ALL ON TABLE app.company_playbook FROM PUBLIC;
REVOKE TRUNCATE ON TABLE app.company_playbook FROM stockroom_connector, PUBLIC;

-- Forced row-level security with the same fail-closed pattern as 0006-0008:
-- USING filters reads/updates/deletes, WITH CHECK refuses a write that would
-- store another company's org_id. Casting the setting to text matches the
-- column type.
ALTER TABLE app.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.company_playbook FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_playbook_tenant_isolation ON app.company_playbook;
CREATE POLICY company_playbook_tenant_isolation ON app.company_playbook
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
