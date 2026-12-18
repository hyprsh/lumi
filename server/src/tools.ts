// Tools the model can call. The server runs them; see docs/tools.md for the confirmation rule.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { searchMessages, type User } from "./store.ts";

/** Built by the server from the authenticated user. The model never supplies a user. */
export type ToolContext = { db: Database; user: User; conversationId: number; signal: AbortSignal };

export type ToolOutput = string | { content: string; untrusted: boolean };

export type Tool<S extends z.ZodObject = z.ZodObject> = {
  name: string;
  description: string;
  /** Checked as a strict object, so unknown keys such as a user id are an error. */
  parameters: S;
  /** Changes data. */
  writes: boolean;
  /** Removes data. Always needs the user's confirmation. */
  deletes?: boolean;
  /** Its result is content from outside the house and untrusted. */
  external?: boolean;
  /** What the confirmation shows, built by code from the arguments. Required for tools that write. */
  summary?: (args: z.infer<S>, ctx: ToolContext) => string;
  /** The result for the model. `untrusted: true` marks it as content from outside, like an `external` tool's. */
  run: (ctx: ToolContext, args: z.infer<S>) => ToolOutput | Promise<ToolOutput>;
};

/** Types `args` from the schema, then lets the tool go into a list of tools. */
export function defineTool<S extends z.ZodObject>(tool: Tool<S>): Tool {
  return tool;
}

/** The OpenAI `tools` entry. The same list goes into every request, so the cached prefix stays. */
export function toolSpec(tool: Tool) {
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.parameters.strict());
  return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
}

const SNIPPET = 200;
const HITS = 8;

/** About SNIPPET characters of `text` around the first word of `query` found in it. */
function snippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const at = words.map((word) => (word ? lower.indexOf(word) : -1)).find((index) => index >= 0) ?? 0;
  const start = Math.max(0, Math.min(at - SNIPPET / 2, flat.length - SNIPPET));
  const end = start + SNIPPET;
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export const searchConversations = defineTool({
  name: "search_conversations",
  description: "Search the user's own earlier messages and your answers by keywords. Returns date, role and a snippet.",
  parameters: z.object({ query: z.string().min(1).describe("Keywords to look for") }),
  writes: false,
  run: ({ db, user }, { query }) => {
    const hits = searchMessages(db, user.id, query, HITS);
    if (hits.length === 0) return "No matching messages.";
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: user.timeZone });
    return {
      content: hits
        .map((hit) => `${date.format(hit.createdAt)} ${hit.role}: ${snippet(hit.content, query)}`)
        .join("\n"),
      // An answer written after reading a web page may repeat what the page said.
      untrusted: hits.some((hit) => hit.untrusted),
    };
  },
});

export const defaultTools: Tool[] = [searchConversations];
