import React, { useState } from "react";
import { DataTable, StatusLine, WidgetShell } from "../components";
import { useWidgetApp, payloadFrom } from "../shared";

type Order = {
  orderId: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  itemCount: number;
  orderTotal: number;
};
type Payload = { orders?: Order[]; nextCursor?: string | null; hasMore?: boolean };

export function OrdersTableApp() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { app, isConnected, error: connectError } = useWidgetApp((result: any) => {
    setError(null);
    setPayload(payloadFrom(result));
  });

  async function loadMore() {
    if (!app || !payload?.nextCursor || loading) return;
    setLoading(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { cursor: payload.nextCursor, limit: 20 },
      });
      if (result?.isError) throw new Error("Could not load more orders.");
      const next: Payload = payloadFrom(result);
      setPayload((previous) => ({
        orders: [...(previous?.orders ?? []), ...(next.orders ?? [])],
        nextCursor: next.nextCursor ?? null,
        hasMore: Boolean(next.hasMore),
      }));
    } catch (caught: any) {
      setError(caught?.message ?? "Could not load more orders.");
    } finally {
      setLoading(false);
    }
  }

  const orders = payload?.orders ?? [];
  const rows = orders.map((order) => ({
    Date: order.orderDate,
    Order: order.orderId,
    Customer: order.customerName,
    Items: String(order.itemCount),
    Total: `$${Number(order.orderTotal).toFixed(2)}`,
  }));

  return (
    <WidgetShell>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline", marginBottom: 8 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Orders</h2>
        <StatusLine>
          {connectError?.message ?? error ?? (!isConnected ? "Connecting…" : payload ? `${orders.length} shown` : "Waiting for tool result…")}
        </StatusLine>
      </div>
      <DataTable
        title="Signed-in company orders"
        columns={["Date", "Order", "Customer", "Items", "Total"]}
        rows={rows}
        emptyMessage="No orders found for this company."
        numericColumns={["Items", "Total"]}
        caption="Newest first"
      />
      <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {payload?.hasMore ? (
          <button
            type="button"
            onClick={loadMore}
            disabled={loading || !isConnected}
            style={{ padding: "6px 10px", borderRadius: 6, border: "1px solid var(--color-border-primary, #999)", background: "var(--color-background-secondary, ButtonFace)", color: "inherit" }}
          >
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : null}
        {payload && !payload.hasMore && orders.length > 0 ? <span style={{ fontSize: 12, opacity: 0.8 }}>End of results.</span> : null}
      </div>
    </WidgetShell>
  );
}
