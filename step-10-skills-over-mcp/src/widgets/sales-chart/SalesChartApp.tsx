import React, { useState } from "react";
import { useWidgetApp, payloadFrom } from "../shared";

type Row = { month?: string; productId?: string; customerId?: string; name?: string; orders?: number; units?: number; revenue?: number };
type Payload = { groupBy?: "month" | "product" | "customer"; rows?: Row[]; count?: number };
const label = (r: Row, g?: string) => g === "month" ? (r.month ?? "") : (r.name ?? r.productId ?? r.customerId ?? "");
export function SalesChartApp() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const { app: _app, isConnected, error: connectError } = useWidgetApp((r: any) => setPayload(payloadFrom(r)));
  const rows = payload?.rows ?? [];
  const max = Math.max(1, ...rows.map((r) => Number(r.revenue ?? 0)));
  const g = payload?.groupBy;
  return (
    <main aria-label="Sales chart" style={{ fontFamily: "var(--font-sans, system-ui, sans-serif)", color: "var(--color-text-primary, CanvasText)", background: "var(--color-background-primary, Canvas)" }}>
      <div style={{ display:"flex", justifyContent:"space-between", gap:8, alignItems:"baseline", marginBottom:8, flexWrap:"wrap" }}>
        <h2 style={{ margin:0, fontSize:16 }}>Sales summary</h2>
        <p style={{ margin:0, fontSize:12, opacity:0.8 }}>{connectError ? "Connection error" : !isConnected ? "Connecting…" : payload ? `By ${g} · ${rows.length} rows` : "Waiting for tool result…"}</p>
      </div>
      {connectError ? <p role="alert" style={{ color:"var(--color-text-danger,#b42318)" }}>{connectError.message}</p> : null}
      {!payload ? <p style={{ opacity:0.8 }}>Loading summary…</p> : rows.length === 0 ? <p role="status">No sales data for this company/filter.</p> : (
        <div role="img" aria-label={`Bar chart of revenue by ${g}`} style={{ display:"grid", gap:8, maxWidth:640 }}>
          {rows.map((r, i) => {
            const rev = Number(r.revenue ?? 0);
            const pct = Math.max(2, (rev / max) * 100);
            return (
              <div key={`${label(r,g)}-${i}`} style={{ display:"grid", gridTemplateColumns:"minmax(90px, 1.2fr) minmax(120px,2fr) auto", gap:8, alignItems:"center" }}>
                <div style={{ fontSize:12, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }} title={label(r,g)}>{label(r,g)}</div>
                <div aria-hidden="true" style={{ background:"var(--color-background-secondary,#eee)", borderRadius:4, height:14, overflow:"hidden" }}>
                  <div style={{ width:`${pct}%`, height:"100%", background:"var(--color-background-info,#2563eb)", borderRadius:4 }} />
                </div>
                <div style={{ fontSize:12, fontVariantNumeric:"tabular-nums", textAlign:"right" }}>${rev.toFixed(2)}</div>
              </div>
            );
          })}
          <p style={{ fontSize:12, opacity:0.8, margin:"4px 0 0" }}>Revenue shown; {g === "month" ? "orders/units" : g === "product" ? "units" : "orders"} available in tool JSON.</p>
        </div>
      )}
    </main>
  );
}
