https://learn-mcp-step-08.mrahmed42.workers.dev/mcp

# Step 08 Notes — Semantic Search with `pgvector`

## Deployment & Architecture
* **Worker:** `learn-mcp-step-08` deployed at `https://learn-mcp-step-08.mrahmed42.workers.dev/mcp`
* **Bindings:** `AI` (`@cf/baai/bge-m3`, 1,024 dimensions), `DB` (`learn-mcp-step-07-auth` D1), `HYPERDRIVE` (`bd7a90309d424dfab9b89f212b3b84c4`, shared branch, caching disabled), `HYPERDRIVE_ENTERPRISE` (`e8376243fe1446879e9ae686bafe6206`, enterprise branch, caching disabled), and `TENANT_KV` (`58b528b52f9e487aa0c0c86912fd0462`)
* **Database Migrations:** Applied migrations `0001` through `0009` (including `0008_pgvector_retrieval.sql` and `0009_hnsw_indexes.sql`) across both shared and enterprise branches with forced Row-Level Security (RLS) by `org_id`

## Embeddings, Retrieval Evaluation & Query Plan
* **Embeddings (`scripts/embed.ts`):** Seeded and embedded 4 policy passages and 3 product embeddings for `org-alpha-shared` (Company A) and `org-beta-enterprise` (Company B)
* **Retrieval Eval (`scripts/eval-retrieval.ts`):**
  * `found-in-top-3`: `10/10` (`100.0%`, target `>= 80%`)
  * `abstention`: `2/2` (`100.0%`, target `>= 100%`)
* **Query Plan (`scripts/explain-retrieval.ts`):** Verified `EXPLAIN (ANALYZE, BUFFERS)` on `policy_passages` for `org-alpha-shared`; on small tables PostgreSQL chooses a sequential scan / bitmap heap scan over index traversal (`~0.09–0.11 ms`), while HNSW indexes accelerate larger tables with tenant scoping enforced by RLS
* **Test Suite (`npm test`):** `95/95` tests passed (`10` test files passed, `1` skipped)

## Client Verification
* **Claude (`claude.png`):** Verified OAuth login, `add_policy_document` (`Sales Policy 2026`), cited policy answers (`Sales Policy 2026`, line 1 for up to 15% standard-order discount without manager approval; line 2 for 14-day opened-item return window with 10% restocking fee), and clean abstention (`abstained: true`) on out-of-scope paternity leave and flight upgrade questions[cite: 3, 5]
* **Second Client (`chatgpt.png`):** Verified live MCP connection and tenant context (`Ahmed's Company`, `role: "admin"`, `tier: "shared"`) via MCP Inspector (`stockroom-sales-step-08`), as a paid ChatGPT subscription was not used[cite: 4]