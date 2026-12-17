import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import {
  EMBEDDING_MODEL,
  embed,
  toVectorLiteral,
  type EmbeddingEnv,
} from "../src/embeddings.ts";
import {
  CATALOG_DESCRIPTIONS,
  COLD_STORAGE_CATEGORY_ID,
  COLD_STORAGE_CATEGORY_NAME,
  COLD_STORAGE_PRODUCTS,
  COMPANY_A_POLICY,
  COMPANY_B_POLICY,
  splitNumberedRules,
  type PolicyDocumentFixture,
} from "../src/policy-documents.ts";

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

async function resolveValue(name: string): Promise<string | undefined> {
  const fromEnvironment = process.env[name]?.trim();
  if (fromEnvironment) return fromEnvironment;
  return readDevVarsValue(name);
}

async function requireValue(name: string, purpose: string): Promise<string> {
  const value = await resolveValue(name);
  if (!value) {
    throw new Error(
      `${name} is not set. Add it to .dev.vars or set the environment variable; ${purpose}.`,
    );
  }
  return value;
}

function readArgument(args: string[], name: string): string | undefined {
  const inline = args.find((argument) => argument.startsWith(`${name}=`));
  if (inline) {
    const value = inline.slice(name.length + 1).trim();
    if (value) return value;
  }

  const index = args.indexOf(name);
  if (index !== -1) {
    const value = args[index + 1]?.trim();
    if (value && !value.startsWith("--")) return value;
  }

  return undefined;
}

interface CompanyTarget {
  label: string;
  orgId: string;
  databaseUrl: string;
  fixture: PolicyDocumentFixture;
}

function sqlNumber(row: Record<string, unknown> | undefined, column: string): number {
  const value = row?.[column];
  return typeof value === "number" ? value : Number(value ?? 0);
}

async function loadCompany(
  target: CompanyTarget,
  embeddingEnv: EmbeddingEnv,
): Promise<{ passages: number; products: number }> {
  const rules = splitNumberedRules(target.fixture.content);
  const passageVectors = await embed(
    rules.map((rule) => rule.text),
    embeddingEnv,
  );

  const productDescriptions = [
    ...CATALOG_DESCRIPTIONS.map((product) => product.description),
    ...COLD_STORAGE_PRODUCTS.map((product) => product.description),
  ];
  const productVectors = await embed(productDescriptions, embeddingEnv);
  const catalogVectors = productVectors.slice(0, CATALOG_DESCRIPTIONS.length);
  const coldStorageVectors = productVectors.slice(CATALOG_DESCRIPTIONS.length);

  const sql = neon(target.databaseUrl);

  // One transaction per company. `set_config(..., true)` is transaction-local,
  // so forced row-level security sees only this company while the rows are
  // replaced, and the setting does not leak into the next statement.
  const writes = [
    sql`SELECT set_config('app.tenant_id', ${target.orgId}, true)`,

    sql`
      DELETE FROM sales.policy_passages
      WHERE org_id = ${target.orgId}
        AND document = ${target.fixture.document}
    `,

    sql`
      INSERT INTO sales.policy_documents (org_id, document, updated_at)
      VALUES (${target.orgId}, ${target.fixture.document}, now())
      ON CONFLICT (org_id, document) DO UPDATE SET updated_at = now()
    `,

    ...rules.map(
      (rule, index) => sql`
        INSERT INTO sales.policy_passages (
          org_id,
          document,
          line,
          text,
          embedding,
          embedding_model
        )
        VALUES (
          ${target.orgId},
          ${target.fixture.document},
          ${rule.line},
          ${rule.text},
          ${toVectorLiteral(passageVectors[index])}::vector,
          ${EMBEDDING_MODEL}
        )
      `,
    ),

    // Cold-storage products make "something for keeping vaccines cold" a real
    // search. The category must exist before the products that reference it.
    sql`
      INSERT INTO sales.categories (org_id, category_id, name)
      VALUES (
        ${target.orgId},
        ${COLD_STORAGE_CATEGORY_ID},
        ${COLD_STORAGE_CATEGORY_NAME}
      )
      ON CONFLICT (org_id, category_id) DO UPDATE SET name = EXCLUDED.name
    `,

    ...COLD_STORAGE_PRODUCTS.map(
      (product, index) => sql`
        INSERT INTO sales.products (
          org_id,
          product_id,
          name,
          category_id,
          list_price,
          description,
          embedding
        )
        VALUES (
          ${target.orgId},
          ${product.productId},
          ${product.name},
          ${product.categoryId},
          ${product.listPrice},
          ${product.description},
          ${toVectorLiteral(coldStorageVectors[index])}::vector
        )
        ON CONFLICT (org_id, product_id) DO UPDATE SET
          name = EXCLUDED.name,
          category_id = EXCLUDED.category_id,
          list_price = EXCLUDED.list_price,
          description = EXCLUDED.description,
          embedding = EXCLUDED.embedding
      `,
    ),

    // Existing demo products get searchable descriptions too. An UPDATE is
    // safe when the company has not been seeded with that catalog yet.
    ...CATALOG_DESCRIPTIONS.map(
      (product, index) => sql`
        UPDATE sales.products
        SET
          description = ${product.description},
          embedding = ${toVectorLiteral(catalogVectors[index])}::vector
        WHERE org_id = ${target.orgId}
          AND name = ${product.name}
      `,
    ),
  ];

  await sql.transaction(writes);

  const results = await sql.transaction([
    sql`SELECT set_config('app.tenant_id', ${target.orgId}, true)`,
    sql`
      SELECT count(*)::int AS passages
      FROM sales.policy_passages
      WHERE org_id = ${target.orgId}
        AND document = ${target.fixture.document}
    `,
    sql`
      SELECT count(*)::int AS products
      FROM sales.products
      WHERE org_id = ${target.orgId}
        AND embedding IS NOT NULL
    `,
  ]);

  const passageRow = (results[1] as Array<Record<string, unknown>>)[0];
  const productRow = (results[2] as Array<Record<string, unknown>>)[0];
  return {
    passages: sqlNumber(passageRow, "passages"),
    products: sqlNumber(productRow, "products"),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  const orgA =
    readArgument(args, "--org-a") ?? (await resolveValue("POLICY_ORG_A"));
  const orgB =
    readArgument(args, "--org-b") ?? (await resolveValue("POLICY_ORG_B"));

  if (!orgA || !orgB) {
    throw new Error(
      "Usage: npm run embed -- --org-a <sharedOrgId> --org-b <enterpriseOrgId> (or set POLICY_ORG_A and POLICY_ORG_B). Use two different organization IDs so the fixtures prove row-level security.",
    );
  }
  if (orgA === orgB) {
    throw new Error(
      "Company A and Company B need different organization IDs. The step's cross-tenant test relies on the two companies being separate.",
    );
  }

  const sharedUrl = await requireValue(
    "DATABASE_URL",
    "the shared-tier Neon database (the step-07 branch)",
  );
  const enterpriseUrl = await resolveValue("ENTERPRISE_DATABASE_URL");

  const companyBTier = (
    readArgument(args, "--company-b-tier") ??
    (await resolveValue("COMPANY_B_TIER")) ??
    "enterprise"
  ).toLowerCase();

  if (companyBTier !== "shared" && companyBTier !== "enterprise") {
    throw new Error(
      `COMPANY_B_TIER must be "shared" or "enterprise", not "${companyBTier}".`,
    );
  }

  const companyBDatabaseUrl =
    companyBTier === "enterprise" ? enterpriseUrl ?? sharedUrl : sharedUrl;
  if (companyBTier === "enterprise" && !enterpriseUrl) {
    console.warn(
      "ENTERPRISE_DATABASE_URL is not set; loading Company B into the shared database. Add it to exercise the dedicated tier.",
    );
  }

  const embeddingEnv: EmbeddingEnv = {
    USE_TEST_EMBEDDER: await resolveValue("USE_TEST_EMBEDDER"),
    CLOUDFLARE_ACCOUNT_ID: await resolveValue("CLOUDFLARE_ACCOUNT_ID"),
    CLOUDFLARE_API_TOKEN: await resolveValue("CLOUDFLARE_API_TOKEN"),
  };

  if (!embeddingEnv.USE_TEST_EMBEDDER) {
    console.log(
      `Embedding with ${EMBEDDING_MODEL}. Set USE_TEST_EMBEDDER=true for a network-free run.`,
    );
  } else {
    console.log("Using the deterministic test embedder (no network).");
  }

  const targets: CompanyTarget[] = [
    {
      label: "Company A (shared)",
      orgId: orgA,
      databaseUrl: sharedUrl,
      fixture: COMPANY_A_POLICY,
    },
    {
      label: `Company B (${companyBTier})`,
      orgId: orgB,
      databaseUrl: companyBDatabaseUrl,
      fixture: COMPANY_B_POLICY,
    },
  ];

  for (const target of targets) {
    console.log(`\n[${target.label}] Loading ${target.fixture.document}...`);
    const loaded = await loadCompany(target, embeddingEnv);
    console.log(
      `[${target.label}] ${loaded.passages} passages and ${loaded.products} product embeddings stored.`,
    );
  }

  console.log(
    "\nDone. Passages and products now use the same model, so questions embedded the same way can find them.",
  );
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

