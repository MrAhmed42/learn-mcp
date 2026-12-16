-- Step 07, D1 migration 0002: the tenant routing registry.
--
-- The registry lives beside Better Auth's organization records because the
-- server already reads D1 on every request to re-check membership. That avoids
-- a database lookup before the database lookup: the server cannot ask Neon
-- which database a company uses without already knowing which Neon database to
-- ask. D1 is the control plane; Neon is the data plane.
--
-- tier            'shared' or 'enterprise'
-- database_binding the allowlisted Hyperdrive binding for that tier:
--                  'HYPERDRIVE' or 'HYPERDRIVE_ENTERPRISE'
--
-- The CHECK constraints are a safety net. The router also validates both values
-- against its in-code allowlist and fails closed on anything else.
--
-- Run this after 0001_better_auth.sql, for example:
--   wrangler d1 execute learn-mcp-step-07-auth --local \
--     --file=./migrations/0002_tenant_routing.sql

CREATE TABLE IF NOT EXISTS tenant_routing (
  org_id text NOT NULL PRIMARY KEY,
  tier text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding text NOT NULL CHECK (
    database_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')
  ),
  created_at text NOT NULL DEFAULT (datetime('now')),
  updated_at text NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (org_id) REFERENCES "organization" ("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS tenant_routing_tier_idx
  ON tenant_routing (tier);

-- Provisioning writes the organization and its routing row together. This
-- backfill gives every company that existed before step 07 the default shared
-- tier instead of leaving it unroutable. Change a company to enterprise only
-- after its dedicated database and Hyperdrive config exist.
INSERT OR IGNORE INTO tenant_routing (org_id, tier, database_binding)
SELECT "id", 'shared', 'HYPERDRIVE'
FROM "organization";
