-- Step 05, migration 0003: second normal form (2NF).
--
-- A 1NF order line still repeats customer and product facts on every row. In a
-- table keyed by (org_id, order_id, product), those facts depend on only part
-- of the key (the customer on the order, the product on the line), which is a
-- partial dependency. 2NF removes partial dependencies by giving customers,
-- products and orders their own tables.
--
-- products.category is still stored as text here. It depends on the product,
-- not on the order line, so it is a transitive dependency that migration 0004
-- removes by extracting categories.
--
-- Customer and product IDs match the source values in migration 0001. Ayesha
-- Khan keeps the city from her latest order, which resolves the update anomaly
-- in staging (Karachi early in the year, Lahore later).

CREATE TABLE sales.customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email),
  CHECK (org_id <> ''),
  CHECK (customer_id <> ''),
  CHECK (name <> ''),
  CHECK (email <> ''),
  CHECK (city <> '')
);

CREATE INDEX customers_org_name_idx ON sales.customers (org_id, name);

CREATE TABLE sales.products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  name text NOT NULL,
  category text NOT NULL,
  list_price numeric(12, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  CHECK (org_id <> ''),
  CHECK (product_id <> ''),
  CHECK (name <> ''),
  CHECK (category <> '')
);

CREATE INDEX products_org_category_idx ON sales.products (org_id, category);

CREATE TABLE sales.orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  order_date date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES sales.customers (org_id, customer_id),
  CHECK (org_id <> ''),
  CHECK (order_id <> ''),
  CHECK (customer_id <> '')
);

CREATE INDEX orders_org_customer_idx ON sales.orders (org_id, customer_id);
CREATE INDEX orders_org_date_idx ON sales.orders (org_id, order_date);

CREATE TABLE sales.order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)
    REFERENCES sales.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES sales.products (org_id, product_id),
  CHECK (org_id <> ''),
  CHECK (order_id <> ''),
  CHECK (product_id <> '')
);

CREATE INDEX order_items_org_product_idx
  ON sales.order_items (org_id, product_id);

WITH latest AS (
  SELECT DISTINCT ON (org_id, customer_email)
    org_id,
    customer_email,
    customer_name,
    customer_city
  FROM sales.order_lines_1nf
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

WITH catalog AS (
  SELECT
    org_id,
    product_name,
    min(category) AS category,
    COALESCE(
      min(unit_price) FILTER (WHERE order_date < date '2025-09-01'),
      min(unit_price)
    ) AS list_price
  FROM sales.order_lines_1nf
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
INSERT INTO sales.products (org_id, product_id, name, category, list_price)
SELECT
  catalog.org_id,
  ids.product_id,
  catalog.product_name,
  catalog.category,
  catalog.list_price
FROM catalog
JOIN ids ON ids.product_name = catalog.product_name;

INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT ON (lines.org_id, lines.order_id)
  lines.org_id,
  lines.order_id,
  customers.customer_id,
  lines.order_date
FROM sales.order_lines_1nf lines
JOIN sales.customers customers
  ON customers.org_id = lines.org_id
 AND customers.email = lines.customer_email
ORDER BY lines.org_id, lines.order_id, lines.order_date DESC;

INSERT INTO sales.order_items (
  org_id,
  order_id,
  line_no,
  product_id,
  quantity,
  unit_price
)
SELECT
  lines.org_id,
  lines.order_id,
  lines.line_no,
  products.product_id,
  lines.quantity,
  lines.unit_price
FROM sales.order_lines_1nf lines
JOIN sales.products products
  ON products.org_id = lines.org_id
 AND products.name = lines.product_name;
