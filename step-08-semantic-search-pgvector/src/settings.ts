import { z } from "zod";
import { withTenant, type DatabaseEnv, type Queryable } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

export const DEFAULT_COMPANY_SETTINGS = {
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: 0,
} as const;

export const SETTINGS_CACHE_TTL_SECONDS = 300;

/**
 * The narrow part of Workers KV the settings cache uses. Tests can inject a
 * small in-memory object instead of a real KV namespace.
 */
export interface SettingsCache {
  get(key: string, type: "text"): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

export const updateCompanySettingsInputSchema = z
  .strictObject({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 currency code.")
      .optional(),
    fiscalYearStart: z.number().int().min(1).max(12).optional(),
    salesThreshold: z.number().min(0).max(1_000_000_000_000).optional(),
  })
  .refine(
    (value) =>
      value.currency !== undefined ||
      value.fiscalYearStart !== undefined ||
      value.salesThreshold !== undefined,
    "Provide at least one setting to update.",
  );

export type UpdateCompanySettingsInput = z.infer<
  typeof updateCompanySettingsInputSchema
>;

export interface CompanySettings {
  currency: string;
  fiscalYearStart: number;
  salesThreshold: number;
  updatedAt: string | null;
}

export type SettingsSource = "cache" | "database" | "defaults";

export interface CompanySettingsResult extends CompanySettings {
  source: SettingsSource;
  cacheScope: "private";
}

export interface UpdateCompanySettingsResult extends CompanySettings {
  cacheUpdated: boolean;
  cacheScope: "private";
}

const cachedSettingsSchema = z.object({
  version: z.literal(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStart: z.number().int().min(1).max(12),
  salesThreshold: z.number().min(0),
  updatedAt: z.string().nullable(),
});

const SETTINGS_SELECT_SQL = `
  SELECT
    currency,
    fiscal_year_start_month AS "fiscalYearStart",
    sales_threshold AS "salesThreshold",
    updated_at AS "updatedAt"
  FROM app.company_settings
  WHERE org_id = $1
`;

const SETTINGS_UPSERT_SQL = `
  INSERT INTO app.company_settings (
    org_id, currency, fiscal_year_start_month, sales_threshold, updated_at
  )
  VALUES ($1, COALESCE($2::text, 'USD'), COALESCE($3::int, 1),
          COALESCE($4::numeric, 0), now())
  ON CONFLICT (org_id) DO UPDATE SET
    currency = COALESCE($2::text, app.company_settings.currency),
    fiscal_year_start_month = COALESCE(
      $3::int, app.company_settings.fiscal_year_start_month
    ),
    sales_threshold = COALESCE($4::numeric, app.company_settings.sales_threshold),
    updated_at = now()
  RETURNING
    currency,
    fiscal_year_start_month AS "fiscalYearStart",
    sales_threshold AS "salesThreshold",
    updated_at AS "updatedAt"
`;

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

function asIsoString(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim() !== "") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

function mapSettingsRow(row: Record<string, unknown>): CompanySettings {
  return {
    currency: asString(row.currency) || DEFAULT_COMPANY_SETTINGS.currency,
    fiscalYearStart:
      asNumber(row.fiscalYearStart) || DEFAULT_COMPANY_SETTINGS.fiscalYearStart,
    salesThreshold: asNumber(row.salesThreshold),
    updatedAt: asIsoString(row.updatedAt),
  };
}

function defaultSettings(): CompanySettings {
  return {
    ...DEFAULT_COMPANY_SETTINGS,
    updatedAt: null,
  };
}

async function readCache(
  cache: SettingsCache | undefined,
  key: string,
): Promise<CompanySettings | null> {
  if (!cache) return null;

  try {
    const raw = await cache.get(key, "text");
    if (!raw) return null;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      await cache.delete(key).catch(() => {});
      return null;
    }

    const parsed = cachedSettingsSchema.safeParse(decoded);
    if (!parsed.success) {
      await cache.delete(key).catch(() => {});
      return null;
    }

    return {
      currency: parsed.data.currency,
      fiscalYearStart: parsed.data.fiscalYearStart,
      salesThreshold: parsed.data.salesThreshold,
      updatedAt: parsed.data.updatedAt,
    };
  } catch {
    // A cache miss or a malformed value must never fail the request; the
    // database below remains the source of truth.
    return null;
  }
}

async function writeCache(
  cache: SettingsCache | undefined,
  key: string,
  settings: CompanySettings,
): Promise<boolean> {
  if (!cache) return false;

  try {
    await cache.put(
      key,
      JSON.stringify({ version: 1, ...settings }),
      { expirationTtl: SETTINGS_CACHE_TTL_SECONDS },
    );
    return true;
  } catch {
    return false;
  }
}

async function clearCache(
  cache: SettingsCache | undefined,
  key: string,
): Promise<void> {
  if (!cache) return;
  await cache.delete(key).catch(() => {});
}

export async function getCompanySettings(
  tenant: TenantContext,
  env: DatabaseEnv,
  cache?: SettingsCache,
): Promise<CompanySettingsResult> {
  const key = tenantKey(tenant, "settings");
  const cached = await readCache(cache, key);
  if (cached) {
    return { ...cached, source: "cache", cacheScope: "private" };
  }

  const settings = await withTenant(tenant, env, async (db: Queryable) => {
    const rows = await db.query(SETTINGS_SELECT_SQL, [tenant.orgId]);
    const row = rows[0];
    return row ? mapSettingsRow(row) : defaultSettings();
  });

  await writeCache(cache, key, settings);

  return {
    ...settings,
    source: settings.updatedAt === null ? "defaults" : "database",
    cacheScope: "private",
  };
}

export async function updateCompanySettings(
  tenant: TenantContext,
  env: DatabaseEnv,
  input: UpdateCompanySettingsInput,
  cache?: SettingsCache,
): Promise<UpdateCompanySettingsResult> {
  const key = tenantKey(tenant, "settings");

  const settings = await withTenant(tenant, env, async (db: Queryable) => {
    const rows = await db.query(SETTINGS_UPSERT_SQL, [
      tenant.orgId,
      input.currency ?? null,
      input.fiscalYearStart ?? null,
      input.salesThreshold ?? null,
    ]);
    const row = rows[0];
    if (!row) {
      throw new Error("The company settings row could not be written.");
    }
    return mapSettingsRow(row);
  });

  // Invalidate first, then publish the new value. If the write to KV fails, the
  // next read falls back to Neon rather than serving the old cached settings.
  await clearCache(cache, key);
  const cacheUpdated = await writeCache(cache, key, settings);

  return { ...settings, cacheUpdated, cacheScope: "private" };
}
