// Cancels that land in the same tick as an answer, or in the microtasks right after a write. The HTTP routes cannot
// reach those ticks, so this talks to the chat directly.
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { type Answer, createChat, type Subscriber } from "../src/chat.ts";
import { openDatabase } from "../src/db.ts";
import { createMemories } from "../src/memory.ts";
import { createConversation, createUser, type User } from "../src/store.ts";
import { z } from "zod";
import { defaultTools, defineTool, type Tool } from "../src/tools.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { callTools, gate, reply, startFakeLlm } from "./fake-llm.ts";

const embedder = startFakeEmbed();
let llm: ReturnType<typeof startFakeLlm>;
let db: Database;
let anna: User;
const NOW = 1_800_000_000_000;

beforeEach(async () => {
  await llm?.stop();
  llm = startFakeLlm();
  db = openDatabase(":memory:");
  anna = createUser(db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Berlin" });
});
afterAll(async () => {
  await llm.stop();
  await embedder.stop();
});

const FAMILY = { name: "save_memory", args: { content: "Der Schlüssel liegt beim Nachbarn", scope: "family" } };

/** Runs the chat directly with the default tools and `extra`. */
function startChat(extra: Tool[] = []) {
  const memories = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  const chat = createChat(db, {
    clock: () => NOW,
    llm: { url: llm.url, model: "test-model" },
    keepaliveMs: 60_000,
    contextLimit: 100_000,
    tools: [...defaultTools, ...extra],
    confirmMs: 60_000,
    autoFamily: false,
    memories,
  });
  return { chat, memories };
}

type Chat = ReturnType<typeof createChat>;
type Events = { event: string; data: unknown }[];
const ended = (events: Events) =>
  events.find((e) => e.event === "done")?.data as { messageId: unknown; finishReason: string } | undefined;

/**
 * Runs a spoken turn and returns its events. `onEvent` sees each event with the reply's id, before the turn goes on.
 * Waits a moment after the end, so calls still running after a cancel can finish.
 */
async function speakTurn(
  chat: Chat,
  conversationId: number,
  onEvent?: (event: string, data: unknown, id: string) => void,
) {
  const ended = Promise.withResolvers<void>();
  const events: Events = [];
  let responseId = "";
  const subscriber: Subscriber = {
    send: (event, data) => {
      events.push({ event, data });
      onEvent?.(event, data, responseId);
      if (event === "done" || event === "error") ended.resolve();
    },
    close: () => {},
  };
  responseId = chat.speak(anna, conversationId, "Merk dir das", "de", subscriber, NOW).responseId;
  await ended.promise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  return events;
}

/** On the first question `answer`, then cancel after `ticks` microtasks (-1: in the same tick). */
function answerThenCancel(chat: Chat, answer: Answer, ticks: number) {
  let asked = false;
  return (event: string, data: unknown, responseId: string) => {
    if (event !== "confirm" || asked) return;
    asked = true;
    chat.answer(anna.id, (data as { confirmationId: string }).confirmationId, answer);
    const later = (n: number): void => {
      if (n < 0) chat.cancel(anna.id, responseId);
      else queueMicrotask(() => later(n - 1));
    };
    later(ticks);
  };
}

/** Answers the question with `answer`; once the memory is written, cancels in the next microtask. */
function answerThenCancelAfterWrite(chat: Chat, answer: Answer) {
  return (event: string, data: unknown, responseId: string) => {
    if (event === "confirm") chat.answer(anna.id, (data as { confirmationId: string }).confirmationId, answer);
    if (event === "memory") queueMicrotask(() => chat.cancel(anna.id, responseId));
  };
}

/** Runs a spoken turn; on the first question the answer and then a cancel follow in the same tick. */
async function noThenCancel() {
  const { chat, memories } = startChat();
  const conversationId = createConversation(db, anna.id, "t", NOW).id;
  await speakTurn(chat, conversationId, answerThenCancel(chat, "no", -1));
  memories.stop();
}

const memoryRows = () => db.query("SELECT id FROM memories").all();
const toolResults = () =>
  db.query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'tool' ORDER BY id").all();
const assistants = () =>
  db
    .query<{ tool_calls: string | null; interrupted: number }, []>(
      "SELECT tool_calls, interrupted FROM messages WHERE role = 'assistant' ORDER BY id",
    )
    .all();
const anyNumber = expect.any(Number) as number;
const matching = (pattern: RegExp) => expect.stringMatching(pattern) as string;
const SAVED = /^Saved memory #\d+ with scope family\.$/;

test("a cancel right after a no saves nothing", async () => {
  llm.script(callTools(FAMILY));
  await noThenCancel();
  expect(memoryRows()).toEqual([]);
});

test("a cancel right after a no, behind a finished call: nothing saved, the call is marked cancelled", async () => {
  llm.script(callTools({ name: "search_memory", args: { query: "Schlüssel" } }, FAMILY), reply("x"));
  await noThenCancel();
  expect(memoryRows()).toEqual([]);
  expect(
    toolResults()
      .map((r) => r.content)
      .at(-1),
  ).toBe("Cancelled.");
});

// Issue #81: a write that finished just before a cancel must leave its real result, so the next turn knows about it.

test("a cancel in the microtask after a yes keeps the finished write's result, and the next turn sees it", async () => {
  llm.script(callTools(FAMILY), reply("nie"));
  const { chat, memories } = startChat();
  const conversationId = createConversation(db, anna.id, "t", NOW).id;
  const events = await speakTurn(chat, conversationId, answerThenCancelAfterWrite(chat, "yes"));
  expect(ended(events)).toEqual({ messageId: anyNumber, finishReason: "cancelled" });
  expect(events.filter((e) => e.event === "memory")).toHaveLength(1);
  expect(memoryRows()).toHaveLength(1);
  expect(toolResults().map((r) => r.content)).toEqual([matching(SAVED)]);
  expect(assistants().map((r) => r.interrupted)).toEqual([0, 1]);
  expect(llm.requests).toHaveLength(1);

  llm.script(reply("Gut."));
  await speakTurn(chat, conversationId);
  const messages = llm.requests[1]?.messages ?? [];
  const call = messages.find((m) => m.tool_calls)?.tool_calls?.[0];
  expect(call?.function.name).toBe("save_memory");
  expect(messages.find((m) => m.role === "tool")).toEqual({
    role: "tool",
    tool_call_id: call?.id,
    content: matching(SAVED),
  });
  memories.stop();
});

test("a cancel in the microtask after a no keeps the private save of the declined hook", async () => {
  llm.script(callTools(FAMILY), reply("nie"));
  const { chat, memories } = startChat();
  const conversationId = createConversation(db, anna.id, "t", NOW).id;
  await speakTurn(chat, conversationId, answerThenCancelAfterWrite(chat, "no"));
  expect(memoryRows()).toHaveLength(1);
  expect(toolResults().map((r) => r.content)).toEqual([
    matching(/^The user declined to share it with the family\. Saved memory #\d+ with scope user\.$/),
  ]);
  expect(llm.requests).toHaveLength(1);
  memories.stop();
});

test("wherever the cancel lands after a yes, the stored result matches what happened", async () => {
  const saved: number[] = [];
  for (let ticks = -1; ; ticks++) {
    db = openDatabase(":memory:");
    anna = createUser(db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Berlin" });
    llm.requests.length = 0;
    llm.script(callTools(FAMILY));
    const { chat, memories } = startChat();
    const conversationId = createConversation(db, anna.id, "t", NOW).id;
    const events = await speakTurn(chat, conversationId, answerThenCancel(chat, "yes", ticks));
    memories.stop();
    expect(ended(events)).toEqual({ messageId: anyNumber, finishReason: "cancelled" });
    // From here on the cancel came after the round had ended and the next model call had started.
    if (llm.requests.length > 1) break;
    const results = toolResults().map((r) => r.content);
    // Every call of a stored round has exactly one result, in order.
    const calls = assistants().flatMap((r) => (r.tool_calls ? (JSON.parse(r.tool_calls) as unknown[]) : []));
    expect(results).toHaveLength(calls.length);
    if (memoryRows().length === 1) {
      saved.push(ticks);
      expect(results).toEqual([matching(SAVED)]);
    } else expect(results).toEqual([]);
  }
  // The sweep reached the gap between the write and the end of the round.
  expect(saved.length).toBeGreaterThan(0);
});

test("a cancel in a round of three: the finished call keeps its result, the running one may have taken effect", async () => {
  const slow = gate();
  const running = gate();
  const wait = defineTool({
    name: "fake_wait",
    description: "Waits.",
    parameters: z.object({}),
    writes: false,
    run: async () => {
      running.open();
      await slow.promise;
      return "Fertig.";
    },
  });
  llm.script(
    callTools(
      { name: "save_memory", args: { content: "Der Schlüssel liegt im Schrank", scope: "user" } },
      { name: "fake_wait", args: {} },
      { name: "save_memory", args: { content: "Das Fahrrad steht im Keller", scope: "user" } },
    ),
    reply("nie"),
  );
  const { chat, memories } = startChat([wait]);
  const conversationId = createConversation(db, anna.id, "t", NOW).id;
  let responseId = "";
  const turn = speakTurn(chat, conversationId, (_event, _data, id) => (responseId = id));
  await running.promise;
  chat.cancel(anna.id, responseId);
  const events = await turn;
  slow.open();
  await new Promise((resolve) => setTimeout(resolve, 20));
  memories.stop();
  expect(ended(events)).toEqual({ messageId: anyNumber, finishReason: "cancelled" });
  expect(toolResults().map((r) => r.content)).toEqual([
    matching(/^Saved memory #\d+ with scope user\.$/),
    "Cancelled while running. It may have taken effect.",
    "Cancelled.",
  ]);
  expect(memoryRows()).toHaveLength(1);
  expect(llm.requests).toHaveLength(1);
});
