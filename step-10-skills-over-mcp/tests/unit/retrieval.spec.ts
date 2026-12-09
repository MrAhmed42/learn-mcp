import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/db";
import {
  EMBEDDING_MODEL,
  deterministicEmbedding,
} from "../../src/embeddings";
import {
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_SIMILARITY_THRESHOLD,
  PolicyDocumentError,
  addPolicyDocumentInputSchema,
  findProducts,
  findProductsInputSchema,
  preparePolicyDocument,
  replacePolicyDocument,
  searchSalesPolicy,
  searchSalesPolicyInputSchema,
} from "../../src/retrieval";

type Call = { sql: string; params: unknown[] };

class ScriptedDatabase implements Queryable {
  readonly calls: Call[] = [];
  closed = false;

  constructor(
    private readonly handler: (
      sql: string,
      params: unknown[],
    ) => Record<string, unknown>[] = () => [],
  ) {}

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    return this.handler(sql, params);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe("search_sales_policy", () => {
  it("scopes the query to the company and keeps only passages above the threshold", async () => {
    const db = new ScriptedDatabase(() => [
      {
        document: "Company A Sales Policy",
        line: "1",
        text: "Discounts may go up to 15%.",
        similarity: "0.81",
      },
      {
        document: "Company A Sales Policy",
        line: "4",
        text: "Cold-chain products need insulated packaging.",
        similarity: "0.40",
      },
    ]);

    const result = await searchSalesPolicy(
      db,
      "org-a",
      "What discount can I offer?",
      deterministicEmbedding("What discount can I offer?"),
    );

    expect(result.abstained).toBe(false);
    expect(result.count).toBe(1);
    expect(result.threshold).toBe(POLICY_SIMILARITY_THRESHOLD);
    expect(result.message).toBeUndefined();
    expect(result.passages).toEqual([
      {
        document: "Company A Sales Policy",
        line: 1,
        text: "Discounts may go up to 15%.",
        similarity: 0.81,
      },
    ]);

    const [call] = db.calls;
    expect(call.params[0]).toBe("org-a");
    expect(call.params[1]).toMatch(/^\[/);
    expect(call.params[2]).toBe(3);
    expect(call.sql).toContain("WHERE org_id = $1");
    expect(call.sql).toContain("embedding <=> $2::vector");
    expect(call.sql).not.toContain("org-b");
  });

  it("abstains when the closest passages are below the threshold", async () => {
    const db = new ScriptedDatabase(() => [
      {
        document: "Company A Sales Policy",
        line: "3",
        text: "Credit terms are net 30.",
        similarity: "0.21",
      },
    ]);

    const result = await searchSalesPolicy(
      db,
      "org-a",
      "Which van should I buy?",
      deterministicEmbedding("Which van should I buy?"),
    );

    expect(result.abstained).toBe(true);
    expect(result.count).toBe(0);
    expect(result.passages).toEqual([]);
    expect(result.message).toContain("do not cover");
  });

  it("abstains when the company has no passages", async () => {
    const result = await searchSalesPolicy(
      new ScriptedDatabase(),
      "org-a",
      "What is the discount?",
      deterministicEmbedding("What is the discount?"),
    );

    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
    expect(result.message).toBeDefined();
  });
});

describe("find_products", () => {
  it("maps product rows and filters weak matches", async () => {
    const db = new ScriptedDatabase(() => [
      {
        product_id: "P-901",
        name: "Vaccine Refrigerator",
        category: "Cold Storage",
        description: "Keeps vaccines at a steady 2 to 8 degrees Celsius.",
        list_price: "1850.00",
        similarity: "0.77",
      },
      {
        product_id: "P-001",
        name: "Standing Desk",
        category: "Office",
        description: "A height-adjustable desk.",
        list_price: "420.00",
        similarity: "0.10",
      },
    ]);

    const result = await findProducts(
      db,
      "org-a",
      "something for keeping vaccines cold",
      deterministicEmbedding("something for keeping vaccines cold"),
    );

    expect(result.count).toBe(1);
    expect(result.threshold).toBe(PRODUCT_SIMILARITY_THRESHOLD);
    expect(result.message).toBeUndefined();
    expect(result.products).toEqual([
      {
        productId: "P-901",
        name: "Vaccine Refrigerator",
        category: "Cold Storage",
        description: "Keeps vaccines at a steady 2 to 8 degrees Celsius.",
        listPrice: 1850,
        similarity: 0.77,
      },
    ]);

    const [call] = db.calls;
    expect(call.params[0]).toBe("org-a");
    expect(call.params[2]).toBe(5);
    expect(call.sql).toContain("FROM sales.products p");
    expect(call.sql).toContain("p.org_id = $1");
    expect(call.sql).toContain("p.embedding <=> $2::vector");
  });

  it("returns an empty result with a helpful message", async () => {
    const result = await findProducts(
      new ScriptedDatabase(),
      "org-a",
      "industrial forklift",
      deterministicEmbedding("industrial forklift"),
    );

    expect(result.products).toEqual([]);
    expect(result.count).toBe(0);
    expect(result.message).toContain("No products matched");
  });
});

describe("add_policy_document", () => {
  it("replaces the previous version and inserts one passage per rule", async () => {
    const db = new ScriptedDatabase((sql) => {
      if (sql.includes("DELETE FROM sales.policy_documents")) {
        return [{ document: "Partner Policy" }];
      }
      return [];
    });
    const rules = preparePolicyDocument(
      "1. Discounts: up to 10%.\n2. Returns: within 7 days.",
    );
    const vectors = rules.map((rule) => deterministicEmbedding(rule.text));

    const result = await replacePolicyDocument(
      db,
      "org-a",
      " Partner Policy ",
      rules,
      vectors,
    );

    expect(result).toEqual({
      document: "Partner Policy",
      passages: 2,
      replaced: true,
      cacheScope: "private",
    });

    const deleteCall = db.calls.find((call) =>
      call.sql.includes("DELETE FROM sales.policy_documents"),
    );
    expect(deleteCall?.params).toEqual(["org-a", "Partner Policy"]);

    const documentInsert = db.calls.find(
      (call) =>
        call.sql.includes("INSERT INTO sales.policy_documents") &&
        !call.sql.includes("INSERT INTO sales.policy_passages"),
    );
    expect(documentInsert?.params).toEqual(["org-a", "Partner Policy"]);

    const passageCalls = db.calls.filter((call) =>
      call.sql.includes("INSERT INTO sales.policy_passages"),
    );
    expect(passageCalls).toHaveLength(2);
    expect(passageCalls[0].params.slice(0, 4)).toEqual([
      "org-a",
      "Partner Policy",
      1,
      "Discounts: up to 10%.",
    ]);
    expect(passageCalls[0].params[4]).toMatch(/^\[/);
    expect(passageCalls[0].params[5]).toBe(EMBEDDING_MODEL);
    expect(passageCalls[1].params.slice(2, 4)).toEqual([
      2,
      "Returns: within 7 days.",
    ]);
  });

  it("reports replaced false when the document is new", async () => {
    const rules = preparePolicyDocument("1. First rule.");
    const db = new ScriptedDatabase(() => []);

    const result = await replacePolicyDocument(
      db,
      "org-a",
      "New Policy",
      rules,
      rules.map((rule) => deterministicEmbedding(rule.text)),
    );

    expect(result.replaced).toBe(false);
  });

  it("rejects invalid documents and a vector count that does not match", async () => {
    expect(() => preparePolicyDocument("not numbered")).toThrow(
      PolicyDocumentError,
    );

    const tooManyRules = Array.from(
      { length: 201 },
      (_, index) => `${index + 1}. Rule ${index + 1}.`,
    ).join("\n");
    expect(() => preparePolicyDocument(tooManyRules)).toThrow(
      PolicyDocumentError,
    );

    expect(() =>
      preparePolicyDocument("1. " + "x".repeat(20_001)),
    ).toThrow(PolicyDocumentError);

    const rules = preparePolicyDocument("1. One.\n2. Two.");
    await expect(
      replacePolicyDocument(
        new ScriptedDatabase(),
        "org-a",
        "Policy",
        rules,
        [deterministicEmbedding("only one")],
      ),
    ).rejects.toBeInstanceOf(PolicyDocumentError);
  });
});

describe("retrieval input validation", () => {
  it("accepts the documented inputs", () => {
    expect(
      searchSalesPolicyInputSchema.safeParse({ question: "What discount?" })
        .success,
    ).toBe(true);
    expect(
      findProductsInputSchema.safeParse({ query: "cold storage" }).success,
    ).toBe(true);
    expect(
      addPolicyDocumentInputSchema.safeParse({
        document: "Partner Policy",
        content: "1. Discounts: up to 10%.",
      }).success,
    ).toBe(true);
  });

  it("rejects company and user IDs, empty text and oversized input", () => {
    const schemas = [
      { schema: searchSalesPolicyInputSchema, input: { question: "discount" } },
      { schema: findProductsInputSchema, input: { query: "cold storage" } },
      {
        schema: addPolicyDocumentInputSchema,
        input: {
          document: "Partner Policy",
          content: "1. Discounts: up to 10%.",
        },
      },
    ];

    for (const { schema, input } of schemas) {
      for (const key of ["orgId", "organizationId", "companyId", "userId"]) {
        expect(schema.safeParse({ ...input, [key]: "org-b" }).success).toBe(
          false,
        );
      }
    }

    expect(searchSalesPolicyInputSchema.safeParse({ question: "" }).success).toBe(
      false,
    );
    expect(findProductsInputSchema.safeParse({ query: "" }).success).toBe(false);
    expect(
      addPolicyDocumentInputSchema.safeParse({
        document: "",
        content: "1. Rule.",
      }).success,
    ).toBe(false);
    expect(
      addPolicyDocumentInputSchema.safeParse({
        document: "Policy",
        content: "1. " + "x".repeat(20_001),
      }).success,
    ).toBe(false);
  });
});
