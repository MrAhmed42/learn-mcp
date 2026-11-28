https://learn-mcp-step-01.mrahmed42.workers.dev/mcp

# Step 01 notes

## Review outcome

Reviewed the project files in this folder (source, config, tests, generated types and screenshots; excluding `node_modules/` and `.wrangler/`) against the Step 01 README and the build-mcp-server pre-submission checklist. No blocking issues found.

- `src/index.ts:11` creates the stateless `createMcpHandler` once at module level with the endpoint `/mcp`; it does not create a module-level `McpServer`.
- No secrets, tokens, account IDs, `.dev.vars` or hard-coded credentials are present; `Env` is empty and this step needs no environment variables.
- Both tools have short names, accurate descriptions and a `title`; `greet` and `get_time` declare `readOnlyHint: true` and `destructiveHint: false`, with `idempotentHint` set appropriately for a constant greeting versus the current time.
- Inputs and outputs use tight Zod schemas: `name` and `timezone` are trimmed and length-limited, and an invalid IANA time zone returns a readable error instead of a generic failure.
- Dependencies are pinned, TypeScript is strict with `noEmit`, `moduleResolution: "bundler"` and `isolatedModules`, and `wrangler.jsonc` uses the required Worker name, current compatibility date and no `nodejs_compat` flag.
- Verification run locally: `npm test` passed 3/3 tests and `npm run typecheck` passed.

## 1. Why a module-level McpServer would break concurrent/stateless requests

A Cloudflare Worker module is loaded once per isolate, so an object created at module scope is shared by every request that lands on that isolate. An `McpServer` is request-scoped: it holds the tool registrations and the transport/message state for one exchange with one client. If a single instance were reused, concurrent requests could overwrite or observe each other's request context, so one caller could receive another caller's data or response state. The 2026-07-28 MCP spec removed protocol sessions, which means any isolate must be able to answer any request; hidden mutable state at module scope would break that stateless guarantee and would leak across users as the Worker scales.

`src/index.ts:11` keeps only the handler at module level. On every request, that handler calls the `createServer` factory, and `src/server.ts:34` constructs a fresh `McpServer`, registers the two tools and returns it for that one request. The only module-level values in `src/server.ts` are immutable Zod schemas, so no request-specific state is shared. The concurrency test in `test/stateless.spec.ts:94` sends 20 simultaneous `greet` calls with different names and confirms that every response contains its own name, with no cross-talk.

## 2. Run locally, inspect, test, typecheck and deploy

Run all commands from `step-01-hello-world/`. No secrets or `.dev.vars` file are needed for this step.

Install dependencies once:

```bash
npm install
```

Start the local Worker:

```bash
npm run dev
```

Wrangler prints the local address; by default it is `http://localhost:8787/mcp`. If that port is busy, use the port shown in the terminal.

Inspect the server with MCP Inspector in a second terminal:

```bash
npx @modelcontextprotocol/inspector
```

Open the URL printed by Inspector (usually `http://127.0.0.1:6274`), choose **Streamable HTTP**, enter the local `/mcp` URL above, connect, list the tools, and call `greet` and `get_time`. Calling `get_time` with `Not/A_Timezone` should return the readable validation error.

Run the Vitest suite, including the 20-request concurrency test:

```bash
npm test
```

This runs in the Workers test pool; the current run passed all 3 tests. The tests call the Worker directly, so a separate `npm run dev` process is not required.

Typecheck with generated Worker types and TypeScript 7 in `noEmit` mode:

```bash
npm run typecheck
```

Deploy only when you are ready to publish the public URL:

```bash
npx wrangler login
npm run deploy
```

The deployed MCP endpoint for this submission is the URL on line 1 of this file.

## 3. Client verification

- **Claude:** the live `/mcp` URL was added as a custom connector and verified in Claude by asking the model to greet someone; the evidence is saved in `claude.png` in this folder.
- **MCP Inspector:** both tools were listed and called against the local endpoint, and the invalid-time-zone path returned the expected actionable error.
- **ChatGPT:** the custom MCP connector could not be verified on a ChatGPT Free plan. OpenAI's current help centre says custom MCP server connections are available for ChatGPT Business and Enterprise/Edu workspaces (with Pro able to connect read/fetch custom MCP servers), so capturing `chatgpt.png` requires a supported plan or workspace.
