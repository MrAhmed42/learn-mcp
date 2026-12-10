import { createRoot } from "react-dom/client";
import { OrderFormApp } from "./OrderFormApp";

const root = document.getElementById("root");
function showError(err: unknown) {
  if (!root) return;
  const message = err instanceof Error ? (err.stack || err.message) : String(err);
  root.innerHTML = `<pre class="error" role="alert">Widget error: ${message.replace(/[<>&]/g, "")}</pre>`;
  console.error("[order-form]", err);
}
try {
  if (!root) throw new Error("Missing #root element");
  root.textContent = "Loading widget...";
  createRoot(root).render(<OrderFormApp />);
} catch (err) {
  showError(err);
}
