-- Step 12, migration 0012: background order imports.
--
-- Additive only: three new tables in the `sales` schema. Existing tables and
-- rows are untouched. Every row carries `org_id` and is protected by the same
-- fail-closed row-level security as the rest of the sales data: the connector
-- sees a row only when it matches `current_setting('app.tenant_id', true)`, and
-- `WITH CHECK` refuses a write that would store another company's `org_id`.
--
-- `imports` is the job's metadata and counters. `import_batches` records which
-- batches have been processed so an at-least-once redelivery is a no-op.
-- `import_failures` records the per-row reason a row could not be imported, so
-- `get_import_status` can report exactly what to fix.

CREATE TABLE IF NOT EXISTS sales.imports (
  org_id text NOT NULL,
  import_id text NOT NULL,
  started_by_user_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued', 'processing', 'completed', 'completed_with_errors', 'refused'
    )),
  refusal_reason text,
  total_rows integer NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  total_batches integer NOT NULL DEFAULT 0 CHECK (total_batches >= 0),
  rows_done integer NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed integer NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id),
  CHECK (org_id <> ''),
  CHECK (import_id <> ''),
  CHECK (started_by_user_id <> '')
);

CREATE TABLE IF NOT EXISTS sales.import_batches (
  org_id text NOT NULL,
  import_id text NOT NULL,
  batch_index integer NOT NULL CHECK (batch_index >= 0),
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, batch_index),
  FOREIGN KEY (org_id, import_id)
    REFERENCES sales.imports (org_id, import_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sales.import_failures (
  org_id text NOT NULL,
  import_id text NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  reason text NOT NULL,
  raw_row text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES sales.imports (org_id, import_id) ON DELETE CASCADE
);

-- Least privilege: the connector may read and write only these tracking tables.
-- It already holds SELECT on customers/products and INSERT on orders/order_items
-- from migration 0006. No TRUNCATE, because TRUNCATE ignores row-level security.
GRANT SELECT, INSERT, UPDATE ON
  sales.imports,
  sales.import_batches,
  sales.import_failures
TO stockroom_connector;

REVOKE TRUNCATE ON
  sales.imports,
  sales.import_batches,
  sales.import_failures
FROM stockroom_connector, PUBLIC;

-- Force row-level security even for the table owner, exactly as 0006 does.
ALTER TABLE sales.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.imports FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE sales.import_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_failures FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.imports;
CREATE POLICY tenant_isolation ON sales.imports
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.import_batches;
CREATE POLICY tenant_isolation ON sales.import_batches
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.import_failures;
CREATE POLICY tenant_isolation ON sales.import_failures
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
