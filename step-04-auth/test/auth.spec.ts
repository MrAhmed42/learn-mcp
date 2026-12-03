import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import authSchema from "../migrations/0001_better_auth.sql?raw";

const ORIGIN = "http://localhost:8788";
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

type Note = {
  id: string;
  title: string;
  content: string;
  category: string;
};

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
    Host: "localhost:8788",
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
              name: "step-04-test",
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

async function legacyMcpPost(
  token: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Host: "localhost:8788",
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

async function clearNotes(): Promise<void> {
  const listed = await env.NOTES.list({ prefix: "org:" });
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
}

async function resetAuthDatabase(): Promise<void> {
  const tables = [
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
}

describe("Step 04 auth", () => {
  beforeAll(async () => {
    await resetAuthDatabase();
  });

  beforeEach(async () => {
    await clearNotes();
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
    expect(listBody.result?.tools?.map((tool) => tool.name)).toContain("list_notes");
  });

  it("signs a user in, creates an admin company, and keeps notes per user", async () => {
    const userA = await signUp("Ayesha Khan");
    const userB = await signUp("Bilal Ahmed");
    const clientId = await registerClient();

    const orgA = await orgIdFor(userA.userId);
    const adminRow = await env.DB.prepare(
      `SELECT "role" AS role FROM "member" WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(userA.userId, orgA)
      .first<{ role: string }>();
    expect(adminRow?.role).toBe("admin");

    const tokenA = await accessToken(userA.jar, clientId);
    const tokenB = await accessToken(userB.jar, clientId);

    const created = await callTool(tokenA, "create_note", {
      title: "Karachi Foods price list",
      content: "Called Ali at Karachi Foods; send the updated price list on Friday.",
      category: "billing",
    });
    expect(created.result?.isError).not.toBe(true);
    const note = created.result?.structuredContent?.note as Note;
    expect(note.id).toBeTruthy();

    const stored = await env.NOTES.get(
      `org:${orgA}:user:${userA.userId}:note:${note.id}`,
    );
    expect(stored).not.toBeNull();

    const listedA = await callTool(tokenA, "list_notes");
    expect(listedA.result?.structuredContent?.count).toBe(1);

    const fetchedA = await callTool(tokenA, "get_note", { id: note.id });
    expect(fetchedA.result?.isError).not.toBe(true);

    const listedB = await callTool(tokenB, "list_notes");
    expect(listedB.result?.structuredContent?.count).toBe(0);

    const fetchedB = await callTool(tokenB, "get_note", { id: note.id });
    expect(fetchedB.result?.isError).toBe(true);
    expect(textOf(fetchedB)).toContain("was not found");

    const resourceB = await mcpCall(tokenB, "resources/read", {
      uri: `note://${note.id}`,
    });
    expect(resourceB.error?.message).toContain("was not found");

    const deletedB = await callTool(tokenB, "delete_note", { id: note.id });
    expect(deletedB.result?.isError).toBe(true);
    expect(await env.NOTES.get(`org:${orgA}:user:${userA.userId}:note:${note.id}`)).not.toBeNull();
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
});
