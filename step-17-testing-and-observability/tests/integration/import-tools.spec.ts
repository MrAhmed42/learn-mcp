import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import type { Queryable } from "../../src/db";
import { createServer, type RequestAuth, type ServerEnv } from "../../src/server";
import { getImportStatus, handleQueueBatch, startOrderImport } from "../../src/imports";
import type { ImportQueueMessage } from "../../src/imports";
import { parseOrderImportCsv } from "../../src/imports";

interface ImportRow {
  orgId: string;
  importId: string;
  startedByUserId: string;
  status: string;
  refusalReason: string | null;
  totalRows: number;
  totalBatches: number;
  rowsDone: number;
  rowsFailed: number;
}

interface OrderRow {
  orgId: string;
  customerId: string;
  orderDate: string;
}

/**
 * A transactional in-memory stand-in for the Neon branch. It understands just
 * the fixed SQL imports.ts runs, and it snapshots state on BEGIN so a simulated
 * failure in the middle of a batch rolls back exactly like withTenant does.
 */
class ImportRecorder implements Queryable {
  customers = new Map<string, Set<string>>();
  products = new Map<string, Map<string, number>>();
  imports = new Map<string, ImportRow>();
  batches = new Set<string>();
  importRows = new Map<string, { status: string; orderId: string | null; reason: string | null }>();
  failures = new Map<string, { rowNumber: number; reason: string; rawRow: string }>();
  orders = new Map<string, OrderRow>();
  orderItems = new Map<string, { productId: string; quantity: number; unitPrice: number }>();
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  failNextOrderInsert = false;

  private snapshot: null | {
    imports: Map<string, ImportRow>;
    batches: Set<string>;
    importRows: Map<string, { status: string; orderId: string | null; reason: string | null }>;
    failures: Map<string, { rowNumber: number; reason: string; rawRow: string }>;
    orders: Map<string, OrderRow>;
    orderItems: Map<string, { productId: string; quantity: number; unitPrice: number }>;
  } = null;

  seedCustomer(orgId: string, customerId: string): this {
    if (!this.customers.has(orgId)) this.customers.set(orgId, new Set());
    this.customers.get(orgId)!.add(customerId);
    return this;
  }

  seedProduct(orgId: string, productId: string, listPrice: number): this {
    if (!this.products.has(orgId)) this.products.set(orgId, new Map());
    this.products.get(orgId)!.set(productId, listPrice);
    return this;
  }

  private key(orgId: unknown, importId: unknown): string {
    return `${String(orgId)}:${String(importId)}`;
  }

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const statement = sql.trim();

    if (statement === "BEGIN") {
      this.snapshot = {
        imports: new Map([...this.imports].map(([k, v]) => [k, { ...v }])),
        batches: new Set(this.batches),
        importRows: new Map([...this.importRows].map(([k, v]) => [k, { ...v }])),
        failures: new Map([...this.failures].map(([k, v]) => [k, { ...v }])),
        orders: new Map([...this.orders].map(([k, v]) => [k, { ...v }])),
        orderItems: new Map([...this.orderItems].map(([k, v]) => [k, { ...v }])),
      };
      return [];
    }
    if (statement === "COMMIT") {
      this.snapshot = null;
      return [];
    }
    if (statement === "ROLLBACK") {
      if (this.snapshot) {
        this.imports = this.snapshot.imports;
        this.batches = this.snapshot.batches;
        this.importRows = this.snapshot.importRows;
        this.failures = this.snapshot.failures;
        this.orders = this.snapshot.orders;
        this.orderItems = this.snapshot.orderItems;
        this.snapshot = null;
      }
      return [];
    }
    if (sql.includes("set_config")) {
      return [{ set_config: String(params[0] ?? "") }];
    }
    this.calls.push({ sql, params });

    if (sql.includes("INSERT INTO sales.imports")) {
      const [orgId, importId, startedBy, totalRows, totalBatches] = params;
      this.imports.set(this.key(orgId, importId), {
        orgId: String(orgId),
        importId: String(importId),
        startedByUserId: String(startedBy),
        status: "queued",
        refusalReason: null,
        totalRows: Number(totalRows),
        totalBatches: Number(totalBatches),
        rowsDone: 0,
        rowsFailed: 0,
      });
      return [];
    }
    if (sql.includes("SELECT started_by_user_id")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      return row
        ? [{ started_by_user_id: row.startedByUserId, status: row.status, total_batches: row.totalBatches }]
        : [];
    }
    if (sql.includes("INSERT INTO sales.import_batches")) {
      const k = `${params[0]}:${params[1]}:${params[2]}`;
      if (this.batches.has(k)) return [];
      this.batches.add(k);
      return [{ batch_index: params[2] }];
    }
    if (sql.includes("INSERT INTO sales.import_rows")) {
      const [orgId, importId, rowNumber] = params;
      const k = `${orgId}:${importId}:${rowNumber}`;
      if (this.importRows.has(k)) return [];
      // The failed shape carries reason and raw_row after row_number; the
      // imported shape carries only order_id.
      const failed = params.length >= 5;
      this.importRows.set(k, {
        status: failed ? "failed" : "imported",
        orderId: failed ? null : String(params[3]),
        reason: failed ? String(params[3]) : null,
      });
      return [{ row_number: Number(rowNumber) }];
    }
    if (sql.includes("SELECT customer_id FROM sales.customers")) {
      const orgId = String(params[0]);
      const ids = params[1] as string[];
      const known = this.customers.get(orgId) ?? new Set<string>();
      return ids.filter((id) => known.has(id)).map((id) => ({ customer_id: id }));
    }
    if (sql.includes("SELECT product_id, list_price FROM sales.products")) {
      const orgId = String(params[0]);
      const ids = params[1] as string[];
      const prices = this.products.get(orgId) ?? new Map<string, number>();
      return ids
        .filter((id) => prices.has(id))
        .map((id) => ({ product_id: id, list_price: prices.get(id) }));
    }
    if (sql.includes("INSERT INTO sales.orders")) {
      if (this.failNextOrderInsert) {
        this.failNextOrderInsert = false;
        throw new Error("simulated transient database error");
      }
      const [orgId, orderId, customerId, orderDate] = params;
      if (this.orders.has(String(orderId))) return [];
      this.orders.set(String(orderId), {
        orgId: String(orgId),
        customerId: String(customerId),
        orderDate: String(orderDate),
      });
      return [{ order_id: orderId }];
    }
    if (sql.includes("INSERT INTO sales.order_items")) {
      const orderId = String(params[1]);
      if (!this.orderItems.has(orderId)) {
        this.orderItems.set(orderId, {
          productId: String(params[2]),
          quantity: Number(params[3]),
          unitPrice: Number(params[4]),
        });
      }
      return [];
    }
    if (sql.includes("INSERT INTO sales.import_failures")) {
      const [orgId, importId, rowNumber, reason, rawRow] = params;
      const k = `${orgId}:${importId}:${rowNumber}`;
      if (!this.failures.has(k)) {
        this.failures.set(k, {
          rowNumber: Number(rowNumber),
          reason: String(reason),
          rawRow: String(rawRow ?? ""),
        });
      }
      return [];
    }
    if (sql.includes("rows_done = rows_done +")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      if (row) {
        row.rowsDone += Number(params[2]);
        row.rowsFailed += Number(params[3]);
      }
      return [];
    }
    if (sql.includes("AS processed")) {
      const prefix = `${params[0]}:${params[1]}:`;
      let count = 0;
      for (const k of this.batches) if (k.startsWith(prefix)) count += 1;
      return [{ processed: count }];
    }
    if (sql.includes("SELECT rows_failed")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      return row ? [{ rows_failed: row.rowsFailed }] : [];
    }
    if (sql.includes("SET status = 'refused'")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      if (row && !["completed", "completed_with_errors", "refused"].includes(row.status)) {
        row.status = "refused";
        row.refusalReason = String(params[2]);
      }
      return [];
    }
    if (sql.includes("SET status = $3")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      if (row) row.status = String(params[2]);
      return [];
    }
    if (sql.includes("SET status = 'processing'")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      if (row && row.status === "queued") row.status = "processing";
      return [];
    }
    if (sql.includes("FROM sales.imports i")) {
      const row = this.imports.get(this.key(params[0], params[1]));
      if (!row || row.startedByUserId !== String(params[2])) return [];
      const prefix = `${params[0]}:${params[1]}:`;
      let count = 0;
      for (const k of this.batches) if (k.startsWith(prefix)) count += 1;
      return [
        {
          status: row.status,
          refusal_reason: row.refusalReason,
          total_rows: row.totalRows,
          total_batches: row.totalBatches,
          rows_done: row.rowsDone,
          rows_failed: row.rowsFailed,
          batches_done: count,
        },
      ];
    }
    if (sql.includes("GROUP BY reason")) {
      const prefix = `${params[0]}:${params[1]}:`;
      const limit = Number(params[2]);
      const counts = new Map<string, number>();
      for (const [k, value] of this.failures) {
        if (!k.startsWith(prefix)) continue;
        counts.set(value.reason, (counts.get(value.reason) ?? 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([reason, count]) => ({ reason, count }));
    }
    if (sql.includes("row_number, reason")) {
      const prefix = `${params[0]}:${params[1]}:`;
      const limit = Number(params[2]);
      return [...this.failures.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([, value]) => value)
        .sort((a, b) => a.rowNumber - b.rowNumber)
        .slice(0, limit)
        .map((value) => ({ row_number: value.rowNumber, reason: value.reason }));
    }
    return [];
  }

  async close(): Promise<void> {}
}

class FakeQueue {
  readonly sent: ImportQueueMessage[] = [];
  async sendBatch(messages: Array<{ body: ImportQueueMessage }>): Promise<void> {
    for (const message of messages) this.sent.push(message.body);
  }
}

interface AuthorityRow {
  role: string | null;
  tier: string;
  databaseBinding: string;
}

function fakeD1(authority: AuthorityRow | null): D1Database {
  return {
    prepare() {
      return {
        bind() {
          return {
            first: async () => authority,
            all: async () => ({ results: [] }),
          };
        },
      };
    },
  } as unknown as D1Database;
}

function tenant(orgId: string, userId: string, role = "member"): RequestAuth {
  return { orgId, userId, role, tier: "shared", organizationName: orgId };
}

function fakeBatch(bodies: unknown[]) {
  const acks: number[] = [];
  const retries: number[] = [];
  const messages = bodies.map((body, index) => ({
    id: `msg-${index}`,
    body,
    timestamp: new Date(),
    attempts: 1,
    ack: () => {
      acks.push(index);
    },
    retry: () => {
      retries.push(index);
    },
  }));
  return { batch: { queue: "order-imports", messages } as unknown as MessageBatch, acks, retries };
}

function consumerEnv(
  recorder: ImportRecorder,
  authority: AuthorityRow | null = { role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" },
) {
  return { DB: fakeD1(authority), database: recorder };
}

const CSV = "customer_id,product_id,quantity,order_date\ncust-1,prod-1,2,2026-01-05\ncust-1,prod-2,1,2026-01-06";

async function withClient<T>(
  recorder: ImportRecorder,
  queue: FakeQueue,
  auth: RequestAuth,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const server = createServer(
    {
      DB: fakeD1({ role: auth.role, tier: "shared", databaseBinding: "HYPERDRIVE" }),
      TENANT_KV: {} as KVNamespace,
      database: recorder,
      USER_STATE: workerEnv.USER_STATE,
      ORDER_IMPORTS: queue as unknown as Queue,
    } as ServerEnv,
    auth,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "import-tools-test", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function payloadOf(result: { structuredContent?: unknown }): any {
  return result.structuredContent;
}

describe("order import tools and consumer", () => {
  it("advertises correct annotations for the import tools", async () => {
    await withClient(new ImportRecorder(), new FakeQueue(), tenant("org-1", "user-1"), async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect(byName.get("bulk_import_orders")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(byName.get("get_import_status")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    });
  });

  it("queues a CSV from the tool, then consumes it to completion", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-flow", "cust-1")
      .seedProduct("org-flow", "prod-1", 10)
      .seedProduct("org-flow", "prod-2", 5);
    const queue = new FakeQueue();
    const auth = tenant("org-flow", "user-1");

    const result = await withClient(recorder, queue, auth, (client) =>
      client.callTool({ name: "bulk_import_orders", arguments: { csv: CSV } }),
    );
    expect(result.isError).not.toBe(true);
    const payload = payloadOf(result);
    expect(payload.status).toBe("queued");
    expect(payload.totalRows).toBe(2);
    expect(payload.totalBatches).toBe(1);
    expect(typeof payload.importId).toBe("string");
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0]?.rows).toHaveLength(2);
    // Each batch carries the step 7 tenant envelope from the caller's context.
    expect(queue.sent[0]?.envelope).toMatchObject({ orgId: "org-flow", userId: "user-1" });
    expect(queue.sent[0]).toMatchObject({ batchIndex: 0, totalBatches: 1 });

    const delivery = fakeBatch(queue.sent);
    await handleQueueBatch(consumerEnv(recorder), delivery.batch);
    expect(delivery.acks).toEqual([0]);
    expect(delivery.retries).toEqual([]);
    expect(recorder.orders.size).toBe(2);

    const status = await getImportStatus(recorder, auth, payload.importId);
    expect(status).toMatchObject({
      status: "completed",
      isFinished: true,
      rowsDone: 2,
      rowsFailed: 0,
    });
  });

  it("is idempotent when the same batch is delivered twice", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-idem", "cust-1")
      .seedProduct("org-idem", "prod-1", 10)
      .seedProduct("org-idem", "prod-2", 5);
    const auth = tenant("org-idem", "user-1");

    const queue = new FakeQueue();
    await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(CSV),
    );

    const delivery = fakeBatch(queue.sent);
    await handleQueueBatch(consumerEnv(recorder), delivery.batch);
    const afterFirst = recorder.orders.size;
    expect(afterFirst).toBe(2);

    // Redeliver the exact same message: at-least-once delivery must not duplicate.
    const replay = fakeBatch(queue.sent);
    await handleQueueBatch(consumerEnv(recorder), replay.batch);
    expect(recorder.orders.size).toBe(afterFirst);
    expect(replay.acks).toEqual([0]);
  });

  it("records bad rows and finishes with errors", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-bad", "cust-1")
      .seedProduct("org-bad", "prod-1", 10);
    const auth = tenant("org-bad", "user-1");
    const csv = [
      "customer_id,product_id,quantity,order_date",
      "cust-1,prod-1,1,2026-01-05",
      "cust-missing,prod-1,1,2026-01-05",
      "cust-1,prod-1,abc,2026-01-05",
    ].join("\n");

    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(csv),
    );
    await handleQueueBatch(consumerEnv(recorder), fakeBatch(queue.sent).batch);

    const status = await getImportStatus(recorder, auth, started.importId);
    expect(status).toMatchObject({
      status: "completed_with_errors",
      isFinished: true,
      rowsDone: 1,
      rowsFailed: 2,
    });
    expect(status?.failures).toHaveLength(2);
    expect(status?.failures[0]?.reason).toMatch(/Unknown customer_id/);
    expect(status?.failures[1]?.reason).toMatch(/not a whole number/);
    expect(recorder.orders.size).toBe(1);
  });

  it("refuses the remaining batches when the starter was removed", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-removed", "cust-1")
      .seedProduct("org-removed", "prod-1", 10);
    const auth = tenant("org-removed", "user-1");
    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(CSV),
    );

    const delivery = fakeBatch(queue.sent);
    await handleQueueBatch(
      consumerEnv(recorder, { role: null, tier: "shared", databaseBinding: "HYPERDRIVE" }),
      delivery.batch,
    );

    expect(delivery.acks).toEqual([0]);
    expect(delivery.retries).toEqual([]);
    expect(recorder.orders.size).toBe(0);
    const status = await getImportStatus(recorder, auth, started.importId);
    expect(status?.status).toBe("refused");
    expect(status?.refusalReason).toMatch(/no longer a member/i);
  });

  it("refuses only the remaining batches when the user is removed mid-import", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-midway", "cust-1")
      .seedProduct("org-midway", "prod-1", 10);
    const auth = tenant("org-midway", "user-1");
    const queue = new FakeQueue();
    // More than one batch (BATCH_SIZE is 50), so the first can finish before the
    // removal takes effect on the later one.
    const rows = Array.from(
      { length: 51 },
      () => "cust-1,prod-1,1,2026-01-05",
    );
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(["customer_id,product_id,quantity,order_date", ...rows].join("\n")),
    );
    expect(queue.sent).toHaveLength(2);
    expect(queue.sent[0]?.rows).toHaveLength(50);
    expect(queue.sent[1]?.rows).toHaveLength(1);

    // Batch 0 runs while the user is still a member and imports 50 orders.
    const first = fakeBatch([queue.sent[0]]);
    await handleQueueBatch(consumerEnv(recorder), first.batch);
    expect(first.acks).toEqual([0]);
    expect(first.retries).toEqual([]);
    expect(recorder.orders.size).toBe(50);
    expect((await getImportStatus(recorder, auth, started.importId))?.status).toBe("processing");

    // The user is removed before batch 1 is delivered. The batch is refused and
    // acked (a permanent failure is never retried), and no more orders are written.
    const second = fakeBatch([queue.sent[1]]);
    await handleQueueBatch(
      consumerEnv(recorder, { role: null, tier: "shared", databaseBinding: "HYPERDRIVE" }),
      second.batch,
    );
    expect(second.acks).toEqual([0]);
    expect(second.retries).toEqual([]);
    expect(recorder.orders.size).toBe(50);

    const status = await getImportStatus(recorder, auth, started.importId);
    expect(status?.status).toBe("refused");
    expect(status?.refusalReason).toMatch(/no longer a member/i);
    expect(status?.rowsDone).toBe(50);
  });

  it("refuses the import when the starter's role can no longer import", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-demoted", "cust-1")
      .seedProduct("org-demoted", "prod-1", 10);
    const auth = tenant("org-demoted", "user-1");
    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(CSV),
    );

    await handleQueueBatch(
      consumerEnv(recorder, { role: "viewer", tier: "shared", databaseBinding: "HYPERDRIVE" }),
      fakeBatch(queue.sent).batch,
    );

    expect(recorder.orders.size).toBe(0);
    const status = await getImportStatus(recorder, auth, started.importId);
    expect(status?.status).toBe("refused");
    expect(status?.refusalReason).toMatch(/no longer has a role/i);
  });

  it("does not let another company read or process the import", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-a", "cust-1")
      .seedProduct("org-a", "prod-1", 10);
    const authA = tenant("org-a", "user-1");
    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      authA,
      parseOrderImportCsv(CSV),
    );

    // Another company's status lookup returns nothing.
    expect(await getImportStatus(recorder, tenant("org-b", "user-2"), started.importId)).toBeNull();

    // A forged message claiming company B cannot process company A's import.
    const forged = queue.sent.map((body) => ({
      ...body,
      envelope: { ...body.envelope, orgId: "org-b", userId: "user-2" },
    }));
    await handleQueueBatch(consumerEnv(recorder), fakeBatch(forged).batch);
    expect(recorder.orders.size).toBe(0);

    // Company A's own import is still queued until its real message is processed.
    expect((await getImportStatus(recorder, authA, started.importId))?.status).toBe("queued");
  });

  it("only the signed-in user can read their own import status", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-scope", "cust-1")
      .seedProduct("org-scope", "prod-1", 10);
    const owner = tenant("org-scope", "user-1");
    const colleague = tenant("org-scope", "user-2");
    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      owner,
      parseOrderImportCsv(CSV),
    );

    // Same company, different user: the import is invisible.
    expect(await getImportStatus(recorder, colleague, started.importId)).toBeNull();
    // The starter can read it.
    const mine = await getImportStatus(recorder, owner, started.importId);
    expect(mine?.importId).toBe(started.importId);
    expect(mine?.status).toBe("queued");
  });

  it("summarizes many failures by reason instead of dumping every row", async () => {
    const recorder = new ImportRecorder();
    const auth = tenant("org-summary", "user-1");
    // 25 bad rows that collapse to two identical reasons. An empty customer cell
    // fails with "Missing customer_id." before the customer is looked up; an
    // empty product cell fails with "Missing product_id.".
    const rows = [
      ...Array.from({ length: 15 }, () => ",prod-1,1,2026-01-05"),
      ...Array.from({ length: 10 }, () => "cust-1,,1,2026-01-05"),
    ];
    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(["customer_id,product_id,quantity,order_date", ...rows].join("\n")),
    );
    await handleQueueBatch(consumerEnv(recorder), fakeBatch(queue.sent).batch);

    const status = await getImportStatus(recorder, auth, started.importId);
    expect(status).toMatchObject({
      status: "completed_with_errors",
      isFinished: true,
      isRefused: false,
      rowsDone: 0,
      rowsFailed: 25,
    });
    // The row-by-row sample is capped, but the grouped reasons are complete.
    expect(status?.failures).toHaveLength(20);
    expect(status?.failuresTruncated).toBe(true);
    expect(status?.failureReasonsTruncated).toBe(false);
    expect(status?.failureReasons).toEqual([
      { reason: "Missing customer_id.", count: 15 },
      { reason: "Missing product_id.", count: 10 },
    ]);
  });

  it("retries a transient error and succeeds on the next delivery", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-retry", "cust-1")
      .seedProduct("org-retry", "prod-1", 10);
    const auth = tenant("org-retry", "user-1");
    const queue = new FakeQueue();
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv("customer_id,product_id,quantity,order_date\ncust-1,prod-1,1,2026-01-05"),
    );

    recorder.failNextOrderInsert = true;
    const first = fakeBatch(queue.sent);
    await handleQueueBatch(consumerEnv(recorder), first.batch);
    expect(first.retries).toEqual([0]);
    expect(first.acks).toEqual([]);
    expect(recorder.orders.size).toBe(0);
    // The batch claim rolled back, so the import is not stuck "processing".
    expect(recorder.batches.size).toBe(0);

    const second = fakeBatch(queue.sent);
    await handleQueueBatch(consumerEnv(recorder), second.batch);
    expect(second.acks).toEqual([0]);
    expect(recorder.orders.size).toBe(1);
    expect((await getImportStatus(recorder, auth, started.importId))?.status).toBe("completed");
  });
});
  it("refuses only the remaining batches when the user is demoted mid-import", async () => {
    const recorder = new ImportRecorder()
      .seedCustomer("org-demoted-mid", "cust-1")
      .seedProduct("org-demoted-mid", "prod-1", 10);
    const auth = tenant("org-demoted-mid", "user-1");
    const queue = new FakeQueue();
    const rows = Array.from(
      { length: 51 },
      () => "cust-1,prod-1,1,2026-01-05",
    );
    const started = await startOrderImport(
      { DB: fakeD1(null), database: recorder, ORDER_IMPORTS: queue as unknown as Queue },
      auth,
      parseOrderImportCsv(["customer_id,product_id,quantity,order_date", ...rows].join("\n")),
    );

    const first = fakeBatch([queue.sent[0]]);
    await handleQueueBatch(consumerEnv(recorder), first.batch);
    expect(recorder.orders.size).toBe(50);

    const second = fakeBatch([queue.sent[1]]);
    await handleQueueBatch(
      consumerEnv(recorder, { role: "viewer", tier: "shared", databaseBinding: "HYPERDRIVE" }),
      second.batch,
    );
    expect(second.acks).toEqual([0]);
    expect(second.retries).toEqual([]);
    expect(recorder.orders.size).toBe(50);

    const status = await getImportStatus(recorder, auth, started.importId);
    expect(status?.status).toBe("refused");
    expect(status?.refusalReason).toMatch(/no longer has a role/i);
  });
