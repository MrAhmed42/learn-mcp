-- Step 12, migration 0013: per-row import tracking.
--
-- Additive only: one new table in the `sales` schema. The tables from 0012
-- (`sales.imports`, `sales.import_batches`, `sales.import_failures`) and every
-- existing business table and row are untouched.
--
-- `import_rows` records the outcome of each CSV row, imported or failed, keyed
-- by (org_id, import_id, row_number). That key is the idempotency key: the
-- consumer inserts with ON CONFLICT DO NOTHING before it writes the order, so an
-- at-least-once redelivery or an overlapping batch never imports the same row
-- twice. `order_id` points at the order the row produced, and a failed row keeps
-- the reason so `get_import_status` can report it.
--
-- Row-level security matches the rest of the sales data: fail closed on
-- current_setting('app.tenant_id') for both reads and writes.

CREATE TABLE IF NOT EXISTS sales.import_rows (
  org_id text NOT NULL,
  import_id text NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  status text NOT NULL CHECK (status IN ('imported', 'failed')),
  order_id text,
  reason text,
  raw_row text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES sales.imports (org_id, import_id) ON DELETE CASCADE,
  CHECK (org_id <> ''),
  CHECK (import_id <> ''),
  CHECK (
    (status = 'imported' AND order_id IS NOT NULL AND reason IS NULL)
    OR (status = 'failed' AND order_id IS NULL AND reason IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS import_rows_status_idx
  ON sales.import_rows (org_id, import_id, status);

-- Least privilege: read and write only this table. No TRUNCATE, because
-- TRUNCATE ignores row-level security.
GRANT SELECT, INSERT, UPDATE ON sales.import_rows TO stockroom_connector;
REVOKE TRUNCATE ON sales.import_rows FROM stockroom_connector, PUBLIC;

-- Force row-level security even for the table owner, exactly as 0006 does.
ALTER TABLE sales.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_rows FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.import_rows;
CREATE POLICY tenant_isolation ON sales.import_rows
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
