import { getOrgAdapter } from "better-auth/plugins/organization";
import type { AuthContext } from "@better-auth/core";
import { z } from "zod";
import { createAuth, type AuthEnv } from "./auth";
import { confirmationTokenSchema } from "./security";
import { isTenantTier, type TenantContext } from "./tenant";

export interface OrganizationEnv {
  DB: D1Database;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
}

export const inviteMemberInputSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Use a valid email address.")
    .max(254),
  role: z.enum(["admin", "member"]).default("member"),
});

export type InviteMemberInput = z.infer<typeof inviteMemberInputSchema>;

export const removeMemberInputSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Use a valid email address.")
    .max(254),
  confirmationToken: confirmationTokenSchema,
});

export type RemoveMemberInput = z.infer<typeof removeMemberInputSchema>;

export interface CompanySummary {
  id: string;
  name: string;
  slug: string;
  role: string;
  tier: "shared" | "enterprise" | null;
  isActive: boolean;
}

export interface ListCompaniesResult {
  companies: CompanySummary[];
  count: number;
  activeCompanyId: string;
  switching: string;
  cacheScope: "private";
}

export interface InviteMemberResult {
  invitation: {
    id: string;
    email: string;
    role: string;
    status: string;
    expiresAt: string;
  };
  message: string;
  cacheScope: "private";
}

export interface RemoveMemberResult {
  removed: {
    userId: string;
    email: string;
    role: string;
  };
  message: string;
  cacheScope: "private";
}

export type OrganizationErrorCode =
  | "configuration"
  | "conflict"
  | "not_found"
  | "last_admin";

export class OrganizationOperationError extends Error {
  constructor(
    readonly code: OrganizationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OrganizationOperationError";
  }
}

interface CompanyRow {
  id: string;
  name: string;
  slug: string;
  role: string;
  tier: string | null;
}

interface DirectoryMember {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  user?: {
    email?: string | null;
    name?: string | null;
  } | null;
}

interface InvitationRecord {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  inviterId: string;
  expiresAt: Date | string;
  createdAt: Date | string;
}

interface UserRecord {
  id: string;
  email?: string | null;
  name?: string | null;
}

interface OrganizationAdapter {
  findMemberByEmail(input: {
    email: string;
    organizationId: string;
  }): Promise<DirectoryMember | null>;
  listMembers(input: { organizationId?: string }): Promise<{
    members: DirectoryMember[];
    total: number;
  }>;
  findPendingInvitation(input: {
    email: string;
    organizationId: string;
  }): Promise<InvitationRecord[]>;
  createInvitation(input: {
    invitation: {
      email: string;
      role: string;
      organizationId: string;
      teamIds: string[];
    };
    user: UserRecord;
  }): Promise<InvitationRecord>;
  deleteMember(input: {
    memberId: string;
    organizationId: string;
    userId?: string;
  }): Promise<void>;
}

const SWITCHING_GUIDANCE =
  "This tool never changes which company your token speaks for. To work in another company, reconnect the MCP server and choose that company during sign-in and consent; the new token is scoped to that company.";

function hasAdminRole(role: string): boolean {
  return role
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === "admin" || part === "owner");
}

function asIsoString(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function requireAuthEnv(env: OrganizationEnv): AuthEnv {
  const secret = env.BETTER_AUTH_SECRET?.trim();
  const baseUrl = env.BETTER_AUTH_URL?.trim();
  if (!secret || secret.length < 32 || !baseUrl) {
    throw new OrganizationOperationError(
      "configuration",
      "The member directory is not configured.",
    );
  }
  return { DB: env.DB, BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: baseUrl };
}

async function organizationContext(
  env: OrganizationEnv,
  userId: string,
): Promise<{ adapter: OrganizationAdapter; user: UserRecord }> {
  const auth = createAuth(requireAuthEnv(env));
  const context = await auth.$context;
  const user = await context.internalAdapter.findUserById(userId);
  if (!user) {
    throw new OrganizationOperationError(
      "not_found",
      "The signed-in user could not be found in the auth database.",
    );
  }

  // The adapter's generated types describe every optional organization
  // feature. These tools use only the stable membership and invitation
  // methods, so a local interface keeps the call sites readable.
  const adapter = getOrgAdapter(
    context as unknown as AuthContext,
    {},
  ) as unknown as OrganizationAdapter;
  return { adapter, user };
}

export async function listUserCompanies(
  db: D1Database,
  tenant: TenantContext,
): Promise<ListCompaniesResult> {
  const result = await db
    .prepare(
      `SELECT o."id" AS id, o."name" AS name, o."slug" AS slug,
              m."role" AS role, t."tier" AS tier
         FROM "member" m
         JOIN "organization" o ON o."id" = m."organizationId"
         LEFT JOIN tenant_routing t ON t."org_id" = o."id"
        WHERE m."userId" = ?
        ORDER BY m."createdAt" ASC, o."name" ASC`,
    )
    .bind(tenant.userId)
    .all<CompanyRow>();

  const companies = result.results.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    role: row.role,
    tier: isTenantTier(row.tier) ? row.tier : null,
    isActive: row.id === tenant.orgId,
  }));

  return {
    companies,
    count: companies.length,
    activeCompanyId: tenant.orgId,
    switching: SWITCHING_GUIDANCE,
    cacheScope: "private",
  };
}

export async function inviteMember(
  tenant: TenantContext,
  env: OrganizationEnv,
  input: InviteMemberInput,
): Promise<InviteMemberResult> {
  const { adapter, user } = await organizationContext(env, tenant.userId);

  const existing = await adapter.findMemberByEmail({
    email: input.email,
    organizationId: tenant.orgId,
  });
  if (existing) {
    throw new OrganizationOperationError(
      "conflict",
      "That email already belongs to a member of this company.",
    );
  }

  const pending = await adapter.findPendingInvitation({
    email: input.email,
    organizationId: tenant.orgId,
  });
  if (pending.length > 0) {
    throw new OrganizationOperationError(
      "conflict",
      "That email already has a pending invitation to this company.",
    );
  }

  const invitation = await adapter.createInvitation({
    invitation: {
      email: input.email,
      role: input.role,
      organizationId: tenant.orgId,
      teamIds: [],
    },
    user,
  });

  return {
    invitation: {
      id: invitation.id,
      email: invitation.email,
      role: invitation.role ?? input.role,
      status: invitation.status,
      expiresAt: asIsoString(invitation.expiresAt),
    },
    message:
      "Invitation recorded. Send the invitation through your normal onboarding channel; this tool does not send email.",
    cacheScope: "private",
  };
}

export async function removeMember(
  tenant: TenantContext,
  env: OrganizationEnv,
  input: RemoveMemberInput,
): Promise<RemoveMemberResult> {
  const { adapter } = await organizationContext(env, tenant.userId);

  const target = await adapter.findMemberByEmail({
    email: input.email,
    organizationId: tenant.orgId,
  });
  if (!target) {
    throw new OrganizationOperationError(
      "not_found",
      "No member with that email belongs to this company.",
    );
  }

  if (target.userId === tenant.userId) {
    throw new OrganizationOperationError(
      "conflict",
      "You cannot remove your own membership with this tool. Use the leave-company flow instead.",
    );
  }

  if (hasAdminRole(target.role)) {
    const { members } = await adapter.listMembers({
      organizationId: tenant.orgId,
    });
    const otherAdmins = members.filter(
      (member) => member.id !== target.id && hasAdminRole(member.role),
    ).length;
    if (otherAdmins === 0) {
      throw new OrganizationOperationError(
        "last_admin",
        "Cannot remove the last administrator in this company. Promote another member first.",
      );
    }
  }

  await adapter.deleteMember({
    memberId: target.id,
    organizationId: tenant.orgId,
    userId: target.userId,
  });

  return {
    removed: {
      userId: target.userId,
      email: target.user?.email ?? input.email,
      role: target.role,
    },
    message:
      "Membership removed. The former member's next request fails the live membership check.",
    cacheScope: "private",
  };
}
