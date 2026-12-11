import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/db";
import {
  publishReport,
  type GenerateSalesReportParams,
} from "../../src/generate-sales-report-workflow";

class FakeD1 {
  readonly members = new Map<string, string>();

  prepare(sql: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async <T>(): Promise<T | null> => {
          const orgId = String(values[0] ?? "");
          if (sql.includes("FROM tenant_routing")) {
            return { tier: "shared", databaseBinding: "HYPERDRIVE" } as T;
          }
          if (sql.includes('FROM "member"')) {
            const userId = String(values[1] ?? "");
            const role = this.members.get(`${orgId}:${userId}`);
            return role === undefined ? null : ({ role } as T);
          }
          return null;
        },
      }),
    };
  }
}

class PublishRecorder implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  readonly refusalReasons: string[] = [];
  readonly approvedBy: string[] = [];
  publishedAttempts = 0;
  status = "waiting_for_approval";

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    const statement = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(statement)) return [];
    if (sql.includes("set_config")) return [];

    if (sql.includes("SELECT status FROM sales.reports")) {
      return this.status === "" ? [] : [{ status: this.status }];
    }

    if (sql.includes("UPDATE sales.reports") && sql.includes("status = 'published'")) {
      this.publishedAttempts += 1;
      if (this.status === "waiting_for_approval") {
        this.status = "published";
        this.approvedBy.push(String(params[2] ?? ""));
        return [{ report_id: String(params[1] ?? "") }];
      }
      return [];
    }

    if (sql.includes("UPDATE sales.reports") && sql.includes("status = 'refused'")) {
      if (this.status !== "published") {
        this.status = "refused";
        this.refusalReasons.push(String(params[2] ?? ""));
      }
      return [];
    }

    return [];
  }

  async close(): Promise<void> {}
}

function params(): GenerateSalesReportParams {
  return {
    envelope: { orgId: "org-a", userId: "user-starter", requestId: "req-1" },
    reportId: "report-1",
    year: 2025,
    periodStart: "2025-01-01",
    periodEnd: "2025-12-31",
    periodEndExclusive: "2026-01-01",
    title: "2025 Sales Report",
    currency: "USD",
  };
}

function setup() {
  const db = new FakeD1();
  const reportDb = new PublishRecorder();
  const reportParams = params();
  db.members.set("org-a:user-starter", "member");
  db.members.set("org-a:user-approver", "admin");
  return {
    db,
    reportDb,
    params: reportParams,
    env: { DB: db as unknown as D1Database, database: reportDb },
  };
}

describe("publishReport authority re-checks", () => {
  it("publishes only when the run starter is still a member and the approver is still an admin", async () => {
    const { env, params: reportParams, reportDb } = setup();

    await expect(
      publishReport(env, reportParams, "user-approver"),
    ).resolves.toEqual({ published: true });
    expect(reportDb.status).toBe("published");
    expect(reportDb.approvedBy).toEqual(["user-approver"]);
  });

  it("refuses when the approver was demoted after approval", async () => {
    const { db, env, params: reportParams, reportDb } = setup();
    db.members.set("org-a:user-approver", "member");

    const result = await publishReport(env, reportParams, "user-approver");
    expect(result).toMatchObject({ published: false });
    expect(result.published ? "" : result.reason).toMatch(/no longer an admin/i);
    expect(reportDb.publishedAttempts).toBe(0);
    expect(reportDb.status).toBe("refused");
    expect(reportDb.refusalReasons[0]).toMatch(/no longer an admin/i);
  });

  it("refuses when the approver was removed after approval", async () => {
    const { db, env, params: reportParams, reportDb } = setup();
    db.members.delete("org-a:user-approver");

    const result = await publishReport(env, reportParams, "user-approver");
    expect(result.published).toBe(false);
    expect(result.published ? "" : result.reason).toMatch(/approver is no longer a member/i);
    expect(reportDb.publishedAttempts).toBe(0);
    expect(reportDb.status).toBe("refused");
  });

  it("refuses when the run starter was removed", async () => {
    const { db, env, params: reportParams, reportDb } = setup();
    db.members.delete("org-a:user-starter");

    const result = await publishReport(env, reportParams, "user-approver");
    expect(result.published).toBe(false);
    expect(result.published ? "" : result.reason).toMatch(/starter|user who started.*no longer a member/i);
    expect(reportDb.publishedAttempts).toBe(0);
    expect(reportDb.status).toBe("refused");
  });

  it("refuses an approval event with no valid approver", async () => {
    const { env, params: reportParams, reportDb } = setup();
    const result = await publishReport(env, reportParams, " ");
    expect(result.published).toBe(false);
    expect(reportDb.publishedAttempts).toBe(0);
    expect(reportDb.status).toBe("refused");
  });

  it("is idempotent when publish-report is retried after commit", async () => {
    const { env, params: reportParams, reportDb } = setup();
    await publishReport(env, reportParams, "user-approver");
    const publishedAttempts = reportDb.publishedAttempts;

    await expect(publishReport(env, reportParams, "user-approver")).resolves.toEqual({
      published: true,
    });
    expect(reportDb.publishedAttempts).toBe(publishedAttempts);
  });

  it("checks current D1 roles on each publish attempt, not a role captured earlier", async () => {
    const { db, params: reportParams } = setup();
    const reportDb = new PublishRecorder();
    const env = { DB: db as unknown as D1Database, database: reportDb };
    db.members.set("org-a:user-approver", "member");
    const result = await publishReport(env, reportParams, "user-approver");
    expect(result.published).toBe(false);
    expect(reportDb.publishedAttempts).toBe(0);
  });
});
