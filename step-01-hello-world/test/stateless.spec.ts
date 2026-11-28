import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type JsonRpcResponse = {
  id: number;
  jsonrpc: string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  error?: { message?: string };
};

function toolCallRequest(
  name: string,
  args: Record<string, unknown>,
  id: number,
): [string, RequestInit] {
  return [
    "http://localhost:8788/mcp",
    {
      method: "POST",
      headers: {
        Host: "localhost:8788",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "step-01-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
  ];
}

async function readJsonRpc(response: Response): Promise<JsonRpcResponse> {
  const text = await response.text();
  if (text.includes("data:")) {
    const data = text
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    if (data) {
      return JSON.parse(data) as JsonRpcResponse;
    }
  }
  try {
    return JSON.parse(text) as JsonRpcResponse;
  } catch {
    throw new Error(`Unexpected MCP response (${response.status}): ${text}`);
  }
}

describe("stateless MCP tools", () => {
  it("answers CORS preflight for the MCP Inspector origin", async () => {
    const response = await exports.default.fetch("http://localhost:8788/mcp", {
      method: "OPTIONS",
      headers: {
        Host: "localhost:8788",
        Origin: "http://127.0.0.1:6274",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, accept, mcp-protocol-version",
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET, POST, DELETE, OPTIONS",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
      "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
    );
  });

  it("handles 20 concurrent greet calls without cross-talk", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        exports.default.fetch(...toolCallRequest("greet", { name: `Tester ${index}` }, index + 1)),
      ),
    );
    const bodies = await Promise.all(responses.map(readJsonRpc));

    expect(responses[0]?.headers.get("Access-Control-Allow-Origin")).toBe("*");
    bodies.forEach((body, index) => {
      expect(body.id).toBe(index + 1);
      expect(body.error).toBeUndefined();
      expect(body.result?.structuredContent?.message).toBe(
        `Hello, Tester ${index}! Welcome to Stockroom's sales assistant.`,
      );
    });
  });

  it("returns a readable error for an invalid IANA time zone", async () => {
    const response = await exports.default.fetch(
      ...toolCallRequest("get_time", { timezone: "Not/A_Timezone" }, 99),
    );
    const body = await readJsonRpc(response);

    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("Invalid time zone");
  });
});
