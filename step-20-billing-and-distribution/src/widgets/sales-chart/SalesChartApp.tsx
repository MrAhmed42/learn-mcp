import React, { useState } from "react";
import { BarChart, StatusLine, WidgetShell } from "../components";
import { useWidgetApp, payloadFrom } from "../shared";

type Row = {
  month?: string;
  productId?: string;
  customerId?: string;
  name?: string;
  orders?: number;
  units?: number;
  revenue?: number;
};
type Payload = {
  groupBy?: "month" | "product" | "customer";
  rows?: Row[];
  count?: number;
};

const label = (row: Row, group?: string) =>
  group === "month" ? row.month ?? "" : row.name ?? row.productId ?? row.customerId ?? "";

export function SalesChartApp() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const { isConnected, error: connectError } = useWidgetApp((result: any) => {
    setPayload(payloadFrom(result));
  });
  const rows = (payload?.rows ?? []).map((row) => {
    const revenue = Number(row.revenue ?? 0);
    return {
      label: label(row, payload?.groupBy),
      value: revenue,
      detail: `$${revenue.toFixed(2)}`,
    };
  });

  return (
    <WidgetShell>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", marginBottom: 8 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Sales summary</h2>
        <StatusLine>
          {connectError?.message ?? (!isConnected ? "Connecting…" : payload ? `By ${payload.groupBy} · ${rows.length} rows` : "Waiting for tool result…")}
        </StatusLine>
      </div>
      <BarChart
        title="Revenue"
        rows={rows}
        groupBy={payload?.groupBy}
        emptyMessage="No sales data for this company/filter."
      />
      {payload?.groupBy ? <p style={{ fontSize: 12, opacity: 0.8 }}>Revenue shown; {payload.groupBy === "month" ? "orders/units" : payload.groupBy === "product" ? "units" : "orders"} available in tool JSON.</p> : null}
    </WidgetShell>
  );
}
