import { describe, expect, it } from "vitest";
import type { ServerContext } from "@modelcontextprotocol/server";
import {
  MAX_TOOL_INPUT_BYTES,
  appendAuditEntry,
  buildAuditRecord,
  confirmationRequired,
  confirmationSummary,
  confirmationWord,
  createConfirmationCodec,
  effectiveScopes,
  hasExplicitMcpScopes,
  hashToolArgs,
  inputWithinLimit,
  markToolResultUntrusted,
  redactSecrets,
  requiredScopeForTool,
  scopeAllows,
  scopesForRole,
  type AuditRecord,
  type ConfirmationPayload,
  type SecurityEnv,
} from "../../src/security";

function ctxFor(orgId: string, userId: string): ServerContext {
  return {
    http: { authInfo: { extra: { orgId, userId } } },
    mcpReq: {},
  } as unknown as ServerContext;
}

function codec(env: SecurityEnv = { BETTER_AUTH_SECRET: "a".repeat(40) }) {
  return createConfirmationCodec(env);
}

function payload(orgId = "org-a", userId = "user-1"): ConfirmationPayload {
  return {
    version: 1,
    orgId,
    userId,
    tool: "clear_draft",
    argsHash: "hash",
  };
}

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
    } as unknown as KVNamespace,
  };
}

describe("tool scope policy", () => {
  it("classifies read, write, admin and event tools", () => {
    expect(requiredScopeForTool("answer_business_question")).toBe("stockroom:read");
    expect(requiredScopeForTool("create_order")).toBe("stockroom:write");
    expect(requiredScopeForTool("generate_sales_report")).toBe("stockroom:write");
    expect(requiredScopeForTool("remove_member")).toBe("stockroom:admin");
    expect(requiredScopeForTool("approve_report")).toBe("stockroom:admin");
    expect(requiredScopeForTool("list_recent_events")).toBe("stockroom:events");
    expect(requiredScopeForTool("a_new_tool")).toBe("stockroom:read");
  });

  it("lets a read token read but not write or administer", () => {
    expect(scopeAllows(["stockroom:read"], "stockroom:read")).toBe(true);
    expect(scopeAllows(["stockroom:read"], "stockroom:write")).toBe(false);
    expect(scopeAllows(["stockroom:read"], "stockroom:admin")).toBe(false);
  });

  it("lets write imply read and admin imply everything", () => {
    expect(scopeAllows(["stockroom:write"], "stockroom:read")).toBe(true);
    expect(scopeAllows(["stockroom:admin"], "stockroom:write")).toBe(true);
    expect(scopeAllows(["stockroom:admin"], "stockroom:events")).toBe(true);
  });

  it("narrows explicit token scopes to the role ceiling", () => {
    expect(effectiveScopes(["stockroom:read"], "admin")).toEqual(["stockroom:read"]);
    expect(effectiveScopes(["stockroom:admin"], "member")).toEqual([]);
    expect(effectiveScopes(undefined, "member")).toEqual(scopesForRole("member"));
    expect(hasExplicitMcpScopes(["openid", "profile"])).toBe(false);
    expect(hasExplicitMcpScopes(["stockroom:read"])).toBe(true);
  });
});

describe("confirmation policy", () => {
  it("requires a confirmation by default and can be turned off for tests", () => {
    expect(confirmationRequired({})).toBe(true);
    expect(confirmationRequired({ REQUIRE_CONFIRMATIONS: "TRUE" })).toBe(true);
    expect(confirmationRequired({ REQUIRE_CONFIRMATIONS: "false" })).toBe(false);
  });

  it("names the exact word a person must type", () => {
    expect(confirmationWord("clear_draft")).toBe("CLEAR");
    expect(confirmationWord("remove_member")).toBe("REMOVE");
    expect(confirmationWord("add_policy_document")).toBe("REPLACE");
    expect(confirmationWord("create_order")).toBeUndefined();
    expect(
      confirmationSummary("remove_member", { email: "a@example.com" }, "org-a"),
    ).toContain("a@example.com");
    expect(
      confirmationSummary("clear_draft", {}, "org-a"),
    ).toContain("Type CLEAR");
  });

  it("seals, binds and rejects tampered or replayed state", async () => {
    const c = codec();
    const a = ctxFor("org-a", "user-1");
    const b = ctxFor("org-b", "user-1");
    const sealed = await c.mint(payload(), a);
    await expect(c.verify(sealed, a)).resolves.toMatchObject(payload());
    await expect(c.verify(sealed, b)).rejects.toThrow();
    const tampered = `${sealed[0] === "A" ? "B" : "A"}${sealed.slice(1)}`;
    await expect(c.verify(tampered, a)).rejects.toThrow();
    await expect(c.verify("not-a-token", a)).rejects.toThrow();
  });

  it("hashes arguments stably and ignores the confirmation token", async () => {
    const first = await hashToolArgs({ b: 2, a: 1 });
    const second = await hashToolArgs({ a: 1, b: 2, confirmationToken: "x" });
    const different = await hashToolArgs({ a: 1, b: 3 });
    expect(first).toBe(second);
    expect(first).not.toBe(different);
  });
});

describe("input and output hardening", () => {
  it("rejects oversized inputs and accepts normal ones", () => {
    expect(inputWithinLimit({ question: "top_customers" })).toBe(true);
    expect(
      inputWithinLimit({ pad: "x".repeat(MAX_TOOL_INPUT_BYTES + 1) }),
    ).toBe(false);
  });

  it("marks tool results as untrusted data exactly once", () => {
    const result = {
      content: [{ type: "text" as const, text: "Acme" }],
    };
    const marked = markToolResultUntrusted(result) as {
      content: Array<{ type: string; text: string }>;
      _meta: Record<string, unknown>;
    };
    expect(marked.content).toHaveLength(2);
    expect(marked.content[1]?.text).toMatch(/untrusted company data/i);
    expect(marked._meta["stockroom/untrusted"]).toBe(true);
    const again = markToolResultUntrusted(marked) as typeof marked;
    expect(again.content).toHaveLength(2);
  });

  it("does not mark input-required or task results", () => {
    expect(
      markToolResultUntrusted({ resultType: "input_required", requestState: "x" }),
    ).toEqual({ resultType: "input_required", requestState: "x" });
    expect(markToolResultUntrusted({ resultType: "task", task: {} })).toEqual({
      resultType: "task",
      task: {},
    });
  });

  it("redacts configured secrets from log text", () => {
    const text = "failed with key sk-abcdef123456 and Bearer abc";
    expect(
      redactSecrets(text, ["sk-abcdef123456", undefined, ""]),
    ).toBe("failed with key [redacted] and Bearer abc");
  });
});

describe("audit log", () => {
  it("builds a record with no arguments or secrets", () => {
    const record = buildAuditRecord({
      orgId: "org-a",
      userId: "user-1",
      role: "admin",
      tier: "shared",
      method: "tools/call",
      tool: "create_order",
      status: 200,
      outcome: "ok",
      now: new Date("2026-12-12T00:00:00Z"),
    });
    expect(record).toMatchObject({
      at: "2026-12-12T00:00:00.000Z",
      orgId: "org-a",
      userId: "user-1",
      role: "admin",
      tier: "shared",
      method: "tools/call",
      tool: "create_order",
      status: 200,
      outcome: "ok",
    });
    expect(JSON.stringify(record)).not.toMatch(/arguments|token|secret/i);
  });

  it("keeps a bounded per-company list and survives corrupt data", async () => {
    const { kv, store } = fakeKv();
    const base: AuditRecord = buildAuditRecord({
      orgId: "org-a",
      userId: "user-1",
      role: "member",
      method: "tools/call",
      tool: "list_orders",
      status: 200,
      outcome: "ok",
    });
    for (let index = 0; index < 5; index += 1) {
      await appendAuditEntry(kv, { ...base, tool: `tool_${index}` }, 3);
    }
    const saved = JSON.parse(store.get("org:org-a:audit:recent") ?? "[]") as AuditRecord[];
    expect(saved).toHaveLength(3);
    expect(saved.map((entry) => entry.tool)).toEqual(["tool_4", "tool_3", "tool_2"]);

    store.set("org:org-b:audit:recent", "{not json");
    await expect(
      appendAuditEntry(kv, { ...base, orgId: "org-b" }),
    ).resolves.toBeUndefined();
  });
});
