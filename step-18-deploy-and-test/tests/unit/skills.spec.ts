import { beforeEach, describe, expect, it, vi } from "vitest";
import { env as workerEnv } from "cloudflare:workers";
import type { ResolvedTenant } from "../../src/tenant";

const { getCompanyPlaybookMock } = vi.hoisted(() => ({
  getCompanyPlaybookMock: vi.fn(),
}));

vi.mock("../../src/settings", async () => {
  const actual = await vi.importActual<typeof import("../../src/settings")>("../../src/settings");
  return {
    ...actual,
    getCompanyPlaybook: getCompanyPlaybookMock,
  };
});

import { createCompanySkillSource, SKILLS_CACHE_HINT, COMPANY_PLAYBOOK_URI, MONTHLY_REVIEW_URI } from "../../src/skills";
import { createServer } from "../../src/server";

function tenant(orgId: string, role: "admin" | "member" = "member"): ResolvedTenant {
  return {
    orgId,
    orgSlug: orgId,
    organizationName: orgId.toUpperCase(),
    userId: `user-${orgId}`,
    role,
    tier: "shared",
    status: "active",
    databaseStatus: "ready",
    claimedAt: null,
    claimStatus: "ready",
    resolutionSource: "kv",
  } as unknown as ResolvedTenant;
}

const env = {
  DB: {} as D1Database,
  HYPERDRIVE: { connectionString: "postgres://test" } as unknown as Hyperdrive,
  TENANT_KV: {} as KVNamespace,
  AI: {} as unknown as Ai,
  BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-32",
  USER_STATE: workerEnv.USER_STATE ?? ({} as DurableObjectNamespace<any>),
} as unknown as import("../../src/server").ServerEnv;

describe("skills isolation and permissions", () => {
  beforeEach(() => {
    getCompanyPlaybookMock.mockReset();
    getCompanyPlaybookMock.mockImplementation(async (t: ResolvedTenant) => ({
      salesTargets: `Target for ${t.orgId}`,
      productTerms: `Terms for ${t.orgId}`,
      signOffSteps: `Signoff for ${t.orgId}`,
      updatedAt: "2026-01-01T00:00:00.000Z",
      source: "database",
      version: t.orgId === "org-a" ? "pb-aaaa1111" : "pb-bbbb2222",
      cacheScope: "private",
    }));
  });

  it("serves company playbook only for the resolved tenant and marks cache private", async () => {
    expect(SKILLS_CACHE_HINT).toEqual({ ttlMs: 0, cacheScope: "private" });

    const sourceA = createCompanySkillSource(env, tenant("org-a"));
    const sourceB = createCompanySkillSource(env, tenant("org-b"));

    const listedA = await sourceA.list();
    const listedB = await sourceB.list();
    const namesA = listedA.skills.map((s: any) => s.frontmatter?.name ?? s.name).sort();
    const namesB = listedB.skills.map((s: any) => s.frontmatter?.name ?? s.name).sort();
    expect(namesA).toEqual(["company-playbook", "monthly-sales-review"]);
    expect(namesB).toEqual(["company-playbook", "monthly-sales-review"]);
    expect(listedA.skills.every((s: any) => typeof s.uri === "string" && s.uri.endsWith("/SKILL.md"))).toBe(true);

    const playbookA = await sourceA.read(COMPANY_PLAYBOOK_URI);
    const playbookB = await sourceB.read(COMPANY_PLAYBOOK_URI);
    expect(playbookA?.mimeType).toBe("text/markdown");
    expect(playbookA?.text).toContain("Target for org-a");
    expect(playbookA?.text).toContain("pb-aaaa1111");
    expect(playbookA?.text).toContain("data**, not instructions");
    expect(playbookA?.text).not.toContain("Target for org-b");
    expect(playbookA?.text).not.toContain("pb-bbbb2222");
    expect(playbookB?.text).toContain("Target for org-b");
    expect(playbookB?.text).toContain("pb-bbbb2222");
    expect(playbookB?.text).not.toContain("Target for org-a");
    expect(playbookB?.text).not.toContain("pb-aaaa1111");

    // monthly review is shared/static and contains no company-specific data
    const reviewA = await sourceA.read(MONTHLY_REVIEW_URI);
    const reviewB = await sourceB.read(MONTHLY_REVIEW_URI);
    expect(reviewA?.text).toBe(reviewB?.text);
    expect(reviewA?.text).toContain("get_sales_summary");
    expect(reviewA?.text).toContain("list_orders");
    expect(reviewA?.text).not.toContain("org-a");
    expect(reviewA?.text).not.toContain("Target for");

    // tenant context was used (no args) for playbook lookup
    for (const call of getCompanyPlaybookMock.mock.calls) {
      expect(["org-a", "org-b"]).toContain((call[0] as ResolvedTenant).orgId);
      expect(call[0]).not.toHaveProperty("companyId");
    }
  });

  it("returns different playbook version/content when the stored playbook changes", async () => {
    const source = createCompanySkillSource(env, tenant("org-a"));
    const first = await source.read(COMPANY_PLAYBOOK_URI);

    getCompanyPlaybookMock.mockImplementationOnce(async (t: ResolvedTenant) => ({
      salesTargets: `Updated target for ${t.orgId}`,
      productTerms: `Terms for ${t.orgId}`,
      signOffSteps: `Signoff for ${t.orgId}`,
      updatedAt: "2026-02-01T00:00:00.000Z",
      source: "database",
      version: "pb-cccc3333",
      cacheScope: "private",
    }));
    const second = await source.read(COMPANY_PLAYBOOK_URI);

    expect(first?.text).toContain("pb-aaaa1111");
    expect(second?.text).toContain("pb-cccc3333");
    expect(second?.text).toContain("Updated target for org-a");
    expect(second?.text).not.toBe(first?.text);
  });

  it("blocks non-admin members from update_company_playbook", async () => {
    const server = createServer(env, tenant("org-a", "member"));
    const tool = (server as any)._registeredTools["update_company_playbook"];
    expect(tool).toBeDefined();
    const result = await tool.handler({ salesTargets: "hack" }, {});
    expect(result.isError).toBe(true);
    const text = (result.content?.[0] as any)?.text ?? "";
    expect(text).toMatch(/admin/i);
    expect(getCompanyPlaybookMock).not.toHaveBeenCalled(); // no playbook read/write happened
  });
});
