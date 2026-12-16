import { z } from "zod";
import type { Queryable } from "./db";
import { EMBEDDING_MODEL, toVectorLiteral } from "./embeddings";
import {
  MAX_POLICY_RULES,
  MAX_POLICY_RULE_LENGTH,
  splitNumberedRules,
  type PolicyRule,
} from "./policy-documents";
import {
  DEFAULT_POLICY_LIMIT,
  DEFAULT_PRODUCT_LIMIT,
  MAX_DOCUMENT_NAME_LENGTH,
  MAX_POLICY_DOCUMENT_LENGTH,
  POLICY_ABSTAIN_MESSAGE,
  POLICY_SEARCH_SQL,
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_EMPTY_MESSAGE,
  PRODUCT_SEARCH_SQL,
  PRODUCT_SIMILARITY_THRESHOLD,
} from "./retrieval-config";
import { confirmationTokenSchema } from "./security";

export {
  DEFAULT_POLICY_LIMIT,
  DEFAULT_PRODUCT_LIMIT,
  MAX_DOCUMENT_NAME_LENGTH,
  MAX_POLICY_DOCUMENT_LENGTH,
  POLICY_ABSTAIN_MESSAGE,
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_EMPTY_MESSAGE,
  PRODUCT_SIMILARITY_THRESHOLD,
} from "./retrieval-config";

export class PolicyDocumentError extends Error {
  constructor(
    readonly code: "invalid" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "PolicyDocumentError";
  }
}

function asString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function similarity(value: unknown): number {
  return Math.round(asNumber(value) * 10000) / 10000;
}

export const searchSalesPolicyInputSchema = z.strictObject({
  question: z
    .string()
    .trim()
    .min(2, "Ask a question with at least two characters.")
    .max(500),
});

export const findProductsInputSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(2, "Describe a product with at least two characters.")
    .max(500),
});

export const addPolicyDocumentInputSchema = z.strictObject({
  document: z.string().trim().min(1).max(MAX_DOCUMENT_NAME_LENGTH),
  content: z.string().trim().min(1).max(MAX_POLICY_DOCUMENT_LENGTH),
  confirmationToken: confirmationTokenSchema,
});

export type SearchSalesPolicyInput = z.infer<
  typeof searchSalesPolicyInputSchema
>;
export type FindProductsInput = z.infer<typeof findProductsInputSchema>;
export type AddPolicyDocumentInput = z.infer<
  typeof addPolicyDocumentInputSchema
>;

export interface PolicyPassage {
  document: string;
  line: number;
  text: string;
  similarity: number;
}

export interface PolicySearchResult {
  question: string;
  // `matches` is the canonical name; `passages` is kept for compatibility.
  matches: PolicyPassage[];
  passages: PolicyPassage[];
  count: number;
  abstained: boolean;
  threshold: number;
  message?: string;
  cacheScope: "private";
}

export interface ProductMatch {
  productId: string;
  name: string;
  category: string;
  description: string;
  listPrice: number;
  similarity: number;
}

export interface ProductSearchResult {
  query: string;
  products: ProductMatch[];
  count: number;
  threshold: number;
  message?: string;
  cacheScope: "private";
}

export interface AddPolicyDocumentResult {
  document: string;
  passages: number;
  replaced: boolean;
  cacheScope: "private";
}

/**
 * Parses the exact document shape `add_policy_document` accepts. The parser is
 * the same one the seed data uses, so a document added through the tool is
 * split and cited the same way.
 */
export function preparePolicyDocument(content: string): PolicyRule[] {
  if (typeof content !== "string" || content.trim() === "") {
    throw new PolicyDocumentError(
      "invalid",
      "A policy document needs numbered rules.",
    );
  }
  if (content.length > MAX_POLICY_DOCUMENT_LENGTH) {
    throw new PolicyDocumentError(
      "too_large",
      `A policy document can have at most ${MAX_POLICY_DOCUMENT_LENGTH} characters.`,
    );
  }

  try {
    return splitNumberedRules(content);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "The policy document is invalid.";
    const tooLarge =
      message.includes(`at most ${MAX_POLICY_RULES}`) ||
      message.includes(`limit is ${MAX_POLICY_RULE_LENGTH}`);
    throw new PolicyDocumentError(tooLarge ? "too_large" : "invalid", message);
  }
}

/**
 * Returns the closest passages for the caller's company, or abstains when none
 * reach the threshold. The company is always the verified request context; the
 * model cannot pass it in.
 */
export async function searchSalesPolicy(
  db: Queryable,
  organizationId: string,
  question: string,
  questionVector: number[],
): Promise<PolicySearchResult> {
  const rows = await db.query(POLICY_SEARCH_SQL, [
    organizationId,
    toVectorLiteral(questionVector),
    DEFAULT_POLICY_LIMIT,
  ]);

  const matches: PolicyPassage[] = rows
    .map((row) => ({
      document: asString(row.document),
      line: Math.trunc(asNumber(row.line)),
      text: asString(row.text),
      similarity: similarity(row.similarity),
    }))
    .filter((passage) => passage.similarity >= POLICY_SIMILARITY_THRESHOLD);

  const abstained = matches.length === 0;
  return {
    question,
    matches,
    passages: matches,
    count: matches.length,
    abstained,
    threshold: POLICY_SIMILARITY_THRESHOLD,
    ...(abstained ? { message: POLICY_ABSTAIN_MESSAGE } : {}),
    cacheScope: "private",
  };
}

/** Finds products by the meaning of their descriptions, for the caller's company. */
export async function findProducts(
  db: Queryable,
  organizationId: string,
  query: string,
  queryVector: number[],
): Promise<ProductSearchResult> {
  const rows = await db.query(PRODUCT_SEARCH_SQL, [
    organizationId,
    toVectorLiteral(queryVector),
    DEFAULT_PRODUCT_LIMIT,
  ]);

  const products: ProductMatch[] = rows
    .map((row) => ({
      productId: asString(row.product_id),
      name: asString(row.name),
      category: asString(row.category),
      description: asString(row.description),
      listPrice: asNumber(row.list_price),
      similarity: similarity(row.similarity),
    }))
    .filter((product) => product.similarity >= PRODUCT_SIMILARITY_THRESHOLD);

  return {
    query,
    products,
    count: products.length,
    threshold: PRODUCT_SIMILARITY_THRESHOLD,
    ...(products.length === 0 ? { message: PRODUCT_EMPTY_MESSAGE } : {}),
    cacheScope: "private",
  };
}

/**
 * Replaces one document and every passage that belonged to it. The caller runs
 * this inside `withTenant`, so the delete and the inserts commit together and a
 * failure leaves the previous version in place.
 */
export async function replacePolicyDocument(
  db: Queryable,
  organizationId: string,
  document: string,
  rules: PolicyRule[],
  vectors: number[][],
): Promise<AddPolicyDocumentResult> {
  const name = document.trim();
  if (name === "" || name.length > MAX_DOCUMENT_NAME_LENGTH) {
    throw new PolicyDocumentError(
      "invalid",
      `A document name must be 1 to ${MAX_DOCUMENT_NAME_LENGTH} characters.`,
    );
  }
  if (rules.length === 0 || rules.length > MAX_POLICY_RULES) {
    throw new PolicyDocumentError(
      "invalid",
      `A document needs 1 to ${MAX_POLICY_RULES} numbered rules.`,
    );
  }
  if (vectors.length !== rules.length) {
    throw new PolicyDocumentError(
      "invalid",
      "Every rule needs exactly one embedding.",
    );
  }

  const previous = await db.query(
    `DELETE FROM sales.policy_documents
      WHERE org_id = $1 AND document = $2
      RETURNING document`,
    [organizationId, name],
  );

  await db.query(
    `INSERT INTO sales.policy_documents (org_id, document)
     VALUES ($1, $2)`,
    [organizationId, name],
  );

  for (const [index, rule] of rules.entries()) {
    const vector = vectors[index];
    if (!vector) {
      throw new PolicyDocumentError(
        "invalid",
        `Rule ${rule.line} has no embedding.`,
      );
    }
    await db.query(
      `INSERT INTO sales.policy_passages (
         org_id, document, line, text, embedding, embedding_model
       )
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [
        organizationId,
        name,
        rule.line,
        rule.text,
        toVectorLiteral(vector),
        EMBEDDING_MODEL,
      ],
    );
  }

  return {
    document: name,
    passages: rules.length,
    replaced: previous.length > 0,
    cacheScope: "private",
  };
}
