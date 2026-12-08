https://learn-mcp-step-09.mrahmed42.workers.dev/mcp

# Step 09 Notes — Generative UI / MCP Apps (`stockroom-09`)

## Deployment & Configuration
- **Worker Name:** `learn-mcp-step-09`
- **Live MCP Endpoint:** `https://learn-mcp-step-09.mrahmed42.workers.dev/mcp`
- **Version:** `8a3b5c4b-1725-4e85-bcb6-b6cc534120b7`
- **Preservation:** `step-08` files, deployments, secrets, and existing Neon/D1 tables were left untouched; `.dev.vars` remains gitignored.

## MCP Apps & Widgets Implemented
- Advertises MCP Apps extension capability `io.modelcontextprotocol/ui` with `mimeType: "text/html;profile=mcp-app"` and `ui://` resource bindings (`ui://stockroom/orders-table.html`, `ui://stockroom/sales-chart.html`, `ui://stockroom/order-form.html`).
- Built React widgets (`OrdersTable`, `SalesChart`, `OrderForm`) using `@modelcontextprotocol/ext-apps` and hardened shared/entry rendering (`src/widgets/shared.ts` and `src/widgets/*/main.tsx`) to mount immediately into `#root`, handle early/late or malformed payloads safely, and surface errors inside the frame instead of hanging silently.

## Root Cause Fixed During Build
- `scripts/build-widgets.mjs` previously searched `esbuild` output paths for a `.js` suffix while running with `write: false` (where output paths use `<stdout>`), resulting in empty `<script type="module"></script>` tags and a blank `#root`.
- Updated `scripts/build-widgets.mjs` to consume the generated JS output directly, validate non-empty bundles, log sizes, and include inline error handling. Built bundle sizes: `order-form` (832,742 chars), `orders-table` (829,307 chars), and `sales-chart` (828,085 chars).

## Verification & Client Observations
- **MCP Inspector (`127.0.0.1:6274`):** Verified `list_orders` returns tenant-scoped orders (`ORD-202512-004`, etc.) and `OrdersTable` renders visually in the Apps view.
- **Claude:** Verified `OrdersTable` rendering visually in Claude with `stockroom-09` (`list_orders`), while noting that remote connector behavior on web/chat surfaces can vary or fall back to text/JSON when an iframe is not mounted.
- **Gemini:** Observed a transient Neon query error on an initial call followed by successful `list_orders` retrieval and Markdown/text table fallback when a `ui://` iframe was not mounted in the chat interface.