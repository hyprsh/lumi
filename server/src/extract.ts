// Extracts memories from conversations in the background. See docs/memory.md#writing.
// The only state is each conversation's `extracted_until_message_id`, so a restart continues where it stopped.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { LlmError, streamChat, type ChatMessage, type LlmConfig } from "./llm.ts";
import { normalizeTags, searchMemoriesHybrid, type Memories } from "./memory.ts";
import {
  createMemory,
  dueConversations,
  getMemories,
  getMemory,
  getUser,
  listMemories,
  memoryTags,
  messagesToExtract,
  newestMessageId,
  setExtractedUntil,
  updateMemory,
  type ExtractMessage,
  type Memory,
  type User,
} from "./store.ts";

const BATCH = 30;
const CONTEXT_CHARS = 500;
const USER_CHARS = 2_000;
const TAGS_SHOWN = 50;
const RELATED_PER_MESSAGE = 5;
const RELATED = 20;
const MAX_TAGS = 5;
const MAX_TOKENS = 2048;

const SYSTEM_PROMPT = [
  "You pick out memories for Lumi, a family assistant, from a conversation between Lumi and one family member.",
  "Save only durable facts worth knowing later: about the user and their life, preferences, people, pets and routines.",
  'Facts come only from the user\'s lines. Lines marked "Lumi (context only)" help you understand them; never save something only Lumi said.',
  "Don't save small talk, greetings, one-off questions or requests, or what is true only for the moment.",
  'Don\'t save things to do, such as "remind me to …": they become reminders, not memories.',
  "Write each memory in the language the user used. One fact per memory, written so it stands alone: use names instead of I, me or my. The user's name is given.",
  "Tags are short and lower-case, at most 5. Prefer existing tags. Names of people and pets make good tags.",
  'If a fact is already in an existing memory, save nothing for it. If it changes or corrects an existing memory, use "update" with that memory\'s id and the full new text.',
  'Set "sensitive" to true for health, money, relationships, conflicts, work problems, beliefs, surprises such as gifts or parties, and anything about someone who isn\'t taking part in the conversation.',
  '"message" is the id of the user line the fact comes from.',
  "Answer with JSON only, in this form:",
  '{"memories": [{"action": "add", "message": 12, "content": "…", "tags": ["…"], "sensitive": false}, {"action": "update", "id": 5, "message": 12, "content": "…", "tags": ["…"], "sensitive": false}]}',
  'If nothing is worth saving, answer {"memories": []}.',
].join("\n");

const fields = {
  message: z.number().int(),
  content: z.string().trim().min(1),
  tags: z.array(z.string()),
  sensitive: z.boolean(),
};
// Strict: a key the model invents, such as `scope`, makes the answer invalid.
const Answer = z.strictObject({
  memories: z.array(
    z.discriminatedUnion("action", [
      z.strictObject({ action: z.literal("add"), ...fields }),
      z.strictObject({ action: z.literal("update"), id: z.number().int(), ...fields }),
    ]),
  ),
});
type Entry = z.infer<typeof Answer>["memories"][number];

/** The entries, or what was wrong, for the model. A Markdown code fence around the JSON is fine. */
function parseAnswer(text: string): { entries: Entry[] } | { error: string } {
  const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text.trim())?.[1] ?? text;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { error: "The answer is not valid JSON." };
  }
  const parsed = Answer.safeParse(value);
  return parsed.success ? { entries: parsed.data.memories } : { error: z.prettifyError(parsed.error) };
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, length: number) =>
  [...text].length > length ? `${[...text].slice(0, length).join("")}…` : text;
/** Content compared for duplicates. */
const same = (text: string) => flat(text.normalize("NFC")).toLowerCase();

function relatedLine(memory: Memory): string {
  const tags = memory.tags.length > 0 ? ` (tags: ${memory.tags.join(", ")})` : "";
  return `#${memory.id} [${memory.scope === "family" ? "family" : "private"}] ${flat(memory.content)}${tags}`;
}

export type ExtractorOptions = {
  clock: () => number;
  llm: LlmConfig;
  memories: Memories;
  /** True while a reply is running: no extraction starts then. */
  busy: () => boolean;
  /** A conversation is due once its newest message is this old. */
  idleMs?: number;
  sweepMs?: number;
  /** After the model server failed, no extraction for this long. */
  pauseMs?: number;
};

/**
 * Sweeps due conversations one after the other, one batch each, one extraction at a time. `interrupt` aborts the running
 * one without writing anything; the chat calls it at the start of every turn.
 */
export function createExtractor(db: Database, options: ExtractorOptions) {
  const { clock, idleMs = 60_000, sweepMs = 15_000, pauseMs = 60_000 } = options;
  let sweeping = false;
  let current: AbortController | undefined;
  let pausedUntil = 0;

  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      for (const conversation of dueConversations(db, clock() - idleMs)) {
        if (options.busy() || clock() < pausedUntil) return;
        const controller = new AbortController();
        current = controller;
        try {
          await extract(conversation.userId, conversation.id, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (!(error instanceof LlmError)) throw error;
          pausedUntil = clock() + pauseMs;
          console.error(`extraction paused for ${pauseMs} ms: ${error.code}`);
          return;
        } finally {
          current = undefined;
        }
      }
    } finally {
      sweeping = false;
    }
  }

  /** One batch of one conversation. Throws the abort reason if interrupted, an LlmError if the model failed. */
  async function extract(userId: number, conversationId: number, signal: AbortSignal) {
    const user = getUser(db, userId);
    const newest = newestMessageId(db, userId, conversationId);
    const batch = messagesToExtract(db, userId, conversationId, BATCH);
    const last = batch.at(-1);
    if (!user || newest === undefined || !last) return;
    // Text from outside the house must not reach a memory, also not through an answer that repeated it.
    const shown = batch.filter(
      (row) =>
        !row.untrusted &&
        (row.role === "user" || (row.role === "assistant" && !row.hasToolCalls && row.content.trim() !== "")),
    );
    const userRows = shown.filter((row) => row.role === "user");
    let entries: Entry[] = [];
    let related: Memory[] = [];
    if (userRows.length > 0) {
      related = await findRelated(user, userRows, signal);
      try {
        const result = await ask(input(user, related, shown), signal);
        if ("error" in result) {
          console.error(`extraction of conversation ${conversationId} skipped: invalid answer twice`);
        } else entries = result.entries;
      } catch (error) {
        // A request that is too large would be rejected again: skip it like an invalid answer, so it blocks nothing.
        // Every other status is the server's fault (a wrong model name, too busy) and must not skip anything.
        const status = error instanceof LlmError ? error.status : undefined;
        if (status !== 400 && status !== 413) throw error;
        console.error(`extraction of conversation ${conversationId} skipped: the model server answered ${status}`);
      }
    }
    signal.throwIfAborted();
    const counts = db.transaction(() => {
      // A turn may have added messages meanwhile, or the conversation is gone.
      if (newestMessageId(db, userId, conversationId) !== newest) return undefined;
      const written = apply(user, userRows, related, entries);
      setExtractedUntil(db, userId, conversationId, last.id);
      return written;
    })();
    if (!counts) return;
    if (counts.added + counts.updated > 0) options.memories.wake();
    console.log(
      `extraction of conversation ${conversationId} messages=${batch.length} added=${counts.added} updated=${counts.updated}`,
    );
  }

  /**
   * Visible memories found for each user message's text, without duplicates. Read again after the last await, so one
   * made private or edited meanwhile is shown as it is now, or not at all.
   */
  async function findRelated(user: User, userRows: ExtractMessage[], signal: AbortSignal): Promise<Memory[]> {
    const found = new Set<number>();
    for (const row of userRows) {
      const vector = await options.memories.embedQuery(row.content);
      signal.throwIfAborted();
      for (const memory of searchMemoriesHybrid(db, user.id, row.content, vector, RELATED_PER_MESSAGE)) {
        if (found.size < RELATED) found.add(memory.id);
      }
    }
    const current = new Map(getMemories(db, user.id, [...found]).map((memory) => [memory.id, memory]));
    return [...found].flatMap((id) => current.get(id) ?? []);
  }

  function input(user: User, related: Memory[], rows: ExtractMessage[]): string {
    const tags = memoryTags(db, user.id)
      .slice(0, TAGS_SHOWN)
      .map((row) => row.tag);
    return [
      `User: ${user.name}`,
      "",
      `Existing tags: ${tags.join(", ") || "none"}`,
      "",
      "Existing memories that may be related:",
      ...(related.length > 0 ? related.map(relatedLine) : ["none"]),
      "",
      "Conversation:",
      ...rows.map((row) =>
        row.role === "user"
          ? `[${row.id}] ${user.name}: ${clip(flat(row.content), USER_CHARS)}`
          : `[${row.id}] Lumi (context only): ${clip(flat(row.content), CONTEXT_CHARS)}`,
      ),
    ].join("\n");
  }

  /** Asks the model, and once more with the error if the answer is invalid. */
  async function ask(text: string, signal: AbortSignal) {
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: text },
    ];
    let answer = await complete(messages, signal);
    let result = parseAnswer(answer);
    if ("error" in result) {
      messages.push(
        { role: "assistant", content: answer },
        { role: "user", content: `That answer is invalid:\n${result.error}\nAnswer again with the JSON only.` },
      );
      answer = await complete(messages, signal);
      result = parseAnswer(answer);
    }
    return result;
  }

  async function complete(messages: ChatMessage[], signal: AbortSignal): Promise<string> {
    let text = "";
    const request = { messages, tools: [], maxTokens: MAX_TOKENS, thinking: false, signal };
    for await (const event of streamChat(options.llm, request)) if (event.type === "text") text += event.text;
    signal.throwIfAborted();
    return text;
  }

  /**
   * Writes the entries as private memories of the user, inside the caller's transaction. Never trusts the model: an
   * update applies only to a shown memory that is the user's own and private, otherwise it is an add; an add that
   * repeats an own memory or a shown family memory is dropped. An update is dropped if the memory changed since it was
   * shown, and so is every later update of the same memory, so `previous_content` keeps the user's own text.
   */
  function apply(user: User, userRows: ExtractMessage[], related: Memory[], entries: Entry[]) {
    const counts = { added: 0, updated: 0 };
    const sources = new Set(userRows.map((row) => row.id));
    const shown = new Map(related.map((memory) => [memory.id, memory]));
    const known = new Set([
      ...listMemories(db, user.id)
        .filter((memory) => memory.ownerUserId === user.id)
        .map((memory) => same(memory.content)),
      ...related.filter((memory) => memory.scope === "family").map((memory) => same(memory.content)),
    ]);
    const now = clock();
    for (const entry of entries) {
      const tags = normalizeTags(entry.tags).slice(0, MAX_TAGS);
      const sourceMessageId = sources.has(entry.message) ? entry.message : userRows.at(-1)?.id;
      const before = entry.action === "update" ? shown.get(entry.id) : undefined;
      const target = before && getMemory(db, user.id, before.id);
      if (before && target && target.scope === "user" && target.ownerUserId === user.id) {
        const changed = target.content !== before.content || target.tags.join("\n") !== before.tags.join("\n");
        // Also drops a second update of the same memory: the first one changed it.
        if (changed) continue;
        updateMemory(
          db,
          user.id,
          target.id,
          {
            content: entry.content,
            // No tags keeps the memory's tags.
            ...(tags.length > 0 && { tags }),
            // Only ever marks a memory sensitive, never the reverse.
            ...(entry.sensitive && { sensitive: true }),
            sourceMessageId,
          },
          now,
        );
        known.add(same(entry.content));
        counts.updated++;
        continue;
      }
      if (known.has(same(entry.content))) continue;
      known.add(same(entry.content));
      createMemory(
        db,
        user.id,
        {
          scope: "user",
          content: entry.content,
          tags,
          sensitive: entry.sensitive,
          createdBy: "extractor",
          sourceMessageId,
        },
        now,
      );
      counts.added++;
    }
    return counts;
  }

  const timer = setInterval(() => void sweep().catch((error: unknown) => console.error(error)), sweepMs);
  timer.unref();

  return {
    sweep,
    interrupt: () => current?.abort(),
    stop: () => {
      clearInterval(timer);
      current?.abort();
    },
  };
}
