-- Step 08, migration 0009: approximate-nearest-neighbour indexes for retrieval.
--
-- The searches in src/retrieval.ts order by cosine distance (`<=>`). With only
-- the four policy passages and a handful of products loaded by `npm run embed`,
-- Postgres correctly prefers a sequential scan, so EXPLAIN does not use these
-- indexes yet. They start to earn their keep as a company's passages and
-- products grow into the thousands or tens of thousands; measure with EXPLAIN
-- (ANALYZE, BUFFERS) on realistic data before claiming a speed-up.
--
-- HNSW is approximate. `m` controls how many neighbours each node keeps and
-- `ef_construction` controls build quality. The defaults below (m = 16,
-- ef_construction = 64) are a reasonable starting point. At query time,
-- `SET LOCAL hnsw.ef_search = 40` (or higher) trades latency for recall. Always
-- keep the eval set and the abstention threshold in the loop: a faster index
-- that loses the right passage is worse than a slower one that finds it.
--
-- The index is database-wide, not per company. Row-level security still filters
-- every row after the index scan, so one company never sees another company's
-- passage. A very large shared database may eventually need partitioning or a
-- dedicated database for a large enterprise tenant; the tenant router in step 7
-- already supports that without changing the tools.
--
-- Storage estimate per 1,000 rows: a `vector(1024)` value is about 4.1 KB, so
-- the raw vectors are about 4.1 MB. The HNSW graph adds roughly 0.1-0.3 MB at
-- these defaults. Workers AI cost is per input token: 1,000 short passages at
-- about 30-50 tokens each is roughly 30,000-50,000 input tokens, plus one short
-- question embedding per search. Check the current Workers AI pricing and free
-- allowance before quoting a client.
--
-- The migration is idempotent and is applied to both the shared and the
-- dedicated enterprise Neon databases by `npm run db:migrate:all`.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON sales.policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS products_embedding_hnsw
  ON sales.products
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE embedding IS NOT NULL;
