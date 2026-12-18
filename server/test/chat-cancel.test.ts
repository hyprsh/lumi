// A cancel that comes in the same tick as a no must not write. The HTTP routes cannot reach that tick, so this talks to
// the chat directly.
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createChat, type Subscriber } from "../src/chat.ts";
import { openDatabase } from "../src/db.ts";
import { createMemories } from "../src/memory.ts";
import { createConversation, createUser, type User } from "../src/store.ts";
import { defaultTools } from "../src/tools.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { callTools, reply, startFakeLlm } from "./fake-llm.ts";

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

/** Runs a spoken turn; on the first question the answer and then a cancel follow in the same tick. */
async function noThenCancel() {
  const memories = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  const chat = createChat(db, {
    clock: () => NOW,
    llm: { url: llm.url, model: "test-model" },
    keepaliveMs: 60_000,
    contextLimit: 100_000,
    tools: defaultTools,
    confirmMs: 60_000,
    autoFamily: false,
    memories,
  });
  const conversationId = createConversation(db, anna.id, "t", NOW).id;
  const ended = Promise.withResolvers<void>();
  let responseId = "";
  const subscriber: Subscriber = {
    send: (event, data) => {
      if (event === "confirm") {
        const id = (data as { confirmationId: string }).confirmationId;
        chat.answer(anna.id, id, "no");
        chat.cancel(anna.id, responseId);
      }
      if (event === "done" || event === "error") ended.resolve();
    },
    close: () => {},
  };
  responseId = chat.speak(anna, conversationId, "Merk dir das", "de", subscriber, NOW).responseId;
  await ended.promise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  memories.stop();
}

const memoryRows = () => db.query("SELECT id FROM memories").all();
const toolResults = () => db.query<{ content: string }, []>("SELECT content FROM messages WHERE role = 'tool'").all();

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
