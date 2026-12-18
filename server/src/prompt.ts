// The prompt is append-only: turn N+1 starts with exactly turn N's prompt, so the model server can reuse its cache.
// Nothing in it may change between turns: the time lives in each user message's saved context block.
import type { ChatMessage } from "./llm.ts";
import type { User } from "./store.ts";

export type PromptMessage = { role: "user" | "assistant"; content: string; contextBlock: string | null };

export function systemPrompt(user: Pick<User, "name">): string {
  return [
    "You are Lumi, the family's assistant. You are warm, direct and brief.",
    `You are talking with ${user.name}.`,
    "Each user message starts with a <context> block that the app adds: the current time and other facts. Use it when it helps, but don't repeat it.",
    "Answer in the language of the user's latest message, German or English.",
  ].join("\n");
}

/** Created once when a user message is stored, and saved with it. */
export function contextBlock(now: number, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return `Current time: ${parts.weekday}, ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${timeZone})`;
}

export function renderMessage(message: PromptMessage): ChatMessage {
  if (message.role === "assistant" || message.contextBlock === null) {
    return { role: message.role, content: message.content };
  }
  return { role: "user", content: `<context>\n${message.contextBlock}\n</context>\n\n${message.content}` };
}

/** The system prompt, then the active context oldest first. */
export function buildPrompt(user: Pick<User, "name">, messages: PromptMessage[]): ChatMessage[] {
  return [{ role: "system", content: systemPrompt(user) }, ...messages.map(renderMessage)];
}
