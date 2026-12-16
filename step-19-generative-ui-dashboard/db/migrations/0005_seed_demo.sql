-- Step 05, migration 0005: seed the demo company.
--
-- Migrations 0001-0004 already moved the sample export into the normalized
-- design. This migration makes the 'demo-org' tenant deterministic and
-- complete: it ensures the flat staging rows exist, rebuilds the five sales
-- tables from them, and leaves staging in place for the comparison tools and
-- the seed script.
--
-- It only touches rows whose org_id is 'demo-org'. Another tenant's rows are
-- never read, changed or deleted.

-- Safety net: 0001 normally loads these rows. Insert them only if the demo
-- tenant is missing from staging, so this migration cannot duplicate the data.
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
  ON p.rn = ((l.month_no * 2 + l.order_no + l.line_no - 2) % 10) + 1
WHERE NOT EXISTS (
  SELECT 1 FROM staging.flat_sales WHERE org_id = 'demo-org'
);

-- Work from a stable copy for the rest of the migration.
CREATE TEMP TABLE demo_flat ON COMMIT DROP AS
SELECT *
FROM staging.flat_sales
WHERE org_id = 'demo-org';

CREATE TEMP TABLE demo_expanded ON COMMIT DROP AS
WITH catalog AS (
  SELECT
    product_name,
    COALESCE(
      min(unit_price) FILTER (WHERE order_date < date '2025-09-01'),
      min(unit_price)
    ) AS catalog_price,
    min(category) AS category
  FROM demo_flat
  GROUP BY product_name
)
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
  split.ordinality AS split_no,
  row_number() OVER (
    PARTITION BY s.org_id, s.order_id
    ORDER BY s.flat_id, split.ordinality
  )::int AS line_no
FROM demo_flat s
CROSS JOIN LATERAL regexp_split_to_table(s.product_list, '\s*;\s*')
  WITH ORDINALITY AS split(product_name, ordinality)
LEFT JOIN catalog c ON c.product_name = split.product_name;

-- Rebuild the demo tenant in foreign-key order. Other tenants are untouched.
DELETE FROM sales.order_items WHERE org_id = 'demo-org';
DELETE FROM sales.orders WHERE org_id = 'demo-org';
DELETE FROM sales.products WHERE org_id = 'demo-org';
DELETE FROM sales.categories WHERE org_id = 'demo-org';
DELETE FROM sales.customers WHERE org_id = 'demo-org';

WITH latest AS (
  SELECT DISTINCT ON (org_id, customer_email)
    org_id,
    customer_email,
    customer_name,
    customer_city
  FROM demo_flat
  ORDER BY org_id, customer_email, order_date DESC, order_id DESC
),
ids(customer_email, customer_id) AS (
  VALUES
    ('ayesha.khan@example.com',   'C-001'),
    ('bilal.ahmed@example.com',   'C-002'),
    ('chen.wei@example.com',      'C-003'),
    ('diego.morales@example.com', 'C-004'),
    ('fatima.noor@example.com',   'C-005'),
    ('grace.okafor@example.com',  'C-006')
)
INSERT INTO sales.customers (org_id, customer_id, name, email, city)
SELECT
  latest.org_id,
  ids.customer_id,
  latest.customer_name,
  latest.customer_email,
  latest.customer_city
FROM latest
JOIN ids ON ids.customer_email = latest.customer_email;

WITH numbered AS (
  SELECT
    org_id,
    category,
    row_number() OVER (PARTITION BY org_id ORDER BY category)::int AS rn
  FROM (
    SELECT DISTINCT org_id, category
    FROM demo_expanded
  ) AS distinct_categories
)
INSERT INTO sales.categories (org_id, category_id, name)
SELECT
  org_id,
  'CAT-' || lpad(rn::text, 3, '0'),
  category
FROM numbered;

WITH catalog AS (
  SELECT
    org_id,
    product_name,
    min(category) AS category,
    COALESCE(
      min(unit_price) FILTER (WHERE order_date < date '2025-09-01'),
      min(unit_price)
    ) AS list_price
  FROM demo_expanded
  GROUP BY org_id, product_name
),
ids(product_name, product_id) AS (
  VALUES
    ('Standing Desk',      'P-001'),
    ('Office Chair',       'P-002'),
    ('Desk Lamp',          'P-003'),
    ('Whiteboard',         'P-004'),
    ('Notebook',           'P-005'),
    ('Pens (12-pack)',     'P-006'),
    ('Filing Cabinet',     'P-007'),
    ('Monitor Stand',      'P-008'),
    ('Wireless Keyboard',  'P-009'),
    ('Wireless Mouse',     'P-010')
)
INSERT INTO sales.products (org_id, product_id, name, category_id, list_price)
SELECT
  catalog.org_id,
  ids.product_id,
  catalog.product_name,
  categories.category_id,
  catalog.list_price
FROM catalog
JOIN ids ON ids.product_name = catalog.product_name
JOIN sales.categories categories
  ON categories.org_id = catalog.org_id
 AND categories.name = catalog.category;

INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT ON (flat.org_id, flat.order_id)
  flat.org_id,
  flat.order_id,
  customers.customer_id,
  flat.order_date
FROM demo_flat flat
JOIN sales.customers customers
  ON customers.org_id = flat.org_id
 AND customers.email = flat.customer_email
ORDER BY flat.org_id, flat.order_id, flat.order_date DESC;

INSERT INTO sales.order_items (
  org_id,
  order_id,
  line_no,
  product_id,
  quantity,
  unit_price
)
SELECT
  expanded.org_id,
  expanded.order_id,
  expanded.line_no,
  products.product_id,
  expanded.quantity,
  expanded.unit_price
FROM demo_expanded expanded
JOIN sales.products products
  ON products.org_id = expanded.org_id
 AND products.name = expanded.product_name;
