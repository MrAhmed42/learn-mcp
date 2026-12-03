import {
  McpServer,
  ResourceTemplate,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { z } from "zod";

const NOTE_CATEGORIES = ["general", "billing", "onboarding", "support"] as const;

export interface NotesEnv {
  NOTES: KVNamespace;
  DB: D1Database;
}

export interface RequestAuth {
  userId: string;
  organizationId: string;
  organizationName: string;
  role: string;
}

type Note = z.infer<typeof noteSchema>;

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
}

const idSchema = z
  .string()
  .trim()
  .min(1, "Provide a note id with at least one character. Use list_notes to find valid ids.")
  .max(64, "Keep the note id under 64 characters. Use list_notes to find valid ids.")
  .describe("The id returned by create_note or list_notes. Maximum 64 characters.");

const categorySchema = z
  .enum(NOTE_CATEGORIES)
  .describe("One of general, billing, onboarding, or support.");

const noteSchema = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  category: categorySchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

const listNotesInputSchema = z.object({
  category: categorySchema
    .optional()
    .describe("Return only notes in this category. Omit to return every category."),
  limit: z
    .number()
    .int()
    .min(1, "Use a limit of at least 1.")
    .max(50, "Use a limit of 50 or fewer; larger lists are truncated.")
    .optional()
    .describe("Maximum notes to return, from 1 to 50. Defaults to 20."),
});

const listNotesOutputSchema = z.object({
  notes: z.array(noteSchema),
  count: z.number().int(),
  hasMore: z.boolean(),
});

const getNoteInputSchema = z.object({ id: idSchema });
const getNoteOutputSchema = z.object({ note: noteSchema });

const createNoteInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "Provide a title with at least one character.")
    .max(100, "Keep the title under 100 characters.")
    .describe("Short subject for the note, such as 'Karachi Foods price list'."),
  content: z
    .string()
    .trim()
    .min(1, "Provide note content with at least one character.")
    .max(2000, "Keep the note content under 2000 characters.")
    .describe("What the sales rep needs to remember about the account."),
  category: categorySchema,
});

const createNoteOutputSchema = z.object({ note: noteSchema });

const deleteNoteInputSchema = z.object({ id: idSchema });
const deleteNoteOutputSchema = z.object({
  id: z.string(),
  deleted: z.boolean(),
});

const summarizeNotesArgsSchema = z.object({
  tag: z
    .string()
    .trim()
    .min(1, "Provide a tag with at least one character, or omit it.")
    .max(40, "Keep the tag under 40 characters.")
    .optional()
    .describe("Optional category or tag, such as billing, to limit the summary."),
});

const listCompanyMembersOutputSchema = z.object({
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
    }),
  ),
  count: z.number().int(),
});

function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function notePrefix(auth: RequestAuth): string {
  return `org:${auth.organizationId}:user:${auth.userId}:note:`;
}

function noteKey(auth: RequestAuth, id: string): string {
  return `${notePrefix(auth)}${id}`;
}

function formatNote(note: Note): string {
  return [
    `# ${note.title}`,
    "",
    `Category: ${note.category}`,
    `Created: ${note.createdAt}`,
    `Updated: ${note.updatedAt}`,
    "",
    note.content,
    "",
  ].join("\n");
}

async function readNote(
  kv: KVNamespace,
  auth: RequestAuth,
  id: string,
): Promise<Note | null> {
  const value = await kv.get(noteKey(auth, id));
  if (value === null) return null;
  try {
    return noteSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

async function allNotes(kv: KVNamespace, auth: RequestAuth): Promise<Note[]> {
  const listed = await kv.list({ prefix: notePrefix(auth) });
  const values = await Promise.all(
    listed.keys.map(async (key) => {
      const value = await kv.get(key.name);
      if (value === null) return null;
      try {
        return noteSchema.parse(JSON.parse(value));
      } catch {
        return null;
      }
    }),
  );
  return values.filter((note): note is Note => note !== null);
}

export function createServer(env: NotesEnv, auth: RequestAuth): McpServer {
  const server = new McpServer({
    name: "stockroom-notes-step-04",
    version: "0.1.0",
  });

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await allNotes(env.NOTES, auth);
        return {
          resources: notes.map((note) => ({
            uri: `note://${note.id}`,
            name: note.title,
            description: `Stockroom account note in ${note.category}. Created ${note.createdAt}.`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Stockroom account notes",
      description:
        "A saved Stockroom account note, addressed as note://{id}. Use list notes to discover ids, then attach a note here.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!id) {
        throw new Error("A note id is required to read a note resource. Use note://<id>.");
      }
      const note = await readNote(env.NOTES, auth, id);
      if (!note) {
        throw new Error(
          `Note "${id}" was not found. Use resources/list or list_notes to find a valid note id.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNote(note),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Stockroom notes",
      description:
        "Produce an executive weekly summary of saved Stockroom account notes, optionally limited to one tag or category.",
      argsSchema: summarizeNotesArgsSchema,
    },
    ({ tag }) => {
      const scope = tag
        ? ` Limit the summary to notes tagged or categorised "${tag}".`
        : " Cover every available note.";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Prepare an executive weekly summary of Stockroom account notes.${scope} ` +
                "Inspect the available notes resources (note:// URIs) or call list_notes and get_note to gather the full text before writing; do not invent details. " +
                "Group the result under Account status, Key action items, and Billing and support follow-ups. Keep it concise enough for a manager to read at a glance.",
            },
          },
          {
            role: "assistant",
            content: {
              type: "text",
              text: "I will review the relevant notes and build the weekly summary under those three headings.",
            },
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists saved Stockroom account notes, newest first, with an optional category filter. Use this to discover note ids or see what was recorded; use get_note with a specific id for the full note, and create_note to record a new one.",
      inputSchema: listNotesInputSchema,
      outputSchema: listNotesOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit }) => {
      try {
        const pageSize = limit ?? 20;
        const notes = await allNotes(env.NOTES, auth);
        const matching = category
          ? notes.filter((note) => note.category === category)
          : notes;
        matching.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
        const page = matching.slice(0, pageSize);
        const structuredContent = {
          notes: page,
          count: page.length,
          hasMore: matching.length > page.length,
        };

        return {
          content: [
            {
              type: "text",
              text: `Found ${page.length} note${page.length === 1 ? "" : "s"}${category ? ` in ${category}` : ""}.${structuredContent.hasMore ? ` Showing the first ${pageSize}.` : ""} Use get_note with an id to read one in full.`,
            },
          ],
          structuredContent,
        };
      } catch {
        return toolError(
          "Could not read notes from the NOTES KV binding. Try again; if it keeps failing, check the Worker's KV namespace binding.",
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one account note",
      description:
        "Returns the full title, content and category of one Stockroom account note by its id. Use this after list_notes gives you an id; use list_notes if you do not have an id, or create_note to add a new note.",
      inputSchema: getNoteInputSchema,
      outputSchema: getNoteOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const note = await readNote(env.NOTES, auth, id);
        if (!note) {
          return toolError(
            `Note "${id}" was not found. Use list_notes to find a valid note id, or create_note if the note does not exist yet.`,
          );
        }

        return {
          content: [
            { type: "text", text: `Note ${note.id} (${note.category}): ${note.title}` },
          ],
          structuredContent: { note },
        };
      } catch {
        return toolError(
          "Could not read that note from the NOTES KV binding. Try again; if it keeps failing, check the Worker's KV namespace binding.",
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Saves a new Stockroom account note with a title, content and category. Use this when the user asks to record something for later; use list_notes to find existing notes and get_note to read one.",
      inputSchema: createNoteInputSchema,
      outputSchema: createNoteOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, content, category }) => {
      const now = new Date().toISOString();
      const note = {
        id: crypto.randomUUID(),
        title,
        content,
        category,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await env.NOTES.put(noteKey(auth, note.id), JSON.stringify(note), {
          metadata: { category },
        });
      } catch {
        return toolError(
          "Could not save the note to the NOTES KV binding. Nothing was stored; check the Worker's KV namespace binding and try again.",
        );
      }

      server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Created note ${note.id}: ${note.title}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently deletes one Stockroom account note by its id. Use this only when the user asks to remove a note; use get_note to check what an id refers to first.",
      inputSchema: deleteNoteInputSchema,
      outputSchema: deleteNoteOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note;
      try {
        const found = await readNote(env.NOTES, auth, id);
        if (!found) {
          return toolError(
            `Note "${id}" was not found, so nothing was deleted. Use list_notes to find a valid note id.`,
          );
        }
        note = found;
        await env.NOTES.delete(noteKey(auth, id));
      } catch {
        return toolError(
          "Could not delete that note from the NOTES KV binding. Try again; if it keeps failing, check the Worker's KV namespace binding.",
        );
      }

      server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}: ${note.title}` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company with their roles. Admin only; members receive a 403-style error.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (auth.role !== "admin") {
        return toolError(
          "403 Forbidden: Admin role required to list company members.",
        );
      }

      try {
        const result = await env.DB.prepare(
          `SELECT u."id" AS userId, u."name" AS name, u."email" AS email,
                  m."role" AS role
             FROM "member" m
             JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?
            ORDER BY u."name" ASC`,
        )
          .bind(auth.organizationId)
          .all<MemberRow>();

        const members = result.results.map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          role: row.role,
        }));

        return {
          content: [
            {
              type: "text",
              text: `Found ${members.length} member${members.length === 1 ? "" : "s"} in ${auth.organizationName}.`,
            },
          ],
          structuredContent: { members, count: members.length },
        };
      } catch {
        return toolError(
          "Could not read company members from the DB binding. Try again; if it keeps failing, check the Worker's D1 binding.",
        );
      }
    },
  );

  return server;
}
