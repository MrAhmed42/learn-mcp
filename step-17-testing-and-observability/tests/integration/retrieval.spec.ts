import { describe, expect, it } from "vitest";
import { env as workerEnv } from "cloudflare:workers";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import type { Queryable } from "../../src/db";
import { createServer, type RequestAuth, type ServerEnv } from "../../src/server";
import { deterministicEmbedding } from "../../src/embeddings";

type ToolResult = Awaited<ReturnType<McpClient["callTool"]>>;

class ScriptedDatabase implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  constructor(
    private readonly respond: (
      sql: string,
      params: unknown[],
    ) => Record<string, unknown>[] = () => [],
  ) {}
  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    return this.respond(sql, params);
  }
  async close(): Promise<void> {}
}

function tenantA(): RequestAuth {
  return { orgId: "org-a", userId: "user-a", organizationName: "Company A", role: "admin", tier: "shared" };
}
function tenantAMember(): RequestAuth {
  return { orgId: "org-a", userId: "user-a2", organizationName: "Company A", role: "member", tier: "shared" };
}

async function withClient<T>(tenant: RequestAuth, database: Queryable, fn: (client: McpClient) => Promise<T>): Promise<T> {
  const server = createServer(
    { DB: {} as D1Database, TENANT_KV: {} as KVNamespace, REQUIRE_CONFIRMATIONS: "false", USE_TEST_EMBEDDER: "true", database, USER_STATE: workerEnv.USER_STATE } satisfies ServerEnv,
    tenant,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "retrieval-test", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function text(result: ToolResult): string {
  return result.content?.[0]?.type === "text" ? result.content[0].text : "";
}

describe("search_sales_policy tool", () => {
  it("returns matches with citation and abstains on low similarity", async () => {
    const db = new ScriptedDatabase((sql) => {
      if (sql.includes("FROM sales.policy_passages")) {
        return [
          { document: "Company A Sales Policy", line: "1", text: "Discounts up to 15%.", similarity: "0.92" },
          { document: "Company A Sales Policy", line: "3", text: "Credit terms net 30.", similarity: "0.12" },
        ];
      }
      return [];
    });

    const result = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "search_sales_policy", arguments: { question: "What discount can I offer?" } }),
    );
    expect(result.isError).not.toBe(true);
    const sc = result.structuredContent as any;
    expect(sc.abstained).toBe(false);
    expect(sc.matches).toHaveLength(1);
    expect(sc.matches[0]).toMatchObject({ document: "Company A Sales Policy", line: 1, text: "Discounts up to 15%." });
    expect(sc.matches[0].similarity).toBeGreaterThan(0.5);
    expect(sc.cacheScope).toBe("private");

    // Company scoping: org comes from tenant context, not args.
    const call = db.calls.find((c) => c.sql.includes("FROM sales.policy_passages"));
    expect(call?.params[0]).toBe("org-a");
    expect(call?.sql).toContain("embedding <=> $2::vector");
    expect(call?.sql).toContain("LIMIT $3");
  });

  it("abstains cleanly when nothing meets threshold", async () => {
    const db = new ScriptedDatabase((sql) => {
      if (sql.includes("FROM sales.policy_passages")) {
        return [{ document: "Company A Sales Policy", line: "2", text: "Returns within 30 days.", similarity: "0.11" }];
      }
      return [];
    });
    const result = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "search_sales_policy", arguments: { question: "Which van should I buy?" } }),
    );
    expect(result.isError).not.toBe(true);
    const sc = result.structuredContent as any;
    expect(sc.abstained).toBe(true);
    expect(sc.matches).toEqual([]);
    expect(sc.message).toMatch(/do not cover/i);
  });
});

describe("find_products tool", () => {
  it("returns company-scoped matches and abstains when none match", async () => {
    const db = new ScriptedDatabase((sql) => {
      if (sql.includes("FROM sales.products p")) {
        // Simulate only company A rows visible under tenant tx
        return [
          { product_id: "P-901", name: "Vaccine Refrigerator", category: "Cold Storage", description: "Keeps vaccines cold.", list_price: "1850", similarity: "0.88" },
          { product_id: "P-003", name: "Desk Lamp", category: "Office", description: "LED lamp.", list_price: "35", similarity: "0.05" },
        ];
      }
      return [];
    });
    const result = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "find_products", arguments: { query: "something for keeping vaccines cold" } }),
    );
    expect(result.isError).not.toBe(true);
    const sc = result.structuredContent as any;
    expect(sc.count).toBe(1);
    expect(sc.products[0]).toMatchObject({ productId: "P-901", name: "Vaccine Refrigerator" });
    expect(sc.products.find((p: any) => p.productId === "P-003")).toBeUndefined();

    const call = db.calls.find((c) => c.sql.includes("FROM sales.products p"));
    expect(call?.params[0]).toBe("org-a");
  });

  it("abstains when no product is close enough", async () => {
    const db = new ScriptedDatabase(() => []);
    const result = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "find_products", arguments: { query: "industrial forklift" } }),
    );
    const sc = result.structuredContent as any;
    expect(sc.products).toEqual([]);
    expect(sc.count).toBe(0);
    expect(sc.message).toMatch(/No products matched/i);
  });
});

describe("add_policy_document tool", () => {
  it("rejects non-admin member", async () => {
    const db = new ScriptedDatabase();
    const result = await withClient(tenantAMember(), db, (c) =>
      c.callTool({ name: "add_policy_document", arguments: { document: "X", content: "1. Rule." } }),
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/403/);
    expect(text(result)).toMatch(/Admin/);
    expect(db.calls).toEqual([]);
  });

  it("rejects empty or oversized document with clear errors", async () => {
    const db = new ScriptedDatabase();
    const empty = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "add_policy_document", arguments: { document: "X", content: "   " } }),
    );
    expect(empty.isError).toBe(true);

    const oversized = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "add_policy_document", arguments: { document: "X", content: "1. " + "x".repeat(20050) } }),
    );
    expect(oversized.isError).toBe(true);
    expect(text(oversized).length).toBeGreaterThan(0);
  });

  it("replaces prior version atomically inside tenant tx (admin success)", async () => {
    const db = new ScriptedDatabase((sql) => {
      if (sql.includes("DELETE FROM sales.policy_documents")) return [{ document: "Partner Policy" }];
      return [];
    });
    const result = await withClient(tenantA(), db, (c) =>
      c.callTool({ name: "add_policy_document", arguments: { document: "Partner Policy", content: "1. Discounts up to 10%.\n2. Returns within 7 days." } }),
    );
    expect(result.isError).not.toBe(true);
    const sc = result.structuredContent as any;
    expect(sc).toMatchObject({ document: "Partner Policy", passages: 2, replaced: true, cacheScope: "private" });

    // All writes scoped to org-a
    const writes = db.calls.filter((c) => c.sql.includes("sales.policy_"));
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w.params[0]).toBe("org-a");
    // delete happened before inserts (atomic replacement in same tx handled by withTenant)
    const delIdx = db.calls.findIndex((c) => c.sql.includes("DELETE FROM sales.policy_documents"));
    const insIdx = db.calls.findIndex((c) => c.sql.includes("INSERT INTO sales.policy_passages"));
    expect(delIdx).toBeGreaterThan(-1);
    expect(insIdx).toBeGreaterThan(delIdx);
  });
});
