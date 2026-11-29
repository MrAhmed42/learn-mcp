import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

type Note = {
  id: string;
  title: string;
  content: string;
  category: string;
  createdAt: string;
  updatedAt: string;
};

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

const NOTE_KEY_PREFIX = "note:";
let nextId = 1;

function toolCallRequest(
  name: string,
  args: Record<string, unknown>,
): [string, RequestInit] {
  const id = nextId++;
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
              name: "step-02-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
  ];
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch(...toolCallRequest(name, args));
  return readJsonRpc(response);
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

function textOf(body: JsonRpcResponse): string {
  return body.result?.content?.[0]?.text ?? "";
}

function noteOf(value: unknown): Note {
  return value as Note;
}

async function clearNotes(): Promise<void> {
  const listed = await env.NOTES.list({ prefix: NOTE_KEY_PREFIX });
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
}

describe("stateless notes MCP tools", () => {
  beforeEach(async () => {
    await clearNotes();
  });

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

  it("creates, lists, reads and deletes a note in KV", async () => {
    const created = await callTool("create_note", {
      title: "Karachi Foods price list",
      content: "Called Ali at Karachi Foods; send the updated price list on Friday.",
      category: "billing",
    });
    expect(created.error).toBeUndefined();
    expect(created.result?.isError).not.toBe(true);
    const note = noteOf(created.result?.structuredContent?.note);
    expect(note.id.length).toBeGreaterThan(0);
    expect(note.title).toBe("Karachi Foods price list");
    expect(note.category).toBe("billing");
    expect(textOf(created)).toContain(note.id);
    expect(await env.NOTES.get(`${NOTE_KEY_PREFIX}${note.id}`)).not.toBeNull();

    const listed = await callTool("list_notes", { category: "billing", limit: 10 });
    expect(listed.result?.isError).not.toBe(true);
    expect(listed.result?.structuredContent?.count).toBe(1);
    expect(listed.result?.structuredContent?.hasMore).toBe(false);
    expect(
      (listed.result?.structuredContent?.notes as Note[]).map((item) => item.id),
    ).toContain(note.id);
    expect(textOf(listed)).toContain("Found 1 note in billing");

    const fetched = await callTool("get_note", { id: note.id });
    expect(fetched.result?.isError).not.toBe(true);
    expect(noteOf(fetched.result?.structuredContent?.note).content).toContain(
      "Called Ali",
    );

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result?.structuredContent?.deleted).toBe(true);
    expect(await env.NOTES.get(`${NOTE_KEY_PREFIX}${note.id}`)).toBeNull();

    const afterDelete = await callTool("list_notes", {});
    expect(afterDelete.result?.structuredContent?.count).toBe(0);
  });

  it("returns recoverable errors for missing notes and invalid input", async () => {
    const missingGet = await callTool("get_note", { id: "does-not-exist" });
    expect(missingGet.result?.isError).toBe(true);
    expect(textOf(missingGet)).toContain("was not found");
    expect(textOf(missingGet)).toContain("Use list_notes");

    const missingDelete = await callTool("delete_note", { id: "does-not-exist" });
    expect(missingDelete.result?.isError).toBe(true);
    expect(textOf(missingDelete)).toContain("nothing was deleted");
    expect(textOf(missingDelete)).toContain("Use list_notes");

    const invalidCreate = await callTool("create_note", {
      title: "   ",
      content: "Valid content",
      category: "billing",
    });
    expect(invalidCreate.result?.isError).toBe(true);
    expect(textOf(invalidCreate)).toContain("Provide a title");

    const invalidId = await callTool("get_note", { id: "" });
    expect(invalidId.result?.isError).toBe(true);
    expect(textOf(invalidId)).toContain("Provide a note id");

    const invalidLimit = await callTool("list_notes", { limit: 51 });
    expect(invalidLimit.result?.isError).toBe(true);
    expect(textOf(invalidLimit)).toContain("Use a limit of 50 or fewer");
  });

  it("handles 20 concurrent create calls against shared KV state", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        callTool("create_note", {
          title: `Concurrent note ${index}`,
          content: `Shared KV payload ${index}`,
          category: index % 2 === 0 ? "support" : "general",
        }),
      ),
    );

    const notes = responses.map((body) => {
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);
      return noteOf(body.result?.structuredContent?.note);
    });
    expect(new Set(notes.map((note) => note.id)).size).toBe(20);

    const listed = await callTool("list_notes", { limit: 50 });
    const listedIds = (listed.result?.structuredContent?.notes as Note[]).map(
      (note) => note.id,
    );
    expect(listed.result?.structuredContent?.count).toBe(20);
    for (const note of notes) {
      expect(listedIds).toContain(note.id);
      expect(await env.NOTES.get(`${NOTE_KEY_PREFIX}${note.id}`)).not.toBeNull();
    }

    const fetched = await Promise.all(
      notes.map((note) => callTool("get_note", { id: note.id })),
    );
    fetched.forEach((body, index) => {
      expect(body.result?.isError).not.toBe(true);
      expect(noteOf(body.result?.structuredContent?.note).title).toBe(
        `Concurrent note ${index}`,
      );
    });
  });
});
