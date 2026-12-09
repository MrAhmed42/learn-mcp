-- 0011_company_playbook_drop_tenant_fk.sql
-- Step 10 follow-up. The first version of 0010 created app.company_playbook with
-- a foreign key to app.tenants(org_id). That registry is not populated by the
-- application (the live tenant identity lives in the D1 `organization` /
-- `tenant_routing` tables), so the FK rejected every playbook write with a
-- foreign-key violation while reads of an absent row still worked.
--
-- Other business tables scope rows with `org_id` + forced RLS only, so drop the
-- constraint to match. Additive and idempotent; it touches only this step's new
-- table (0010 now creates it without the FK, so this is a no-op on fresh DBs).

ALTER TABLE app.company_playbook
  DROP CONSTRAINT IF EXISTS company_playbook_org_id_fkey;
