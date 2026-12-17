/**
 * Step 12: background order imports through Cloudflare Queues.
 *
 * The `bulk_import_orders` tool is the producer: it validates the CSV, records a
 * job in `sales.imports`, splits the rows into batches and puts them on the
 * `order-imports` queue, then answers with the import ID. The Worker's `queue()`
 * handler (see `handleQueueBatch`) is the consumer: for each message it re-checks
 * the starter's live membership and role, then writes the batch to Neon inside
 * one tenant transaction.
 *
 * Delivery is at-least-once, so every write is idempotent:
 *   - `sales.import_batches` claims a batch once; a redelivery is a no-op.
 *   - `sales.import_rows` claims each row by (org_id, import_id, row_number)
 *     before it writes, so overlapping batches never import a row twice.
 *   - each imported order uses a deterministic ID (`IMP-<importId>-R<n>`) with
 *     `ON CONFLICT DO NOTHING`, so a replay never duplicates an order.
 *   - a bad row is recorded once in `sales.import_failures`.
 */

import { withTenant, type DatabaseEnv, type Queryable } from "./db";
import { isPlanId, planAtLeast, type PlanId } from "./billing";
import {
  BINDING_BY_TIER,
  assertTenantEnvelope,
  createTenantEnvelope,
  isDatabaseBindingName,
  isTenantTier,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

/** The queue binding name and the Cloudflare queue it points at. */
export const ORDER_IMPORT_QUEUE = "order-imports";

/** How many CSV rows travel in one queue message. */
export const BATCH_SIZE = 50;
/** The largest number of data rows one import may contain. */
export const MAX_IMPORT_ROWS = 500;
/** The largest CSV the tool accepts, in bytes (it travels through the model). */
export const MAX_CSV_BYTES = 64 * 1024;
/** Roles that may import orders. A demotion outside this set stops the import. */
export const IMPORT_ALLOWED_ROLES: readonly string[] = ["owner", "admin", "member"];

const REQUIRED_COLUMNS = ["customer_id", "product_id", "quantity"] as const;
const OPTIONAL_COLUMNS = ["order_date"] as const;
const MAX_CELL_LENGTH = 128;
const MAX_RAW_ROW_LENGTH = 512;
const MAX_REASON_LENGTH = 300;
const FAILURE_SAMPLE_LIMIT = 20;
const FAILURE_REASON_LIMIT = 10;

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

/** A problem the user can fix by changing the CSV and trying again. */
export class ImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportValidationError";
  }
}

/** A server-side configuration problem (the queue binding is missing). */
export class ImportConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportConfigurationError";
  }
}

/** The import was recorded but could not be put on the queue. */
export class ImportEnqueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportEnqueueError";
  }
}

/* -------------------------------------------------------------------------- */
/* Message and row shapes                                                      */
/* -------------------------------------------------------------------------- */

/** One CSV data row, kept as strings so the consumer can report why it is bad. */
export interface ImportCsvRow {
  /** 1-based data row number (the header is not counted). */
  rowNumber: number;
  customerId: string;
  productId: string;
  quantity: string;
  /** Empty when the export had no order_date column; the consumer defaults it. */
  orderDate: string;
}

/** The body of one `order-imports` message: a batch plus its tenant envelope. */
export interface ImportQueueMessage {
  kind: "order_import_batch";
  envelope: TenantEnvelope;
  importId: string;
  batchIndex: number;
  totalBatches: number;
  rows: ImportCsvRow[];
  /** The plan at enqueue time; a later downgrade stops the remaining batches. */
  requiredPlanId?: PlanId;
}

/** The environment the producer and consumer need. */
export interface ImportEnv extends DatabaseEnv {
  DB: D1Database;
  // Optional at the type level so request tools can share ServerEnv; the
  // producer throws ImportConfigurationError when it is missing.
  ORDER_IMPORTS?: Queue;
}

/* -------------------------------------------------------------------------- */
/* CSV parsing                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Splits CSV text into records of fields. It understands quoted fields (and
 * doubled quotes inside them), commas inside quotes and CRLF or LF line breaks.
 */
export function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let index = 0;

  const endField = () => {
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };

  while (index < text.length) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (char === ",") {
      endField();
      index += 1;
      continue;
    }
    if (char === "\r") {
      if (text[index + 1] === "\n") index += 1;
      endRecord();
      index += 1;
      continue;
    }
    if (char === "\n") {
      endRecord();
      index += 1;
      continue;
    }

    field += char;
    index += 1;
  }

  if (inQuotes) {
    throw new ImportValidationError(
      "The CSV has an unclosed quoted field. Check the quoting and try again.",
    );
  }

  if (field !== "" || record.length > 0) endRecord();
  return records;
}

export interface ParsedImport {
  header: string[];
  rows: ImportCsvRow[];
}

/**
 * Validates the CSV header and size limits and returns the data rows. Individual
 * cell problems (a missing customer, a non-numeric quantity) are not rejected
 * here: they travel to the consumer, which records them as per-row failures so
 * `get_import_status` can report exactly what to fix.
 */
export function parseOrderImportCsv(csv: string): ParsedImport {
  const byteLength = new TextEncoder().encode(csv).length;
  if (byteLength > MAX_CSV_BYTES) {
    throw new ImportValidationError(
      `The CSV is too large (${byteLength} bytes). The limit is ${MAX_CSV_BYTES} bytes; split it into smaller imports.`,
    );
  }

  const withoutBom = csv.replace(/^\uFEFF/, "").trim();
  if (withoutBom === "") {
    throw new ImportValidationError("The CSV is empty. Paste a header and at least one row.");
  }

  const records = parseCsvRecords(withoutBom);
  if (records.length === 0) {
    throw new ImportValidationError("The CSV has no rows.");
  }

  const header = records[0].map((column) => column.trim().toLowerCase());
  const allowed = new Set<string>([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);

  if (new Set(header).size !== header.length) {
    throw new ImportValidationError("The CSV header has duplicate column names.");
  }
  for (const column of header) {
    if (!allowed.has(column)) {
      throw new ImportValidationError(
        `Unknown CSV column "${column}". Allowed columns are ${[...allowed].join(", ")}.`,
      );
    }
  }
  for (const required of REQUIRED_COLUMNS) {
    if (!header.includes(required)) {
      throw new ImportValidationError(
        `The CSV header must include ${required}. Required: ${REQUIRED_COLUMNS.join(", ")}; optional: ${OPTIONAL_COLUMNS.join(", ")}.`,
      );
    }
  }

  const columnIndex = (name: string) => header.indexOf(name);
  const dataRecords = records
    .slice(1)
    .filter((record) => !(record.length === 1 && record[0].trim() === ""));

  if (dataRecords.length === 0) {
    throw new ImportValidationError("The CSV has a header but no data rows.");
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `The CSV has ${dataRecords.length} rows; the limit is ${MAX_IMPORT_ROWS}. Split it into smaller imports.`,
    );
  }

  const rows = dataRecords.map((record, position): ImportCsvRow => {
    const cell = (name: string) => {
      const at = columnIndex(name);
      return at === -1 ? "" : (record[at] ?? "").trim();
    };
    return {
      rowNumber: position + 1,
      customerId: cell("customer_id"),
      productId: cell("product_id"),
      quantity: cell("quantity"),
      orderDate: cell("order_date"),
    };
  });

  return { header, rows };
}

/** Splits rows into batches of `BATCH_SIZE` (the last one may be smaller). */
export function toBatches(rows: ImportCsvRow[], batchSize = BATCH_SIZE): ImportCsvRow[][] {
  if (batchSize < 1) throw new Error("Batch size must be at least 1.");
  const batches: ImportCsvRow[][] = [];
  for (let start = 0; start < rows.length; start += batchSize) {
    batches.push(rows.slice(start, start + batchSize));
  }
  return batches;
}

/* -------------------------------------------------------------------------- */
/* Message validation                                                          */
/* -------------------------------------------------------------------------- */

function isImportCsvRow(value: unknown): value is ImportCsvRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    typeof row.rowNumber === "number" &&
    Number.isInteger(row.rowNumber) &&
    row.rowNumber > 0 &&
    typeof row.customerId === "string" &&
    typeof row.productId === "string" &&
    typeof row.quantity === "string" &&
    typeof row.orderDate === "string"
  );
}

/** Validates an untrusted queue body before it is trusted for anything. */
export function isImportQueueMessage(value: unknown): value is ImportQueueMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const message = value as Record<string, unknown>;
  if (message.kind !== "order_import_batch") return false;
  if (typeof message.importId !== "string" || message.importId.length === 0) {
    return false;
  }
  if (message.importId.length > MAX_CELL_LENGTH) return false;
  if (
    typeof message.batchIndex !== "number" ||
    !Number.isInteger(message.batchIndex) ||
    message.batchIndex < 0
  ) {
    return false;
  }
  if (
    typeof message.totalBatches !== "number" ||
    !Number.isInteger(message.totalBatches) ||
    message.totalBatches < 1
  ) {
    return false;
  }
  if (
    message.requiredPlanId !== undefined &&
    !isPlanId(message.requiredPlanId)
  ) {
    return false;
  }
  if (!Array.isArray(message.rows) || message.rows.length === 0) return false;
  if (message.rows.length > BATCH_SIZE) return false;
  if (!message.rows.every(isImportCsvRow)) return false;

  try {
    assertTenantEnvelope(message.envelope);
  } catch {
    return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function asInt(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

/* -------------------------------------------------------------------------- */
/* Producer                                                                    */
/* -------------------------------------------------------------------------- */

export interface BulkImportResult {
  importId: string;
  status: "queued";
  totalRows: number;
  totalBatches: number;
  batchSize: number;
  message: string;
}

/**
 * Records a new import job and puts its batches on the queue. The caller passes
 * an already-validated `ParsedImport`, so a bad CSV is rejected before the rate
 * limit is spent or a job row is created.
 */
export async function startOrderImport(
  env: ImportEnv,
  tenant: TenantContext,
  parsed: ParsedImport,
  requestId: string = crypto.randomUUID(),
): Promise<BulkImportResult> {
  if (!env.ORDER_IMPORTS) {
    throw new ImportConfigurationError(
      "Order imports are not configured. Bind ORDER_IMPORTS as a queue producer in wrangler.jsonc and try again.",
    );
  }
  const queue = env.ORDER_IMPORTS;

  const batches = toBatches(parsed.rows);
  const importId = crypto.randomUUID();

  await withTenant(tenant, env, async (db) => {
    await db.query(
      `INSERT INTO sales.imports
         (org_id, import_id, started_by_user_id, status, total_rows, total_batches)
       VALUES ($1, $2, $3, 'queued', $4, $5)`,
      [tenant.orgId, importId, tenant.userId, parsed.rows.length, batches.length],
    );
  });

  const envelope = createTenantEnvelope(tenant, requestId);
  const { ensureCompanyBilling } = await import("./billing");
  const requiredPlanId = (
    await withTenant(tenant, env, (db) => ensureCompanyBilling(db, tenant.orgId))
  ).planId;
  const messages = batches.map((rows, batchIndex) => ({
    body: {
      kind: "order_import_batch",
      envelope,
      importId,
      batchIndex,
      totalBatches: batches.length,
      rows,
      requiredPlanId,
    } satisfies ImportQueueMessage,
  }));

  try {
    await queue.sendBatch(messages);
  } catch {
    // Nothing was queued, so stop reporting a job that will never run.
    try {
      await markImportRefused(
        env,
        tenant,
        importId,
        "The import could not be queued. Please try again.",
      );
    } catch {
      // Best effort; the enqueue error the caller sees is the useful one.
    }
    throw new ImportEnqueueError("The import could not be queued. Please try again.");
  }

  return {
    importId,
    status: "queued",
    totalRows: parsed.rows.length,
    totalBatches: batches.length,
    batchSize: BATCH_SIZE,
    message: `Import queued. Check it with get_import_status and importId ${importId}.`,
  };
}

/* -------------------------------------------------------------------------- */
/* Consumer: authority re-check                                                */
/* -------------------------------------------------------------------------- */

interface AuthorityRow {
  role: string | null;
  tier: string;
  databaseBinding: string;
}

export type ImportAuthorityResult =
  | { ok: true; tenant: TenantContext }
  | { ok: false; tenant: TenantContext | null; reason: string };

export async function billingAllowsImport(
  env: ImportEnv,
  tenant: TenantContext,
  requiredPlanId?: PlanId,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  // The next runtime check must fail closed: stale or unavailable billing data
  // cannot authorize a write after a cancellation or downgrade.
  try {
    const { getCompanyBilling } = await import("./billing");
    const { withTenant } = await import("./db");
    const billing = await withTenant(tenant, env as any, async (db: any) => getCompanyBilling(db, tenant.orgId));
    if (billing.status === "canceled" || billing.status === "unpaid" || billing.status === "incomplete_expired") {
      return { ok:false, reason:`The company's plan is ${billing.status}, so this import was stopped.` };
    }
    if (
      requiredPlanId &&
      isPlanId(requiredPlanId) &&
      !planAtLeast(billing.planId, requiredPlanId)
    ) {
      return {
        ok: false,
        reason: `The company downgraded from ${requiredPlanId} to ${billing.planId}, so this import was stopped.`,
      };
    }
    return {ok:true};
  } catch {
    return { ok: false, reason: "Billing status could not be re-checked, so this import was stopped." };
  }
}


/**
 * Re-checks, right before a consequential write, that the user who started the
 * import is still a member of the company with a role that may import orders.
 * The role captured when the work began is never trusted; this reads D1 again.
 * The tier comes from `tenant_routing`, so even a removed user's import can be
 * marked refused in the right database.
 */
export async function resolveImportAuthority(
  env: ImportEnv,
  envelope: TenantEnvelope,
  requiredPlanId?: PlanId,
): Promise<ImportAuthorityResult> {
  let row: AuthorityRow | null;
  try {
    row = await env.DB.prepare(
      `SELECT m."role" AS role,
              t."tier" AS tier,
              t."database_binding" AS databaseBinding
         FROM tenant_routing t
         LEFT JOIN "member" m
           ON m."organizationId" = t."org_id" AND m."userId" = ?
        WHERE t."org_id" = ?
        LIMIT 1`,
    )
      .bind(envelope.userId, envelope.orgId)
      .first<AuthorityRow>();
  } catch {
    // Surfaced as not-ok with no tenant so the caller acks rather than retrying a
    // D1 problem forever; a real outage shows up in logs.
    return { ok: false, tenant: null, reason: "The company could not be resolved." };
  }

  if (!row) {
    return {
      ok: false,
      tenant: null,
      reason: "The company is no longer configured for order imports.",
    };
  }

  if (
    !isTenantTier(row.tier) ||
    !isDatabaseBindingName(row.databaseBinding) ||
    BINDING_BY_TIER[row.tier] !== row.databaseBinding
  ) {
    return {
      ok: false,
      tenant: null,
      reason: "The company's database routing is not configured correctly.",
    };
  }

  const tenant: TenantContext = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: row.role ?? "none",
    tier: row.tier,
  };

  if (row.role === null) {
    return {
      ok: false,
      tenant,
      reason:
        "The user who started this import is no longer a member of the company, so the remaining batches were not imported.",
    };
  }
  if (!IMPORT_ALLOWED_ROLES.includes(row.role)) {
    return {
      ok: false,
      tenant,
      reason: `The user who started this import no longer has a role that may import orders (current role: ${row.role}), so the remaining batches were not imported.`,
    };
  }

  const billing = await billingAllowsImport(env, tenant, requiredPlanId);
  if (!billing.ok) {
    return { ok: false, tenant, reason: billing.reason };
  }
  return { ok: true, tenant };
}

/** Marks an import refused for a permanent reason. Safe to call more than once. */
export async function markImportRefused(
  env: ImportEnv,
  tenant: TenantContext,
  importId: string,
  reason: string,
): Promise<void> {
  await withTenant(tenant, env, async (db) => {
    await db.query(
      `UPDATE sales.imports
          SET status = 'refused',
              refusal_reason = $3,
              updated_at = now()
        WHERE org_id = $1
          AND import_id = $2
          AND status NOT IN ('completed', 'completed_with_errors', 'refused')`,
      [tenant.orgId, importId, truncate(reason, MAX_REASON_LENGTH)],
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Consumer: one batch                                                         */
/* -------------------------------------------------------------------------- */

interface RowCheck {
  ok: boolean;
  reason?: string;
  customerId: string;
  productId: string;
  quantity: number;
  orderDate: string;
  unitPrice: number;
}

function checkRow(
  row: ImportCsvRow,
  customers: Set<string>,
  prices: Map<string, number>,
): RowCheck {
  const base = {
    customerId: row.customerId,
    productId: row.productId,
    quantity: 0,
    orderDate: "",
    unitPrice: 0,
  };

  if (row.customerId === "") {
    return { ok: false, reason: "Missing customer_id.", ...base };
  }
  if (row.productId === "") {
    return { ok: false, reason: "Missing product_id.", ...base };
  }
  if (row.customerId.length > MAX_CELL_LENGTH || row.productId.length > MAX_CELL_LENGTH) {
    return { ok: false, reason: "customer_id or product_id is too long.", ...base };
  }

  const quantityText = row.quantity.trim();
  if (quantityText === "") {
    return { ok: false, reason: "Missing quantity.", ...base };
  }
  if (!/^\d+$/.test(quantityText)) {
    return { ok: false, reason: `quantity "${row.quantity}" is not a whole number.`, ...base };
  }
  const quantity = Number(quantityText);
  if (quantity < 1 || quantity > 1000) {
    return { ok: false, reason: "quantity must be between 1 and 1000.", ...base };
  }

  const orderDate = row.orderDate === "" ? todayIso() : row.orderDate;
  if (!isIsoDate(orderDate)) {
    return {
      ok: false,
      reason: `order_date "${row.orderDate}" is not a real date in YYYY-MM-DD format.`,
      ...base,
    };
  }

  if (!customers.has(row.customerId)) {
    return {
      ok: false,
      reason: `Unknown customer_id "${row.customerId}" for this company.`,
      ...base,
    };
  }
  const listPrice = prices.get(row.productId);
  if (listPrice === undefined) {
    return {
      ok: false,
      reason: `Unknown product_id "${row.productId}" for this company.`,
      ...base,
    };
  }

  return {
    ok: true,
    customerId: row.customerId,
    productId: row.productId,
    quantity,
    orderDate,
    unitPrice: listPrice,
  };
}

/**
 * Applies one batch inside the tenant transaction the caller opened. Returns
 * normally (to be acked) when the batch is unknown, already processed, the
 * import is finished, or the starter does not match. A genuine database error
 * throws so the caller can retry the message.
 */
async function applyImportBatch(
  db: Queryable,
  tenant: TenantContext,
  message: ImportQueueMessage,
): Promise<void> {
  const importRows = await db.query(
    `SELECT started_by_user_id, status, total_batches
       FROM sales.imports
      WHERE org_id = $1 AND import_id = $2`,
    [tenant.orgId, message.importId],
  );
  const importRow = importRows[0];
  if (!importRow) return;
  if (String(importRow.started_by_user_id) !== tenant.userId) return;

  const status = String(importRow.status);
  if (
    status === "refused" ||
    status === "completed" ||
    status === "completed_with_errors"
  ) {
    return;
  }

  // Claim this batch exactly once. A redelivery finds the row already present
  // and does nothing, so orders and counters are never applied twice.
  const claimed = await db.query(
    `INSERT INTO sales.import_batches (org_id, import_id, batch_index)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, import_id, batch_index) DO NOTHING
     RETURNING batch_index`,
    [tenant.orgId, message.importId, message.batchIndex],
  );
  if (claimed.length === 0) return;

  const customerIds = [
    ...new Set(message.rows.map((row) => row.customerId).filter(Boolean)),
  ];
  const productIds = [
    ...new Set(message.rows.map((row) => row.productId).filter(Boolean)),
  ];

  const customerRows =
    customerIds.length > 0
      ? await db.query(
          `SELECT customer_id FROM sales.customers
            WHERE org_id = $1 AND customer_id = ANY($2::text[])`,
          [tenant.orgId, customerIds],
        )
      : [];
  const productRows =
    productIds.length > 0
      ? await db.query(
          `SELECT product_id, list_price FROM sales.products
            WHERE org_id = $1 AND product_id = ANY($2::text[])`,
          [tenant.orgId, productIds],
        )
      : [];

  const knownCustomers = new Set(customerRows.map((row) => String(row.customer_id)));
  const prices = new Map(
    productRows.map((row) => [String(row.product_id), asInt(row.list_price)]),
  );

  const failures: Array<{ rowNumber: number; reason: string; rawRow: string }> = [];
  let done = 0;

  for (const row of message.rows) {
    const check = checkRow(row, knownCustomers, prices);
    if (!check.ok) {
      const reason = truncate(
        check.reason ?? "The row could not be imported.",
        MAX_REASON_LENGTH,
      );
      const rawRow = truncate(
        [row.customerId, row.productId, row.quantity, row.orderDate].join(","),
        MAX_RAW_ROW_LENGTH,
      );
      // Claim the row before recording the failure. (org_id, import_id,
      // row_number) is the idempotency key, so a replay is a no-op.
      const claimed = await db.query(
        `INSERT INTO sales.import_rows
           (org_id, import_id, row_number, status, reason, raw_row)
         VALUES ($1, $2, $3, 'failed', $4, $5)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING
         RETURNING row_number`,
        [tenant.orgId, message.importId, row.rowNumber, reason, rawRow],
      );
      if (claimed.length === 0) continue;
      failures.push({ rowNumber: row.rowNumber, reason, rawRow });
      continue;
    }

    const orderId = `IMP-${message.importId}-R${row.rowNumber}`;
    // Claim this row once. If a redelivery or an overlapping batch already
    // recorded it, skip it so the order and counters are never applied twice.
    const claimed = await db.query(
      `INSERT INTO sales.import_rows
         (org_id, import_id, row_number, status, order_id)
       VALUES ($1, $2, $3, 'imported', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING
       RETURNING row_number`,
      [tenant.orgId, message.importId, row.rowNumber, orderId],
    );
    if (claimed.length === 0) continue;

    // A deterministic order_id per import row is a second guard: a replay never
    // duplicates an order.
    await db.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, $4::date)
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [tenant.orgId, orderId, check.customerId, check.orderDate],
    );
    await db.query(
      `INSERT INTO sales.order_items
         (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $3, $4, $5)
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [tenant.orgId, orderId, check.productId, check.quantity, check.unitPrice],
    );
    done += 1;
  }

  for (const failure of failures) {
    await db.query(
      `INSERT INTO sales.import_failures (org_id, import_id, row_number, reason, raw_row)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [tenant.orgId, message.importId, failure.rowNumber, failure.reason, failure.rawRow],
    );
  }

  await db.query(
    `UPDATE sales.imports
        SET rows_done = rows_done + $3,
            rows_failed = rows_failed + $4,
            updated_at = now()
      WHERE org_id = $1 AND import_id = $2`,
    [tenant.orgId, message.importId, done, failures.length],
  );

  const counted = await db.query(
    `SELECT count(*)::int AS processed
       FROM sales.import_batches
      WHERE org_id = $1 AND import_id = $2`,
    [tenant.orgId, message.importId],
  );
  const processedBatches = asInt(counted[0]?.processed);
  const totalBatches = asInt(importRow.total_batches);

  if (processedBatches >= totalBatches) {
    const failedRows = await db.query(
      `SELECT rows_failed FROM sales.imports WHERE org_id = $1 AND import_id = $2`,
      [tenant.orgId, message.importId],
    );
    const finalStatus =
      asInt(failedRows[0]?.rows_failed) > 0
        ? "completed_with_errors"
        : "completed";
    await db.query(
      `UPDATE sales.imports SET status = $3, updated_at = now()
        WHERE org_id = $1 AND import_id = $2`,
      [tenant.orgId, message.importId, finalStatus],
    );
  } else {
    await db.query(
      `UPDATE sales.imports
          SET status = 'processing', updated_at = now()
        WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
      [tenant.orgId, message.importId],
    );
  }
}

async function handleOneMessage(
  env: ImportEnv,
  message: Message,
  body: ImportQueueMessage,
): Promise<void> {
  const authority = await resolveImportAuthority(env, body.envelope, body.requiredPlanId);
  if (!authority.ok) {
    if (authority.tenant) {
      await markImportRefused(env, authority.tenant, body.importId, authority.reason);
    }
    // A removed/demoted user or broken routing is permanent; never retry it.
    message.ack();
    return;
  }

  await withTenant(authority.tenant, env, (db) =>
    applyImportBatch(db, authority.tenant, body),
  );
  message.ack();
}

/**
 * Turns a thrown queue error into log fields an operator can act on: the name,
 * message and stack, plus Postgres's SQLSTATE `code`, `detail` and `hint` when
 * present. The `code` drives a short hint for the errors that most often stop an
 * import for good, such as a table or column that was never migrated.
 */
export function describeQueueError(error: unknown): {
  name: string;
  message: string;
  code?: string;
  detail?: string;
  hint?: string;
  stack?: string;
} {
  const record = (
    typeof error === "object" && error !== null ? error : {}
  ) as Record<string, unknown>;
  const code = typeof record.code === "string" ? record.code : undefined;

  const migrationHint =
    code === "42P01"
      ? "A required table is missing. Apply migrations with `npm run db:migrate:all`, then redeploy."
      : code === "42703"
        ? "A required column is missing. Apply migrations with `npm run db:migrate:all`, then redeploy."
        : code === "42501"
          ? "The connector role lacks a grant on a required table. Re-apply migrations with `npm run db:migrate:all`."
          : code === "42883"
            ? "A required function or operator is missing. Apply migrations with `npm run db:migrate:all`."
            : undefined;

  const hint =
    migrationHint ??
    (typeof record.hint === "string" ? record.hint : undefined);

  return {
    name: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error ? error.message : String(error),
    ...(code ? { code } : {}),
    ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
    ...(hint ? { hint } : {}),
    ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
  };
}

/**
 * Entry point for the Worker's `queue()` handler. Iterates the delivered
 * messages, validating each; a malformed message is acked so a poison message is
 * not retried forever. A database error throws out of `handleOneMessage`, is
 * caught here and retried, and after `max_retries` the platform moves the
 * message to the dead-letter queue. The catch block logs the full error
 * (message, SQLSTATE code, hint and stack) with the import and tenant it was for,
 * so `wrangler tail` shows why a batch failed instead of only its error name.
 */
export async function handleQueueBatch(
  env: ImportEnv,
  batch: MessageBatch,
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (!isImportQueueMessage(body)) {
      message.ack();
      continue;
    }
    try {
      await handleOneMessage(env, message, body);
    } catch (error) {
      console.error("Order import batch failed; it will be retried", {
        ...describeQueueError(error),
        importId: body.importId,
        batchIndex: body.batchIndex,
        orgId: body.envelope.orgId,
        userId: body.envelope.userId,
        requestId: body.envelope.requestId,
      });
      message.retry();
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Status                                                                      */
/* -------------------------------------------------------------------------- */

export interface ImportFailureSummary {
  rowNumber: number;
  reason: string;
}

/** A reason and how many rows share it, so many failures collapse to a few lines. */
export interface ImportFailureReasonCount {
  reason: string;
  count: number;
}

export interface ImportStatus {
  importId: string;
  status: string;
  /** True once the import can make no further progress (finished or refused). */
  isFinished: boolean;
  /** True when the import was stopped because the user lost the right to import. */
  isRefused: boolean;
  refusalReason: string | null;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  batchesDone: number;
  totalBatches: number;
  /** A row-by-row sample, capped at FAILURE_SAMPLE_LIMIT. */
  failures: ImportFailureSummary[];
  failuresTruncated: boolean;
  /** Every distinct reason with its count, so a large import still reads cleanly. */
  failureReasons: ImportFailureReasonCount[];
  failureReasonsTruncated: boolean;
}

const FINISHED_STATUSES = new Set([
  "completed",
  "completed_with_errors",
  "refused",
]);

/**
 * Reads one import's status for the signed-in user only. The query is scoped to
 * both the company (row-level security, plus an explicit org_id filter) and the
 * starter's user ID, so one user can never read another user's import and a
 * cross-company import ID returns nothing.
 */
export async function getImportStatus(
  db: Queryable,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
): Promise<ImportStatus | null> {
  const rows = await db.query(
    `SELECT i.status AS status,
            i.refusal_reason AS refusal_reason,
            i.total_rows AS total_rows,
            i.total_batches AS total_batches,
            i.rows_done AS rows_done,
            i.rows_failed AS rows_failed,
            (
              SELECT count(*)::int
                FROM sales.import_batches b
               WHERE b.org_id = i.org_id AND b.import_id = i.import_id
            ) AS batches_done
       FROM sales.imports i
      WHERE i.org_id = $1
        AND i.import_id = $2
        AND i.started_by_user_id = $3`,
    [tenant.orgId, importId, tenant.userId],
  );

  const row = rows[0];
  if (!row) return null;

  const failureRows = await db.query(
    `SELECT row_number, reason
       FROM sales.import_failures
      WHERE org_id = $1 AND import_id = $2
      ORDER BY row_number ASC
      LIMIT $3`,
    [tenant.orgId, importId, FAILURE_SAMPLE_LIMIT + 1],
  );

  const failuresTruncated = failureRows.length > FAILURE_SAMPLE_LIMIT;
  const failures = failureRows
    .slice(0, FAILURE_SAMPLE_LIMIT)
    .map((failure) => ({
      rowNumber: asInt(failure.row_number),
      reason: String(failure.reason),
    }));

  // Group the reasons so an import with many failed rows reads as a short
  // summary ("12 rows: 9 unknown customers, 3 bad quantities") rather than a long
  // row-by-row list. The per-row sample above stays available for small imports.
  const reasonRows = await db.query(
    `SELECT reason, count(*)::int AS count
       FROM sales.import_failures
      WHERE org_id = $1 AND import_id = $2
      GROUP BY reason
      ORDER BY count DESC, reason ASC
      LIMIT $3`,
    [tenant.orgId, importId, FAILURE_REASON_LIMIT + 1],
  );

  const failureReasonsTruncated = reasonRows.length > FAILURE_REASON_LIMIT;
  const failureReasons = reasonRows
    .slice(0, FAILURE_REASON_LIMIT)
    .map((reason) => ({
      reason: String(reason.reason),
      count: asInt(reason.count),
    }));

  const status = String(row.status);
  const totalBatches = asInt(row.total_batches);
  const batchesDone = asInt(row.batches_done);

  return {
    importId,
    status,
    isFinished:
      FINISHED_STATUSES.has(status) ||
      (totalBatches > 0 && batchesDone >= totalBatches),
    isRefused: status === "refused",
    refusalReason: row.refusal_reason === null ? null : String(row.refusal_reason),
    totalRows: asInt(row.total_rows),
    rowsDone: asInt(row.rows_done),
    rowsFailed: asInt(row.rows_failed),
    batchesDone,
    totalBatches,
    failures,
    failuresTruncated,
    failureReasons,
    failureReasonsTruncated,
  };
}
