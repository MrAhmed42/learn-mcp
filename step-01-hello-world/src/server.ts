import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const greetInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Provide a name with at least one character.")
    .max(100, "Keep the name under 100 characters.")
    .describe("The name of the person to greet."),
});

const greetOutputSchema = z.object({
  message: z.string(),
});

const getTimeInputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1, "Provide an IANA time zone or omit this field.")
    .max(64, "Keep the IANA time zone name under 64 characters.")
    .describe(
      "IANA time zone name, such as UTC, Europe/London, or Asia/Kolkata. Defaults to UTC.",
    ),
});

const getTimeOutputSchema = z.object({
  timezone: z.string(),
  iso: z.string(),
  formatted: z.string(),
});

export function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-assistant-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Returns a friendly greeting for the supplied name. It does not read or store customer records.",
      inputSchema: greetInputSchema,
      outputSchema: greetOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const message = `Hello, ${name}! Welcome to Stockroom's sales assistant.`;
      return {
        content: [{ type: "text", text: message }],
        structuredContent: { message },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time for an IANA time zone. Defaults to UTC when no time zone is supplied.",
      inputSchema: getTimeInputSchema,
      outputSchema: getTimeOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const resolvedTimezone = timezone ?? "UTC";
      const now = new Date();

      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: resolvedTimezone,
        }).format(now);
        const structuredContent = {
          timezone: resolvedTimezone,
          iso: now.toISOString(),
          formatted,
        };

        return {
          content: [{ type: "text", text: `${formatted} (${resolvedTimezone})` }],
          structuredContent,
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid time zone "${resolvedTimezone}". Use an IANA name such as UTC, Europe/London, or Asia/Kolkata.`,
            },
          ],
        };
      }
    },
  );

  return server;
}
