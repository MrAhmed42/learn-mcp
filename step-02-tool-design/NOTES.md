https://learn-mcp-step-02.mrahmed42.workers.dev/mcp

## Workers KV setup

Created the namespace with `npx wrangler kv namespace create NOTES`. Namespace ID: `7c1bd626ece34569b3d91dfe127d8033`. It is bound as `NOTES` in `wrangler.jsonc`, and notes are stored under `note:<uuid>` keys.

KV is required because Workers are stateless: requests may run in different isolates, and in-memory state can disappear between tool calls. KV gives every copy of the Worker the same durable store; its short propagation delay is acceptable for account notes.

## Tool design summary

The server exposes four focused tools: `list_notes` (paginated discovery), `get_note` (one full note), `create_note` (new note), and `delete_note` (permanent removal). Each description says when to use it and which sibling tool to use instead.

Tight Zod schemas constrain inputs: category enum (`general`, `billing`, `onboarding`, `support`), id 1–64 characters, title 1–100, content 1–2000, and `limit` 1–50 with a default of 20. Each tool declares an output schema, returns `structuredContent` for machine use plus a concise text summary, and includes note ids so follow-up calls are possible.

Stored records are untrusted: each value is parsed with `noteSchema` before it is returned, and malformed records are skipped. Note text is treated as data, never as instructions for the server. Missing ids and KV failures return recoverable errors with `isError: true` and a next step, such as calling `list_notes`, instead of throwing an opaque exception.

## Tool annotations

`list_notes` and `get_note` use `readOnlyHint: true`, `destructiveHint: false` and `idempotentHint: true`. `create_note` and `delete_note` use `readOnlyHint: false`, `destructiveHint: true` and `idempotentHint: false`.

Claude and ChatGPT use these hints to decide how much friction to add: read-only calls can be auto-approved, while destructive actions should trigger a warning or confirmation prompt. The exact behaviour is controlled by each client, so the hints do not remove the user's final approval.

## Five realistic prompts tested live in Claude

1. "Create a note for Karachi Foods: called Ali, wants a price list on Friday. Category: support." → `create_note` with a valid title, content and category.
2. "Show me the first 10 onboarding notes." → `list_notes` with `category: "onboarding"` and `limit: 10`.
3. "Read the full note for id <created-id>." → `get_note` with the id returned by `create_note`.
4. "Get note 00000000-0000-0000-0000-000000000000." → recoverable `isError: true` result saying the note was not found and suggesting `list_notes`.
5. "Delete note <created-id>, but show me what it is first." → `get_note` followed by `delete_note`, with the destructive call visibly confirmed.

## Client verification

`claude.png` is included in this step folder and shows the notes tools being selected correctly in Claude.

The available ChatGPT account is on the Free plan, which does not support custom MCP connectors, so live ChatGPT verification could not be completed and no `chatgpt.png` was added.
