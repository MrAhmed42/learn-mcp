import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  deterministicEmbedding,
  embed,
  toVectorLiteral,
} from "../../src/embeddings";
import {
  COMPANY_A_POLICY,
  COMPANY_B_POLICY,
  splitNumberedRules,
} from "../../src/policy-documents";

function cosine(left: number[], right: number[]): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

function ruleMatching(content: string, pattern: RegExp): string {
  const rule = splitNumberedRules(content).find((candidate) =>
    pattern.test(candidate.text),
  );
  if (!rule) throw new Error(`No rule matches ${pattern}.`);
  return rule.text;
}

describe("deterministic test embedder", () => {
  it("returns 1,024 finite, normalized numbers and is deterministic", () => {
    const first = deterministicEmbedding("Can we keep vaccines cold?");
    const second = deterministicEmbedding("Can we keep vaccines cold?");

    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first).toEqual(second);
    expect(first.every((value) => Number.isFinite(value))).toBe(true);

    const norm = Math.sqrt(
      first.reduce((sum, value) => sum + value * value, 0),
    );
    expect(norm).toBeCloseTo(1, 5);
  });

  it("clusters the fixture question with the cold-storage rule, not credit terms", () => {
    const coldRule = ruleMatching(COMPANY_A_POLICY.content, /cold/i);
    const creditRule = ruleMatching(COMPANY_A_POLICY.content, /credit/i);
    const question = deterministicEmbedding(
      "Do you sell anything for keeping vaccines cold?",
    );

    expect(cosine(question, deterministicEmbedding(coldRule))).toBeGreaterThan(
      cosine(question, deterministicEmbedding(creditRule)),
    );
  });

  it("needs no network when USE_TEST_EMBEDDER is true", async () => {
    const vectors = await embed(["cold storage", "credit terms"], {
      USE_TEST_EMBEDDER: "true",
    });

    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("rejects empty text", async () => {
    await expect(
      embed(["   "], { USE_TEST_EMBEDDER: "true" }),
    ).rejects.toBeInstanceOf(EmbeddingError);
  });

  it("fails loudly on a wrong dimension or a non-finite number", async () => {
    const wrongSize = {
      run: async () => ({ data: [[1, 2, 3]] }),
    } as unknown as Ai;
    await expect(embed(["hello"], { AI: wrongSize })).rejects.toBeInstanceOf(
      EmbeddingError,
    );

    const nonFinite = {
      run: async () => ({
        data: [new Array(EMBEDDING_DIMENSIONS).fill(Number.POSITIVE_INFINITY)],
      }),
    } as unknown as Ai;
    await expect(embed(["hello"], { AI: nonFinite })).rejects.toBeInstanceOf(
      EmbeddingError,
    );
  });
});

describe("numbered policy rules", () => {
  it("keeps the exact document line numbers and text", () => {
    const rules = splitNumberedRules(COMPANY_A_POLICY.content);

    expect(rules.map((rule) => rule.line)).toEqual([1, 2, 3, 4]);
    expect(rules[0].text).toMatch(/15%/);
  });

  it("uses a lower discount limit for Company B", () => {
    const rules = splitNumberedRules(COMPANY_B_POLICY.content);

    expect(rules[0].text).toMatch(/5%/);
    expect(rules[0].text).not.toMatch(/15%/);
  });

  it("rejects unnumbered text, duplicate lines and empty documents", () => {
    expect(() => splitNumberedRules("Discounts are allowed.")).toThrow();
    expect(() => splitNumberedRules("1. One\n1. Again")).toThrow();
    expect(() => splitNumberedRules("   ")).toThrow();
  });

  it("formats a pgvector literal", () => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.5);

    expect(toVectorLiteral(vector)).toBe(`[${vector.join(",")}]`);
    expect(() => toVectorLiteral([1, 2, 3])).toThrow(EmbeddingError);
  });
});
