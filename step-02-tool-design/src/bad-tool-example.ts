import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNoteTool(server: McpServer): void {
  server.registerTool("note", {
    inputSchema: z.object({ input: z.unknown() }),
  }, async ({ input }) => {
    const value = input as { action?: string; text?: string; id?: string } | undefined;
    if (value?.action === "create") {
      return { content: [{ type: "text", text: "ok" }] };
    }
    return { content: [{ type: "text", text: "done" }] };
  });
}
