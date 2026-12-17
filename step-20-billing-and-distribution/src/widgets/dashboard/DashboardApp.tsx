import React, { useState } from "react";
import {
  BarChart,
  DataTable,
  DraftForm,
  KpiCards,
  type ChartRow,
  type DraftViewData,
  type Metric,
  type ReportView,
  StatusLine,
  UntrustedNotice,
  WidgetShell,
} from "../components";
import { payloadFrom, useWidgetApp } from "../shared";

type Tile =
  | { kind: "kpi"; title: string; metrics: Metric[] }
  | {
      kind: "table";
      title: string;
      columns: string[];
      rows: Array<Record<string, string>>;
      caption?: string;
      emptyMessage: string;
    }
  | { kind: "chart"; title: string; groupBy: string; rows: ChartRow[]; emptyMessage: string }
  | { kind: "form"; title: string; draft: DraftViewData | null; message: string; canSubmit: boolean }
  | { kind: "report"; title: string; report: ReportView | null; message: string; canApprove: boolean };

type Payload = {
  intent: string;
  title: string;
  description: string;
  organizationName: string;
  currency: string;
  window: { dateFrom: string | null; dateTo: string | null };
  tiles: Tile[];
  tools: string[];
  widgets: string[];
  skill: string | null;
  untrustedTextNotice: string;
};

const NUMERIC_COLUMNS = new Set([
  "Units",
  "Revenue",
  "Orders",
  "Rows",
  "Failed",
  "Match",
  "Line",
  "Total",
  "Quantity",
  "Line total",
]);

function readPayload(value: unknown): Payload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.tiles)) return null;
  return value as Payload;
}

function renderTile(tile: Tile, index: number) {
  switch (tile.kind) {
    case "kpi":
      return <KpiCards key={index} title={tile.title} metrics={tile.metrics ?? []} />;
    case "table":
      return (
        <DataTable
          key={index}
          title={tile.title}
          columns={tile.columns ?? []}
          rows={tile.rows ?? []}
          caption={tile.caption}
          emptyMessage={tile.emptyMessage}
          numericColumns={(tile.columns ?? []).filter((column) => NUMERIC_COLUMNS.has(column))}
        />
      );
    case "chart":
      return (
        <BarChart
          key={index}
          title={tile.title}
          rows={tile.rows ?? []}
          emptyMessage={tile.emptyMessage}
          groupBy={tile.groupBy}
        />
      );
    case "form":
      return (
        <DraftForm
          key={index}
          title={tile.title}
          draft={tile.draft}
          message={tile.message}
          canSubmit={tile.canSubmit}
        />
      );
    case "report":
      return (
        <ReportCard
          key={index}
          title={tile.title}
          report={tile.report}
          message={tile.message}
          canApprove={tile.canApprove}
        />
      );
  }
}

export function DashboardApp() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const { isConnected, error: connectError } = useWidgetApp((result) => {
    setPayload(readPayload(payloadFrom(result)));
  });

  const windowLabel =
    payload?.window.dateFrom || payload?.window.dateTo
      ? `${payload.window.dateFrom ?? "…"} to ${payload.window.dateTo ?? "…"}`
      : "all dates";

  return (
    <WidgetShell>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>{payload?.title ?? "Sales dashboard"}</h2>
          <p style={{ margin: "4px 0 0", fontSize: 12, opacity: 0.78 }}>
            {payload?.organizationName ?? "Stockroom"} · {windowLabel}
          </p>
        </div>
        <StatusLine>
          {connectError?.message ?? (!isConnected ? "Connecting…" : payload ? "Live data" : "Waiting for tool result…")}
        </StatusLine>
      </div>
      {payload?.description ? <p style={{ margin: "8px 0", fontSize: 13 }}>{payload.description}</p> : null}
      <div style={{ display: "grid", gap: 10 }}>
        {!payload ? <p style={{ opacity: 0.8 }}>Ask a sales question in the conversation to fill this dashboard.</p> : null}
        {payload?.tiles.map(renderTile)}
      </div>
      {payload?.tools.length ? (
        <p style={{ fontSize: 11, opacity: 0.7, marginTop: 12 }}>
          Backed by: {payload.tools.join(" · ")}
          {payload.skill ? ` · skill: ${payload.skill}` : ""}
        </p>
      ) : null}
      {payload?.untrustedTextNotice ? <UntrustedNotice text={payload.untrustedTextNotice} /> : null}
    </WidgetShell>
  );
}
