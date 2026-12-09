import React, { useState } from "react";
import { useWidgetApp, payloadFrom } from "../shared";

type Order = { orderId: string; orderDate: string; customerId: string; customerName: string; itemCount: number; orderTotal: number };
type Payload = { orders?: Order[]; nextCursor?: string | null; hasMore?: boolean };
export function OrdersTableApp() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { app, isConnected, error: connectError } = useWidgetApp((r: any) => { setError(null); setPayload(payloadFrom(r)); });
  async function loadMore() {
    if (!app || !payload?.nextCursor || loading) return;
    setLoading(true); setError(null);
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: { cursor: payload.nextCursor, limit: 20 } });
      if (result?.isError) throw new Error("Could not load more orders.");
      const next: Payload = payloadFrom(result);
      setPayload((prev) => ({ orders: [...(prev?.orders ?? []), ...(next.orders ?? [])], nextCursor: next.nextCursor ?? null, hasMore: !!next.hasMore }));
    } catch (e: any) { setError(e?.message ?? "Could not load more orders."); }
    finally { setLoading(false); }
  }
  const orders = payload?.orders ?? [];
  return (
    <main aria-label="Orders table" style={{ fontFamily: "var(--font-sans, system-ui, sans-serif)", color: "var(--color-text-primary, CanvasText)", background: "var(--color-background-primary, Canvas)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", marginBottom: 8 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Orders</h2>
        <p style={{ margin: 0, fontSize: 12, opacity: 0.8 }} aria-live="polite">{connectError ? "Connection error" : !isConnected ? "Connecting…" : payload ? `${orders.length} shown` : "Waiting for tool result…"}</p>
      </div>
      {connectError || error ? <p role="alert" style={{ color: "var(--color-text-danger, #b42318)", margin: "8px 0" }}>{connectError?.message ?? error}</p> : null}
      {!payload ? <p style={{ opacity: 0.8 }}>Loading orders…</p> : orders.length === 0 ? <p role="status">No orders found for this company.</p> : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <caption style={{ textAlign: "left", paddingBottom: 6, fontSize: 12, opacity: 0.8 }}>Signed-in company orders (newest first)</caption>
            <thead><tr>{["Date","Order","Customer","Items","Total"].map((h) => <th key={h} scope="col" style={{ textAlign: h==="Items"||h==="Total"?"right":"left", padding:"6px 8px", borderBottom:"1px solid var(--color-border-primary,#ccc)" }}>{h}</th>)}</tr></thead>
            <tbody>{orders.map((o) => (
              <tr key={o.orderId}>
                <td style={{ padding:"6px 8px", borderBottom:"1px solid var(--color-border-secondary,#e5e5e5)", whiteSpace:"nowrap" }}>{o.orderDate}</td>
                <td style={{ padding:"6px 8px", borderBottom:"1px solid var(--color-border-secondary,#e5e5e5)" }}><code>{o.orderId}</code></td>
                <td style={{ padding:"6px 8px", borderBottom:"1px solid var(--color-border-secondary,#e5e5e5)" }}>{o.customerName}</td>
                <td style={{ padding:"6px 8px", borderBottom:"1px solid var(--color-border-secondary,#e5e5e5)", textAlign:"right" }}>{o.itemCount}</td>
                <td style={{ padding:"6px 8px", borderBottom:"1px solid var(--color-border-secondary,#e5e5e5)", textAlign:"right" }}>${Number(o.orderTotal).toFixed(2)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {payload?.hasMore ? <button type="button" onClick={loadMore} disabled={loading || !isConnected} style={{ padding:"6px 10px", borderRadius:6, border:"1px solid var(--color-border-primary,#999)", background:"var(--color-background-secondary,ButtonFace)", color:"inherit", cursor: loading?"default":"pointer" }}>{loading ? "Loading…" : "Load more"}</button> : null}
        {payload && !payload.hasMore && orders.length > 0 ? <span style={{ fontSize:12, opacity:0.8 }}>End of results.</span> : null}
      </div>
    </main>
  );
}
