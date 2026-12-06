-- Step 05, migration 0001: the messy spreadsheet.
--
-- This is the shape a real small distributor's sales export arrives in: one
-- row per order line, with the customer and product facts repeated on every
-- row. It is deliberately unfit for reporting. The next migrations normalise
-- it one form at a time.
--
-- Anomalies baked into this sample:
--   * Update anomaly: Ayesha Khan has Karachi rows for Jan-Jun and Lahore rows
--     for Jul-Dec. Changing her city means editing every one of her rows.
--   * Insert anomaly: a new product or category cannot be recorded until
--     somebody buys it, because there is no product table.
--   * Delete anomaly: deleting an order also deletes the only copy of that
--     customer's and product's details.
--   * 1NF violation: a few product_list cells hold several products separated
--     by semicolons.
--
-- The data covers one full year (Jan-Dec 2025): 12 months x 4 orders x 3 lines
-- = 144 order lines for the demo company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  flat_id bigserial PRIMARY KEY,
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_list text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0)
);

CREATE INDEX IF NOT EXISTS flat_sales_org_order_idx
  ON staging.flat_sales (org_id, order_id);

WITH customers AS (
  SELECT
    row_number() OVER (ORDER BY customer_id) AS rn,
    customer_id,
    name,
    email,
    city
  FROM (VALUES
    ('C-001', 'Ayesha Khan',   'ayesha.khan@example.com',   'Karachi'),
    ('C-002', 'Bilal Ahmed',   'bilal.ahmed@example.com',   'Lahore'),
    ('C-003', 'Chen Wei',      'chen.wei@example.com',      'Islamabad'),
    ('C-004', 'Diego Morales', 'diego.morales@example.com', 'Faisalabad'),
    ('C-005', 'Fatima Noor',   'fatima.noor@example.com',   'Multan'),
    ('C-006', 'Grace Okafor',  'grace.okafor@example.com',  'Peshawar')
  ) AS v(customer_id, name, email, city)
),
products AS (
  SELECT
    row_number() OVER (ORDER BY product_id) AS rn,
    product_id,
    name,
    category,
    price
  FROM (VALUES
    ('P-001', 'Standing Desk',     'Furniture',       420.00),
    ('P-002', 'Office Chair',      'Furniture',       180.00),
    ('P-003', 'Desk Lamp',         'Lighting',         45.00),
    ('P-004', 'Whiteboard',        'Office Supplies', 120.00),
    ('P-005', 'Notebook',          'Office Supplies',   8.50),
    ('P-006', 'Pens (12-pack)',    'Office Supplies',   6.00),
    ('P-007', 'Filing Cabinet',    'Furniture',       210.00),
    ('P-008', 'Monitor Stand',     'Accessories',      65.00),
    ('P-009', 'Wireless Keyboard', 'Electronics',      95.00),
    ('P-010', 'Wireless Mouse',    'Electronics',      40.00)
  ) AS v(product_id, name, category, price)
),
months AS (
  SELECT
    row_number() OVER (ORDER BY month_start) AS month_no,
    month_start
  FROM (
    SELECT generate_series(
      date '2025-01-01',
      date '2025-12-01',
      interval '1 month'
    )::date AS month_start
  ) AS m
),
lines AS (
  SELECT month_no, month_start, order_no, line_no
  FROM months
  CROSS JOIN generate_series(1, 4) AS o(order_no)
  CROSS JOIN generate_series(1, 3) AS l(line_no)
)
INSERT INTO staging.flat_sales (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_list,
  product_name,
  category,
  unit_price,
  quantity
)
SELECT
  'demo-org',
  'ORD-' || to_char(l.month_start, 'YYYYMM') || '-' ||
    lpad(l.order_no::text, 3, '0'),
  l.month_start + ((l.order_no * 4) % 20),
  c.name,
  c.email,
  CASE
    WHEN c.name = 'Ayesha Khan' AND l.month_no >= 7 THEN 'Lahore'
    ELSE c.city
  END,
  CASE
    WHEN l.month_no = 2 AND l.order_no = 3 AND l.line_no = 1
      THEN 'Filing Cabinet; Notebook; Pens (12-pack)'
    WHEN l.month_no = 5 AND l.order_no = 1 AND l.line_no = 2
      THEN 'Office Chair; Desk Lamp'
    WHEN l.month_no = 9 AND l.order_no = 4 AND l.line_no = 3
      THEN 'Whiteboard; Pens (12-pack)'
    ELSE p.name
  END,
  p.name,
  p.category,
  p.price + CASE WHEN l.month_no >= 9 THEN 5.00 ELSE 0.00 END,
  ((l.line_no + l.order_no) % 3) + 1
FROM lines l
JOIN customers c
  ON c.rn = ((l.month_no + l.order_no - 2) % 6) + 1
JOIN products p
  ON p.rn = ((l.month_no * 2 + l.order_no + l.line_no - 2) % 10) + 1;
