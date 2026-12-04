https://learn-mcp-step-05.mrahmed42.workers.dev/mcp

# Step 05: Relational Databases Notes

## What this step adds

Step 05 replaces the KV notes example with a real business database. The MCP server keeps Cloudflare D1 for authentication and tenant/RBAC data, and adds Neon Postgres for Stockroom's sales data. The old notes tools and KV binding are gone. Three read-only tools now let the model inspect the schema, answer fixed business questions and compare the original flat spreadsheet with the normalized design.

## Persistence architecture

- **Cloudflare D1** database `learn-mcp-step-05-auth` (ID `6d0416e7-0b38-4622-860f-294952389ff7`) stores Better Auth and RBAC data: users, sessions, OAuth clients, organizations and memberships. D1 is not used for sales data.
- **Neon Postgres**, branch `step-05`, stores the business data. The Worker connects with the serverless Neon driver over HTTP. The connection string is supplied as the `DATABASE_URL` secret (and in `.dev.vars` for local runs), never in source or this document.
- Migrations live in `db/migrations/` and run in numbered order through `npm run db:migrate`. `npm run db:seed -- --org <orgId>` copies the demo data into a signed-in user's company so their account can see it.
- The hybrid split keeps sign-in data and business data independent: D1 handles identity and sessions, while Neon is the system of record for sales.

## Data set

- `staging.flat_sales` deliberately looks like a messy spreadsheet export: one row per order line with customer and product facts repeated. It contains **144 rows** for the demo company (`demo-org`) covering January to December 2025.
- The normalized `sales` schema contains `customers`, `categories`, `products`, `orders` and `order_items`.
- `sales.order_items` contains **148 atomic order lines**: the original 144 rows plus 4 extra lines produced by expanding cells that held several semicolon-separated product names.
- The demo data resolves to 6 customers, 5 categories, 10 products and 48 orders.
- `staging.flat_sales` is kept after normalization so `compare_designs` can compare the old and new designs.

## Normalization walkthrough

### 1NF: one value per cell

`staging.flat_sales.product_list` sometimes contains several products in one cell, for example `"Filing Cabinet; Notebook; Pens (12-pack)"`. That violates first normal form. Migration `0002_sales_1nf.sql` expands each cell into one row per product in `sales.order_lines_1nf`, producing 148 atomic order lines. The genuinely sold product keeps its original quantity and sale price; the extra products named in the same cell are recorded as one unit at the catalog price.

### 2NF: every fact depends on the whole key

`sales.order_lines_1nf` is keyed by `(org_id, order_id, line_no)`, but customer facts depend only on the order and product facts depend only on the product. Migration `0003_sales_2nf.sql` removes those partial dependencies by creating `customers`, `products` and `orders`, then pointing `order_items` at them. Each table now stores one kind of fact.

### 3NF: no fact depends on another non-key column

In the 2NF design, `products.category` is still stored as text on every product row. The category name depends on the category, not on the product key, which is a transitive dependency. Migration `0004_sales_3nf.sql` extracts `sales.categories`, replaces the text column with `products.category_id`, and adds a foreign key. Renaming a category is now a single row update. The temporary `order_lines_1nf` table is dropped; the final design is the five normalized tables.

## Composite keys and tenant isolation

Every normalized table carries `org_id`, and every key includes it:

- `customers`: primary key `(org_id, customer_id)`
- `categories`: primary key `(org_id, category_id)`
- `products`: primary key `(org_id, product_id)`
- `orders`: primary key `(org_id, order_id)`
- `order_items`: primary key `(org_id, order_id, line_no)`

Foreign keys also include `org_id`, for example `(org_id, customer_id)` references `sales.customers (org_id, customer_id)`. This makes a cross-company reference invalid at the database level, not just in application code. Queries bind the authenticated `organizationId` as a parameter, while tool inputs never accept `orgId`, `userId` or SQL. The tools therefore use the company resolved from the verified token and cannot read another tenant's rows.

## The deliberate copy: `unit_price` versus `list_price`

`sales.products.list_price` is the current catalog price. `sales.order_items.unit_price` is the price the customer actually paid at the time of sale. The order-line price is intentionally copied rather than looked up through `products`, because catalog prices change. The demo data includes a September 2025 price increase, so old order lines must keep their original prices when `products.list_price` changes. This is a deliberate, documented break from strict 3NF: historical transaction pricing is a different fact from the current catalog price.

## Read-only MCP tools

All three tools have `readOnlyHint: true`, strict input schemas and fixed SQL written in the server. None accepts raw SQL or tenant identifiers.

- **`describe_schema`**: reads `information_schema` and `pg_catalog` to return tables, columns, primary and foreign keys, unique and check constraints, indexes, tenant-scoped row counts and notes on 1NF, 2NF and 3NF.
- **`answer_business_question`**: accepts one of ten fixed questions (`monthly_revenue`, `revenue_by_month`, `top_products`, `top_customers`, `revenue_by_category`, `average_order_value`, `orders_by_month`, `units_sold_by_product`, `customer_order_count`, `best_month`) and runs a parameterized query bound to the caller's `org_id`. Empty results return a seed hint.
- **`compare_designs`**: compares `staging.flat_sales` with the normalized tables. It reports row and order-item counts, staging and normalized revenue totals, the signed revenue difference and direction, customer city discrepancies (including Ayesha Khan's Karachi/Lahore rows), and explanations of the update, insert, delete and 1NF anomalies.

Tool text responses now include the complete payload as pretty-printed JSON alongside `structuredContent`, so clients can read every table, column, row, discrepancy and design note without losing detail.

## ER diagram

```mermaid
erDiagram
  CUSTOMERS ||--o{ ORDERS : places
  ORDERS ||--o{ ORDER_ITEMS : contains
  PRODUCTS ||--o{ ORDER_ITEMS : appears_in
  CATEGORIES ||--o{ PRODUCTS : groups

  CUSTOMERS {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }

  CATEGORIES {
    text org_id PK
    text category_id PK
    text name
  }

  PRODUCTS {
    text org_id PK
    text product_id PK
    text name
    text category_id FK
    numeric list_price
  }

  ORDERS {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
  }

  ORDER_ITEMS {
    text org_id PK
    text order_id PK
    integer line_no PK
    text product_id FK
    integer quantity
    numeric unit_price
  }
```

All relationships are composite and include `org_id` on both sides, so rows cannot reference another company's data.

## Verification

- `npm run typecheck` passed.
- `npm test` passed: 8 tests covering OAuth discovery, the 401 challenge, legacy initialize compatibility, live admin/member RBAC checks, tenant-scoped queries for every business question, rejection of raw SQL and tenant identifiers, schema description and design comparison.
- The Worker is deployed at https://learn-mcp-step-05.mrahmed42.workers.dev/mcp.
- Client verification screenshots are saved in this folder as `claude.png` and `chatgpt.png`.

## Demo anomalies worth showing

- Ayesha Khan appears under Karachi for January to June and Lahore for July to December. The flat table must update every one of her rows; the normalized `customers` table stores her city once.
- The three semicolon-separated `product_list` cells expand into 4 additional order items, which is why `order_items` has 148 rows while staging has 144.
- Because staging prices only the primary product, normalized revenue is higher than staging revenue. The September price increase also demonstrates why `order_items.unit_price` must remain separate from `products.list_price`.
