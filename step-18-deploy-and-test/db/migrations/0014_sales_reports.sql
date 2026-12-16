-- Step 13, migration 0014: durable sales reports.
--
-- Additive only: one new table in `sales`, no existing table, row, policy or
-- grant on another table is changed. Every business row carries `org_id`; a run
-- is keyed by `(org_id, report_id)` and remembers which member started it.
-- `sales.reports` holds both run status and, once a run reaches the approval
-- wait, the computed report JSON. The final `publish` workflow step changes only
-- `status`/approval/published fields for that run, and only after re-checking
-- in D1 that the run starter is still a member and the approver is still an
-- admin of the same company.
--
-- `report` is JSON so the small, fixed summary can return monthly totals,
-- product totals, customer totals and order counts without adding child tables.
-- Workflow steps that write are idempotent: `record-start` uses ON CONFLICT DO
-- NOTHING, `save-draft` overwrites the same run's draft, and `publish-report`
-- only updates rows still `waiting_for_approval` (an already `published` retry
-- is a no-op success).

CREATE TABLE IF NOT EXISTS sales.reports (
  org_id text NOT NULL,
  report_id text NOT NULL,
  user_id text NOT NULL,
  year integer NOT NULL CHECK (year BETWEEN 1900 AND 2100),
  period_start date NOT NULL,
  period_end date NOT NULL,
  title text NOT NULL DEFAULT 'Sales report',
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN (
      'running', 'waiting_for_approval', 'published', 'refused', 'errored'
    )),
  current_step text NOT NULL DEFAULT 'record-start',
  summary text,
  report jsonb,
  grand_total numeric(14, 2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  order_line_count integer NOT NULL DEFAULT 0 CHECK (order_line_count >= 0),
  order_count integer NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  error text,
  refusal_reason text,
  approved_by_user_id text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, report_id),
  CHECK (org_id <> ''),
  CHECK (report_id <> ''),
  CHECK (user_id <> ''),
  CHECK (title <> ''),
  CHECK (current_step <> ''),
  CHECK (period_end >= period_start)
);

CREATE INDEX IF NOT EXISTS reports_org_user_created_idx
  ON sales.reports (org_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS reports_org_status_idx
  ON sales.reports (org_id, status);

CREATE INDEX IF NOT EXISTS reports_org_period_idx
  ON sales.reports (org_id, period_start, period_end);

-- Least privilege: the connector may read and write only its own company's
-- report rows under RLS; it may not delete reports or truncate the table.
GRANT SELECT, INSERT, UPDATE ON sales.reports TO stockroom_connector;
REVOKE TRUNCATE ON sales.reports FROM stockroom_connector, PUBLIC;

ALTER TABLE sales.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.reports;
CREATE POLICY tenant_isolation ON sales.reports
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
