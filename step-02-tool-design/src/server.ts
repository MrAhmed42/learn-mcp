import {
  McpServer,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { z } from "zod";

export const NOTE_KEY_PREFIX = "note:";

const NOTE_CATEGORIES = ["general", "billing", "onboarding", "support"] as const;

export interface NotesEnv {
  NOTES: KVNamespace;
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

function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function noteKey(id: string): string {
  return `${NOTE_KEY_PREFIX}${id}`;
}

async function readNote(kv: KVNamespace, id: string): Promise<z.infer<typeof noteSchema> | null> {
  const value = await kv.get(noteKey(id));
  if (value === null) return null;
  try {
    return noteSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

async function allNotes(kv: KVNamespace): Promise<z.infer<typeof noteSchema>[]> {
  const listed = await kv.list({ prefix: NOTE_KEY_PREFIX });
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
  return values.filter((note): note is z.infer<typeof noteSchema> => note !== null);
}

export function createServer(env: NotesEnv): McpServer {
  const server = new McpServer({
    name: "stockroom-notes-step-02",
    version: "0.1.0",
  });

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
        const notes = await allNotes(env.NOTES);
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
        const note = await readNote(env.NOTES, id);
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
        await env.NOTES.put(noteKey(note.id), JSON.stringify(note), {
          metadata: { category },
        });
        return {
          content: [{ type: "text", text: `Created note ${note.id}: ${note.title}` }],
          structuredContent: { note },
        };
      } catch {
        return toolError(
          "Could not save the note to the NOTES KV binding. Nothing was stored; check the Worker's KV namespace binding and try again.",
        );
      }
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
      try {
        const note = await readNote(env.NOTES, id);
        if (!note) {
          return toolError(
            `Note "${id}" was not found, so nothing was deleted. Use list_notes to find a valid note id.`,
          );
        }
        await env.NOTES.delete(noteKey(id));
        return {
          content: [{ type: "text", text: `Deleted note ${id}: ${note.title}` }],
          structuredContent: { id, deleted: true },
        };
      } catch {
        return toolError(
          "Could not delete that note from the NOTES KV binding. Try again; if it keeps failing, check the Worker's KV namespace binding.",
        );
      }
    },
  );

  return server;
}
