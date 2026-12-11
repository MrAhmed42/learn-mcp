-- Step 05, migration 0004: third normal form (3NF).
--
-- products.category depends on the product, and the category name depends on
-- the category itself. Keeping the category name on every product row is a
-- transitive dependency: renaming a category means editing many products. 3NF
-- moves categories into their own table and leaves products with a category_id
-- foreign key.
--
-- This migration also removes the temporary 1NF table. The final design is the
-- five tables: customers, categories, products, orders and order_items.

CREATE TABLE sales.categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name),
  CHECK (org_id <> ''),
  CHECK (category_id <> ''),
  CHECK (name <> '')
);

CREATE INDEX categories_org_name_idx ON sales.categories (org_id, name);

WITH numbered AS (
  SELECT
    org_id,
    category,
    row_number() OVER (PARTITION BY org_id ORDER BY category)::int AS rn
  FROM (
    SELECT DISTINCT org_id, category
    FROM sales.products
  ) AS distinct_categories
)
INSERT INTO sales.categories (org_id, category_id, name)
SELECT
  org_id,
  'CAT-' || lpad(rn::text, 3, '0'),
  category
FROM numbered;

ALTER TABLE sales.products ADD COLUMN category_id text;

UPDATE sales.products products
SET category_id = categories.category_id
FROM sales.categories categories
WHERE categories.org_id = products.org_id
  AND categories.name = products.category;

ALTER TABLE sales.products ALTER COLUMN category_id SET NOT NULL;

ALTER TABLE sales.products
  ADD CONSTRAINT products_category_id_check CHECK (category_id <> '');

ALTER TABLE sales.products
  ADD CONSTRAINT products_category_fk
  FOREIGN KEY (org_id, category_id)
  REFERENCES sales.categories (org_id, category_id);

ALTER TABLE sales.products DROP COLUMN category;

CREATE INDEX products_org_category_id_idx
  ON sales.products (org_id, category_id);

DROP TABLE sales.order_lines_1nf;
