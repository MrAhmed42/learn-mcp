import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getDatabase, type Queryable } from "./db";

export interface ServerEnv {
  DB: D1Database;
  DATABASE_URL?: string;
  // Injected by unit tests so the fixed SQL can run against a recorder instead
  // of a live Neon branch.
  database?: Queryable;
}

export interface RequestAuth {
  userId: string;
  organizationId: string;
  organizationName: string;
  role: string;
}

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
}

const listCompanyMembersOutputSchema = z.object({
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
    }),
  ),
  count: z.number().int(),
});

/* -------------------------------------------------------------------------- */
/* Fixed business questions                                                    */
/* -------------------------------------------------------------------------- */

export const BUSINESS_QUESTION_IDS = [
  "monthly_revenue",
  "revenue_by_month",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "average_order_value",
  "orders_by_month",
  "units_sold_by_product",
  "customer_order_count",
  "best_month",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTION_IDS)[number];

export const businessQuestionInputSchema = z.strictObject({
  question: z.enum(BUSINESS_QUESTION_IDS),
});

function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function asString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

type QuestionDefinition = {
  description: string;
  sql: string;
  mapRow: (row: Record<string, unknown>) => Record<string, unknown>;
};

const BUSINESS_QUESTIONS: Record<BusinessQuestion, QuestionDefinition> = {
  monthly_revenue: {
    description: "Revenue for the latest month in the company's sales history",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(DISTINCT o.order_id) AS orders,
        COALESCE(sum(oi.quantity), 0) AS units,
        COALESCE(sum(oi.quantity * oi.unit_price), 0) AS revenue
      FROM sales.orders o
      JOIN sales.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT 1
    `,
    mapRow: (row) => ({
      month: asString(row.month),
      orders: asNumber(row.orders),
      units: asNumber(row.units),
      revenue: asNumber(row.revenue),
    }),
  },
  revenue_by_month: {
    description: "Revenue for every month, oldest to newest",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(DISTINCT o.order_id) AS orders,
        COALESCE(sum(oi.quantity), 0) AS units,
        COALESCE(sum(oi.quantity * oi.unit_price), 0) AS revenue
      FROM sales.orders o
      JOIN sales.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
    mapRow: (row) => ({
      month: asString(row.month),
      orders: asNumber(row.orders),
      units: asNumber(row.units),
      revenue: asNumber(row.revenue),
    }),
  },
  top_products: {
    description: "Top five products by revenue",
    sql: `
      SELECT
        p.product_id AS product_id,
        p.name AS name,
        c.name AS category,
        sum(oi.quantity) AS units,
        sum(oi.quantity * oi.unit_price) AS revenue
      FROM sales.order_items oi
      JOIN sales.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN sales.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, p.name ASC
      LIMIT 5
    `,
    mapRow: (row) => ({
      productId: asString(row.product_id),
      name: asString(row.name),
      category: asString(row.category),
      units: asNumber(row.units),
      revenue: asNumber(row.revenue),
    }),
  },
  top_customers: {
    description: "Top five customers by revenue",
    sql: `
      SELECT
        cu.customer_id AS customer_id,
        cu.name AS name,
        cu.city AS city,
        count(DISTINCT o.order_id) AS orders,
        sum(oi.quantity * oi.unit_price) AS revenue
      FROM sales.orders o
      JOIN sales.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN sales.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, cu.name ASC
      LIMIT 5
    `,
    mapRow: (row) => ({
      customerId: asString(row.customer_id),
      name: asString(row.name),
      city: asString(row.city),
      orders: asNumber(row.orders),
      revenue: asNumber(row.revenue),
    }),
  },
  revenue_by_category: {
    description: "Revenue grouped by product category",
    sql: `
      SELECT
        c.name AS category,
        sum(oi.quantity) AS units,
        sum(oi.quantity * oi.unit_price) AS revenue
      FROM sales.order_items oi
      JOIN sales.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN sales.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY c.name
      ORDER BY revenue DESC, c.name ASC
    `,
    mapRow: (row) => ({
      category: asString(row.category),
      units: asNumber(row.units),
      revenue: asNumber(row.revenue),
    }),
  },
  average_order_value: {
    description: "Average value of a customer order",
    sql: `
      WITH order_totals AS (
        SELECT o.order_id, sum(oi.quantity * oi.unit_price) AS total
        FROM sales.orders o
        JOIN sales.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.order_id
      )
      SELECT
        count(*) AS orders,
        COALESCE(avg(total), 0) AS average_order_value,
        COALESCE(sum(total), 0) AS revenue
      FROM order_totals
    `,
    mapRow: (row) => ({
      orders: asNumber(row.orders),
      averageOrderValue: asNumber(row.average_order_value),
      revenue: asNumber(row.revenue),
    }),
  },
  orders_by_month: {
    description: "Number of orders placed each month, oldest to newest",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(*) AS orders
      FROM sales.orders o
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
    mapRow: (row) => ({
      month: asString(row.month),
      orders: asNumber(row.orders),
    }),
  },
  units_sold_by_product: {
    description: "Units sold per product, highest first",
    sql: `
      SELECT
        p.product_id AS product_id,
        p.name AS name,
        sum(oi.quantity) AS units,
        sum(oi.quantity * oi.unit_price) AS revenue
      FROM sales.order_items oi
      JOIN sales.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.product_id, p.name
      ORDER BY units DESC, p.name ASC
      LIMIT 10
    `,
    mapRow: (row) => ({
      productId: asString(row.product_id),
      name: asString(row.name),
      units: asNumber(row.units),
      revenue: asNumber(row.revenue),
    }),
  },
  customer_order_count: {
    description: "Number of orders per customer, highest first",
    sql: `
      SELECT
        cu.customer_id AS customer_id,
        cu.name AS name,
        count(DISTINCT o.order_id) AS orders
      FROM sales.customers cu
      JOIN sales.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name
      ORDER BY orders DESC, cu.name ASC
      LIMIT 10
    `,
    mapRow: (row) => ({
      customerId: asString(row.customer_id),
      name: asString(row.name),
      orders: asNumber(row.orders),
    }),
  },
  best_month: {
    description: "The single month with the highest revenue",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        sum(oi.quantity * oi.unit_price) AS revenue
      FROM sales.orders o
      JOIN sales.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY revenue DESC
      LIMIT 1
    `,
    mapRow: (row) => ({
      month: asString(row.month),
      revenue: asNumber(row.revenue),
    }),
  },
};

export interface BusinessAnswer {
  question: BusinessQuestion;
  description: string;
  rows: Record<string, unknown>[];
}

export async function runBusinessQuestion(
  db: Queryable,
  organizationId: string,
  question: BusinessQuestion,
): Promise<BusinessAnswer> {
  const definition = BUSINESS_QUESTIONS[question];
  if (!definition) {
    throw new Error("Unknown business question.");
  }

  const rows = await db.query(definition.sql, [organizationId]);
  return {
    question,
    description: definition.description,
    rows: rows.map(definition.mapRow),
  };
}

export function businessAnswerHint(organizationName: string): string {
  return `No sales data was found for ${organizationName}. Seed the company with the demo data (npm run db:seed -- --org <your-company-id>), then ask again.`;
}

/* -------------------------------------------------------------------------- */
/* Schema description                                                          */
/* -------------------------------------------------------------------------- */

const SCHEMA_TABLES = [
  "flat_sales",
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
];

const SCHEMA_COLUMNS_SQL = `
  SELECT
    table_schema,
    table_name,
    column_name,
    data_type,
    is_nullable,
    column_default,
    ordinal_position
  FROM information_schema.columns
  WHERE table_schema IN ('sales', 'staging')
    AND table_name IN (${SCHEMA_TABLES.map((name) => `'${name}'`).join(", ")})
  ORDER BY table_schema, table_name, ordinal_position
`;

const SCHEMA_CONSTRAINTS_SQL = `
  SELECT
    n.nspname AS table_schema,
    rel.relname AS table_name,
    con.conname AS constraint_name,
    con.contype AS constraint_type,
    pg_get_constraintdef(con.oid) AS definition
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
  WHERE n.nspname IN ('sales', 'staging')
    AND rel.relname IN (${SCHEMA_TABLES.map((name) => `'${name}'`).join(", ")})
  ORDER BY n.nspname, rel.relname, con.contype, con.conname
`;

const SCHEMA_INDEXES_SQL = `
  SELECT
    schemaname AS table_schema,
    tablename AS table_name,
    indexname AS index_name,
    indexdef AS definition
  FROM pg_catalog.pg_indexes
  WHERE schemaname IN ('sales', 'staging')
    AND tablename IN (${SCHEMA_TABLES.map((name) => `'${name}'`).join(", ")})
  ORDER BY schemaname, tablename, indexname
`;

const SCHEMA_ROW_COUNTS_SQL = `
  SELECT 'staging.flat_sales' AS qualified_name, count(*) AS row_count
    FROM staging.flat_sales WHERE org_id = $1
  UNION ALL
  SELECT 'sales.customers', count(*)
    FROM sales.customers WHERE org_id = $1
  UNION ALL
  SELECT 'sales.categories', count(*)
    FROM sales.categories WHERE org_id = $1
  UNION ALL
  SELECT 'sales.products', count(*)
    FROM sales.products WHERE org_id = $1
  UNION ALL
  SELECT 'sales.orders', count(*)
    FROM sales.orders WHERE org_id = $1
  UNION ALL
  SELECT 'sales.order_items', count(*)
    FROM sales.order_items WHERE org_id = $1
  ORDER BY qualified_name
`;

export const SCHEMA_DESIGN_NOTES = [
  "1NF: every cell holds one value. staging.flat_sales breaks this where product_list contains semicolon-separated products; sales.order_items stores exactly one product per row.",
  "2NF: every non-key column depends on the whole key. Customer, product and order facts moved out of the order line into sales.customers, sales.products and sales.orders.",
  "3NF: no non-key column depends on another non-key column. sales.products points at sales.categories through category_id instead of repeating the category name.",
  "order_items.unit_price is a deliberate copy of the price at the time of sale. products.list_price is today's catalog price, so a later price change cannot rewrite past revenue.",
];

export interface SchemaColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
}

export interface SchemaForeignKey {
  constraintName: string;
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
}

export interface SchemaTable {
  schema: string;
  name: string;
  columns: SchemaColumn[];
  primaryKey: string[];
  foreignKeys: SchemaForeignKey[];
  uniqueConstraints: Array<{ name: string; columns: string[] }>;
  checkConstraints: Array<{ name: string; definition: string }>;
  indexes: Array<{ name: string; definition: string }>;
  rowCount: number;
}

export interface DescribeSchemaResult {
  tables: SchemaTable[];
  notes: string[];
}

function tableKey(schema: string, name: string): string {
  return `${schema}.${name}`;
}

function ensureTable(
  tables: Map<string, SchemaTable>,
  schema: string,
  name: string,
): SchemaTable {
  const key = tableKey(schema, name);
  let table = tables.get(key);
  if (!table) {
    table = {
      schema,
      name,
      columns: [],
      primaryKey: [],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      rowCount: 0,
    };
    tables.set(key, table);
  }
  return table;
}

function firstParenthesisedList(definition: string): string[] {
  const match = /\(([^)]*)\)/.exec(definition);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((column) => column.trim())
    .filter(Boolean);
}

export async function describeSchema(
  db: Queryable,
  organizationId: string,
): Promise<DescribeSchemaResult> {
  const [columnRows, constraintRows, indexRows, countRows] = await Promise.all([
    db.query(SCHEMA_COLUMNS_SQL),
    db.query(SCHEMA_CONSTRAINTS_SQL),
    db.query(SCHEMA_INDEXES_SQL),
    db.query(SCHEMA_ROW_COUNTS_SQL, [organizationId]),
  ]);

  const tables = new Map<string, SchemaTable>();

  for (const row of columnRows) {
    const table = ensureTable(
      tables,
      asString(row.table_schema),
      asString(row.table_name),
    );
    table.columns.push({
      name: asString(row.column_name),
      dataType: asString(row.data_type),
      nullable: asString(row.is_nullable).toUpperCase() === "YES",
      defaultValue:
        row.column_default === null || row.column_default === undefined
          ? null
          : asString(row.column_default),
    });
  }

  for (const row of constraintRows) {
    const table = ensureTable(
      tables,
      asString(row.table_schema),
      asString(row.table_name),
    );
    const definition = asString(row.definition);
    const constraintName = asString(row.constraint_name);
    const constraintType = asString(row.constraint_type);

    if (constraintType === "p") {
      table.primaryKey = firstParenthesisedList(definition);
    } else if (constraintType === "u") {
      table.uniqueConstraints.push({
        name: constraintName,
        columns: firstParenthesisedList(definition),
      });
    } else if (constraintType === "c") {
      table.checkConstraints.push({ name: constraintName, definition });
    } else if (constraintType === "f") {
      const reference = /REFERENCES\s+([^\s(]+)\s*\(([^)]*)\)/i.exec(definition);
      table.foreignKeys.push({
        constraintName,
        columns: firstParenthesisedList(definition),
        referencesTable: reference ? reference[1] : "",
        referencesColumns: reference
          ? reference[2]
              .split(",")
              .map((column) => column.trim())
              .filter(Boolean)
          : [],
      });
    }
  }

  for (const row of indexRows) {
    const table = ensureTable(
      tables,
      asString(row.table_schema),
      asString(row.table_name),
    );
    table.indexes.push({
      name: asString(row.index_name),
      definition: asString(row.definition),
    });
  }

  for (const row of countRows) {
    const qualified = asString(row.qualified_name);
    const [schema, ...rest] = qualified.split(".");
    const name = rest.join(".");
    if (!schema || !name) continue;
    const table = ensureTable(tables, schema, name);
    table.rowCount = asNumber(row.row_count);
  }

  const orderedTables = [...tables.values()].sort((a, b) => {
    const rank = (schema: string) => (schema === "staging" ? 0 : 1);
    const rankDifference = rank(a.schema) - rank(b.schema);
    if (rankDifference !== 0) return rankDifference;
    const schemaDifference = a.schema.localeCompare(b.schema);
    if (schemaDifference !== 0) return schemaDifference;
    return a.name.localeCompare(b.name);
  });

  return { tables: orderedTables, notes: [...SCHEMA_DESIGN_NOTES] };
}

/* -------------------------------------------------------------------------- */
/* Design comparison                                                           */
/* -------------------------------------------------------------------------- */

const COMPARE_TOTALS_SQL = `
  SELECT
    (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS staging_rows,
    (SELECT COALESCE(sum(quantity * unit_price), 0)
       FROM staging.flat_sales WHERE org_id = $1) AS staging_revenue,
    (SELECT count(*) FROM sales.order_items WHERE org_id = $1) AS normalized_order_items,
    (SELECT COALESCE(sum(quantity * unit_price), 0)
       FROM sales.order_items WHERE org_id = $1) AS normalized_revenue,
    (SELECT count(*) FROM sales.orders WHERE org_id = $1) AS normalized_orders,
    (SELECT count(*) FROM sales.customers WHERE org_id = $1) AS normalized_customers,
    (SELECT count(*) FROM sales.categories WHERE org_id = $1) AS normalized_categories,
    (SELECT count(*) FROM sales.products WHERE org_id = $1) AS normalized_products
`;

const COMPARE_STAGING_CITIES_SQL = `
  SELECT
    customer_name AS name,
    count(DISTINCT customer_city) AS cities,
    string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS city_list
  FROM staging.flat_sales
  WHERE org_id = $1
  GROUP BY customer_name
  HAVING count(DISTINCT customer_city) > 1
  ORDER BY customer_name
`;

const COMPARE_NORMALIZED_CITIES_SQL = `
  SELECT name, city
  FROM sales.customers
  WHERE org_id = $1
  ORDER BY name
`;

export interface CompareDesignsResult {
  organizationName: string;
  staging: { rows: number; revenue: number };
  normalized: {
    orderItems: number;
    orders: number;
    customers: number;
    categories: number;
    products: number;
    revenue: number;
  };
  differences: { extraOrderItems: number; revenueDifference: number };
  revenueDirection: "higher" | "lower" | "unchanged";
  cityDiscrepancies: Array<{
    name: string;
    stagingCities: number;
    cityList: string;
    normalizedCity: string | null;
  }>;
  anomalies: Array<{ type: string; explanation: string }>;
}

export async function compareDesigns(
  db: Queryable,
  organizationId: string,
  organizationName: string,
): Promise<CompareDesignsResult> {
  const [totalRows, stagingCityRows, normalizedCityRows] = await Promise.all([
    db.query(COMPARE_TOTALS_SQL, [organizationId]),
    db.query(COMPARE_STAGING_CITIES_SQL, [organizationId]),
    db.query(COMPARE_NORMALIZED_CITIES_SQL, [organizationId]),
  ]);

  const totals = totalRows[0] ?? {};
  const stagingRows = asNumber(totals.staging_rows);
  const stagingRevenue = asNumber(totals.staging_revenue);
  const normalizedOrderItems = asNumber(totals.normalized_order_items);
  const normalizedRevenue = asNumber(totals.normalized_revenue);

  const normalizedCityByName = new Map(
    normalizedCityRows.map((row) => [asString(row.name), asString(row.city)]),
  );

  const cityDiscrepancies = stagingCityRows
    .map((row) => ({
      name: asString(row.name),
      stagingCities: asNumber(row.cities),
      cityList: asString(row.city_list),
      normalizedCity: normalizedCityByName.get(asString(row.name)) ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const extraOrderItems = normalizedOrderItems - stagingRows;
  const revenueDifference = normalizedRevenue - stagingRevenue;
  const revenueDirection =
    revenueDifference > 0
      ? "higher"
      : revenueDifference < 0
        ? "lower"
        : "unchanged";
  const revenueComparison =
    revenueDirection === "unchanged"
      ? "the same as staging revenue"
      : `${Math.abs(revenueDifference)} ${revenueDirection} than staging revenue`;

  return {
    organizationName,
    staging: { rows: stagingRows, revenue: stagingRevenue },
    normalized: {
      orderItems: normalizedOrderItems,
      orders: asNumber(totals.normalized_orders),
      customers: asNumber(totals.normalized_customers),
      categories: asNumber(totals.normalized_categories),
      products: asNumber(totals.normalized_products),
      revenue: normalizedRevenue,
    },
    differences: { extraOrderItems, revenueDifference },
    revenueDirection,
    cityDiscrepancies,
    anomalies: [
      {
        type: "update",
        explanation:
          "In staging.flat_sales a customer's city is copied onto every order line, so a customer who appears in two cities needs every row edited. In the normalized design each customer is one row in sales.customers, so an address change is a single UPDATE.",
      },
      {
        type: "insert",
        explanation:
          "staging.flat_sales cannot record a new product or category until somebody buys it. sales.products and sales.categories can be inserted on their own, before any order exists.",
      },
      {
        type: "delete",
        explanation:
          "Deleting an order from staging.flat_sales also deletes the only copy of that customer's and product's details. In the normalized design orders, customers and products are separate rows, so deleting an order leaves them intact.",
      },
      {
        type: "1NF",
          explanation: `staging.flat_sales has ${stagingRows} flat rows, but the normalized design has ${normalizedOrderItems} order items because product_list cells that name several products expand into one item per product. Staging revenue only prices the primary product, so normalized revenue is ${revenueComparison}.`,
      },
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Output schemas                                                              */
/* -------------------------------------------------------------------------- */

const businessAnswerOutputSchema = z.object({
  question: z.string(),
  description: z.string(),
  organizationName: z.string(),
  rowCount: z.number().int(),
  rows: z.array(z.record(z.string(), z.unknown())),
  hint: z.string().optional(),
});

const schemaColumnOutputSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
});

const schemaTableOutputSchema = z.object({
  schema: z.string(),
  name: z.string(),
  columns: z.array(schemaColumnOutputSchema),
  primaryKey: z.array(z.string()),
  foreignKeys: z.array(
    z.object({
      constraintName: z.string(),
      columns: z.array(z.string()),
      referencesTable: z.string(),
      referencesColumns: z.array(z.string()),
    }),
  ),
  uniqueConstraints: z.array(
    z.object({ name: z.string(), columns: z.array(z.string()) }),
  ),
  checkConstraints: z.array(
    z.object({ name: z.string(), definition: z.string() }),
  ),
  indexes: z.array(
    z.object({ name: z.string(), definition: z.string() }),
  ),
  rowCount: z.number().int(),
});

const describeSchemaOutputSchema = z.object({
  tables: z.array(schemaTableOutputSchema),
  notes: z.array(z.string()),
});

const compareDesignsOutputSchema = z.object({
  organizationName: z.string(),
  staging: z.object({ rows: z.number().int(), revenue: z.number() }),
  normalized: z.object({
    orderItems: z.number().int(),
    orders: z.number().int(),
    customers: z.number().int(),
    categories: z.number().int(),
    products: z.number().int(),
    revenue: z.number(),
  }),
  differences: z.object({
    extraOrderItems: z.number().int(),
    revenueDifference: z.number(),
  }),
  revenueDirection: z.enum(["higher", "lower", "unchanged"]),
  cityDiscrepancies: z.array(
    z.object({
      name: z.string(),
      stagingCities: z.number().int(),
      cityList: z.string(),
      normalizedCity: z.string().nullable(),
    }),
  ),
  anomalies: z.array(
    z.object({ type: z.string(), explanation: z.string() }),
  ),
});

/* -------------------------------------------------------------------------- */
/* Server                                                                      */
/* -------------------------------------------------------------------------- */

function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function databaseError(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("DATABASE_URL")) {
    return toolError(
      "The business database is not configured. Set DATABASE_URL with `wrangler secret put DATABASE_URL` (or in .dev.vars) and try again.",
    );
  }
  console.error("Sales database error", error);
  return toolError(
    "The business database query failed. Try again; if it keeps failing, check the Neon connection and that the step 05 migrations have run.",
  );
}

export function createServer(env: ServerEnv, auth: RequestAuth): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-step-05",
    version: "0.1.0",
  });

  const db = (): Queryable => env.database ?? getDatabase(env);

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company with their roles. Admin only; members receive a 403-style error.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (auth.role !== "admin") {
        return toolError(
          "403 Forbidden: Admin role required to list company members.",
        );
      }

      try {
        const result = await env.DB.prepare(
          `SELECT u."id" AS userId, u."name" AS name, u."email" AS email,
                  m."role" AS role
             FROM "member" m
             JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?
            ORDER BY u."name" ASC`,
        )
          .bind(auth.organizationId)
          .all<MemberRow>();

        const members = result.results.map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          role: row.role,
        }));

        return {
          content: [
            {
              type: "text",
              text: `Found ${members.length} member${members.length === 1 ? "" : "s"} in ${auth.organizationName}.`,
            },
          ],
          structuredContent: { members, count: members.length },
        };
      } catch {
        return toolError(
          "Could not read company members from the DB binding. Try again; if it keeps failing, check the Worker's D1 binding.",
        );
      }
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Explains the sales database design for the signed-in user's company: staging.flat_sales and the normalized sales tables, with columns, primary and foreign keys, constraints, indexes, tenant row counts, and notes on 1NF/2NF/3NF. Use this when the user asks how the data is structured or why the design works this way. It does not run SQL from the model.",
      inputSchema: z.strictObject({}),
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const payload = await describeSchema(db(), auth.organizationId);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answers one of ten fixed sales questions for the signed-in user's company: monthly_revenue, revenue_by_month, top_products, top_customers, revenue_by_category, average_order_value, orders_by_month, units_sold_by_product, customer_order_count and best_month. Each choice runs a parameterized query bound to the caller's company; the model cannot pass SQL, a company ID or a user ID.",
      inputSchema: businessQuestionInputSchema,
      outputSchema: businessAnswerOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      try {
        const answer = await runBusinessQuestion(
          db(),
          auth.organizationId,
          question,
        );

        const hint =
          answer.rows.length === 0
            ? businessAnswerHint(auth.organizationName)
            : undefined;
        const payload = {
          question,
          description: answer.description,
          organizationName: auth.organizationName,
          rowCount: answer.rows.length,
          rows: answer.rows,
          ...(hint === undefined ? {} : { hint }),
        };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Compares staging.flat_sales with the normalized sales tables for the signed-in user's company: row counts, revenue totals (including the multi-product 1NF difference) and customer city discrepancies such as a customer stored in two cities. It explains the update, insert and delete anomalies the flat design causes. Use this when the user asks why normalization matters.",
      inputSchema: z.strictObject({}),
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const payload = await compareDesigns(
          db(),
          auth.organizationId,
          auth.organizationName,
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  return server;
}
