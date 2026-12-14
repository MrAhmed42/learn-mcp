import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const devVarsPath = join(projectRoot, ".dev.vars");

async function readDevVarsValue(name: string): Promise<string | undefined> {
  try {
    const text = await readFile(devVarsPath, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const equals = line.indexOf("=");
      if (equals === -1) continue;
      if (line.slice(0, equals).trim() !== name) continue;

      return line
        .slice(equals + 1)
        .trim()
        .replace(/^["']+|["']+$/g, "");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function resolveDatabaseUrl(): Promise<string> {
  const fromEnvironment = process.env.DATABASE_URL?.trim();
  if (fromEnvironment) return fromEnvironment;

  const fromDevVars = await readDevVarsValue("DATABASE_URL");
  if (fromDevVars) return fromDevVars;

  throw new Error(
    "DATABASE_URL is not set. Add it to .dev.vars or set the environment variable before running npm run db:seed / db:seed:company.",
  );
}

function resolveTargetOrg(argv: string[]): string {
  const inline = argv.find((argument) => argument.startsWith("--org="));
  if (inline) {
    const value = inline.slice("--org=".length).trim();
    if (value) return value;
    throw new Error("--org needs an organization ID.");
  }

  const index = argv.indexOf("--org");
  if (index !== -1) {
    const value = argv[index + 1]?.trim();
    if (value && !value.startsWith("--")) return value;
    throw new Error("--org needs an organization ID.");
  }

  const positional = argv.find((argument) => !argument.startsWith("--"))?.trim();
  if (positional) return positional;

  const fromEnvironment = process.env.SEED_ORG_ID?.trim();
  if (fromEnvironment) return fromEnvironment;

  throw new Error(
    "Usage: npm run db:seed:company -- <orgId> (or --org <orgId>, or set SEED_ORG_ID).",
  );
}

const targetOrg = resolveTargetOrg(process.argv.slice(2));
if (/\s/.test(targetOrg) || targetOrg.length > 128) {
  throw new Error("The organization ID must be a single value of at most 128 characters.");
}

const sql = neon(await resolveDatabaseUrl());

const copyQueries = [
  sql`SELECT set_config('app.seed_org', ${targetOrg}, true)`,
  sql`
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
      ${targetOrg},
      source.order_id,
      source.order_date,
      source.customer_name,
      source.customer_email,
      source.customer_city,
      source.product_list,
      source.product_name,
      source.category,
      source.unit_price,
      source.quantity
    FROM staging.flat_sales source
    WHERE source.org_id = 'demo-org'
      AND NOT EXISTS (
        SELECT 1
        FROM staging.flat_sales existing
        WHERE existing.org_id = ${targetOrg}
          AND existing.order_id = source.order_id
          AND existing.product_name = source.product_name
      )
  `,
  sql`
    INSERT INTO sales.customers (org_id, customer_id, name, email, city)
    SELECT ${targetOrg}, customer_id, name, email, city
    FROM sales.customers
    WHERE org_id = 'demo-org'
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.categories (org_id, category_id, name)
    SELECT ${targetOrg}, category_id, name
    FROM sales.categories
    WHERE org_id = 'demo-org'
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.products (
      org_id,
      product_id,
      name,
      category_id,
      list_price
    )
    SELECT ${targetOrg}, product_id, name, category_id, list_price
    FROM sales.products
    WHERE org_id = 'demo-org'
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
    SELECT ${targetOrg}, order_id, customer_id, order_date
    FROM sales.orders
    WHERE org_id = 'demo-org'
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.order_items (
      org_id,
      order_id,
      line_no,
      product_id,
      quantity,
      unit_price
    )
    SELECT ${targetOrg}, order_id, line_no, product_id, quantity, unit_price
    FROM sales.order_items
    WHERE org_id = 'demo-org'
    ON CONFLICT DO NOTHING
  `,
  sql`
    DO $$
    DECLARE
      target_org text := current_setting('app.seed_org');
      demo_staging_rows bigint;
      target_staging_rows bigint;
      demo_staging_quantity bigint;
      target_staging_quantity bigint;
      demo_staging_revenue numeric;
      target_staging_revenue numeric;
      demo_customers bigint;
      target_customers bigint;
      demo_categories bigint;
      target_categories bigint;
      demo_products bigint;
      target_products bigint;
      demo_orders bigint;
      target_orders bigint;
      demo_items bigint;
      target_items bigint;
      demo_items_quantity bigint;
      target_items_quantity bigint;
      demo_items_revenue numeric;
      target_items_revenue numeric;
      expected_items bigint;
      expected_quantity bigint;
      expected_revenue numeric;
    BEGIN
      SELECT
        count(*),
        COALESCE(sum(quantity), 0),
        COALESCE(sum(quantity * unit_price), 0)
      INTO demo_staging_rows, demo_staging_quantity, demo_staging_revenue
      FROM staging.flat_sales
      WHERE org_id = 'demo-org';

      SELECT
        count(*),
        COALESCE(sum(quantity), 0),
        COALESCE(sum(quantity * unit_price), 0)
      INTO target_staging_rows, target_staging_quantity, target_staging_revenue
      FROM staging.flat_sales
      WHERE org_id = target_org
        AND order_id IN (
          SELECT order_id FROM staging.flat_sales WHERE org_id = 'demo-org'
        );

      IF target_staging_rows <> demo_staging_rows THEN
        RAISE EXCEPTION
          'seed check failed: copied staging rows % (expected %)',
          target_staging_rows, demo_staging_rows;
      END IF;
      IF target_staging_quantity <> demo_staging_quantity THEN
        RAISE EXCEPTION
          'seed check failed: copied staging quantity % (expected %)',
          target_staging_quantity, demo_staging_quantity;
      END IF;
      IF target_staging_revenue <> demo_staging_revenue THEN
        RAISE EXCEPTION
          'seed check failed: copied staging revenue % (expected %)',
          target_staging_revenue, demo_staging_revenue;
      END IF;

      SELECT count(*) INTO demo_customers
      FROM sales.customers WHERE org_id = 'demo-org';
      SELECT count(*) INTO target_customers
      FROM sales.customers
      WHERE org_id = target_org
        AND customer_id IN (
          SELECT customer_id FROM sales.customers WHERE org_id = 'demo-org'
        );
      IF target_customers <> demo_customers THEN
        RAISE EXCEPTION
          'seed check failed: copied customers % (expected %)',
          target_customers, demo_customers;
      END IF;

      SELECT count(*) INTO demo_categories
      FROM sales.categories WHERE org_id = 'demo-org';
      SELECT count(*) INTO target_categories
      FROM sales.categories
      WHERE org_id = target_org
        AND category_id IN (
          SELECT category_id FROM sales.categories WHERE org_id = 'demo-org'
        );
      IF target_categories <> demo_categories THEN
        RAISE EXCEPTION
          'seed check failed: copied categories % (expected %)',
          target_categories, demo_categories;
      END IF;

      SELECT count(*) INTO demo_products
      FROM sales.products WHERE org_id = 'demo-org';
      SELECT count(*) INTO target_products
      FROM sales.products
      WHERE org_id = target_org
        AND product_id IN (
          SELECT product_id FROM sales.products WHERE org_id = 'demo-org'
        );
      IF target_products <> demo_products THEN
        RAISE EXCEPTION
          'seed check failed: copied products % (expected %)',
          target_products, demo_products;
      END IF;

      SELECT count(*) INTO demo_orders
      FROM sales.orders WHERE org_id = 'demo-org';
      SELECT count(*) INTO target_orders
      FROM sales.orders
      WHERE org_id = target_org
        AND order_id IN (
          SELECT order_id FROM sales.orders WHERE org_id = 'demo-org'
        );
      IF target_orders <> demo_orders THEN
        RAISE EXCEPTION
          'seed check failed: copied orders % (expected %)',
          target_orders, demo_orders;
      END IF;

      SELECT
        count(*),
        COALESCE(sum(quantity), 0),
        COALESCE(sum(quantity * unit_price), 0)
      INTO demo_items, demo_items_quantity, demo_items_revenue
      FROM sales.order_items
      WHERE org_id = 'demo-org';

      SELECT
        count(*),
        COALESCE(sum(quantity), 0),
        COALESCE(sum(quantity * unit_price), 0)
      INTO target_items, target_items_quantity, target_items_revenue
      FROM sales.order_items
      WHERE org_id = target_org
        AND order_id IN (
          SELECT order_id FROM sales.orders WHERE org_id = 'demo-org'
        );

      IF target_items <> demo_items THEN
        RAISE EXCEPTION
          'seed check failed: copied order items % (expected %)',
          target_items, demo_items;
      END IF;
      IF target_items_quantity <> demo_items_quantity THEN
        RAISE EXCEPTION
          'seed check failed: copied order item quantity % (expected %)',
          target_items_quantity, demo_items_quantity;
      END IF;
      IF target_items_revenue <> demo_items_revenue THEN
        RAISE EXCEPTION
          'seed check failed: copied order item revenue % (expected %)',
          target_items_revenue, demo_items_revenue;
      END IF;

      -- Prove the normalized demo tenant matches the flat staging export under
      -- the documented 1NF rule: primary products keep their quantity and sale
      -- price; extra products count as one unit at the catalog price.
      WITH catalog AS (
        SELECT
          product_name,
          COALESCE(
            min(unit_price) FILTER (WHERE order_date < date '2025-09-01'),
            min(unit_price)
          ) AS catalog_price
        FROM staging.flat_sales
        WHERE org_id = 'demo-org'
        GROUP BY product_name
      ),
      expanded AS (
        SELECT
          CASE
            WHEN split.product_name = source.product_name THEN source.quantity
            ELSE 1
          END AS quantity,
          CASE
            WHEN split.product_name = source.product_name THEN source.unit_price
            ELSE catalog.catalog_price
          END AS unit_price
        FROM staging.flat_sales source
        CROSS JOIN LATERAL regexp_split_to_table(source.product_list, '\\s*;\\s*')
          AS split(product_name)
        LEFT JOIN catalog ON catalog.product_name = split.product_name
        WHERE source.org_id = 'demo-org'
      )
      SELECT
        count(*),
        COALESCE(sum(quantity), 0),
        COALESCE(sum(quantity * unit_price), 0)
      INTO expected_items, expected_quantity, expected_revenue
      FROM expanded;

      IF demo_items <> expected_items
        OR demo_items_quantity <> expected_quantity
        OR demo_items_revenue <> expected_revenue THEN
        RAISE EXCEPTION
          'seed check failed: demo order items (%) do not match the flat staging data (%)',
          (demo_items, demo_items_quantity, demo_items_revenue),
          (expected_items, expected_quantity, expected_revenue);
      END IF;
    END
    $$;
  `,
];

console.log(`Seeding organization ${targetOrg} from demo-org...`);
const existing = (await sql`
  SELECT
    (SELECT count(*)::int FROM sales.customers WHERE org_id = ${targetOrg}) AS customers,
    (SELECT count(*)::int FROM sales.products WHERE org_id = ${targetOrg}) AS products,
    (SELECT count(*)::int FROM sales.orders WHERE org_id = ${targetOrg}) AS orders
`)[0] as { customers: number; products: number; orders: number } | undefined;

const hasData =
  (existing?.customers ?? 0) > 0 ||
  (existing?.products ?? 0) > 0 ||
  (existing?.orders ?? 0) > 0;

if (hasData) {
  console.log(
    `Seed skipped: org already has data (customers=${existing?.customers ?? 0}, products=${existing?.products ?? 0}, orders=${existing?.orders ?? 0}). No rows changed.`,
  );
  process.exit(0);
}

await sql.transaction(copyQueries);
console.log("Seed complete. Demo rows copied and verified (other orgs untouched).");
