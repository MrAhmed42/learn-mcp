import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createAuth } from "./auth";
import { handleQueueBatch } from "./imports";
import { handleEventsQueueBatch } from "./events";
import { consentPage, homePage, loginPage } from "./pages";
import { withSpan } from "./observability";
import { createServer, type RequestAuth } from "./server";
import { buildAuditRecord, isWrappedTool, logAudit, recordAudit } from "./security";
import { resolveTenant, TenantResolutionError } from "./tenant";

import { parseStripeEvent, verifyStripeSignature } from "./billing";
import { processStripeWebhook } from "./webhook";


// Export the Durable Object class so the `USER_STATE` binding in wrangler.jsonc
// can resolve it and `wrangler types` can type the namespace.
export { UserState } from "./durable-objects/user-state";

export { GenerateSalesReportWorkflow } from "./generate-sales-report-workflow";

const MCP_PATH = "/mcp";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

const handler = createMcpHandler(
  (ctx) => {
    const auth = ctx.authInfo?.extra as
      | (RequestAuth & { mcpServerUrl?: string })
      | undefined;
    if (!auth) {
      throw new Error("The MCP request is missing verified tenant context.");
    }
    return createServer(workerEnv, auth, auth.mcpServerUrl);
  },
  // Inspector and other 2025-era clients use the initialize handshake without
  // the 2026 per-request envelope, so serve that traffic through the SDK's
  // stateless legacy lane instead of rejecting it.
  { route: MCP_PATH, legacy: "stateless" },
);

function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

function withDefaultScheme(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  const host = value.split("/")[0]?.replace(/:\d+$/, "") ?? "";
  return `${isLoopback(host) ? "http" : "https"}://${value}`;
}

function resolveBaseUrl(env: Env, requestUrl: URL): string {
  // `wrangler secret put` stores exactly what was piped in, so a value can pick
  // up surrounding quotes, whitespace or, most commonly, no scheme at all.
  // Normalise what we can and fall back to the request origin so a small config
  // slip cannot take every auth endpoint down with a 500.
  const configured = env.BETTER_AUTH_URL?.trim();
  if (!configured) return requestUrl.origin;

  const unquoted = configured.replace(/^["']+|["']+$/g, "").trim();
  if (!unquoted) return requestUrl.origin;

  const candidate = withDefaultScheme(unquoted);

  try {
    return new URL(candidate).origin;
  } catch {
    console.warn(
      "BETTER_AUTH_URL is not a valid absolute URL; falling back to the request origin.",
    );
    return requestUrl.origin;
  }
}

function resolveSecret(env: Env, requestUrl: URL): string {
  // `wrangler secret put` can leave a trailing newline in the stored value.
  const secret = env.BETTER_AUTH_SECRET?.trim();
  if (secret && secret.length >= 32) {
    return secret;
  }
  if (isLoopback(requestUrl.hostname)) {
    return "local-development-secret-do-not-use-in-production";
  }
  throw new Error(
    "BETTER_AUTH_SECRET is not configured. Set it with `wrangler secret put BETTER_AUTH_SECRET`.",
  );
}

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ")
    ? header.slice("bearer ".length).trim()
    : "";
}

function claimScopes(value: unknown): string[] {
  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function forbiddenResponse(message: string): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    },
    {
      status: 403,
      headers: {
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="${message.replaceAll('"', "'")}"`,
      },
    },
  );
}

async function protectedMcpRequest(
  request: Request,
  env: Env,
  baseUrl: string,
  ctx: ExecutionContext,
): Promise<Response> {
  const auth = createAuth({
    DB: env.DB,
    BETTER_AUTH_SECRET: resolveSecret(env, new URL(request.url)),
    BETTER_AUTH_URL: baseUrl,
  });
  const resource = `${baseUrl}${MCP_PATH}`;

  const secured = requireMcpAuth(
    auth,
    async (incoming, claims) => {
      let tenant: RequestAuth;
      try {
        tenant = await resolveTenant(env, claims);
      } catch (error) {
        const message =
          error instanceof TenantResolutionError
            ? error.code === "invalid_token"
              ? "Forbidden: the access token has no user or company subject."
              : error.code === "membership"
                ? "Forbidden: your company membership is no longer active."
                : "Forbidden: your company is not configured for this server."
            : "Forbidden: your company context could not be resolved.";
        const record = buildAuditRecord({
          orgId:
            typeof claims.org_id === "string"
              ? claims.org_id
              : typeof claims.organizationId === "string"
                ? claims.organizationId
                : "unknown",
          userId: typeof claims.sub === "string" ? claims.sub : "unknown",
          role: "unknown",
          method: incoming.headers.get("Mcp-Method") ?? "unknown",
          tool: incoming.headers.get("Mcp-Name") ?? "unknown",
          status: 403,
          outcome: "denied",
        });
        logAudit(record);
        // The company context was not verified, so do not write into a
        // tenant's KV audit list: a removed member could otherwise flush it.
        return forbiddenResponse(message);
      }

      const authInfo: AuthInfo = {
        token: bearerToken(incoming),
        clientId:
          typeof claims.client_id === "string"
            ? claims.client_id
            : typeof claims.azp === "string"
              ? claims.azp
              : "",
        scopes: claimScopes(claims.scope),
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(resource),
        // mcpServerUrl is the /mcp endpoint URL; Claude derives ui.domain from it.
        extra: {
          ...tenant,
          scopes: claimScopes(claims.scope),
          mcpServerUrl: resource,
        } satisfies RequestAuth & { mcpServerUrl: string },
      };

      const method = incoming.headers.get("Mcp-Method") ?? "unknown";
      const tool = incoming.headers.get("Mcp-Name") ?? "unknown";
      const response = await handler.fetch(incoming, { authInfo });
      // Registered tools audit their own outcome in src/security.ts, including
      // refusals; only transport calls and unknown tools are audited here.
      if (!(method === "tools/call" && isWrappedTool(tool))) {
        ctx.waitUntil(
          recordAudit(env, {
            orgId: tenant.orgId,
            userId: tenant.userId,
            role: tenant.role,
            tier: tenant.tier,
            method,
            tool,
            status: response.status,
            outcome: response.ok ? "ok" : "error",
          }).catch(() => undefined),
        );
      }
      return response;
    },
    { resource, issuer: baseUrl },
  );

  const response = await secured(request);
  if (response.status === 401) {
    logAudit(
      buildAuditRecord({
        orgId: "unknown",
        userId: "unknown",
        role: "unknown",
        method: request.headers.get("Mcp-Method") ?? "unknown",
        tool: request.headers.get("Mcp-Name") ?? "unknown",
        status: 401,
        outcome: "denied",
      }),
    );
  }
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (url.pathname === "/") {
        return withCorsHeaders(homePage());
      }
      if (url.pathname === "/login") {
        return withCorsHeaders(loginPage());
      }
      if (url.pathname === "/consent") {
        return withCorsHeaders(consentPage(url));
      }
      if (url.pathname === MCP_PATH) {
        const baseUrl = resolveBaseUrl(env, url);
        return withCorsHeaders(
          await protectedMcpRequest(request, env, baseUrl, ctx),
        );
      }
      if (url.pathname === "/stripe/webhook" && request.method === "POST") {
        const raw = await request.text();
        const okSig = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), (env as any).STRIPE_WEBHOOK_SECRET);
        if (!okSig) return withCorsHeaders(new Response("Invalid signature", { status: 400 }));
        let event;
        try { event = parseStripeEvent(raw); } catch { return withCorsHeaders(new Response("Invalid payload", { status: 400 })); }
        const result = await processStripeWebhook(env as any, event);
        return withCorsHeaders(Response.json(result));
      }

      if (url.pathname === "/billing/upgrade" && request.method === "GET") {
        const org = url.searchParams.get("org") || "";
        const base = resolveBaseUrl(env, url);
        const body = `<!doctype html><html><body><h1>Stockroom plan upgrade</h1><p>To upgrade, sign in to your Stockroom MCP server and ask to upgrade your company plan. Checkout opens on Stripe's hosted page outside chat.</p><p>Company: ${org.replace(/[^a-zA-Z0-9_-]/g,'')}</p><p>Server: ${base}/mcp</p></body></html>`;
        return withCorsHeaders(new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } }));
      }
      if ((url.pathname === "/billing/success" || url.pathname === "/billing/cancel") && request.method === "GET") {
        const msg = url.pathname.endsWith("success") ? "Payment received. Your plan will update after Stripe confirms the webhook." : "Checkout canceled. No plan change was made.";
        return withCorsHeaders(new Response(`<!doctype html><html><body><h1>Stockroom billing</h1><p>${msg}</p></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } }));
      }
      if (
        url.pathname.startsWith("/api/auth/") ||
        url.pathname.startsWith("/.well-known/")
      ) {
        const baseUrl = resolveBaseUrl(env, url);
        const auth = createAuth({
          DB: env.DB,
          BETTER_AUTH_SECRET: resolveSecret(env, url),
          BETTER_AUTH_URL: baseUrl,
        });
        return withCorsHeaders(await auth.handler(request));
      }
      return withCorsHeaders(new Response("Not found", { status: 404 }));
    } catch (error) {
      // Log the real error for operators, but never echo arbitrary error text
      // (database messages, internal details) back to the caller.
      console.error("Request failed", error);
      const isConfigError =
        error instanceof Error && error.message.includes("BETTER_AUTH_SECRET");
      const message = isConfigError
        ? "Server auth is not configured. Set BETTER_AUTH_SECRET with `wrangler secret put BETTER_AUTH_SECRET`."
        : "Unexpected server error.";
      return withCorsHeaders(
        Response.json({ error: "server_error", message }, { status: 500 }),
      );
    }
  },
  // Queue consumer. This worker consumes only `stockroom-events` (step 15).
  // The `order-imports` consumer remains in step-12's deployed worker.
  async queue(batch, env) {
    await withSpan(
      "queue.consume",
      () =>
        batch.queue === "stockroom-events"
          ? handleEventsQueueBatch(env, batch)
          : handleQueueBatch(env, batch),
      {
        "queue.name": batch.queue,
        "queue.batch_size": batch.messages.length,
      },
    );
  },
} satisfies ExportedHandler<Env>;
