import React from "react";

export type Metric = { label: string; value: string; detail?: string };
export type ChartRow = { label: string; value: number; detail?: string };
export type DraftLineView = {
  productId: string;
  name: string;
  quantity: number;
  lineTotal: number;
};
export type DraftViewData = {
  customerName: string;
  lines: DraftLineView[];
  total: number;
};
export type ReportView = {
  reportId: string;
  status: string;
  currentStep: string;
  title: string;
  periodStart: string;
  periodEnd: string;
  grandTotal: number;
  currency: string;
  summary: string | null;
};

const shell: React.CSSProperties = {
  fontFamily: "var(--font-sans, system-ui, sans-serif)",
  color: "var(--color-text-primary, CanvasText)",
  background: "var(--color-background-primary, Canvas)",
};

const panel: React.CSSProperties = {
  border: "1px solid var(--color-border-secondary, #ddd)",
  borderRadius: 10,
  padding: 12,
  background: "var(--color-background-secondary, transparent)",
};

const muted: React.CSSProperties = {
  fontSize: 12,
  opacity: 0.78,
};

export function Panel({
  title,
  eyebrow,
  children,
}: {
  title: string;
  eyebrow?: string;
  children: React.ReactNode;
}) {
  return (
    <section style={panel} aria-label={title}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", marginBottom: 8 }}>
        <h3 style={{ margin: 0, fontSize: 14 }}>{title}</h3>
        {eyebrow ? <span style={muted}>{eyebrow}</span> : null}
      </div>
      {children}
    </section>
  );
}

export function StatusLine({ children }: { children: React.ReactNode }) {
  return <p style={muted} aria-live="polite">{children}</p>;
}

export function UntrustedNotice({ text }: { text: string }) {
  return (
    <p
      role="note"
      style={{ ...muted, margin: "10px 0 0", padding: "8px 10px", borderLeft: "3px solid var(--color-border-primary, #999)" }}
    >
      {text}
    </p>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p role="status" style={{ margin: 0, opacity: 0.8, fontSize: 13 }}>{children}</p>;
}

export function KpiCards({ title, metrics }: { title: string; metrics: Metric[] }) {
  if (metrics.length === 0) return <Panel title={title}><Empty>No KPI data.</Empty></Panel>;
  return (
    <Panel title={title} eyebrow="live company data">
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 8 }}>
        {metrics.map((metric) => (
          <div
            key={metric.label}
            style={{ border: "1px solid var(--color-border-secondary, #eee)", borderRadius: 8, padding: 10 }}
          >
            <div style={muted}>{metric.label}</div>
            <div style={{ fontSize: 20, fontWeight: 650, fontVariantNumeric: "tabular-nums", marginTop: 4 }}>
              {metric.value}
            </div>
            {metric.detail ? <div style={muted}>{metric.detail}</div> : null}
          </div>
        ))}
      </div>
    </Panel>
  );
}

export function DataTable({
  title,
  columns,
  rows,
  emptyMessage,
  caption,
  numericColumns = [],
}: {
  title: string;
  columns: string[];
  rows: Array<Record<string, string>>;
  emptyMessage: string;
  caption?: string;
  numericColumns?: string[];
}) {
  const numeric = new Set(numericColumns);
  return (
    <Panel title={title} eyebrow={`${rows.length} row(s)`}>
      {rows.length === 0 ? <Empty>{emptyMessage}</Empty> : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            {caption ? <caption style={{ textAlign: "left", ...muted, paddingBottom: 6 }}>{caption}</caption> : null}
            <thead>
              <tr>
                {columns.map((column) => (
                  <th
                    key={column}
                    scope="col"
                    style={{
                      padding: "6px 8px",
                      borderBottom: "1px solid var(--color-border-primary, #ccc)",
                      textAlign: numeric.has(column) ? "right" : "left",
                    }}
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${index}-${row[columns[0]] ?? ""}`}>
                  {columns.map((column) => (
                    <td
                      key={column}
                      style={{
                        padding: "6px 8px",
                        borderBottom: "1px solid var(--color-border-secondary, #eee)",
                        textAlign: numeric.has(column) ? "right" : "left",
                        fontVariantNumeric: numeric.has(column) ? "tabular-nums" : "normal",
                      }}
                    >
                      {row[column] ?? ""}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function BarChart({
  title,
  rows,
  emptyMessage,
  groupBy,
}: {
  title: string;
  rows: ChartRow[];
  emptyMessage: string;
  groupBy?: string;
}) {
  const max = Math.max(1, ...rows.map((row) => Number(row.value) || 0));
  return (
    <Panel title={title} eyebrow={groupBy ? `by ${groupBy}` : `${rows.length} row(s)`}>
      {rows.length === 0 ? <Empty>{emptyMessage}</Empty> : (
        <div role="img" aria-label={`${title}, ${rows.length} rows`} style={{ display: "grid", gap: 8 }}>
          {rows.map((row, index) => {
            const value = Number(row.value) || 0;
            const percent = Math.max(2, (value / max) * 100);
            return (
              <div
                key={`${row.label}-${index}`}
                style={{ display: "grid", gridTemplateColumns: "minmax(80px, 1fr) minmax(90px, 2fr) auto", gap: 8, alignItems: "center" }}
              >
                <span title={row.label} style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {row.label}
                </span>
                <span aria-hidden="true" style={{ background: "var(--color-background-tertiary, #eee)", borderRadius: 4, height: 12, overflow: "hidden" }}>
                  <span style={{ display: "block", width: `${percent}%`, height: "100%", background: "var(--color-background-info, #2563eb)", borderRadius: 4 }} />
                </span>
                <span style={{ fontSize: 12, fontVariantNumeric: "tabular-nums", textAlign: "right" }}>
                  {row.detail ?? value.toFixed(2)}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

export function DraftForm({
  title,
  draft,
  message,
  canSubmit,
}: {
  title: string;
  draft: DraftViewData | null;
  message: string;
  canSubmit: boolean;
}) {
  return (
    <Panel title={title} eyebrow={canSubmit ? "your draft" : "read only"}>
      {draft ? (
        <>
          <p style={{ margin: "0 0 8px", fontSize: 13 }}>Customer: <strong>{draft.customerName}</strong></p>
          <DataTable
            title="Draft lines"
            columns={["Product", "Quantity", "Line total"]}
            numericColumns={["Quantity", "Line total"]}
            rows={draft.lines.map((line) => ({
              Product: line.name,
              Quantity: String(line.quantity),
              "Line total": line.lineTotal.toFixed(2),
            }))}
            emptyMessage="This draft has no lines."
          />
          <p style={{ margin: "8px 0 0", fontSize: 13, fontWeight: 600 }}>Total: {draft.total.toFixed(2)}</p>
        </>
      ) : <Empty>{message}</Empty>}
      {draft ? <p style={muted}>{message}</p> : null}
    </Panel>
  );
}

export function ReportCard({
  title,
  report,
  message,
  canApprove,
}: {
  title: string;
  report: ReportView | null;
  message: string;
  canApprove: boolean;
}) {
  return (
    <Panel title={title} eyebrow={report ? report.status : "no report"}>
      {report ? (
        <div style={{ display: "grid", gap: 6, fontSize: 13 }}>
          <div><strong>{report.title}</strong></div>
          <div style={muted}>{report.periodStart} to {report.periodEnd} · step: {report.currentStep}</div>
          <div style={{ fontVariantNumeric: "tabular-nums" }}>Grand total: {report.currency} {report.grandTotal.toFixed(2)}</div>
          {report.summary ? <p style={{ margin: 0 }}>{report.summary}</p> : null}
          <code style={{ fontSize: 11, opacity: 0.75 }}>{report.reportId}</code>
        </div>
      ) : <Empty>{message}</Empty>}
      {report ? <p style={muted}>{message}{canApprove ? " You may approve it in the conversation." : ""}</p> : null}
    </Panel>
  );
}

export function WidgetShell({ children }: { children: React.ReactNode }) {
  return <main aria-label="Stockroom dashboard" style={shell}>{children}</main>;
}
