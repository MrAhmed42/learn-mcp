import { describe, expect, it } from "vitest";
import {
  companyPlaybookVersion,
  updateCompanyPlaybookInputSchema,
} from "../../src/settings";

describe("company playbook", () => {
  it("rejects empty input, oversized fields, and tenant identifiers", () => {
    expect(updateCompanyPlaybookInputSchema.safeParse({}).success).toBe(false);
    expect(
      updateCompanyPlaybookInputSchema.safeParse({
        salesTargets: "x".repeat(2001),
      }).success,
    ).toBe(false);
    for (const key of ["orgId", "organizationId", "companyId", "userId"]) {
      expect(
        updateCompanyPlaybookInputSchema.safeParse({
          salesTargets: "ok",
          [key]: "org-b",
        }).success,
      ).toBe(false);
    }
  });

  it("accepts plain-data fields within limits and trims strings", () => {
    const parsed = updateCompanyPlaybookInputSchema.safeParse({
      salesTargets: "  Hit 100k  ",
      productTerms: "Net 30",
      signOffSteps: "Manager signs",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.salesTargets).toBe("Hit 100k");
  });

  it("bumps deterministic version when playbook settings change", () => {
    const base = {
      salesTargets: "A",
      productTerms: "B",
      signOffSteps: "C",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const v1 = companyPlaybookVersion(base);
    const v1b = companyPlaybookVersion({ ...base });
    const v2 = companyPlaybookVersion({ ...base, salesTargets: "A2" });
    const v3 = companyPlaybookVersion({
      ...base,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    expect(v1).toMatch(/^pb-[0-9a-f]{8}$/);
    expect(v1b).toBe(v1); // deterministic
    expect(v2).not.toBe(v1); // content change bumps version
    expect(v3).not.toBe(v1); // timestamp/change bumps version
  });
});
