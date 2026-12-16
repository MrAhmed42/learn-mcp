import { describe, expect, it } from "vitest";
import {
  BATCH_SIZE,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  ImportValidationError,
  describeQueueError,
  isImportQueueMessage,
  parseOrderImportCsv,
  toBatches,
} from "../../src/imports";

const HEADER = "customer_id,product_id,quantity,order_date";

describe("parseOrderImportCsv", () => {
  it("maps rows and numbers them from 1 without counting the header", () => {
    const parsed = parseOrderImportCsv(
      [HEADER, "cust-1,prod-1,2,2026-01-05", "cust-2,prod-2,1,2026-01-06"].join("\n"),
    );
    expect(parsed.header).toEqual(["customer_id", "product_id", "quantity", "order_date"]);
    expect(parsed.rows).toEqual([
      { rowNumber: 1, customerId: "cust-1", productId: "prod-1", quantity: "2", orderDate: "2026-01-05" },
      { rowNumber: 2, customerId: "cust-2", productId: "prod-2", quantity: "1", orderDate: "2026-01-06" },
    ]);
  });

  it("strips a UTF-8 BOM and accepts CRLF line endings", () => {
    const parsed = parseOrderImportCsv(
      "\uFEFF" + [HEADER, "cust-1,prod-1,2,2026-01-05"].join("\r\n"),
    );
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.header[0]).toBe("customer_id");
  });

  it("keeps commas inside quoted fields and unescapes doubled quotes", () => {
    const parsed = parseOrderImportCsv(
      [HEADER, '"cust,1","prod""2",3,2026-01-05'].join("\n"),
    );
    expect(parsed.rows[0]).toMatchObject({
      customerId: "cust,1",
      productId: 'prod"2',
      quantity: "3",
    });
  });

  it("defaults order_date to empty when the column is absent", () => {
    const parsed = parseOrderImportCsv(
      ["customer_id,product_id,quantity", "cust-1,prod-1,2"].join("\n"),
    );
    expect(parsed.rows[0]?.orderDate).toBe("");
  });

  it("requires the core columns", () => {
    expect(() => parseOrderImportCsv("customer_id,quantity\ncust-1,2")).toThrow(
      /must include product_id/,
    );
  });

  it("rejects unknown and duplicate columns", () => {
    expect(() =>
      parseOrderImportCsv("customer_id,product_id,quantity,price\ncust-1,prod-1,2,9"),
    ).toThrow(/Unknown CSV column "price"/);
    expect(() =>
      parseOrderImportCsv("customer_id,product_id,quantity,quantity\ncust-1,prod-1,2,3"),
    ).toThrow(/duplicate column/i);
  });

  it("rejects an unclosed quoted field", () => {
    expect(() => parseOrderImportCsv(`${HEADER}\n"cust-1,prod-1,2,2026-01-05`)).toThrow(
      ImportValidationError,
    );
  });

  it("rejects an empty file and a header-only file", () => {
    expect(() => parseOrderImportCsv("   ")).toThrow(/empty/i);
    expect(() => parseOrderImportCsv(HEADER)).toThrow(/no data rows/i);
  });

  it("enforces the row limit", () => {
    const rows = Array.from(
      { length: MAX_IMPORT_ROWS + 1 },
      (_, i) => `cust-1,prod-1,1,2026-01-05`,
    );
    expect(() => parseOrderImportCsv([HEADER, ...rows].join("\n"))).toThrow(
      /limit is \d+/,
    );
  });

  it("enforces the byte limit", () => {
    const padding = "x".repeat(MAX_CSV_BYTES);
    expect(() => parseOrderImportCsv(`${HEADER}\n${padding}`)).toThrow(/too large/i);
  });
});

describe("toBatches", () => {
  it("splits rows into fixed-size batches with a smaller final batch", () => {
    const rows = Array.from({ length: BATCH_SIZE + 5 }, (_, i) => ({
      rowNumber: i + 1,
      customerId: "c",
      productId: "p",
      quantity: "1",
      orderDate: "2026-01-05",
    }));
    const batches = toBatches(rows);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(BATCH_SIZE);
    expect(batches[1]).toHaveLength(5);
  });
});

describe("describeQueueError", () => {
  it("keeps the error name, message and stack so a log is actionable", () => {
    const details = describeQueueError(new Error("simulated database error"));
    expect(details.name).toBe("Error");
    expect(details.message).toBe("simulated database error");
    expect(details.stack).toContain("simulated database error");
  });

  it("surfaces a Postgres SQLSTATE and a repair hint for a missing table", () => {
    const error = Object.assign(new Error('relation "sales.import_rows" does not exist'), {
      code: "42P01",
      detail: "the table was never migrated",
    });
    const details = describeQueueError(error);
    expect(details.code).toBe("42P01");
    expect(details.detail).toBe("the table was never migrated");
    expect(details.hint).toMatch(/db:migrate:all/);
  });
});

describe("isImportQueueMessage", () => {
  const valid = {
    kind: "order_import_batch",
    envelope: { orgId: "org-1", userId: "user-1", requestId: "req-1" },
    importId: "imp-1",
    batchIndex: 0,
    totalBatches: 1,
    rows: [
      { rowNumber: 1, customerId: "c", productId: "p", quantity: "1", orderDate: "2026-01-05" },
    ],
  };

  it("accepts a well-formed message", () => {
    expect(isImportQueueMessage(valid)).toBe(true);
  });

  it("rejects the wrong kind, a bad envelope and oversized batches", () => {
    expect(isImportQueueMessage({ ...valid, kind: "other" })).toBe(false);
    expect(
      isImportQueueMessage({ ...valid, envelope: { orgId: "org-1" } }),
    ).toBe(false);
    expect(
      isImportQueueMessage({
        ...valid,
        rows: Array.from({ length: BATCH_SIZE + 1 }, () => valid.rows[0]),
      }),
    ).toBe(false);
  });
});
