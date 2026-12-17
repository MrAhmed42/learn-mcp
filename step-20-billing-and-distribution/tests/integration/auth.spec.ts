import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authSchema from "../../migrations/0001_better_auth.sql?raw";
import tenantRoutingSchema from "../../migrations/0002_tenant_routing.sql?raw";
import type { Queryable } from "../../src/db";
import {
  BUSINESS_QUESTION_IDS,
  businessAnswerHint,
  businessQuestionInputSchema,
  compareDesigns,
  describeSchema,
  runBusinessQuestion,
} from "../../src/server";

const ORIGIN = (
  env.BETTER_AUTH_URL?.trim() || "http://localhost:8788"
).replace(/\/+$/, "");
const HOST = new URL(ORIGIN).host;
const REDIRECT_URI = "https://client.example/callback";
const PASSWORD = "Password123!";

type CookieJar = Map<string, string>;

type JsonRpcResponse = {
  id: number;
  jsonrpc: string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    protocolVersion?: string;
    tools?: Array<{ name?: string }>;
  };
  error?: { code?: number; message?: string };
};

type Call = { sql: string; params: unknown[] };

class RecordingDatabase implements Queryable {
  readonly calls: Call[] = [];

  constructor(
    private readonly respond: (
      sql: string,
      params: unknown[],
    ) => Record<string, unknown>[] = () => [],
  ) {}

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> {
    this.calls.push({ sql, params });
    return this.respond(sql, params);
  }
}

let nextRequestId = 1;
let emailCounter = 0;

function setCookies(jar: CookieJar, response: Response): void {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  for (const value of values) {
    const first = value.split(";")[0] ?? "";
    const equals = first.indexOf("=");
    if (equals < 0) continue;
    const name = first.slice(0, equals).trim();
    const cookieValue = first.slice(equals + 1);
    if (/max-age=0/i.test(value)) {
      jar.delete(name);
    } else {
      jar.set(name, cookieValue);
    }
  }
}

async function api(
  jar: CookieJar | null,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  if (jar && jar.size > 0) {
    headers.set(
      "Cookie",
      [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    );
  }
  const response = await exports.default.fetch(`${ORIGIN}${path}`, {
    ...init,
    headers,
    redirect: init.redirect ?? "manual",
  });
  if (jar) setCookies(jar, response);
  return response;
}

function uniqueEmail(label: string): string {
  emailCounter += 1;
  return `${label}-${emailCounter}-${crypto.randomUUID()}@example.com`;
}

async function signUp(name: string): Promise<{
  jar: CookieJar;
  email: string;
  userId: string;
}> {
  const jar: CookieJar = new Map();
  const email = uniqueEmail(name.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  const response = await api(jar, "/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password: PASSWORD }),
  });
  if (!response.ok) {
    throw new Error(`Sign-up failed (${response.status}): ${await response.text()}`);
  }
  const data = (await response.json()) as { user?: { id?: string } };
  const userId = data.user?.id;
  if (!userId) throw new Error("Sign-up did not return a user id");
  return { jar, email, userId };
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

async function registerClient(): Promise<string> {
  const response = await api(null, "/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Stockroom test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid profile email offline_access",
    }),
  });
  if (!response.ok) {
    throw new Error(`Client registration failed (${response.status}): ${await response.text()}`);
  }
  const data = (await response.json()) as { client_id?: string };
  if (!data.client_id) throw new Error("Registration did not return a client_id");
  return data.client_id;
}

async function accessToken(jar: CookieJar, clientId: string): Promise<string> {
  const pkce = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });

  const authorize = await api(
    jar,
    `/api/auth/oauth2/authorize?${authorizeQuery.toString()}`,
    { method: "GET" },
  );
  const consentLocation = authorize.headers.get("location");
  if (!consentLocation) {
    throw new Error(
      `Authorize did not redirect to consent (${authorize.status}): ${await authorize.text()}`,
    );
  }
  const consentUrl = new URL(consentLocation, ORIGIN);
  if (consentUrl.pathname !== "/consent") {
    throw new Error(`Authorize redirected to ${consentUrl.pathname}, not /consent`);
  }

  const consent = await api(jar, "/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      accept: true,
      oauth_query: consentUrl.search.replace(/^\?/, ""),
    }),
  });
  if (!consent.ok) {
    throw new Error(`Consent failed (${consent.status}): ${await consent.text()}`);
  }
  const consentData = (await consent.json()) as { redirect?: boolean; url?: string };
  if (!consentData.redirect || !consentData.url) {
    throw new Error("Consent did not return a redirect URL");
  }
  const callback = new URL(consentData.url, ORIGIN);
  if (callback.searchParams.get("state") !== state) {
    throw new Error("Callback state did not match the authorize request");
  }
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("Callback did not include an authorization code");

  const token = await api(jar, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: pkce.verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  if (!token.ok) {
    throw new Error(`Token request failed (${token.status}): ${await token.text()}`);
  }
  const tokenData = (await token.json()) as { access_token?: string };
  if (!tokenData.access_token) throw new Error("Token response had no access_token");
  return tokenData.access_token;
}

function mcpRequest(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): { url: string; init: RequestInit; id: number } {
  const id = nextRequestId++;
  const headers: Record<string, string> = {
    Host: HOST,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  const nameSources: Record<string, string> = {
    "tools/call": "name",
    "prompts/get": "name",
    "resources/read": "uri",
  };
  const source = nameSources[method];
  if (source && typeof params[source] === "string") {
    headers["Mcp-Name"] = params[source];
  }
  return {
    url: `${ORIGIN}/mcp`,
    id,
    init: {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "step-05-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
  };
}

async function readJsonRpc(
  response: Response,
  expectedId?: number,
): Promise<JsonRpcResponse> {
  const text = await response.text();
  const bodies: JsonRpcResponse[] = [];
  if (text.includes("data:")) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try {
        bodies.push(JSON.parse(data) as JsonRpcResponse);
      } catch {
        // Ignore non-JSON SSE keep-alive lines.
      }
    }
  } else {
    try {
      bodies.push(JSON.parse(text) as JsonRpcResponse);
    } catch {
      // Fall through to the error below.
    }
  }
  const body =
    bodies.find((candidate) => expectedId === undefined || candidate.id === expectedId) ??
    bodies[bodies.length - 1];
  if (!body) {
    throw new Error(`Unexpected MCP response (${response.status}): ${text}`);
  }
  return body;
}

async function mcpCall(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const { url, init, id } = mcpRequest(token, method, params);
  const response = await exports.default.fetch(url, init);
  return readJsonRpc(response, id);
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  return mcpCall(token, "tools/call", { name, arguments: args });
}

/**
 * Destructive tools return a sealed confirmationToken on the first call when
 * the client has no elicitation support. The test retries with that token,
 * which is the two-call fallback the README documents.
 */
async function callConfirmedTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const first = await callTool(token, name, args);
  const confirmationToken = first.result?.structuredContent?.confirmationToken;
  if (typeof confirmationToken !== "string") return first;
  return callTool(token, name, { ...args, confirmationToken });
}

async function legacyMcpPost(
  token: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Host: HOST,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function textOf(body: JsonRpcResponse): string {
  return body.result?.content?.[0]?.text ?? "";
}

async function orgIdFor(userId: string): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT "organizationId" AS organizationId FROM "member" WHERE "userId" = ? LIMIT 1`,
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  if (!row) throw new Error("User has no company membership");
  return row.organizationId;
}

async function resetAuthDatabase(): Promise<void> {
  const tables = [
    "tenant_routing",
    "oauthClientAssertion",
    "oauthConsent",
    "oauthAccessToken",
    "oauthRefreshToken",
    "oauthClientResource",
    "oauthResource",
    "oauthClient",
    "ssoProvider",
    "invitation",
    "member",
    "organization",
    "jwks",
    "verification",
    "account",
    "session",
    "user",
  ];
  await env.DB.exec(tables.map((table) => `DROP TABLE IF EXISTS "${table}";`).join("\n"));
  await env.DB.exec(authSchema);
  // Miniflare's D1 exec does not handle the multi-line statements in this
  // migration, so apply the comment-free statements through a batch instead.
  const tenantStatements = tenantRoutingSchema
    .replace(/^\s*--.*(?:\r?\n|$)/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  await env.DB.batch(
    tenantStatements.map((statement) => env.DB.prepare(statement)),
  );
}

describe("Step 05 OAuth and tenant context", () => {
  beforeAll(async () => {
    await resetAuthDatabase();
  });

  it("challenges unauthenticated /mcp and publishes discovery metadata", async () => {
    const unauthorized = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );
    const challenge = await unauthorized.json() as { error?: { message?: string } };
    expect(challenge.error?.message).toBeTruthy();

    const protectedResource = await exports.default.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource`,
    );
    expect(protectedResource.status).toBe(200);
    const metadata = (await protectedResource.json()) as {
      resource?: string;
      authorization_servers?: string[];
    };
    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
    expect(metadata.authorization_servers).toContain(ORIGIN);

    const protectedResourcePath = await exports.default.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(protectedResourcePath.status).toBe(200);

    const authServer = await exports.default.fetch(
      `${ORIGIN}/.well-known/oauth-authorization-server`,
    );
    expect(authServer.status).toBe(200);
    const authMetadata = (await authServer.json()) as {
      issuer?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
      client_id_metadata_document_supported?: boolean;
    };
    expect(authMetadata.issuer).toBe(ORIGIN);
    expect(authMetadata.authorization_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/authorize`);
    expect(authMetadata.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
    expect(authMetadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(authMetadata.client_id_metadata_document_supported).toBe(true);
  });

  it("accepts the 2025-11-25 initialize handshake used by MCP Inspector", async () => {
    const user = await signUp("Legacy Inspector");
    const clientId = await registerClient();
    const token = await accessToken(user.jar, clientId);

    const initializeId = nextRequestId++;
    const initialize = await legacyMcpPost(
      token,
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "mcp-inspector", version: "2.13.0" },
      },
      initializeId,
    );
    expect(initialize.status).toBe(200);
    const initialized = await readJsonRpc(initialize, initializeId);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result?.protocolVersion).toBe("2025-11-25");

    const listId = nextRequestId++;
    const listed = await legacyMcpPost(token, "tools/list", {}, listId);
    expect(listed.status).toBe(200);
    const listBody = await readJsonRpc(listed, listId);
    expect(listBody.error).toBeUndefined();
    const toolNames = listBody.result?.tools?.map((tool) => tool.name) ?? [];
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "list_company_members",
        "list_my_companies",
        "get_company_settings",
        "update_company_settings",
        "invite_member",
        "remove_member",
        "describe_schema",
        "answer_business_question",
        "compare_designs",
      ]),
    );
  });

  it("allows admins, refuses members, and re-checks the role on every request", async () => {
    const admin = await signUp("Adeel Admin");
    const member = await signUp("Mariam Member");
    const clientId = await registerClient();

    const organizationId = await orgIdFor(admin.userId);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), organizationId, member.userId, "member", now)
      .run();
    await env.DB.prepare(
      `UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?`,
    )
      .bind(organizationId, member.userId)
      .run();

    const adminToken = await accessToken(admin.jar, clientId);
    const memberToken = await accessToken(member.jar, clientId);

    const adminList = await callTool(adminToken, "list_company_members");
    expect(adminList.result?.isError).not.toBe(true);
    const members = adminList.result?.structuredContent?.members as Array<{
      userId: string;
      role: string;
    }>;
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: admin.userId, role: "admin" }),
        expect.objectContaining({ userId: member.userId, role: "member" }),
      ]),
    );

    const memberList = await callTool(memberToken, "list_company_members");
    expect(memberList.result?.isError).toBe(true);
    expect(textOf(memberList)).toBe(
      "403 Forbidden: Admin role required to list company members.",
    );

    await env.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(admin.userId, organizationId)
      .run();

    const demotedList = await callTool(adminToken, "list_company_members");
    expect(demotedList.result?.isError).toBe(true);
    expect(textOf(demotedList)).toContain("403 Forbidden");
  });

  it("invites and removes members through the organization adapter", async () => {
    const admin = await signUp("Inviting Admin");
    const clientId = await registerClient();
    const adminToken = await accessToken(admin.jar, clientId);
    const organizationId = await orgIdFor(admin.userId);

    const companies = await callTool(adminToken, "list_my_companies");
    expect(companies.result?.isError).not.toBe(true);
    const companyList = companies.result?.structuredContent as {
      companies: Array<{ id: string; isActive: boolean }>;
      activeCompanyId: string;
      cacheScope: string;
    };
    expect(companyList.activeCompanyId).toBe(organizationId);
    expect(companyList.companies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: organizationId, isActive: true }),
      ]),
    );
    expect(companyList.cacheScope).toBe("private");

    const invitedEmail = uniqueEmail("invitee");
    const invited = await callTool(adminToken, "invite_member", {
      email: invitedEmail,
      role: "member",
    });
    expect(invited.result?.isError).not.toBe(true);
    const invitation = invited.result?.structuredContent?.invitation as {
      id: string;
      email: string;
      role: string;
      status: string;
    };
    expect(invitation.email).toBe(invitedEmail);
    expect(invitation.role).toBe("member");
    expect(invitation.status).toBe("pending");

    const stored = await env.DB.prepare(
      `SELECT "email" AS email, "role" AS role, "status" AS status
         FROM "invitation" WHERE "id" = ? LIMIT 1`,
    )
      .bind(invitation.id)
      .first<{ email: string; role: string; status: string }>();
    expect(stored).toEqual({
      email: invitedEmail,
      role: "member",
      status: "pending",
    });

    const duplicate = await callTool(adminToken, "invite_member", {
      email: invitedEmail,
      role: "member",
    });
    expect(duplicate.result?.isError).toBe(true);
    expect(textOf(duplicate)).toContain("pending invitation");

    const member = await signUp("Removable Member");
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), organizationId, member.userId, "member", now)
      .run();
    await env.DB.prepare(
      `UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?`,
    )
      .bind(organizationId, member.userId)
      .run();
    const memberToken = await accessToken(member.jar, clientId);

    const memberUpdate = await callTool(memberToken, "update_company_settings", {
      currency: "EUR",
    });
    expect(memberUpdate.result?.isError).toBe(true);
    expect(textOf(memberUpdate)).toBe(
      "403 Forbidden: Admin role required to update company settings.",
    );

    const selfRemoval = await callConfirmedTool(adminToken, "remove_member", {
      email: admin.email,
    });
    expect(selfRemoval.result?.isError).toBe(true);
    expect(textOf(selfRemoval)).toContain("cannot remove your own membership");

    const removed = await callConfirmedTool(adminToken, "remove_member", {
      email: member.email,
    });
    expect(removed.result?.isError).not.toBe(true);
    expect(removed.result?.structuredContent?.removed).toMatchObject({
      userId: member.userId,
      email: member.email,
      role: "member",
    });

    const remaining = await env.DB.prepare(
      `SELECT "id" AS id FROM "member"
        WHERE "userId" = ? AND "organizationId" = ? LIMIT 1`,
    )
      .bind(member.userId, organizationId)
      .first<{ id: string }>();
    expect(remaining).toBeNull();

    const afterRemoval = await callTool(memberToken, "get_company_settings");
    expect(afterRemoval.result).toBeUndefined();
    expect(afterRemoval.error?.message).toContain("membership is no longer active");
  });
});

describe("Step 05 sales tools", () => {
  it("binds every business question to the caller's org_id and never embeds SQL input", async () => {
    for (const question of BUSINESS_QUESTION_IDS) {
      const db = new RecordingDatabase();
      await runBusinessQuestion(db, "org-tenant-a", question);

      expect(db.calls).toHaveLength(1);
      const [call] = db.calls;
      expect(call.params).toEqual(["org-tenant-a"]);
      expect(call.sql).toContain("org_id = $1");
      expect(call.sql).not.toContain("$2");
      expect(call.sql).not.toMatch(/--|;/);
      expect(call.sql.toUpperCase()).not.toContain("DROP");
      expect(call.sql.toUpperCase()).not.toContain("DELETE");
      expect(call.sql.toUpperCase()).not.toContain("INSERT");
      expect(call.sql.toUpperCase()).not.toContain("UPDATE ");
    }
  });

  it("rejects raw SQL, unknown questions, and tenant identifiers in tool input", () => {
    expect(
      businessQuestionInputSchema.safeParse({ question: "top_products" }).success,
    ).toBe(true);

    const rejected = [
      { question: "top_products", sql: "DROP TABLE sales.orders" },
      { question: "top_products", orgId: "another-org" },
      { question: "top_products", organizationId: "another-org" },
      { question: "top_products", userId: "someone-else" },
      { question: "SELECT * FROM sales.orders" },
      { question: "delete_everything" },
      { sql: "SELECT 1" },
    ];
    for (const args of rejected) {
      expect(businessQuestionInputSchema.safeParse(args).success).toBe(false);
    }
  });

  it("executes a fixed question safely and maps numeric results", async () => {
    const db = new RecordingDatabase(() => [
      { month: "2025-12", orders: "4", units: "40", revenue: "12345.67" },
    ]);

    const answer = await runBusinessQuestion(db, "org-a", "monthly_revenue");
    expect(answer.rows).toEqual([
      { month: "2025-12", orders: 4, units: 40, revenue: 12345.67 },
    ]);
    expect(db.calls[0].params).toEqual(["org-a"]);

    const hint = businessAnswerHint("Stockroom Demo");
    expect(hint).toContain("Stockroom Demo");
    expect(hint).toContain("db:seed");
  });

  it("describes the schema and scopes only the row counts to the org", async () => {
    const db = new RecordingDatabase((sql) => {
      if (sql.includes("information_schema.columns")) {
        return [
          {
            table_schema: "sales",
            table_name: "products",
            column_name: "org_id",
            data_type: "text",
            is_nullable: "NO",
            column_default: null,
            ordinal_position: 1,
          },
          {
            table_schema: "sales",
            table_name: "products",
            column_name: "product_id",
            data_type: "text",
            is_nullable: "NO",
            column_default: null,
            ordinal_position: 2,
          },
        ];
      }
      if (sql.includes("pg_constraint")) {
        return [
          {
            table_schema: "sales",
            table_name: "products",
            constraint_name: "products_pkey",
            constraint_type: "p",
            definition: "PRIMARY KEY (org_id, product_id)",
          },
          {
            table_schema: "sales",
            table_name: "products",
            constraint_name: "products_category_fk",
            constraint_type: "f",
            definition:
              "FOREIGN KEY (org_id, category_id) REFERENCES sales.categories(org_id, category_id)",
          },
          {
            table_schema: "sales",
            table_name: "products",
            constraint_name: "products_org_name_key",
            constraint_type: "u",
            definition: "UNIQUE (org_id, name)",
          },
          {
            table_schema: "sales",
            table_name: "products",
            constraint_name: "products_list_price_check",
            constraint_type: "c",
            definition: "CHECK ((list_price >= 0))",
          },
        ];
      }
      if (sql.includes("pg_indexes")) {
        return [
          {
            table_schema: "sales",
            table_name: "products",
            index_name: "products_pkey",
            definition:
              "CREATE UNIQUE INDEX products_pkey ON sales.products USING btree (org_id, product_id)",
          },
        ];
      }
      if (sql.includes("UNION ALL")) {
        return [
          { qualified_name: "sales.products", row_count: "10" },
          { qualified_name: "staging.flat_sales", row_count: "144" },
        ];
      }
      return [];
    });

    const result = await describeSchema(db, "org-a");
    const products = result.tables.find((table) => table.name === "products");
    expect(products?.primaryKey).toEqual(["org_id", "product_id"]);
    expect(products?.foreignKeys[0].referencesTable).toBe("sales.categories");
    expect(products?.foreignKeys[0].columns).toEqual(["org_id", "category_id"]);
    expect(products?.uniqueConstraints[0].columns).toEqual(["org_id", "name"]);
    expect(products?.checkConstraints).toHaveLength(1);
    expect(products?.rowCount).toBe(10);

    const notes = result.notes.join(" ");
    expect(notes).toContain("1NF");
    expect(notes).toContain("2NF");
    expect(notes).toContain("3NF");
    expect(notes).toContain("order_items.unit_price");

    const countCall = db.calls.find((call) => call.sql.includes("UNION ALL"));
    expect(countCall?.params).toEqual(["org-a"]);
    const metadataCalls = db.calls.filter(
      (call) => !call.sql.includes("UNION ALL"),
    );
    for (const call of metadataCalls) {
      expect(call.params).toEqual([]);
    }
  });

  it("compares flat and normalized designs and explains the anomalies", async () => {
    const db = new RecordingDatabase((sql) => {
      if (sql.includes("AS staging_rows")) {
        return [
          {
            staging_rows: "144",
            staging_revenue: "1000",
            normalized_order_items: "148",
            normalized_revenue: "1100",
            normalized_orders: "48",
            normalized_customers: "6",
            normalized_categories: "5",
            normalized_products: "10",
          },
        ];
      }
      if (sql.includes("HAVING count")) {
        return [
          {
            name: "Ayesha Khan",
            cities: "2",
            city_list: "Karachi, Lahore",
          },
        ];
      }
      if (sql.includes("FROM sales.customers")) {
        return [{ name: "Ayesha Khan", city: "Lahore" }];
      }
      return [];
    });

    const result = await compareDesigns(db, "org-a", "Stockroom Demo");
    expect(result.staging).toEqual({ rows: 144, revenue: 1000 });
    expect(result.normalized.orderItems).toBe(148);
    expect(result.differences).toEqual({
      extraOrderItems: 4,
      revenueDifference: 100,
    });
    expect(result.revenueDirection).toBe("higher");
    expect(result.cityDiscrepancies).toEqual([
      {
        name: "Ayesha Khan",
        stagingCities: 2,
        cityList: "Karachi, Lahore",
        normalizedCity: "Lahore",
      },
    ]);
    expect(result.anomalies.map((anomaly) => anomaly.type)).toEqual([
      "update",
      "insert",
      "delete",
      "1NF",
    ]);
    for (const call of db.calls) {
      expect(call.params).toEqual(["org-a"]);
    }
  });
});
