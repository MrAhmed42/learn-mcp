# Tool design comparison

The real tools in `src/server.ts` are the ones the Worker registers. `src/bad-tool-example.ts` is a deliberately bad version kept only for comparison; it is never registered.

## The bad version

`note` is a vague name: it does not say whether it reads, writes or deletes. It has no `title`, no `description` and no annotations, so a host cannot tell whether calling it is safe. Its only argument is `input: z.unknown()`, which gives the model no guidance about required fields or limits, and its handler returns the bare text `ok` or `done` with no note id. One tool also tries to cover several actions, so the model has to guess an undocumented `action` value.

## The good version

- `list_notes`, `get_note`, `create_note` and `delete_note` each do one thing. The names match the actions a sales rep asks for.
- Each description says what the tool returns, when to use it and which sibling tool to use instead. This reduces wrong-tool calls before they happen.
- The schemas enforce real constraints: a category enum, a 1–50 limit, a 1–100 character title, 1–2000 character content and a 1–64 character note id. Invalid calls become actionable errors instead of bad KV writes.
- Read tools declare `readOnlyHint: true`; write tools declare `readOnlyHint: false`, and destructive tools declare `destructiveHint: true`. Every tool has a title. Hosts can auto-approve reads and ask before destructive writes.
- Every tool returns `structuredContent` for clients that understand it and a short text summary for clients that only read text. Created and listed notes include their ids so follow-up calls are possible.
- Missing notes and KV failures return `isError: true` with a next step, such as using `list_notes` to find a valid id, instead of an opaque exception.

## Why this is more reliable

The model sees only the name, title, description, schema and annotations before it calls a tool. Clear, distinct tools make the choice obvious; tight schemas make bad arguments impossible to express; and useful results and errors give the model a valid next move. The bad version leaves all three decisions to chance, so it produces more wrong calls, more retries and less trust with Stockroom's customers.
