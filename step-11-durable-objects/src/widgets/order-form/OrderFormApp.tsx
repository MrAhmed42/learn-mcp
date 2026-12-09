import React, { useEffect, useState } from "react";
import { useWidgetApp, payloadFrom } from "../shared";

type Item = { productId: string; quantity: string };
type Option = { id: string; name: string; detail?: string };
type FormPayload = { form?: string; customers?: Option[]; products?: Option[]; defaults?: { orderDate?: string }; message?: string };
type Result = { order?: { orderId: string; orderDate: string; customerName: string; itemCount: number; orderTotal: number }; form?: string };

export function OrderFormApp() {
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [items, setItems] = useState<Item[]>([{ productId: "", quantity: "1" }]);
  const [customers, setCustomers] = useState<Option[]>([]);
  const [products, setProducts] = useState<Option[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<Result | null>(null);

  function applyPayload(payload: any) {
    if (!payload || typeof payload !== "object") return;
    if (payload.form === "order") {
      const opts = payload as FormPayload;
      const nextCustomers = Array.isArray(opts.customers) ? opts.customers : [];
      const nextProducts = Array.isArray(opts.products) ? opts.products : [];
      setCustomers(nextCustomers);
      setProducts(nextProducts);
      setMessage(typeof opts.message === "string" ? opts.message : null);
      if (opts.defaults?.orderDate) setOrderDate((d) => d || opts.defaults?.orderDate || "");
      setCustomerId((current) => current || nextCustomers[0]?.id || "");
      setItems((prev) => {
        const first = prev[0] ?? { productId: "", quantity: "1" };
        if (first.productId || !nextProducts[0]?.id) return prev;
        return [{ ...first, productId: nextProducts[0].id }, ...prev.slice(1)];
      });
      return;
    }
    if (payload.order) setOk(payload as Result);
  }

  const { app, isConnected, error: connectError } = useWidgetApp((r: any) => {
    setError(null);
    applyPayload(payloadFrom(r));
  });

  useEffect(() => {
    if (!app || !isConnected || loadingOptions || customers.length || products.length) return;
    let cancelled = false;
    (async () => {
      setLoadingOptions(true);
      try {
        const result = await app.callServerTool({ name: "open_order_form", arguments: {} });
        if (cancelled) return;
        if (result?.isError) {
          const msg = result?.content?.find((c: any) => c?.type === "text")?.text || "Could not load form options.";
          setError(String(msg));
          return;
        }
        applyPayload(payloadFrom(result));
      } catch (err: any) {
        if (!cancelled) setError(err?.message ?? "Could not load form options.");
      } finally {
        if (!cancelled) setLoadingOptions(false);
      }
    })();
    return () => { cancelled = true; };
  }, [app, isConnected]);

  function setItem(i: number, patch: Partial<Item>) { setItems((prev) => prev.map((it, idx) => idx === i ? { ...it, ...patch } : it)); }
  function addItem() { setItems((prev) => [...prev, { productId: products[0]?.id || "", quantity: "1" }]); }
  function removeItem(i: number) { setItems((prev) => prev.length === 1 ? prev : prev.filter((_, idx) => idx !== i)); }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setOk(null);
    const cid = customerId.trim();
    if (!cid) return setError("Select a customer.");
    const parsed = items.map((it) => ({ productId: it.productId.trim(), quantity: Number(it.quantity) }));
    if (parsed.some((it) => !it.productId)) return setError("Each line needs a product.");
    if (parsed.some((it) => !Number.isInteger(it.quantity) || it.quantity <= 0)) return setError("Quantity must be a positive whole number.");
    if (new Set(parsed.map((it) => it.productId)).size !== parsed.length) return setError("Duplicate products are not allowed.");
    if (!app || !isConnected) return setError("Host connection not ready.");
    setBusy(true);
    try {
      const args: any = { customerId: cid, items: parsed };
      if (orderDate) args.orderDate = orderDate;
      const result = await app.callServerTool({ name: "create_order", arguments: args });
      const payload = payloadFrom(result);
      if (result?.isError) {
        const msg = result?.content?.find((c: any) => c?.type === "text")?.text || "Order could not be created.";
        setError(String(msg));
      } else if (payload?.form === "order") {
        applyPayload(payload);
        setError("Choose a customer and products, then submit the form.");
      } else {
        setOk(payload);
      }
    } catch (err: any) { setError(err?.message ?? "Order could not be created."); }
    finally { setBusy(false); }
  }

  const inputStyle: React.CSSProperties = { width:"100%", padding:"8px", borderRadius:"var(--border-radius-sm,6px)", border:"1px solid var(--color-border-primary,#bbb)", background:"var(--color-background-primary,Canvas)", color:"var(--color-text-primary,CanvasText)", boxSizing:"border-box" };
  const labelStyle: React.CSSProperties = { display:"grid", gap:4, fontSize:13 };
  const hasOptions = customers.length > 0 && products.length > 0;

  return (
    <main aria-label="Create order form" style={{ fontFamily:"var(--font-sans, system-ui, sans-serif)", color:"var(--color-text-primary, CanvasText)", background:"var(--color-background-primary, Canvas)", maxWidth: 720 }}>
      <h2 style={{ margin:"0 0 8px", fontSize:16 }}>Create order</h2>
      <p style={{ margin:"0 0 12px", fontSize:12, opacity:0.8 }}>Creates an order for the signed-in company. The server re-checks membership and tenant on every call; do not pass company or user IDs.</p>
      {message ? <p style={{ margin:"0 0 12px", fontSize:12 }}>{message}</p> : null}
      <form onSubmit={submit} style={{ display:"grid", gap:10 }}>
        <label style={labelStyle}>Customer
          {customers.length > 0 ? (
            <select aria-label="Customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)} required style={inputStyle}>
              <option value="">Select a customer</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.detail ? ` (${c.detail})` : ""}</option>)}
            </select>
          ) : (
            <input aria-label="Customer ID" value={customerId} onChange={(e) => setCustomerId(e.target.value)} required style={inputStyle} placeholder={loadingOptions ? "Loading customers..." : "e.g. CUST-001"} />
          )}
        </label>
        <label style={labelStyle}>Order date (optional)
          <input aria-label="Order date" type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} style={inputStyle} />
        </label>
        <fieldset style={{ border:"1px solid var(--color-border-secondary,#ddd)", borderRadius:8, padding:10, margin:0 }}>
          <legend style={{ fontSize:13, padding:"0 4px" }}>Line items</legend>
          <div style={{ display:"grid", gap:8 }}>
            {items.map((it, i) => (
              <div key={i} style={{ display:"grid", gridTemplateColumns:"1fr 110px auto", gap:8, alignItems:"end" }}>
                <label style={labelStyle}>Product
                  {products.length > 0 ? (
                    <select aria-label={`Product line ${i+1}`} value={it.productId} onChange={(e) => setItem(i,{productId:e.target.value})} required style={inputStyle}>
                      <option value="">Select a product</option>
                      {products.map((p) => <option key={p.id} value={p.id}>{p.name}{p.detail ? ` - ${p.detail}` : ""}</option>)}
                    </select>
                  ) : (
                    <input aria-label={`Product ID line ${i+1}`} value={it.productId} onChange={(e) => setItem(i,{productId:e.target.value})} required style={inputStyle} placeholder={loadingOptions ? "Loading products..." : "e.g. PROD-001"} />
                  )}
                </label>
                <label style={labelStyle}>Quantity
                  <input aria-label={`Quantity line ${i+1}`} type="number" min={1} step={1} value={it.quantity} onChange={(e) => setItem(i,{quantity:e.target.value})} required style={inputStyle} />
                </label>
                <button type="button" onClick={() => removeItem(i)} aria-label={`Remove line ${i+1}`} style={{ padding:"8px 10px", borderRadius:6, border:"1px solid var(--color-border-primary,#bbb)", background:"transparent", color:"inherit" }}>Remove</button>
              </div>
            ))}
          </div>
          <button type="button" onClick={addItem} style={{ marginTop:8, padding:"6px 10px", borderRadius:6, border:"1px solid var(--color-border-primary,#bbb)", background:"transparent", color:"inherit" }}>Add item</button>
        </fieldset>
        {connectError || error ? <p role="alert" style={{ color:"var(--color-text-danger,#b42318)", margin:0 }}>{connectError?.message ?? error}</p> : null}
        {ok?.order ? (
          <div role="status" style={{ padding:10, borderRadius:8, border:"1px solid var(--color-border-success,#8bcf9a)", background:"var(--color-background-success,#f2fbf4)" }}>
            <strong>Order created:</strong> <code>{ok.order.orderId}</code> for {ok.order.customerName} on {ok.order.orderDate} - {ok.order.itemCount} item(s), total ${Number(ok.order.orderTotal).toFixed(2)}.
          </div>
        ) : null}
        <div style={{ display:"flex", gap:8, alignItems:"center" }}>
          <button type="submit" disabled={busy || !isConnected || loadingOptions || !hasOptions && (!customerId || items.some(i=>!i.productId))} style={{ padding:"8px 14px", borderRadius:6, border:"1px solid var(--color-border-primary,#2563eb)", background:"var(--color-background-info,#2563eb)", color:"var(--color-text-inverse,white)", cursor: busy?"default":"pointer" }}>{busy ? "Creating..." : "Create order"}</button>
          {loadingOptions ? <span style={{ fontSize:12, opacity:0.8 }}>Loading company options...</span> : null}
        </div>
      </form>
    </main>
  );
}
