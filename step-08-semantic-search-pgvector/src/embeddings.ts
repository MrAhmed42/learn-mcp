/**
 * Search by meaning compares vectors produced by one model. `bge-m3` on
 * Workers AI returns 1,024 numbers for every text, and the passages stored in
 * Postgres use the same model. If a question were embedded with a different
 * model (or a different number of dimensions), its vector would live in a
 * different space and cosine distance would be meaningless.
 */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

// Workers AI accepts a batch of texts per call. Keep batches small so one
// oversized document does not exceed the request limit.
const MAX_TEXTS_PER_REQUEST = 32;

/**
 * The slice of `Env` embedding needs. The Worker passes the `AI` binding; the
 * offline scripts pass REST credentials; tests set `USE_TEST_EMBEDDER`.
 */
export interface EmbeddingEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/** True when the deterministic, network-free embedder should be used. */
export function useTestEmbedder(
  env: Pick<EmbeddingEnv, "USE_TEST_EMBEDDER">,
): boolean {
  const flag = (env.USE_TEST_EMBEDDER ?? "").trim().toLowerCase();
  return flag === "true" || flag === "1";
}

/**
 * Validates every vector before it reaches Postgres. A wrong model size or a
 * NaN would otherwise be stored and only surface as a strange ranking later.
 */
function assertEmbeddings(
  value: unknown,
  source: string,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(value)) {
    throw new EmbeddingError(`The ${source} embedder returned no vectors.`);
  }
  if (value.length !== expectedCount) {
    throw new EmbeddingError(
      `The ${source} embedder returned ${value.length} vectors for ${expectedCount} texts.`,
    );
  }

  return value.map((vector, index) => {
    if (!Array.isArray(vector)) {
      throw new EmbeddingError(
        `The ${source} embedder returned a non-vector for text ${index}.`,
      );
    }
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `The ${source} embedder returned ${vector.length} numbers for text ${index}; expected ${EMBEDDING_DIMENSIONS}. Passages and questions must use the same model (${EMBEDDING_MODEL}).`,
      );
    }
    for (const number of vector) {
      if (typeof number !== "number" || !Number.isFinite(number)) {
        throw new EmbeddingError(
          `The ${source} embedder returned a non-finite number for text ${index}.`,
        );
      }
    }
    return vector as number[];
  });
}

async function embedWithBinding(
  texts: string[],
  ai: Ai,
): Promise<number[][]> {
  const result = await ai.run(EMBEDDING_MODEL, { text: texts });
  // bge-m3 returns `data` for a plain text batch and `response` when it is
  // given query/context pairs. Accept both so a future call shape cannot
  // silently store nothing.
  const shaped = result as { data?: unknown; response?: unknown };
  const data = shaped.data ?? shaped.response;
  return assertEmbeddings(data, "Workers AI binding", texts.length);
}

interface WorkersAiRestResponse {
  success?: boolean;
  errors?: Array<{ message?: string }>;
  result?: { data?: unknown; response?: unknown };
}

async function embedWithRest(
  texts: string[],
  env: EmbeddingEnv,
): Promise<number[][]> {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new EmbeddingError(
      "No embedder is configured. In the Worker, bind AI in wrangler.jsonc. In an offline script, set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in .dev.vars. For offline tests and CI, set USE_TEST_EMBEDDER=true.",
    );
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });

  let body: WorkersAiRestResponse;
  try {
    body = (await response.json()) as WorkersAiRestResponse;
  } catch {
    throw new EmbeddingError(
      `Workers AI HTTP ${response.status} returned a non-JSON response.`,
    );
  }

  if (!response.ok || body.success === false) {
    const detail = body.errors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join("; ");
    throw new EmbeddingError(
      `Workers AI HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    );
  }

  const data = body.result?.data ?? body.result?.response;
  return assertEmbeddings(data, "Workers AI HTTP", texts.length);
}

/**
 * Embeds texts with the same model the passages use.
 *
 * - In the Worker, the `AI` binding calls `@cf/baai/bge-m3`.
 * - Offline scripts call the same model over the Workers AI REST API.
 * - Unit tests and CI set `USE_TEST_EMBEDDER=true` and make no network calls.
 *
 * A returned vector that is not 1,024 finite numbers throws, rather than being
 * written to Postgres and producing a misleading ranking.
 */
export async function embed(
  texts: string[],
  env: EmbeddingEnv,
): Promise<number[][]> {
  if (!Array.isArray(texts)) {
    throw new EmbeddingError("embed() needs an array of texts.");
  }
  if (texts.length === 0) return [];

  const inputs = texts.map((text, index) => {
    if (typeof text !== "string" || text.trim() === "") {
      throw new EmbeddingError(
        `Text ${index} is empty; every passage and question needs words.`,
      );
    }
    return text;
  });

  if (useTestEmbedder(env)) {
    return inputs.map(deterministicEmbedding);
  }

  const vectors: number[][] = [];
  for (let start = 0; start < inputs.length; start += MAX_TEXTS_PER_REQUEST) {
    const batch = inputs.slice(start, start + MAX_TEXTS_PER_REQUEST);
    const batchVectors = env.AI
      ? await embedWithBinding(batch, env.AI)
      : await embedWithRest(batch, env);
    if (batchVectors.length !== batch.length) {
      throw new EmbeddingError(
        `The embedder returned ${batchVectors.length} vectors for ${batch.length} texts.`,
      );
    }
    vectors.push(...batchVectors);
  }
  return vectors;
}

// ---------------------------------------------------------------------------
// Deterministic test embedder
// ---------------------------------------------------------------------------
//
// It hashes words and a small set of concepts into 1,024 buckets and
// normalizes the result. Related fixture words ("vaccine", "cold", "freezer")
// share the `concept:cold` bucket, so the fixed test fixtures cluster the way
// the real model clusters them without a network call. It is deterministic:
// the same text always produces the same vector.

const CONCEPT_TERMS: ReadonlyArray<{
  concept: string;
  terms: readonly string[];
}> = [
  {
    concept: "concept:discount",
    terms: [
      "discount",
      "discounts",
      "markdown",
      "markdowns",
      "off",
      "reduction",
      "percent",
      "price",
      "pricing",
    ],
  },
  {
    concept: "concept:returns",
    terms: [
      "return",
      "returns",
      "returned",
      "refund",
      "refunds",
      "exchange",
      "opened",
      "unopened",
      "back",
    ],
  },
  {
    concept: "concept:credit",
    terms: [
      "credit",
      "credits",
      "payment",
      "payments",
      "terms",
      "net",
      "invoice",
      "invoices",
      "due",
      "days",
      "overdue",
    ],
  },
  {
    concept: "concept:cold",
    terms: [
      "cold",
      "vaccine",
      "vaccines",
      "refrigerator",
      "refrigerators",
      "refrigeration",
      "refrigerate",
      "refrigerated",
      "freezer",
      "freezers",
      "frozen",
      "freeze",
      "temperature",
      "chill",
      "chilled",
      "insulated",
      "ice",
    ],
  },
  {
    concept: "concept:policy",
    terms: [
      "policy",
      "policies",
      "rule",
      "rules",
      "approval",
      "approve",
      "manager",
      "allowed",
    ],
  },
  {
    concept: "concept:shipping",
    terms: [
      "shipping",
      "ship",
      "delivery",
      "deliver",
      "freight",
      "packaging",
    ],
  },
  {
    concept: "concept:office",
    terms: [
      "office",
      "desk",
      "chair",
      "lamp",
      "keyboard",
      "mouse",
      "notebook",
      "pen",
      "pens",
      "cabinet",
      "whiteboard",
      "monitor",
    ],
  },
];

const TERM_TO_CONCEPT = new Map<string, string>();
for (const { concept, terms } of CONCEPT_TERMS) {
  for (const term of terms) TERM_TO_CONCEPT.set(term, concept);
}

function conceptForWord(word: string): string | undefined {
  const direct = TERM_TO_CONCEPT.get(word);
  if (direct) return direct;
  const singular = word.endsWith("s") ? word.slice(0, -1) : `${word}s`;
  return TERM_TO_CONCEPT.get(singular);
}

function hashToIndex(value: string): number {
  // FNV-1a: small, fast and deterministic across Node and the Workers runtime.
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % EMBEDDING_DIMENSIONS;
}

/**
 * The network-free embedder used by unit tests and CI. Concepts weigh more than
 * their words so a question phrased in different words still lands near the
 * matching rule in the fixed fixtures.
 */
export function deterministicEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

  for (const word of words) {
    vector[hashToIndex(word)] += 1;
    const concept = conceptForWord(word);
    if (concept) vector[hashToIndex(concept)] += 2;
  }

  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) {
    throw new EmbeddingError("Cannot embed text with no words.");
  }

  return vector.map((value) => value / norm);
}

/** Formats a vector for pgvector, for example `[0.1,0.2,...]`. */
export function toVectorLiteral(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `A vector literal needs ${EMBEDDING_DIMENSIONS} numbers, not ${vector.length}.`,
    );
  }
  return `[${vector.join(",")}]`;
}
