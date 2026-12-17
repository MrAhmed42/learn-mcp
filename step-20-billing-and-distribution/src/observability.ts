import { tracing } from "cloudflare:workers";

/**
 * Step 17 observability helpers.
 *
 * Everything here writes one structured JSON line (no secrets, no tool
 * arguments and no full personal data) and opens a Cloudflare trace span so a
 * single tool call can be followed through Neon, the queues and the Workflow.
 */

export interface ToolCallLog {
  tool: string;
  orgId: string;
  userId: string;
  role: string;
  durationMs: number;
  status: number;
  /** The result category, not the payload: ok, error or denied. */
  outcome: "ok" | "error" | "denied";
  errorType?: string;
  /** Size of the structured result, so a huge payload shows up in the logs. */
  resultBytes?: number;
  confirmation?: "not_required" | "required" | "accepted";
}

function cap(value: string | undefined, max = 128): string {
  return (value ?? "").slice(0, max) || "unknown";
}

function trimLabel(value: string | undefined, max = 64): string {
  return (value ?? "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, max) || "unknown";
}

export function errorTypeOf(error: unknown): string {
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}

/** One searchable line per tool call for Workers Logs. */
export function logToolCall(record: ToolCallLog): void {
  console.log(
    JSON.stringify({
      event: "mcp.tool.call",
      tool: trimLabel(record.tool),
      orgId: cap(record.orgId),
      userId: cap(record.userId),
      role: trimLabel(record.role),
      durationMs: Math.max(0, Math.round(record.durationMs)),
      status: record.status,
      outcome: record.outcome,
      result: record.outcome,
      ...(record.errorType ? { errorType: trimLabel(record.errorType) } : {}),
      ...(record.resultBytes !== undefined && { resultBytes: record.resultBytes }),
      ...(record.confirmation && { confirmation: record.confirmation }),
    }),
  );
}

export function resultBytes(result: unknown): number | undefined {
  if (result === undefined) return undefined;
  try {
    return new TextEncoder().encode(JSON.stringify(result)).length;
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `fn` inside a custom Workers trace span. Cloudflare keeps the span when
 * tracing is enabled and no-ops when it is not, so a test or a local run never
 * fails just because there is no trace collector attached.
 */
export async function withSpan<T>(
  name: string,
  fn: () => T | Promise<T>,
  attributes: Record<string, string | number | boolean> = {},
): Promise<T> {
  let ran = false;
  try {
    return await tracing.enterSpan(name, async (span) => {
      ran = true;
      for (const [key, value] of Object.entries(attributes)) {
        span.setAttribute(key, value);
      }
      try {
        const result = await fn();
        span.setStatus({ code: "ok" });
        return result;
      } catch (error) {
        span.setStatus({ code: "error", message: messageOf(error) });
        throw error;
      }
    });
  } catch (error) {
    // If the span could not be opened, `fn` never ran; run it without a span.
    // If `fn` itself failed, rethrow its error unchanged.
    if (ran) throw error;
    return await fn();
  }
}
