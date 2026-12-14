/**
 * Shared retrieval settings. Keeping them in a dependency-free module lets the
 * Worker tools and the offline eval script use exactly the same threshold and
 * limits, so the measured question set tests the behaviour users get.
 */
export const DEFAULT_POLICY_LIMIT = 3;
export const DEFAULT_PRODUCT_LIMIT = 5;

// bge-m3 gives related policy text a high similarity and unrelated text a much
// lower one. Tune this with evals/retrieval.json against the real model; the
// deterministic test embedder keeps CI stable.
export const POLICY_SIMILARITY_THRESHOLD = 0.5;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.3;

export const MAX_POLICY_DOCUMENT_LENGTH = 20_000;
export const MAX_DOCUMENT_NAME_LENGTH = 200;

export const POLICY_ABSTAIN_MESSAGE =
  "The sales policies do not cover this question closely enough. Tell the user the policies do not cover it and suggest asking a manager; do not guess.";
export const PRODUCT_EMPTY_MESSAGE =
  "No products matched that description closely enough. Try describing the product differently or check the catalog.";

// `<=>` is pgvector's cosine distance; `1 - distance` is the similarity the
// tools report. Both queries filter by the caller's org column as well as
// relying on the forced row-level security policy. The offline eval imports
// the policy query, so it measures exactly what the tool runs.
export const POLICY_SEARCH_SQL = `
  SELECT
    document,
    line,
    text,
    1 - (embedding <=> $2::vector) AS similarity
  FROM sales.policy_passages
  WHERE org_id = $1
    AND embedding IS NOT NULL
  ORDER BY embedding <=> $2::vector
  LIMIT $3::int
`;

export const PRODUCT_SEARCH_SQL = `
  SELECT
    p.product_id,
    p.name,
    c.name AS category,
    p.description,
    p.list_price,
    1 - (p.embedding <=> $2::vector) AS similarity
  FROM sales.products p
  JOIN sales.categories c
    ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
    AND p.embedding IS NOT NULL
    AND p.description IS NOT NULL
  ORDER BY p.embedding <=> $2::vector
  LIMIT $3::int
`;
