-- Step 06, migration 0006: row-level security and a least-privilege connector.
--
-- The Worker never connects as the database owner. It uses a dedicated
-- `stockroom_connector` role that can read the sales data, write orders, and
-- nothing else: no schema changes, no TRUNCATE, and no way to bypass the
-- policies below.
--
-- Every business table carries `org_id` (text). Each policy compares it to
-- `current_setting('app.tenant_id', true)`, which is set per transaction from
-- the verified token. When no company is set the setting is NULL, so the
-- policies fail closed and the connector sees no rows.
--
-- The migration is idempotent: it creates the role only if missing, GRANT and
-- REVOKE are safe to repeat, and each policy is dropped before it is recreated.

-- 1. The connector role. LOGIN is what lets the Worker open a connection; the
--    NO* attributes keep it from acting like an owner or admin. NOBYPASSRLS is
--    the one that matters most: without it the policies would not apply.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

-- 2. Schema access. The connector may resolve names in both schemas.
GRANT USAGE ON SCHEMA staging, sales TO stockroom_connector;

-- 3. Least-privilege table grants. Read everything; write only the two tables
--    a new order touches.
GRANT SELECT ON
  staging.flat_sales,
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items
TO stockroom_connector;

GRANT INSERT, UPDATE, DELETE ON
  sales.orders,
  sales.order_items
TO stockroom_connector;

-- 4. TRUNCATE ignores row-level security, so no role that reads tenant data may
--    hold it. Revoke it from the connector and from PUBLIC on every table.
REVOKE TRUNCATE ON
  staging.flat_sales,
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items
FROM stockroom_connector, PUBLIC;

-- 5. Force row-level security on every business table. FORCE makes the policies
--    apply even to the table's owner, so no connection can skip them.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;

ALTER TABLE sales.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.customers FORCE ROW LEVEL SECURITY;

ALTER TABLE sales.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.categories FORCE ROW LEVEL SECURITY;

ALTER TABLE sales.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.products FORCE ROW LEVEL SECURITY;

ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;

ALTER TABLE sales.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items FORCE ROW LEVEL SECURITY;

-- 6. One FOR ALL policy per table, for the connector role. USING filters the
--    rows a read, update or delete may touch; WITH CHECK refuses a write that
--    would store another company's org_id. Casting current_setting() to text
--    matches org_id's column type so the comparison is unambiguous.
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.customers;
CREATE POLICY tenant_isolation ON sales.customers
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.categories;
CREATE POLICY tenant_isolation ON sales.categories
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.products;
CREATE POLICY tenant_isolation ON sales.products
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.orders;
CREATE POLICY tenant_isolation ON sales.orders
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.order_items;
CREATE POLICY tenant_isolation ON sales.order_items
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
