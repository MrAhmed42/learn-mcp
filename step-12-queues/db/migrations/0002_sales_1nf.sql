-- Step 05, migration 0002: first normal form (1NF).
--
-- staging.flat_sales is one row per order line, but a few product_list cells
-- hold several products separated by semicolons. 1NF requires one atomic value
-- per cell, so this migration expands each cell into one row per product.
--
-- product_name is the product actually sold, so it keeps the original quantity
-- and sale price. The extra products named in the cell have no quantity or
-- historical price in the export. For this demo data we record one unit at
-- that product's catalog price, which is the lowest price seen before the
-- September 2025 increase. The rule is written down here rather than guessed
-- silently.
--
-- Result: 148 atomic order lines (144 staging rows + 4 extra product rows).

CREATE SCHEMA IF NOT EXISTS sales;

CREATE TABLE sales.order_lines_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  source_flat_id bigint NOT NULL,
  line_no integer NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no),
  CHECK (org_id <> ''),
  CHECK (order_id <> ''),
  CHECK (customer_name <> ''),
  CHECK (customer_email <> ''),
  CHECK (customer_city <> ''),
  CHECK (product_name <> ''),
  CHECK (category <> '')
);

CREATE INDEX order_lines_1nf_org_product_idx
  ON sales.order_lines_1nf (org_id, product_name);

WITH catalog AS (
  SELECT
    product_name,
    COALESCE(
      min(unit_price) FILTER (WHERE order_date < date '2025-09-01'),
      min(unit_price)
    ) AS catalog_price,
    min(category) AS category
  FROM staging.flat_sales
  WHERE org_id = 'demo-org'
  GROUP BY product_name
),
expanded AS (
  SELECT
    s.org_id,
    s.order_id,
    s.order_date,
    s.customer_name,
    s.customer_email,
    s.customer_city,
    split.product_name,
    COALESCE(c.category, s.category) AS category,
    CASE
      WHEN split.product_name = s.product_name THEN s.unit_price
      ELSE c.catalog_price
    END AS unit_price,
    CASE
      WHEN split.product_name = s.product_name THEN s.quantity
      ELSE 1
    END AS quantity,
    s.flat_id AS source_flat_id,
    split.ordinality AS split_no
  FROM staging.flat_sales s
  CROSS JOIN LATERAL regexp_split_to_table(s.product_list, '\s*;\s*')
    WITH ORDINALITY AS split(product_name, ordinality)
  LEFT JOIN catalog c ON c.product_name = split.product_name
  WHERE s.org_id = 'demo-org'
)
INSERT INTO sales.order_lines_1nf (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  unit_price,
  quantity,
  source_flat_id,
  line_no
)
SELECT
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  unit_price,
  quantity,
  source_flat_id,
  row_number() OVER (
    PARTITION BY org_id, order_id
    ORDER BY source_flat_id, split_no
  )::int AS line_no
FROM expanded;
