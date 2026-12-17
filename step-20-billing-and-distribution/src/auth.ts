import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { fetchClientMetadataResource } from "./oauth-network.ts";

export interface AuthEnv {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

interface Membership {
  organizationId: string;
  role: string;
  organizationName: string;
}

interface MemberRow {
  organizationId: string;
  role: string;
  organizationName: string;
}

interface UserRow {
  name: string | null;
}

export async function findMembership(
  db: D1Database,
  userId: string,
  organizationId?: string,
): Promise<Membership | null> {
  const statement = organizationId
    ? db
        .prepare(
          `SELECT m."organizationId" AS organizationId, m."role" AS role,
                  o."name" AS organizationName
             FROM "member" m
             JOIN "organization" o ON o."id" = m."organizationId"
            WHERE m."userId" = ? AND m."organizationId" = ?
            LIMIT 1`,
        )
        .bind(userId, organizationId)
    : db
        .prepare(
          `SELECT m."organizationId" AS organizationId, m."role" AS role,
                  o."name" AS organizationName
             FROM "member" m
             JOIN "organization" o ON o."id" = m."organizationId"
            WHERE m."userId" = ?
            ORDER BY m."createdAt" ASC
            LIMIT 1`,
        )
        .bind(userId);

  const row = await statement.first<MemberRow>();
  if (!row) return null;
  return {
    organizationId: row.organizationId,
    role: row.role,
    organizationName: row.organizationName,
  };
}

async function ensurePersonalMembership(
  db: D1Database,
  userId: string,
): Promise<Membership> {
  const existing = await findMembership(db, userId);
  if (existing) return existing;

  const user = await db
    .prepare(`SELECT "name" AS name FROM "user" WHERE "id" = ? LIMIT 1`)
    .bind(userId)
    .first<UserRow>();

  const organizationId = crypto.randomUUID();
  const now = new Date().toISOString();
  const name = `${user?.name?.trim() || "Personal"}'s Company`;
  const slug = `company-${organizationId}`;

  await db.batch([
    db
      .prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
      )
      .bind(organizationId, name, slug, now),
    db
      .prepare(
        `INSERT INTO "member"
           ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), organizationId, userId, "admin", now),
    // A company is only routable once its tenant registry row exists. Create it
    // in the same batch as the organization so sign-up cannot leave a company
    // without a database binding. Existing companies are backfilled by
    // migrations/0002_tenant_routing.sql.
    db
      .prepare(
        `INSERT OR IGNORE INTO tenant_routing
           (org_id, tier, database_binding)
         VALUES (?, 'shared', 'HYPERDRIVE')`,
      )
      .bind(organizationId),
  ]);

  return { organizationId, role: "admin", organizationName: name };
}

export function authOptions(env: AuthEnv) {
  return {
    database: env.DB,
    // Trim to tolerate Windows CRLF / accidental whitespace from secret uploads.
    secret: env.BETTER_AUTH_SECRET.trim(),
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: [env.BETTER_AUTH_URL],
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user: { id: string }) => {
            await ensurePersonalMembership(env.DB, user.id);
          },
        },
      },
      session: {
        create: {
          before: async (session: Record<string, unknown> & { userId: string; activeOrganizationId?: string | null }) => {
            const current = session as {
              userId: string;
              activeOrganizationId?: string | null;
            };
            if (current.activeOrganizationId) return;
            const membership = await ensurePersonalMembership(
              env.DB,
              current.userId,
            );
            return {
              data: {
                ...session,
                activeOrganizationId: membership.organizationId,
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt({ jwt: { issuer: env.BETTER_AUTH_URL } }),
      organization(),
      sso(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: `${env.BETTER_AUTH_URL}/mcp`,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        allowPublicClientPrelogin: true,
        postLogin: {
          page: "/login",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) => {
            const active = session as { activeOrganizationId?: string | null };
            return active.activeOrganizationId ?? undefined;
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          const organizationId =
            referenceId ??
            (await findMembership(env.DB, user.id))?.organizationId;
          return organizationId ? { org_id: organizationId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  };
}

export function createAuth(env: AuthEnv) {
  return betterAuth(authOptions(env));
}
