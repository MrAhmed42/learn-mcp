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

type ResourceItem = {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
};

type PromptItem = {
  name: string;
  description?: string;
  arguments?: Array<{ name: string }>;
};

type PromptMessage = {
  role: string;
  content: { type: string; text?: string };
};

type JsonRpcResponse = {
  id: number;
  jsonrpc: string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    resources?: ResourceItem[];
    resourceTemplates?: Array<{ name: string; uriTemplate: string }>;
    prompts?: PromptItem[];
    messages?: PromptMessage[];
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
  };
  error?: { code?: number; message?: string };
};

const NOTE_KEY_PREFIX = "note:";
let nextId = 1;

function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
): { url: string; init: RequestInit; id: number } {
  const id = nextId++;
  const headers: Record<string, string> = {
    Host: "localhost:8788",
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
    url: "http://localhost:8788/mcp",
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
              name: "step-03-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
  };
}

async function call(
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const { url, init, id } = mcpRequest(method, params);
  const response = await exports.default.fetch(url, init);
  return readJsonRpc(response, id);
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  return call("tools/call", { name, arguments: args });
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
      if (data) {
        try {
          bodies.push(JSON.parse(data) as JsonRpcResponse);
        } catch {
          // Ignore non-JSON SSE keep-alive lines.
        }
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

describe("stateless notes MCP server", () => {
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

  it("exposes notes as resources and the summarize_notes prompt", async () => {
    const content =
      "Called Ali at Karachi Foods; send the updated price list on Friday. Billing follow-up: confirm the invoice.";
    const created = await callTool("create_note", {
      title: "Karachi Foods weekly update",
      content,
      category: "billing",
    });
    const note = noteOf(created.result?.structuredContent?.note);
    const uri = `note://${note.id}`;

    const templates = await call("resources/templates/list");
    expect(templates.error).toBeUndefined();
    expect(templates.result?.resourceTemplates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "note", uriTemplate: "note://{id}" }),
      ]),
    );

    const listed = await call("resources/list");
    expect(listed.error).toBeUndefined();
    expect(listed.result?.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri,
          name: "Karachi Foods weekly update",
          mimeType: "text/plain",
        }),
      ]),
    );
    expect(
      listed.result?.resources?.find((item) => item.uri === uri)?.description,
    ).toContain("billing");

    const read = await call("resources/read", { uri });
    expect(read.error).toBeUndefined();
    const resourceText = read.result?.contents?.[0]?.text ?? "";
    expect(read.result?.contents?.[0]?.uri).toBe(uri);
    expect(resourceText).toContain("Karachi Foods weekly update");
    expect(resourceText).toContain("Category: billing");
    expect(resourceText).toContain("Created: ");
    expect(resourceText).toContain("Updated: ");
    expect(resourceText).toContain(content);

    const prompts = await call("prompts/list");
    expect(prompts.error).toBeUndefined();
    expect(prompts.result?.prompts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "summarize_notes" })]),
    );

    const withoutTag = await call("prompts/get", { name: "summarize_notes" });
    expect(withoutTag.error).toBeUndefined();
    const allMessages = withoutTag.result?.messages ?? [];
    expect(allMessages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(allMessages[0]?.content.text).toContain("executive weekly summary");
    expect(allMessages[0]?.content.text).toContain("Account status");
    expect(allMessages[0]?.content.text).toContain("Key action items");
    expect(allMessages[0]?.content.text).toContain("Billing and support follow-ups");
    expect(allMessages[0]?.content.text).not.toContain('tagged or categorised "');

    const withTag = await call("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "billing" },
    });
    expect(withTag.error).toBeUndefined();
    expect(withTag.result?.messages?.[0]?.content.text).toContain(
      'tagged or categorised "billing"',
    );

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result?.structuredContent?.deleted).toBe(true);

    const afterDelete = await call("resources/read", { uri });
    expect(afterDelete.error?.message).toContain("was not found");
    expect(afterDelete.result).toBeUndefined();

    const resourcesAfterDelete = await call("resources/list");
    expect(
      resourcesAfterDelete.result?.resources?.some((item) => item.uri === uri),
    ).toBe(false);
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
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);
      expect(noteOf(body.result?.structuredContent?.note).title).toBe(
        `Concurrent note ${index}`,
      );
    });

    const resources = await call("resources/list");
    for (const note of notes) {
      expect(resources.result?.resources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ uri: `note://${note.id}` }),
        ]),
      );
    }
  });
});
