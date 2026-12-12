-- Step 08, migration 0008: pgvector passages, policy documents and product
-- embeddings.
--
-- Search by meaning keeps its data in the same Neon database, the same schemas
-- and the same forced row-level security as the rest of the business data.
-- Every passage carries `org_id` in its primary key, and the same policies as
-- migration 0006 make the connector see only the company set for the current
-- transaction. A missing `app.tenant_id` makes the policies fail closed.
--
-- `policy_documents` names a document; `policy_passages` holds one numbered
-- rule per row, so an answer can cite the document and line it came from.
-- `sales.products` gains `description` (the text to search) and `embedding`
-- (its vector) under the existing forced row-level security.
--
-- The migration is idempotent and is applied to both the shared and the
-- dedicated enterprise Neon databases by `npm run db:migrate:all`.

-- 1. pgvector. An extension is database-wide, so a dedicated enterprise
--    database needs its own copy; db:migrate:all runs this file in both.
--    Only the database owner may install an extension, and the migration
--    scripts connect as the owner.
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. The documents and their passages. `document` is the exact document name
--    returned as the citation; `line` is the rule number inside that document.
CREATE TABLE IF NOT EXISTS sales.policy_documents (
  org_id text NOT NULL,
  document text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document),
  CHECK (org_id <> ''),
  CHECK (document <> '')
);

CREATE TABLE IF NOT EXISTS sales.policy_passages (
  org_id text NOT NULL,
  document text NOT NULL,
  line integer NOT NULL,
  text text NOT NULL,
  embedding vector(1024) NOT NULL,
  embedding_model text NOT NULL DEFAULT '@cf/baai/bge-m3',
  PRIMARY KEY (org_id, document, line),
  FOREIGN KEY (org_id, document)
    REFERENCES sales.policy_documents (org_id, document)
    ON DELETE CASCADE,
  CHECK (org_id <> ''),
  CHECK (document <> ''),
  CHECK (line > 0),
  CHECK (text <> '')
);

-- 3. Product descriptions are searched by meaning. The vector column must hold
--    the model's 1,024 dimensions, the same as every passage.
ALTER TABLE sales.products ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE sales.products ADD COLUMN IF NOT EXISTS embedding vector(1024);

-- 4. Least-privilege grants. The connector may read the passages and replace a
--    company's policy documents (the admin tool), but it may not change the
--    schema or TRUNCATE. Usage of the sales schema and read access to products
--    were granted in migration 0006.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  sales.policy_documents,
  sales.policy_passages
TO stockroom_connector;

REVOKE TRUNCATE ON
  sales.policy_documents,
  sales.policy_passages
FROM stockroom_connector, PUBLIC;

-- 5. Forced row-level security, the same fail-closed pattern as migrations
--    0006 and 0007. USING filters reads, updates and deletes; WITH CHECK
--    refuses a write that would store another company's org_id. Casting the
--    setting to text matches the column type.
ALTER TABLE sales.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE sales.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.policy_documents;
CREATE POLICY tenant_isolation ON sales.policy_documents
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);

DROP POLICY IF EXISTS tenant_isolation ON sales.policy_passages;
CREATE POLICY tenant_isolation ON sales.policy_passages
  FOR ALL
  TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true)::text)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::text);
