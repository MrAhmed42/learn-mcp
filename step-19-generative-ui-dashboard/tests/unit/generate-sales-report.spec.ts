import { describe, expect, it } from "vitest";
import {
  aggregateReportLines,
  APPROVAL_EVENT_TYPE,
  APPROVAL_WAIT_NAME,
  GenerateSalesReportWorkflow,
  PUBLISH_STEP_NAME,
  REPORT_PAGE_SIZE,
  SLEEP_DURATION,
  SLEEP_STEP_NAME,
  type ReportSourceLine,
} from "../../src/generate-sales-report-workflow";

function line(overrides: Partial<ReportSourceLine>): ReportSourceLine {
  return {
    orderId: "O-1",
    orderDate: "2025-01-15",
    customerId: "C-1",
    customerName: "Customer One",
    productId: "P-1",
    productName: "Product One",
    quantity: 1,
    unitPrice: 10,
    ...overrides,
  };
}

describe("generate_sales_report aggregation", () => {
  it("returns zeros for a year with no orders", () => {
    expect(aggregateReportLines([])).toEqual({
      orderLineCount: 0,
      orderCount: 0,
      grandTotal: 0,
      monthlyTotals: [],
      productTotals: [],
      customerTotals: [],
    });
  });

  it("computes totals by month, product and customer in integer cents", () => {
    const result = aggregateReportLines([
      line({ quantity: 2, unitPrice: 10.5 }),
      line({
        orderId: "O-1",
        productId: "P-2",
        productName: "Product Two",
        quantity: 1,
        unitPrice: 4,
      }),
      line({
        orderId: "O-2",
        orderDate: "2025-02-03",
        customerId: "C-2",
        customerName: "Customer Two",
        quantity: 1,
        unitPrice: 10.5,
      }),
    ]);

    expect(result.orderLineCount).toBe(3);
    expect(result.orderCount).toBe(2);
    expect(result.grandTotal).toBe(35.5);
    expect(result.monthlyTotals).toEqual([
      { month: "2025-01", total: 25 },
      { month: "2025-02", total: 10.5 },
    ]);
    expect(result.productTotals).toEqual([
      { productId: "P-1", productName: "Product One", quantity: 3, total: 31.5 },
      { productId: "P-2", productName: "Product Two", quantity: 1, total: 4 },
    ]);
    expect(result.customerTotals).toEqual([
      { customerId: "C-1", customerName: "Customer One", total: 25 },
      { customerId: "C-2", customerName: "Customer Two", total: 10.5 },
    ]);
  });

  it("avoids binary floating point drift", () => {
    const result = aggregateReportLines([
      line({ unitPrice: 0.1 }),
      line({ orderId: "O-2", unitPrice: 0.2 }),
    ]);
    expect(result.grandTotal).toBe(0.3);
  });

  it("sorts months, products and customers deterministically", () => {
    const result = aggregateReportLines([
      line({ orderId: "O-2", orderDate: "2025-02-01", productId: "P-Z", customerId: "C-Z" }),
      line({ orderId: "O-1", orderDate: "2025-01-01", productId: "P-A", customerId: "C-A" }),
    ]);
    expect(result.monthlyTotals.map((row) => row.month)).toEqual(["2025-01", "2025-02"]);
    expect(result.productTotals.map((row) => row.productId)).toEqual(["P-A", "P-Z"]);
    expect(result.customerTotals.map((row) => row.customerId)).toEqual(["C-A", "C-Z"]);
  });
});

describe("generate_sales_report workflow shape", () => {
  it("uses durable pages, sleep, approval wait, publish and retries", () => {
    // Step 17 wraps `run` in a trace span; the durable steps live in `runReport`.
    const { runReport } = GenerateSalesReportWorkflow.prototype as unknown as {
      runReport: () => void;
    };
    const source = runReport.toString();
    expect(source).toContain("step.do");
    expect(source).toContain("step.sleep");
    expect(source).toContain("step.waitForEvent");
    expect(source).toContain("STEP_RETRY");
    expect(REPORT_PAGE_SIZE).toBeGreaterThan(0);
    expect(SLEEP_STEP_NAME).toBe("settle-before-reading");
    expect(SLEEP_DURATION).toBe("1 second");
    expect(APPROVAL_EVENT_TYPE).toBe("approval");
    expect(APPROVAL_WAIT_NAME).toBe("wait-for-manager-approval");
    expect(PUBLISH_STEP_NAME).toBe("publish-report");
    expect(source).toContain("read-orders-page-");
  });
});
