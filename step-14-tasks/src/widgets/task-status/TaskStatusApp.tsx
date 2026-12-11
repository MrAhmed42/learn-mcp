import React, { useEffect, useState } from "react";
import { useWidgetApp, payloadFrom } from "../shared";

type MonthlyTotal = { month: string; total: number };
type ProductTotal = {
  productId: string;
  productName: string;
  quantity: number;
  total: number;
};
type CustomerTotal = {
  customerId: string;
  customerName: string;
  total: number;
};
type ReportDocument = {
  reportId: string;
  title: string;
  year: number;
  periodStart: string;
  periodEnd: string;
  currency: string;
  orderLineCount: number;
  orderCount: number;
  grandTotal: number;
  monthlyTotals: MonthlyTotal[];
  productTotals: ProductTotal[];
  customerTotals: CustomerTotal[];
};
type ReportStatus = {
  reportId: string;
  status: string;
  currentStep: string;
  isFinished: boolean;
  periodStart: string;
  periodEnd: string;
  title: string;
  summary: string | null;
  report: ReportDocument | null;
  grandTotal: number;
  currency: string;
  error: string | null;
  refusalReason: string | null;
};
type TaskPayload = { taskId?: string; reportId?: string; status?: string };

const POLL_INTERVAL_MS = 2000;
const RETRY_INTERVAL_MS = 5000;

function idFromPayload(payload: TaskPayload | null): string | null {
  const value = payload?.taskId ?? payload?.reportId;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function money(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currency || "USD",
    }).format(Number.isFinite(value) ? value : 0);
  } catch {
    return `${currency || "USD"} ${Number(value || 0).toFixed(2)}`;
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "published":
      return "Published";
    case "refused":
      return "Cancelled";
    case "errored":
      return "Failed";
    case "waiting_for_approval":
      return "Waiting for approval";
    case "waiting_for_confirmation":
      return "Waiting for your confirmation";
    case "running":
      return "Working";
    default:
      return status || "Working";
  }
}

function badgeColor(status: string): string {
  if (status === "published") return "#1a7f37";
  if (status === "refused" || status === "errored") return "#b42318";
  return "#9a6700";
}

export function TaskStatusApp() {
  const [payload, setPayload] = useState<TaskPayload | null>(null);
  const [status, setStatus] = useState<ReportStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { app, isConnected, error: connectError } = useWidgetApp((r: any) => {
    setError(null);
    setPayload(payloadFrom(r) as TaskPayload);
  });
  const reportId = idFromPayload(payload) ?? status?.reportId ?? null;

  useEffect(() => {
    if (!app || !isConnected || !reportId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      if (cancelled) return;
      try {
        const result = await app!.callServerTool({
          name: "get_report_status",
          arguments: { reportId },
        });
        if (cancelled) return;
        if (result?.isError) {
          setError("Could not read the report status.");
          timer = setTimeout(poll, RETRY_INTERVAL_MS);
          return;
        }
        const next = payloadFrom(result) as ReportStatus;
        setStatus(next);
        setError(null);
        if (!next.isFinished) timer = setTimeout(poll, POLL_INTERVAL_MS);
      } catch (err: any) {
        if (cancelled) return;
        setError(err?.message ?? "Could not read the report status.");
        timer = setTimeout(poll, RETRY_INTERVAL_MS);
      }
    }

    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [app, isConnected, reportId]);

  const report = status?.status === "published" ? status.report : null;
  const heading = status?.title || "Sales report";
  const period = status
    ? `${status.periodStart} to ${status.periodEnd}`
    : payload
      ? "Starting…"
      : "Waiting for the report task…";

  return (
    <main
      aria-label="Sales report task status"
      style={{
        fontFamily: "var(--font-sans, system-ui, sans-serif)",
        color: "var(--color-text-primary, CanvasText)",
        background: "var(--color-background-primary, Canvas)",
        padding: 4,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          gap: 8,
          alignItems: "baseline",
          marginBottom: 8,
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 16 }}>{heading}</h2>
          <p style={{ margin: 0, fontSize: 12, opacity: 0.8 }}>{period}</p>
        </div>
        <span
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: badgeColor(status?.status ?? "running"),
            whiteSpace: "nowrap",
          }}
          aria-live="polite"
        >
          {connectError
            ? "Connection error"
            : !isConnected
              ? "Connecting…"
              : status
                ? statusLabel(status.status)
                : "Starting…"}
        </span>
      </div>

      {connectError || error ? (
        <p
          role="alert"
          style={{ color: "var(--color-text-danger, #b42318)", margin: "8px 0" }}
        >
          {connectError?.message ?? error}
        </p>
      ) : null}

      {status && !status.isFinished ? (
        <p style={{ margin: "8px 0", fontSize: 13 }} aria-live="polite">
          {status.currentStep === "wait-for-size-confirmation"
            ? "Waiting for you to confirm the size of this report. Answer the confirmation in the conversation."
            : status.currentStep === "wait-for-manager-approval"
              ? "Waiting for a manager to approve the report."
              : `Working: ${status.currentStep.replace(/-/g, " ")}.`}
        </p>
      ) : null}

      {status?.status === "refused" ? (
        <p role="status" style={{ margin: "8px 0", fontSize: 13 }}>
          {status.refusalReason ?? "The report was cancelled."}
        </p>
      ) : null}

      {status?.status === "errored" ? (
        <p
          role="status"
          style={{ margin: "8px 0", fontSize: 13, color: "#b42318" }}
        >
          {status.error ?? "The report failed."}
        </p>
      ) : null}

      {report ? (
        <>
          <p style={{ margin: "8px 0", fontSize: 13 }}>
            {status?.summary ?? "The report is published."}
          </p>
          <div
            style={{
              display: "flex",
              gap: 16,
              flexWrap: "wrap",
              margin: "10px 0",
              fontSize: 13,
            }}
          >
            <strong>{money(report.grandTotal, report.currency)}</strong>
            <span>{report.orderCount} orders</span>
            <span>{report.orderLineCount} order lines</span>
          </div>
          {report.monthlyTotals.length > 0 ? (
            <div style={{ overflowX: "auto" }}>
              <table
                style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}
              >
                <caption
                  style={{
                    textAlign: "left",
                    paddingBottom: 6,
                    fontSize: 12,
                    opacity: 0.8,
                  }}
                >
                  Monthly totals
                </caption>
                <thead>
                  <tr>
                    <th
                      scope="col"
                      style={{
                        textAlign: "left",
                        padding: "6px 8px",
                        borderBottom:
                          "1px solid var(--color-border-primary,#ccc)",
                      }}
                    >
                      Month
                    </th>
                    <th
                      scope="col"
                      style={{
                        textAlign: "right",
                        padding: "6px 8px",
                        borderBottom:
                          "1px solid var(--color-border-primary,#ccc)",
                      }}
                    >
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {report.monthlyTotals.map((row) => (
                    <tr key={row.month}>
                      <td
                        style={{
                          padding: "6px 8px",
                          borderBottom:
                            "1px solid var(--color-border-secondary,#e5e5e5)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {row.month}
                      </td>
                      <td
                        style={{
                          padding: "6px 8px",
                          borderBottom:
                            "1px solid var(--color-border-secondary,#e5e5e5)",
                          textAlign: "right",
                        }}
                      >
                        {money(row.total, report.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </main>
  );
}
