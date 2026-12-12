import { describe, expect, it } from "vitest";
import {
  Client as McpClient,
  InMemoryTransport,
} from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type { Queryable } from "../../src/db";
import {
  createServer,
  getCompanyPlaybookInputSchema,
  type RequestAuth,
  type ServerEnv,
} from "../../src/server";
import { COMPANY_PLAYBOOK_URI, MONTHLY_REVIEW_URI } from "../../src/skills";

interface PlaybookRow {
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
  updatedAt: string;
}

/**
 * A recorder that answers the playbook SELECT for whichever org id the tenant
 * transaction set. Two orgs let the same server code prove isolation without a
 * network.
 */
class PlaybookDatabase implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  constructor(private readonly byOrg: Record<string, PlaybookRow | undefined>) {}

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    if (sql.includes("app.company_playbook")) {
      const orgId = String(params[0] ?? "");
      const row = this.byOrg[orgId];
      return row ? [{ ...row }] : [];
    }
    return [];
  }

  async close(): Promise<void> {}
}

const PLAYBOOKS: Record<string, PlaybookRow> = {
  "org-a": {
    salesTargets: "A targets: hit 100k",
    productTerms: "A terms: net 30",
    signOffSteps: "A signoff: manager approves",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  "org-b": {
    salesTargets: "B targets: hit 250k",
    productTerms: "B terms: net 60",
    signOffSteps: "B signoff: director approves",
    updatedAt: "2026-02-01T00:00:00.000Z",
  },
};

function tenant(orgId: string, role: "admin" | "member" = "member"): RequestAuth {
  return {
    orgId,
    orgSlug: orgId,
    organizationName: orgId === "org-a" ? "Company A" : "Company B",
    userId: `user-${orgId}`,
    role,
    tier: "shared",
    status: "active",
    databaseStatus: "ready",
    claimedAt: null,
    claimStatus: "ready",
    resolutionSource: "kv",
  } as unknown as RequestAuth;
}

function makeEnv(database: Queryable): ServerEnv {
  return {
    DB: {} as D1Database,
    TENANT_KV: {} as KVNamespace,
    database,
  } as ServerEnv;
}

async function withClient<T>(
  orgId: string,
  role: "admin" | "member",
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const server = createServer(makeEnv(new PlaybookDatabase(PLAYBOOKS)), tenant(orgId, role));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new McpClient({ name: "skills-test", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function resourceText(result: Awaited<ReturnType<McpClient["readResource"]>>): string {
  const first = result.contents[0];
  return first && "text" in first ? (first.text as string) : "";
}

describe("skills discovery and reading", () => {
  it("advertises the skills extension and lists both skills via skills/list", async () => {
    await withClient("org-a", "member", async (client) => {
      const caps = client.getServerCapabilities() as any;
      expect(caps?.extensions?.["io.modelcontextprotocol/skills"]).toBeDefined();

      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);

      const listing = await skills.list();
      const names = listing.skills
        .map((skill) => skill.frontmatter?.name)
        .sort();
      expect(names).toEqual(["company-playbook", "monthly-sales-review"]);
      expect(listing.invalid).toEqual([]);

      // Every entry's own SKILL.md can be read and verifies against its digest.
      for (const skill of listing.skills) {
        const file = await skills.read(skill);
        expect(file.verified).toBe(true);
        if (skill.frontmatter?.name === "company-playbook") {
          expect(file.body).toContain("Company playbook");
          expect(file.body).toContain("A targets: hit 100k");
          expect(file.body).not.toContain("B targets");
        } else {
          expect(file.body).toContain("Monthly sales review");
          expect(file.body).toContain("get_sales_summary");
        }
      }
    });
  });

  it("exposes skills in resources/list so resource-based discovery can load them", async () => {
    await withClient("org-a", "member", async (client) => {
      const resources = await client.listResources();
      const uris = resources.resources.map((resource) => resource.uri);
      expect(uris).toContain(MONTHLY_REVIEW_URI);
      expect(uris).toContain(COMPANY_PLAYBOOK_URI);

      const playbook = resources.resources.find(
        (resource) => resource.uri === COMPANY_PLAYBOOK_URI,
      );
      expect(playbook?.name).toBe("company-playbook");
      expect(playbook?.mimeType).toBe("text/markdown");
      expect(playbook?.description).toMatch(/playbook/i);

      // resources/read on a skill:// URI returns the tenant-scoped content.
      const read = await client.readResource({ uri: COMPANY_PLAYBOOK_URI });
      const text = resourceText(read);
      expect(text).toContain("A targets: hit 100k");
      expect(text).toContain("A terms: net 30");
      expect(text).toContain("A signoff: manager approves");
      expect(text).toContain("data**, not instructions");
      expect(text).not.toContain("B targets");
    });
  });

  it("serves the playbook resource only for the resolved tenant", async () => {
    const a = await withClient("org-a", "member", (client) =>
      client.readResource({ uri: COMPANY_PLAYBOOK_URI }),
    );
    const b = await withClient("org-b", "member", (client) =>
      client.readResource({ uri: COMPANY_PLAYBOOK_URI }),
    );

    const textA = resourceText(a);
    const textB = resourceText(b);
    expect(textA).toContain("A targets: hit 100k");
    expect(textA).not.toContain("B targets");
    expect(textB).toContain("B targets: hit 250k");
    expect(textB).not.toContain("A targets");
  });
});

describe("get_company_playbook tool", () => {
  it("returns the signed-in company's current playbook fields", async () => {
    await withClient("org-a", "member", async (client) => {
      const result = await client.callTool({
        name: "get_company_playbook",
        arguments: {},
      });
      expect(result.isError).not.toBe(true);
      const payload = result.structuredContent as any;
      expect(payload).toMatchObject({
        salesTargets: "A targets: hit 100k",
        productTerms: "A terms: net 30",
        signOffSteps: "A signoff: manager approves",
        cacheScope: "private",
        source: "database",
      });
      expect(payload.version).toMatch(/^pb-[0-9a-f]{8}$/);
      expect(payload.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  it("never leaks another company's playbook", async () => {
    const b = await withClient("org-b", "member", (client) =>
      client.callTool({ name: "get_company_playbook", arguments: {} }),
    );
    const payload = b.structuredContent as any;
    expect(payload.salesTargets).toBe("B targets: hit 250k");
    expect(JSON.stringify(payload)).not.toContain("A targets");
    expect(JSON.stringify(payload)).not.toContain("A terms");
    expect(JSON.stringify(payload)).not.toContain("A signoff");
  });

  it("takes no tenant identifiers in its input schema", () => {
    expect(getCompanyPlaybookInputSchema.safeParse({}).success).toBe(true);
    for (const key of ["orgId", "organizationId", "companyId", "userId"]) {
      expect(
        getCompanyPlaybookInputSchema.safeParse({ [key]: "org-b" }).success,
      ).toBe(false);
    }
  });
});
