https://learn-mcp-step-03.mrahmed42.workers.dev/mcp

# Step 03 notes

This step extends the Step 02 notes server with all three MCP primitives: model-controlled tools, application/user-controlled resources, and user-controlled prompts. The deployed endpoint above is the `/mcp` URL used for verification.

## 1. Three MCP primitives and their controllers

| Primitive | What this server exposes | Who chooses it | Purpose |
| --- | --- | --- | --- |
| Tools | `list_notes`, `get_note`, `create_note`, `delete_note` | The model/agent | Perform discovery, reads and writes during a conversation. |
| Resources | A `note` resource template, `note://{id}`, served through `resources/list`, `resources/templates/list` and `resources/read` | The host application or the user | Offer saved notes as addressable context that can be attached deliberately. |
| Prompts | `summarize_notes`, with an optional `tag` argument, served through `prompts/list` and `prompts/get` | The user | Provide a reusable message template the user explicitly selects. |

### Tools: model-controlled actions

- `list_notes` returns a paginated list of notes, with optional category filtering and note ids for follow-up calls.
- `get_note` returns the full record for one known note id.
- `create_note` saves a new note in Workers KV.
- `delete_note` permanently removes one note after checking that it exists.

The model decides when to call each tool based on the user's request and the tool descriptions. Inputs remain tightly validated with Zod, outputs include `structuredContent` plus a short text summary, and errors remain recoverable instead of throwing opaque exceptions. `list_notes` and `get_note` are read-only and idempotent; `create_note` and `delete_note` are writes and are annotated as destructive.

### Resources: application/user-controlled context

`registerResource("note", new ResourceTemplate("note://{id}", ...))` defines the URI pattern. The template's list callback reads KV and publishes one concrete `note://<id>` resource per saved note, with the note title as its name and `text/plain` as its MIME type. `resources/read` on one of those URIs returns the formatted note, including its title, category, timestamps and content.

The model does not decide to fetch these resources on its own. A client or user chooses which note URI to attach, then `resources/read` supplies the text. Later steps reuse this same resource mechanism for widget URIs (`ui://`) and skill URIs (`skill://`).

### Prompts: user-controlled reusable templates

`summarize_notes` is registered with `registerPrompt`, appears in `prompts/list`, and is retrieved with `prompts/get`. Its optional `tag` argument limits the summary to one category or tag. The returned messages tell the model to inspect the available `note://` resources or call `list_notes` and `get_note`, then write a concise executive summary under **Account status**, **Key action items**, and **Billing and support follow-ups**.

A prompt is not an action: `prompts/get` only returns messages. The user selects the template deliberately, often from a menu, and supplies arguments before the model works on the resulting request.

## 2. Feature classification and tradeoffs

| Feature | Classification | Why this classification fits | Tradeoff |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model needs to discover note ids as part of a larger task; it is read-only and returns structured data. | A user cannot attach a list as a stable URI, and a client menu is not involved. |
| `get_note` | Tool | The model follows up on an id from `list_notes` or `create_note`; structured output is easy to chain. | A resource is better when the user deliberately attaches one known note. The tool is retained as a broadly supported fallback and discovery path. |
| `create_note` | Tool | It performs a write and changes KV; resources are read-only and cannot express this action. | The model chooses when to call it, so clear descriptions and annotations matter. |
| `delete_note` | Tool | It permanently removes a note and needs an explicit model-initiated call with a validated id. | It must stay a tool rather than a resource because it is destructive. |
| Each saved note | Resource | A note has a stable address, `note://<id>`, and is useful as explicit context the user attaches. | Client support for resource pickers and dynamic resource templates is uneven. |
| `summarize_notes` | Prompt | It is a repeatable, user-chosen instruction template rather than a data lookup or a server action. | Prompt UI support varies, and the procedure is better served by a skill in Step 10. |

**Read-only tools versus resources.** Both can return the same note text, but control is different. A read-only tool is right when the model should decide to fetch data while solving a task; it also gives us structured content, pagination and predictable behaviour in almost every MCP client. A resource is right when the user or host decides to attach a specific, addressable piece of context. Resources also expose `resources/list`, templates and list-changed notifications. In this step the notes remain available as tools as well as resources so that clients without a usable resource picker still work.

**What could move.** `summarize_notes` should move to an MCP Skill in Step 10: the weekly-summary procedure is reusable know-how, not something most users need to pick manually every session. `get_note` could become resource-only in a client where resource attachment is fully supported, but keeping it as a tool preserves discovery and a standard fallback. `list_notes` and the two write tools should remain tools because discovery and state changes are model-driven actions.

## 3. Why MCP prompts are rarely used versus MCP skills

Prompts are still part of the MCP specification, but they have mostly fallen out of use. Skills are now the usual way to ship reusable procedures over MCP.

| Dimension | MCP prompt (`summarize_notes`) | MCP Skill (Step 10) |
| --- | --- | --- |
| Who picks it | The user explicitly selects the prompt, for example from a menu, and supplies any arguments. | The model/agent dynamically decides that the skill is relevant and loads it. |
| When it loads | Up front, through a manual invocation that injects the prompt messages into the conversation. | Progressively and on demand: the agent sees a short description first, then reads the full `skill://` resource only when needed. |
| User experience | Feels like a slash command or template the person must know to choose. | Feels like the agent naturally acquiring the procedure when the task calls for it. |
| Client consistency | Depends on each client exposing a usable prompt list/menu and argument form. | Works as ordinary resource discovery and reading, so it does not depend on a dedicated prompt UI; progressive loading also keeps context small. |
| Best use here | A small teaching example of the prompt primitive. | The durable home for the weekly-summary instructions and other reusable Stockroom procedures. |

This is why `summarize_notes` is deliberately small in Step 03 and is expected to move to a skill in Step 10.

## 4. List-changed notifications and stateless Worker limitations

`server.sendResourceListChanged()` is called in two places:

- In `create_note`, after the KV write succeeds and before the tool result is returned.
- In `delete_note`, after the KV delete succeeds and before the tool result is returned.

This emits an `notifications/resources/list_changed` message, telling a listening client to call `resources/list` again because the set of `note://` URIs has changed. It does not send the note content and it is not a durable event log.

The Worker is stateless: `createMcpHandler` creates a fresh MCP server for each request, and tool calls normally arrive as standalone POST requests. The notification can only reach a client that is holding an active SSE/GET listen stream on the same MCP handler/transport at the moment it is emitted. There is no persistent session, no stored notification and no replay for a client that connects later, so a client with no open listen stream simply will not refresh its resource list from this signal.

That limitation is acceptable for this step. Workers KV remains the source of truth; the next `resources/list` or `resources/read` sees the current notes even if the list-changed notification was missed. The notification is a best-effort UI hint, not the mechanism that keeps data correct.

## 5. Client support and verification guide

### claude.ai and Claude Desktop

- The deployed `/mcp` URL was added as a custom connector.
- `summarize_notes` appears under **+ → Plugins → Stockroom Step 03** and can be selected there, with an optional `tag` value.
- `claude.png` shows the note resource being attached/used and the prompt being run in Claude.
- `resources/list` returns concrete `note://<id>` URIs at the protocol level, but the dynamic `ResourceTemplate` pattern `note://{id}` is not directly listed as an attachable item in the Claude web attachment picker. The note tools remain the practical path for model-driven reads, and MCP Inspector is the direct way to inspect the raw URIs.

### ChatGPT

- The available ChatGPT account is on the Free plan, which does not support adding custom MCP connectors, so a native ChatGPT connector test was not possible.
- Resource and prompt UI support also varies across ChatGPT plans and client versions today, so ChatGPT cannot be treated as a reliable place to see `note://{id}` or slash-style prompts.
- `chatgpt.png` therefore records the MCP Inspector fallback against the live endpoint, as allowed by the Step 03 submission checklist.

### MCP Inspector fallback

Inspector was run against the deployed endpoint with:

```bash
npx @modelcontextprotocol/inspector https://learn-mcp-step-03.mrahmed42.workers.dev/mcp
```

After connecting with **Streamable HTTP**, the following were verified directly:

1. `resources/templates/list` exposes the `note://{id}` template.
2. `resources/list` returns concrete `note://<id>` resources with note titles and `text/plain` MIME types.
3. `resources/read` with a real `note://<id>` URI returns the formatted note text.
4. `prompts/list` shows `summarize_notes`, and `prompts/get` returns the summary messages both without a tag and with a tag such as `billing`.
5. Creating or deleting a note changes the result of `resources/list`, confirming that resource discovery reads current KV state.

The Inspector evidence is saved as `chatgpt.png` in this step folder.
