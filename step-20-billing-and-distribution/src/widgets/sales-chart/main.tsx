import { createRoot } from "react-dom/client";
import { SalesChartApp } from "./SalesChartApp";

const root = document.getElementById("root");
function showError(err: unknown) {
  if (!root) return;
  const message = err instanceof Error ? (err.stack || err.message) : String(err);
  root.innerHTML = `<pre class="error" role="alert">Widget error: ${message.replace(/[<>&]/g, "")}</pre>`;
  console.error("[sales-chart]", err);
}
try {
  if (!root) throw new Error("Missing #root element");
  root.textContent = "Loading widget...";
  createRoot(root).render(<SalesChartApp />);
} catch (err) {
  showError(err);
}
