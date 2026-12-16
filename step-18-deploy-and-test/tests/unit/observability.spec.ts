import { describe, expect, it, vi } from "vitest";
import {
  errorTypeOf,
  logToolCall,
  resultBytes,
  withSpan,
} from "../../src/observability";

describe("structured tool-call logging", () => {
  it("writes one JSON line with timing and result, not tool arguments", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    logToolCall({
      tool: "create_order",
      orgId: "org-a",
      userId: "user-1",
      role: "admin",
      durationMs: 12.7,
      status: 200,
      outcome: "ok",
      resultBytes: 42,
    });

    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      event: "mcp.tool.call",
      tool: "create_order",
      orgId: "org-a",
      userId: "user-1",
      role: "admin",
      durationMs: 13,
      status: 200,
      outcome: "ok",
      result: "ok",
      resultBytes: 42,
    });
    expect(JSON.stringify(line)).not.toMatch(/arguments|token|secret/i);
    log.mockRestore();
  });

  it("includes an error type but never a stack or message", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    logToolCall({
      tool: "submit_draft",
      orgId: "org-a",
      userId: "user-1",
      role: "member",
      durationMs: 5,
      status: 500,
      outcome: "error",
      errorType: "TypeError",
    });

    const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line.errorType).toBe("TypeError");
    expect(line).not.toHaveProperty("stack");
    expect(line).not.toHaveProperty("message");
    log.mockRestore();
  });
});

describe("observability helpers", () => {
  it("classifies error types and sizes results", () => {
    expect(errorTypeOf(new TypeError("no"))).toBe("TypeError");
    expect(errorTypeOf("plain")).toBe("string");
    expect(resultBytes({ ok: true })).toBeGreaterThan(0);
    expect(resultBytes(undefined)).toBeUndefined();
  });

  it("runs inside a trace span and propagates failures", async () => {
    await expect(withSpan("test.ok", async () => 7)).resolves.toBe(7);
    await expect(
      withSpan("test.fail", async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
  });
});
