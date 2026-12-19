// Extracts memories from conversations in the background. See docs/memory.md#writing.
// The only state is each conversation's `extracted_until_message_id`, so a restart continues where it stopped.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { resolveDates } from "./dates.ts";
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
  settleJudgement,
  unjudgedMemories,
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
  '"message" is the id of the user line the fact comes from.',
  'Then judge who may know each memory. First write "reason", one short sentence on which rule applies, then "sensitive", "scope" and "confidence". "scope" is "family" if the whole family may know it, "user" if only the user. The rules, in this order:',
  '1. The user\'s explicit words win. "Remember for the family" or "Das darf die Familie wissen" means "family". "Just for me" or "Nur für mich" means "user".',
  '2. Sensitive topics are always private unless the user explicitly shares them: health, money, relationships, conflicts, work problems, beliefs, and anything about someone who isn\'t taking part in the conversation. Set "sensitive" to true for them, also when the user shares them. Examples: "Ich habe Rückenschmerzen" or "I argued with my sister" are sensitive and "user".',
  '3. Surprises are private and sensitive, such as gifts or parties, also when the user only says what was bought or where it is hidden. Example: "Ich schenke Tilo zum Geburtstag ein Fahrrad" is "user".',
  '4. Clearly shared household facts are "family": pets, appointments for the household, shopping, the home. Examples: "Pelle muss am Dienstag zum Tierarzt" or "The dishwasher is broken" are "family".',
  '5. If unsure, "user".',
  '"confidence" is "high" if the rules clearly decide the scope, otherwise "low".',
  "Answer with JSON only, in this form:",
  '{"memories": [{"action": "add", "message": 12, "content": "…", "tags": ["…"], "reason": "…", "sensitive": false, "scope": "user", "confidence": "high"}, {"action": "update", "id": 5, "message": 12, "content": "…", "tags": ["…"], "reason": "…", "sensitive": false, "scope": "family", "confidence": "low"}]}',
  'If nothing is worth saving, answer {"memories": []}.',
].join("\n");

const fields = {
  message: z.number().int(),
  content: z.string().trim().min(1),
  tags: z.array(z.string()),
  // Only makes the model think before it judges: never stored or logged.
  reason: z.string(),
  sensitive: z.boolean(),
  scope: z.enum(["family", "user"]),
  confidence: z.enum(["high", "low"]),
};
// Strict: a key the model invents, such as `owner`, makes the answer invalid.
const Answer = z.strictObject({
  memories: z.array(
    z.discriminatedUnion("action", [
      z.strictObject({ action: z.literal("add"), ...fields }),
      z.strictObject({ action: z.literal("update"), id: z.number().int(), ...fields }),
    ]),
  ),
});
type Entry = z.infer<typeof Answer>["memories"][number];

/** Who may know a memory, by fixed rules around the model's judgment: sensitive or not sure means private. */
export function decideScope(judgment: Pick<Entry, "scope" | "sensitive" | "confidence">): Memory["scope"] {
  return judgment.sensitive || judgment.confidence !== "high" ? "user" : judgment.scope;
}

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
// ß and ss are the same: a de-CH user's memories are stored with ss, a relative's or older ones with ß.
const same = (text: string) => flat(text.normalize("NFC")).toLowerCase().replaceAll("ß", "ss");

function relatedLine(memory: Memory): string {
  const tags = memory.tags.length > 0 ? ` (tags: ${memory.tags.join(", ")})` : "";
  return `#${memory.id} [${memory.scope === "family" ? "family" : "private"}] ${flat(memory.content)}${tags}`;
}

export type ExtractorOptions = {
  clock: () => number;
  llm: LlmConfig;
  memories: Memories;
  /** Saves a family decision as a family memory. Off: saved private with a suggestion to share. */
  autoFamily?: boolean;
  /** True while a reply is running: no extraction starts then. */
  busy: () => boolean;
  /** A conversation is due once its newest message is this old. */
  idleMs?: number;
  sweepMs?: number;
  /** After the model server failed, no extraction for this long. */
  pauseMs?: number;
};

/**
 * Sweeps the memories a tool wrote, then due conversations one after the other, one batch each, one model call at a
 * time. `interrupt` aborts the running one without writing anything; the chat calls it at the start of every turn.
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
      // Before the conversations, whether or not they are due: a conversation may never go idle.
      for (const memory of unjudgedMemories(db)) {
        if (!(await step((signal) => judge(memory, signal)))) return;
      }
      for (const conversation of dueConversations(db, clock() - idleMs)) {
        if (!(await step((signal) => extract(conversation.userId, conversation.id, signal)))) return;
      }
    } finally {
      sweeping = false;
    }
  }

  /** Runs one model step unless busy or paused. False if the sweep must stop: interrupted, busy or the model failed. */
  async function step(run: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
    if (options.busy() || clock() < pausedUntil) return false;
    const controller = new AbortController();
    current = controller;
    try {
      await run(controller.signal);
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      if (!(error instanceof LlmError)) throw error;
      pausedUntil = clock() + pauseMs;
      console.error(`extraction paused for ${pauseMs} ms: ${error.code}`);
      return false;
    } finally {
      current = undefined;
    }
  }

  /**
   * Judges one memory a tool wrote with this prompt, on its own, and raises the mark if an entry is sensitive: the chat
   * model leaves the mark off sometimes, and its wording can't be tuned safely (issue 134). Throws like `entriesFor`.
   */
  async function judge(memory: { id: number; ownerUserId: number; content: string }, signal: AbortSignal) {
    const user = getUser(db, memory.ownerUserId);
    if (!user) return; // deleted since the sweep read its list, and the memory with them
    // The text may come from a web page through the tool: only the yes or no of the answer is ever kept.
    const entries = await entriesFor(
      input(user, [], [{ id: memory.id, role: "user", content: memory.content }]),
      `judgement of memory ${memory.id}`,
      signal,
    );
    const sensitive = entries.some((entry) => entry.sensitive);
    settleJudgement(db, memory.id, memory.content, sensitive);
    console.log(`judgement of memory ${memory.id} sensitive=${sensitive}`);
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
      entries = await entriesFor(input(user, related, shown), `extraction of conversation ${conversationId}`, signal);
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

  function input(user: User, related: Memory[], rows: Pick<ExtractMessage, "id" | "role" | "content">[]): string {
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

  /** The answer's entries; none if it was invalid twice or the request too large, which would fail again. */
  async function entriesFor(text: string, what: string, signal: AbortSignal): Promise<Entry[]> {
    try {
      const result = await ask(text, signal);
      if (!("error" in result)) return result.entries;
      console.error(`${what} skipped: invalid answer twice`);
    } catch (error) {
      // A request that is too large would be rejected again: skip it like an invalid answer, so it blocks nothing.
      // Every other status is the server's fault (a wrong model name, too busy) and must not skip anything.
      const status = error instanceof LlmError ? error.status : undefined;
      if (status !== 400 && status !== 413) throw error;
      console.error(`${what} skipped: the model server answered ${status}`);
    }
    return [];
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
   * Writes the entries as memories of the user, inside the caller's transaction. Never trusts the model: an update
   * applies only to a shown memory that is the user's own and private, otherwise it is an add; an add that repeats an
   * own memory or a shown family memory is dropped. An update is dropped if the memory changed since it was shown, and
   * so is every later update of the same memory, so `previous_content` keeps the user's own text. A family decision
   * becomes a family memory only with `autoFamily`; otherwise, and on an update, which never changes the scope, it
   * becomes a suggestion to share.
   */
  function apply(user: User, userRows: ExtractMessage[], related: Memory[], entries: Entry[]) {
    const counts = { added: 0, updated: 0 };
    const sources = new Map(userRows.map((row) => [row.id, row.createdAt]));
    const shown = new Map(related.map((memory) => [memory.id, memory]));
    const known = new Set([
      ...listMemories(db, user.id)
        .filter((memory) => memory.ownerUserId === user.id)
        .map((memory) => same(memory.content)),
      ...related.filter((memory) => memory.scope === "family").map((memory) => same(memory.content)),
    ]);
    const now = clock();
    for (const entry of entries) {
      const family = decideScope(entry) === "family";
      const tags = normalizeTags(entry.tags).slice(0, MAX_TAGS);
      const sourceMessageId = sources.has(entry.message) ? entry.message : userRows.at(-1)?.id;
      // Dates only as of a user line of the batch: another message may be of another day.
      const said = sources.get(entry.message);
      const before = entry.action === "update" ? shown.get(entry.id) : undefined;
      const target = before && getMemory(db, user.id, before.id);
      const updating = before && target && target.scope === "user" && target.ownerUserId === user.id;
      // Dates are added to new text only, never as a change of their own; times already in the memory keep theirs.
      const content =
        entry.content.normalize("NFC") === target?.content
          ? target.content
          : resolveDates(entry.content, {
              now: said,
              timeZone: user.timeZone,
              locale: user.locale,
              before: updating ? target.content : undefined,
            });
      if (updating) {
        const changed =
          target.content !== before.content ||
          target.tags.join("\n") !== before.tags.join("\n") ||
          target.suggestedScope !== before.suggestedScope;
        // Also drops a second update of the same memory: the first one changed it.
        if (changed) continue;
        updateMemory(
          db,
          user.id,
          target.id,
          {
            content,
            // No tags keeps the memory's tags.
            ...(tags.length > 0 && { tags }),
            // Only ever marks a memory sensitive, never the reverse.
            ...(entry.sensitive && { sensitive: true }),
            // Never on a sensitive memory. Only new text can bring a new suggestion, so a dismissed one stays dismissed.
            suggestedScope:
              target.sensitive || entry.sensitive
                ? null
                : content === target.content
                  ? target.suggestedScope
                  : family
                    ? "family"
                    : null,
            sourceMessageId,
          },
          now,
        );
        known.add(same(content));
        counts.updated++;
        continue;
      }
      if (known.has(same(entry.content)) || known.has(same(content))) continue;
      known.add(same(content));
      createMemory(
        db,
        user.id,
        {
          scope: family && options.autoFamily ? "family" : "user",
          ...(family && !options.autoFamily && { suggestedScope: "family" as const }),
          content,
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
