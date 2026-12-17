-- Step 20 billing: plans, company subscriptions, checkout sessions, webhook events.
-- Additive and idempotent. No existing tables altered destructively.

CREATE TABLE IF NOT EXISTS billing_plans (
  plan_id text PRIMARY KEY,
  name text NOT NULL,
  monthly_tool_calls integer NOT NULL CHECK (monthly_tool_calls >= 0),
  monthly_report_runs integer NOT NULL CHECK (monthly_report_runs >= 0),
  stripe_price_id text NULL,
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO billing_plans (plan_id, name, monthly_tool_calls, monthly_report_runs, stripe_price_id)
VALUES
  ('free', 'Free', 60, 2, NULL),
  ('pro', 'Pro', 500, 20, NULL),
  ('team', 'Team', 2000, 100, NULL)
ON CONFLICT (plan_id) DO UPDATE SET
  name = EXCLUDED.name,
  monthly_tool_calls = EXCLUDED.monthly_tool_calls,
  monthly_report_runs = EXCLUDED.monthly_report_runs,
  active = EXCLUDED.active,
  updated_at = now();

CREATE TABLE IF NOT EXISTS company_billing (
  org_id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES billing_plans(plan_id),
  status text NOT NULL DEFAULT 'active',
  stripe_customer_id text NULL,
  stripe_subscription_id text NULL,
  stripe_price_id text NULL,
  checkout_session_id text NULL,
  current_period_end timestamptz NULL,
  last_event_created integer NOT NULL DEFAULT 0,
  last_event_id text NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing_checkout_sessions (
  checkout_session_id text PRIMARY KEY,
  org_id text NOT NULL,
  plan_id text NOT NULL REFERENCES billing_plans(plan_id),
  stripe_price_id text NULL,
  status text NOT NULL DEFAULT 'created',
  created_by_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_checkout_sessions_org_idx ON billing_checkout_sessions (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS billing_webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  org_id text NULL,
  event_created integer NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- Billing plans are shared reference data, not tenant rows.
GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT SELECT ON billing_plans TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON
  company_billing,
  billing_checkout_sessions,
  billing_webhook_events
TO stockroom_connector;

-- Tenant rows use the same fail-closed policy as the sales tables: the company
-- is set from the verified token per transaction, never from tool input.
ALTER TABLE company_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_billing FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_billing;
CREATE POLICY tenant_isolation ON company_billing
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

ALTER TABLE billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON billing_checkout_sessions;
CREATE POLICY tenant_isolation ON billing_checkout_sessions
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

ALTER TABLE billing_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON billing_webhook_events;
CREATE POLICY tenant_isolation ON billing_webhook_events
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
