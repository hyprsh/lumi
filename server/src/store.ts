import type { Database } from "bun:sqlite";
import type { ToolCall } from "./llm.ts";
import { buildSearchQuery } from "./search.ts";
import { spell, swiss } from "./swiss.ts";

// Every function below that touches user data takes the authenticated userId and filters on it in SQL.
// A row of someone else behaves exactly like a missing row.

export class NotFoundError extends Error {
  constructor() {
    super("Not found");
  }
}

export class ForbiddenError extends Error {}

export type User = {
  id: number;
  name: string;
  role: "admin" | "member";
  locale: string;
  timeZone: string;
  voice: string | null;
};
export type Conversation = { id: number; userId: number; title: string | null; updatedAt: number };
/** A conversation in the list, with the raw start of its newest user or assistant message that has text. */
export type ConversationItem = Conversation & { preview: string };
export type Message = {
  id: number;
  conversationId: number;
  role: "user" | "assistant" | "tool";
  modality: "text" | "voice";
  content: string;
  lang: string | null;
  createdAt: number;
};
export type NewMessage = {
  role: Message["role"];
  content: string;
  modality?: Message["modality"];
  lang?: string;
  clientMessageId?: string;
  contextBlock?: string;
  responseId?: string;
  interrupted?: boolean;
  /** On an assistant message that asked for tools. */
  toolCalls?: ToolCall[];
  /** On a tool result. */
  toolCallId?: string;
  untrusted?: boolean;
};
export type Memory = {
  id: number;
  scope: "family" | "user";
  /** Null for a family memory whose author was deleted. */
  ownerUserId: number | null;
  content: string;
  previousContent: string | null;
  sensitive: boolean;
  /** `family` while the extractor suggests sharing this private memory. */
  suggestedScope: "family" | null;
  lang: string | null;
  createdBy: "user" | "tool" | "extractor";
  updatedAt: number;
  tags: string[];
};
export type NewMemory = {
  scope: Memory["scope"];
  content: string;
  createdBy: Memory["createdBy"];
  tags?: string[];
  sensitive?: boolean;
  suggestedScope?: "family";
  lang?: string;
  sourceMessageId?: number;
  /** A tool wrote the text: the extractor judges whether it is sensitive. */
  unjudged?: boolean;
};

const MEMORY_COLUMNS = `m.id, m.scope, m.owner_user_id AS ownerUserId, m.content, m.previous_content AS previousContent,
  m.sensitive, m.suggested_scope AS suggestedScope, m.lang, m.created_by AS createdBy, m.updated_at AS updatedAt,
  (SELECT json_group_array(tag) FROM memory_tags WHERE memory_id = m.id) AS tags`;
const MEMORY_VISIBLE = "(m.scope = 'family' OR m.owner_user_id = ?)";
const MESSAGE_COLUMNS = `m.id, m.conversation_id AS conversationId, m.role, m.modality, m.content, m.lang, m.created_at AS createdAt`;

type MemoryRow = Omit<Memory, "sensitive" | "tags"> & { sensitive: number; tags: string };

function toMemory(row: MemoryRow): Memory {
  return { ...row, sensitive: row.sensitive === 1, tags: (JSON.parse(row.tags) as string[]).sort() };
}

export function createUser(db: Database, user: Omit<User, "id" | "voice"> & { voice?: string }): User {
  const row = db
    .query<{ id: number }, [string, string, string, string, string | null]>(
      "INSERT INTO users (name, role, locale, time_zone, voice) VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
    .get(user.name, user.role, user.locale, user.timeZone, user.voice ?? null);
  if (!row) throw new Error("Insert returned no row");
  return { ...user, id: row.id, voice: user.voice ?? null };
}

export function getUser(db: Database, id: number): User | undefined {
  return (
    db
      .query<User, [number]>("SELECT id, name, role, locale, time_zone AS timeZone, voice FROM users WHERE id = ?")
      .get(id) ?? undefined
  );
}

export function createConversation(db: Database, userId: number, title?: string, now = Date.now()): Conversation {
  const row = db
    .query<Conversation, [number, string | null, number]>(
      "INSERT INTO conversations (user_id, title, updated_at) VALUES (?, ?, ?) RETURNING id, user_id AS userId, title, updated_at AS updatedAt",
    )
    .get(userId, title ?? null, now);
  if (!row) throw new Error("Insert returned no row");
  return row;
}

export function getConversation(db: Database, userId: number, id: number): Conversation | undefined {
  return (
    db
      .query<Conversation, [number, number]>(
        "SELECT id, user_id AS userId, title, updated_at AS updatedAt FROM conversations WHERE id = ? AND user_id = ?",
      )
      .get(id, userId) ?? undefined
  );
}

/**
 * Characters of the newest message read for the preview: enough for 120 after Markdown is removed. It must stay: the
 * pair matching of `plainLine` is quadratic on long unmatched input.
 */
const PREVIEW_SOURCE = 1000;

/** The user's conversations, newest first, in one query. */
export function listConversations(db: Database, userId: number): ConversationItem[] {
  return db
    .query<ConversationItem, [number, number]>(
      `SELECT c.id, c.user_id AS userId, c.title, c.updated_at AS updatedAt,
         coalesce((SELECT substr(m.content, 1, ?) FROM messages m
           WHERE m.conversation_id = c.id AND m.role IN ('user', 'assistant') AND trim(m.content) != ''
           ORDER BY m.id DESC LIMIT 1), '') AS preview
       FROM conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC, c.id DESC`,
    )
    .all(PREVIEW_SOURCE, userId);
}

/** Throws NotFoundError if the conversation is not the user's. */
export function appendMessage(
  db: Database,
  userId: number,
  conversationId: number,
  message: NewMessage,
  now = Date.now(),
): Message {
  return db.transaction(() => {
    const touched = db
      .query("UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?")
      .run(now, conversationId, userId);
    if (touched.changes === 0) throw new NotFoundError();
    const modality = message.modality ?? "text";
    const content = message.content.normalize("NFC");
    const row = db
      .query<
        { id: number },
        [
          number,
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          number,
          number,
          number,
        ]
      >(
        `INSERT INTO messages (conversation_id, role, modality, content, lang, client_message_id, context_block,
           response_id, tool_calls, tool_call_id, untrusted, interrupted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        conversationId,
        message.role,
        modality,
        content,
        message.lang ?? null,
        message.clientMessageId ?? null,
        message.contextBlock ?? null,
        message.responseId ?? null,
        message.toolCalls ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId ?? null,
        message.untrusted ? 1 : 0,
        message.interrupted ? 1 : 0,
        now,
      );
    if (!row) throw new Error("Insert returned no row");
    return {
      id: row.id,
      conversationId,
      role: message.role,
      modality,
      content,
      lang: message.lang ?? null,
      createdAt: now,
    };
  })();
}

/** Messages of one conversation, oldest first. Empty if the conversation is not the user's. */
export function listMessages(db: Database, userId: number, conversationId: number): Message[] {
  return db
    .query<Message, [number, number]>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.conversation_id = ? AND c.user_id = ? ORDER BY m.id`,
    )
    .all(conversationId, userId);
}

/** Returns false if the conversation is not the user's. Its messages go with it. */
export function deleteConversation(db: Database, userId: number, id: number): boolean {
  return db.query("DELETE FROM conversations WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}

export type MessageItem = Pick<Message, "id" | "role" | "modality" | "content" | "createdAt"> & { interrupted: number };

/**
 * User and assistant messages with `id < before`, at most `limit` of the newest, returned oldest first.
 * Assistant messages without text (they only asked for tools, or were cancelled before any) are left out.
 */
export function listMessagePage(
  db: Database,
  userId: number,
  conversationId: number,
  before: number | null,
  limit: number,
): MessageItem[] {
  return db
    .query<MessageItem, [number, number, number | null, number | null, number]>(
      `SELECT * FROM (
         SELECT m.id, m.role, m.modality, m.content, m.interrupted, m.created_at AS createdAt
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = ? AND c.user_id = ? AND m.role IN ('user', 'assistant')
           AND (m.role = 'user' OR m.content != '') AND (? IS NULL OR m.id < ?)
         ORDER BY m.id DESC LIMIT ?
       ) ORDER BY id`,
    )
    .all(conversationId, userId, before, before, limit);
}

/** The user's message with this client id, in any of their conversations. */
export function findMessageByClientId(
  db: Database,
  userId: number,
  clientMessageId: string,
): { id: number; conversationId: number } | undefined {
  return (
    db
      .query<{ id: number; conversationId: number }, [number, string]>(
        `SELECT m.id, m.conversation_id AS conversationId FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.user_id = ? AND m.client_message_id = ? ORDER BY m.id LIMIT 1`,
      )
      .get(userId, clientMessageId) ?? undefined
  );
}

/**
 * The stored reply to a user message: its final assistant message (one without tool calls) after it, before the next
 * user message. `content` is the text of all the reply's assistant messages, as it was streamed.
 */
export function findReply(
  db: Database,
  userId: number,
  userMessageId: number,
): { id: number; content: string; interrupted: number; responseId: string | null } | undefined {
  return (
    db
      .query<{ id: number; content: string; interrupted: number; responseId: string | null }, [number, number]>(
        `SELECT r.id, r.interrupted, r.response_id AS responseId,
           (SELECT group_concat(a.content, '' ORDER BY a.id) FROM messages a
            WHERE a.conversation_id = r.conversation_id AND a.role = 'assistant' AND a.response_id = r.response_id
           ) AS content
         FROM messages u
         JOIN conversations c ON c.id = u.conversation_id AND c.user_id = ?
         JOIN messages r ON r.conversation_id = u.conversation_id AND r.id > u.id AND r.role = 'assistant'
           AND r.tool_calls IS NULL
         WHERE u.id = ? AND r.id <= coalesce(
           (SELECT n.id - 1 FROM messages n WHERE n.conversation_id = u.conversation_id AND n.role = 'user'
             AND n.id > u.id ORDER BY n.id LIMIT 1), 9223372036854775807)
         ORDER BY r.id LIMIT 1`,
      )
      .get(userId, userMessageId) ?? undefined
  );
}

/** True if no user message came after it in its conversation. False if it is not the user's. */
export function isNewestUserMessage(db: Database, userId: number, messageId: number): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ? AND c.user_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM messages n WHERE n.conversation_id = m.conversation_id AND n.id > m.id AND n.role = 'user')`,
      )
      .get(messageId, userId) !== null
  );
}

/** Time of the conversation's newest message, or undefined if it has none. */
export function lastMessageAt(db: Database, userId: number, conversationId: number): number | undefined {
  return (
    db
      .query<{ at: number | null }, [number, number]>(
        `SELECT (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id) AS at
         FROM conversations c WHERE c.id = ? AND c.user_id = ?`,
      )
      .get(conversationId, userId)?.at ?? undefined
  );
}

export function setContextStart(db: Database, userId: number, conversationId: number, messageId: number) {
  db.query("UPDATE conversations SET context_start_message_id = ? WHERE id = ? AND user_id = ?").run(
    messageId,
    conversationId,
    userId,
  );
}

export type ContextMessage = {
  id: number;
  role: "user" | "assistant" | "tool";
  content: string;
  contextBlock: string | null;
  toolCalls: ToolCall[] | null;
  toolCallId: string | null;
  untrusted: boolean;
};

/** All messages from the conversation's context start on (all if none), oldest first. */
export function activeContext(db: Database, userId: number, conversationId: number): ContextMessage[] {
  return db
    .query<
      Omit<ContextMessage, "toolCalls" | "untrusted"> & { toolCalls: string | null; untrusted: number },
      [number, number]
    >(
      `SELECT m.id, m.role, m.content, m.context_block AS contextBlock, m.tool_calls AS toolCalls,
         m.tool_call_id AS toolCallId, m.untrusted
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.conversation_id = ? AND c.user_id = ? AND m.id >= coalesce(c.context_start_message_id, 0)
       ORDER BY m.id`,
    )
    .all(conversationId, userId)
    .map((row) => ({
      ...row,
      toolCalls: row.toolCalls === null ? null : (JSON.parse(row.toolCalls) as ToolCall[]),
      untrusted: row.untrusted === 1,
    }));
}

/** Tool rounds already stored for a user message, by any attempt to answer it. */
export function countToolRounds(db: Database, userId: number, userMessageId: number): number {
  return (
    db
      .query<{ n: number }, [number, number]>(
        `SELECT count(*) AS n FROM messages u
         JOIN conversations c ON c.id = u.conversation_id AND c.user_id = ?
         JOIN messages r ON r.conversation_id = u.conversation_id AND r.id > u.id AND r.role = 'assistant'
           AND r.tool_calls IS NOT NULL
         WHERE u.id = ? AND r.id <= coalesce(
           (SELECT n.id - 1 FROM messages n WHERE n.conversation_id = u.conversation_id AND n.role = 'user'
             AND n.id > u.id ORDER BY n.id LIMIT 1), 9223372036854775807)`,
      )
      .get(userId, userMessageId)?.n ?? 0
  );
}

/** True if the active context holds content from outside the house, or text written while it was there. */
export function hasUntrustedContext(db: Database, userId: number, conversationId: number): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = ? AND c.user_id = ? AND m.untrusted = 1
           AND m.id >= coalesce(c.context_start_message_id, 0)
         LIMIT 1`,
      )
      .get(conversationId, userId) !== null
  );
}

/** Stores the `sources` events a tool call sent, with its result. */
export function storeSources(db: Database, messageId: number, sources: unknown[]) {
  if (sources.length === 0) return;
  db.query("INSERT INTO message_sources (message_id, sources) VALUES (?, ?)").run(messageId, JSON.stringify(sources));
}

/** Stores the URLs a tool result makes readable for `web_fetch`. */
export function linkUrls(db: Database, messageId: number, urls: string[]) {
  for (const url of new Set(urls)) {
    db.query("INSERT INTO message_urls (message_id, url) VALUES (?, ?)").run(messageId, url);
  }
}

/** What `web_fetch` may read in a conversation: the user's own messages and the stored result URLs, oldest first. */
export function fetchSources(
  db: Database,
  userId: number,
  conversationId: number,
): { userTexts: string[]; urls: string[] } {
  const userTexts = db
    .query<{ content: string }, [number, number]>(
      `SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.conversation_id = ? AND c.user_id = ? AND m.role = 'user' ORDER BY m.id`,
    )
    .all(conversationId, userId)
    .map((row) => row.content);
  const urls = db
    .query<{ url: string }, [number, number]>(
      `SELECT u.url FROM message_urls u JOIN messages m ON m.id = u.message_id
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.conversation_id = ? AND c.user_id = ? ORDER BY m.id, u.rowid`,
    )
    .all(conversationId, userId)
    .map((row) => row.url);
  return { userTexts, urls };
}

/** A search hit. `untrusted` marks an answer written while content from outside was in its context. */
export type MessageHit = Message & { untrusted: boolean };

/** The best `limit` of the user's messages that match, by score, ties newest first. */
function rankedMessages(db: Database, userId: number, match: string, terms: string[], limit: number) {
  const ranked = [...keywordScores(db, userId, match, terms, "messages")].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  // As in SQL, a negative limit means no limit.
  const ids = (limit < 0 ? ranked : ranked.slice(0, limit)).map(([id]) => id);
  if (ids.length === 0) return [];
  const rows = db
    .query<Message & { untrusted: number }, number[]>(
      `SELECT ${MESSAGE_COLUMNS}, m.untrusted FROM messages m WHERE m.id IN (${ids.map(() => "?").join(", ")})`,
    )
    .all(...ids);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Keyword search over the user's own user and assistant messages, best first. */
export function searchMessages(db: Database, userId: number, input: string, limit = 10): MessageHit[] {
  const query = buildSearchQuery(input);
  if (query.kind === "none") return [];
  type Row = Message & { untrusted: number };
  const rows: Row[] =
    query.kind === "like"
      ? db
          .query<Row, [number, string, number]>(
            `SELECT ${MESSAGE_COLUMNS}, m.untrusted FROM messages m JOIN conversations c ON c.id = m.conversation_id
             WHERE c.user_id = ? AND m.role IN ('user', 'assistant') AND m.content LIKE ? ESCAPE '\\'
             ORDER BY m.id DESC LIMIT ?`,
          )
          .all(userId, query.pattern, limit)
      : rankedMessages(db, userId, query.match, query.terms, limit);
  return rows.map((row) => ({ ...row, untrusted: row.untrusted === 1 }));
}

function setTags(db: Database, memoryId: number, tags: string[]) {
  db.query("DELETE FROM memory_tags WHERE memory_id = ?").run(memoryId);
  for (const tag of new Set(tags))
    db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)").run(memoryId, tag);
}

/** True if the message is in one of the user's conversations. */
function ownMessage(db: Database, userId: number, messageId: number): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.user_id = ?`,
      )
      .get(messageId, userId) !== null
  );
}

/** Memory text and tags as the writing user spells them (docs/api.md: de-CH has no ß). */
function writtenBy(db: Database, userId: number) {
  const user = getUser(db, userId);
  if (!user) throw new NotFoundError();
  return (text: string) => spell(user, text);
}

export function createMemory(db: Database, userId: number, memory: NewMemory, now = Date.now()): Memory {
  return db.transaction(() => {
    const written = writtenBy(db, userId);
    if (memory.sourceMessageId !== undefined && !ownMessage(db, userId, memory.sourceMessageId)) {
      throw new NotFoundError();
    }
    const row = db
      .query<
        { id: number },
        [string, number, string, number, string | null, string | null, number | null, string, number]
      >(
        `INSERT INTO memories (scope, owner_user_id, content, sensitive, suggested_scope, lang, source_message_id,
           created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        memory.scope,
        userId,
        written(memory.content.normalize("NFC")),
        memory.sensitive ? 1 : 0,
        memory.suggestedScope ?? null,
        memory.lang ?? null,
        memory.sourceMessageId ?? null,
        memory.createdBy,
        now,
      );
    if (!row) throw new Error("Insert returned no row");
    if (memory.unjudged) db.query("UPDATE memories SET unjudged = 1 WHERE id = ?").run(row.id);
    setTags(db, row.id, (memory.tags ?? []).map(written));
    const created = getMemory(db, userId, row.id);
    if (!created) throw new Error("Created memory is not readable");
    if (memory.sourceMessageId !== undefined) recordMemoryChange(db, memory.sourceMessageId, created, "saved");
    return created;
  })();
}

/** A family memory or one of the user's own. */
export function getMemory(db: Database, userId: number, id: number): Memory | undefined {
  const row = db
    .query<MemoryRow, [number, number]>(`SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id = ? AND ${MEMORY_VISIBLE}`)
    .get(id, userId);
  return row ? toMemory(row) : undefined;
}

/** `swissTags`: a tag with ß and one with ss count as the same, as a de-CH user sees them. */
export type MemoryFilter = {
  scope?: Memory["scope"];
  tags?: string[];
  q?: string;
  limit?: number;
  swissTags?: boolean;
};

/**
 * Family memories and the user's own, newest first. `scope: "user"` means the user's own private ones; every tag must
 * match; `q` is a keyword search, best first.
 */
export function listMemories(db: Database, userId: number, filter: MemoryFilter = {}): Memory[] {
  const where = [MEMORY_VISIBLE];
  const params: (string | number)[] = [userId];
  if (filter.scope) {
    where.push("m.scope = ?");
    params.push(filter.scope);
  }
  for (const tag of filter.tags ?? []) {
    const stored = filter.swissTags ? "replace(t.tag, 'ß', 'ss')" : "t.tag";
    where.push(`EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND ${stored} = ?)`);
    params.push(filter.swissTags ? swiss(tag) : tag);
  }
  let from = "memories m";
  let scores: Map<number, number> | undefined;
  if (filter.q !== undefined) {
    const query = buildSearchQuery(filter.q);
    if (query.kind === "none") return [];
    if (query.kind === "like") {
      where.push("m.content LIKE ? ESCAPE '\\'");
      params.push(query.pattern);
    } else {
      from = "memories_fts JOIN memories m ON m.id = memories_fts.rowid";
      where.push("memories_fts MATCH ?");
      params.push(query.match);
      scores = keywordScores(db, userId, query.match, query.terms);
    }
  }
  const order = `FROM ${from} WHERE ${where.join(" AND ")} ORDER BY m.updated_at DESC, m.id DESC`;
  if (!scores) {
    return db
      .query<MemoryRow, (string | number)[]>(`SELECT ${MEMORY_COLUMNS} ${order} LIMIT ?`)
      .all(...params, filter.limit ?? -1)
      .map(toMemory);
  }
  // Ranked here, so the limit comes after the sort; only the memories that stay are read whole.
  const score = (id: number) => scores.get(id) ?? 0;
  const ranked = db
    .query<{ id: number }, (string | number)[]>(`SELECT m.id ${order}`)
    .all(...params)
    .map((row) => row.id)
    .sort((a, b) => score(b) - score(a));
  const ids = filter.limit === undefined || filter.limit < 0 ? ranked : ranked.slice(0, filter.limit);
  const byId = new Map(getMemories(db, userId, ids).map((memory) => [memory.id, memory]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

const foldedChars = new Map<string, string>();

/**
 * A text as the trigram tokenizer with `remove_diacritics 1` sees it: case folded (upper then lower, so "ſ" is "s" as
 * there), accents removed from ASCII letters only. A few rare letters fold otherwise in SQLite's tables ("İ", "ǡ",
 * letters newer than them); that changes a count, never which memories match.
 */
function fold(text: string): string {
  return text.replace(/[A-Z]|[^\0-\x7F]/gu, (char) => {
    let folded = foldedChars.get(char);
    if (folded === undefined) {
      const upper = char.toUpperCase();
      const lower = [...upper].length === 1 ? upper.toLowerCase() : char.toLowerCase();
      folded = [...lower].length === 1 ? lower : char;
      const parts = folded.normalize("NFD");
      if (/^[a-z]\p{M}+$/u.test(parts)) folded = parts.charAt(0);
      foldedChars.set(char, folded);
    }
    return folded;
  });
}

function occurrences(text: string, phrase: string): number {
  let count = 0;
  for (let at = text.indexOf(phrase); at !== -1; at = text.indexOf(phrase, at + 1)) count++;
  return count;
}

/** Trigrams of a text, as the index counts them. */
function trigrams(text: string): number {
  // Code points: the length minus the second half of each surrogate pair.
  let points = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        points--;
        i++;
      }
    }
  }
  return Math.max(points - 2, 0);
}

/** What differs between the two indexes: the rows a user may get (`visible` takes the user id once). */
const keywordSources = {
  memories: { index: "memories_fts", table: "memories", join: "", visible: MEMORY_VISIBLE },
  // The index holds only user and assistant messages.
  messages: {
    index: "messages_fts",
    table: "messages",
    join: "JOIN conversations c ON c.id = m.conversation_id",
    visible: "c.user_id = ?",
  },
};

/**
 * FTS5's `bm25` (k1 1.2, b 0.75, both columns weighted 1) of the visible memories (or the user's own messages) that
 * match `match` (made of `terms`), by id, higher is better. Its counts are taken over the visible rows only: the
 * built-in one counts every row of the index, so another user's private memories or messages would change the order
 * (issues 127 and 143).
 */
export function keywordScores(
  db: Database,
  userId: number,
  match: string,
  terms: string[],
  from: keyof typeof keywordSources = "memories",
): Map<number, number> {
  const source = keywordSources[from];
  const k1 = 1.2;
  const b = 0.75;
  const phrases = terms.map(fold);
  const rows = db
    .query<{ id: number; content: string; normalized: string }, [string, number]>(
      `SELECT m.id, f.content, f.normalized FROM ${source.index} f JOIN ${source.table} m ON m.id = f.rowid
       ${source.join} WHERE ${source.index} MATCH ? AND ${source.visible}`,
    )
    .all(match, userId);
  if (rows.length === 0) return new Map();
  const visible = db
    .query<{ count: number; tokens: number }, [number]>(
      `SELECT count(*) AS count, total(max(length(f.content) - 2, 0) + max(length(f.normalized) - 2, 0)) AS tokens
       FROM ${source.table} m ${source.join} JOIN ${source.index} f ON f.rowid = m.id WHERE ${source.visible}`,
    )
    .get(userId);
  if (!visible) throw new Error("Count returned no row");
  const averageLength = visible.tokens / visible.count;
  const counted = rows.map((row) => {
    // Both columns in one text: a phrase has only letters and digits, so it cannot match across the line break.
    const text = fold(`${row.content}\n${row.normalized}`);
    // Terms such as "Wetter" and "wetter" fold to one phrase: search the text for it once.
    const found = new Map<string, number>();
    return {
      id: row.id,
      length: trigrams(row.content) + trigrams(row.normalized),
      frequencies: phrases.map((phrase) => {
        let count = found.get(phrase);
        if (count === undefined) found.set(phrase, (count = occurrences(text, phrase)));
        return count;
      }),
    };
  });
  const idf = phrases.map((_, i) => {
    const hits = counted.filter((row) => (row.frequencies[i] ?? 0) > 0).length;
    const value = Math.log((visible.count - hits + 0.5) / (hits + 0.5));
    return value <= 0 ? 1e-6 : value;
  });
  return new Map(
    counted.map((row) => {
      let score = 0;
      for (const [i, frequency] of row.frequencies.entries()) {
        // In the order of SQLite's own sum, so the scores round the same.
        score +=
          (idf[i] ?? 0) * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + (b * row.length) / averageLength)));
      }
      return [row.id, score];
    }),
  );
}

/** Tags of the visible memories (or of one scope) with their counts, most used first. */
export function memoryTags(db: Database, userId: number, scope?: Memory["scope"]): { tag: string; count: number }[] {
  return db
    .query<{ tag: string; count: number }, [number, string | null, string | null]>(
      `SELECT t.tag, count(*) AS count FROM memory_tags t JOIN memories m ON m.id = t.memory_id
       WHERE ${MEMORY_VISIBLE} AND (? IS NULL OR m.scope = ?) GROUP BY t.tag ORDER BY count DESC, t.tag`,
    )
    .all(userId, scope ?? null, scope ?? null);
}

export type MemoryChange = Memory & { action: "saved" | "updated" | "shared"; changedSince: boolean };

/**
 * Records what a user message did to a memory last, with the memory's `updatedAt` after the change and the
 * `previousContent` its event showed. A memory created or updated with a source message records itself; the memory
 * tools record their updates and shares.
 */
export function recordMemoryChange(
  db: Database,
  messageId: number,
  memory: Pick<Memory, "id" | "updatedAt" | "previousContent">,
  action: MemoryChange["action"],
) {
  db.query(
    `INSERT INTO memory_changes (message_id, memory_id, action, updated_at, previous_content) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (message_id, memory_id) DO UPDATE SET action = excluded.action, updated_at = excluded.updated_at,
       previous_content = excluded.previous_content`,
  ).run(messageId, memory.id, action, memory.updatedAt, memory.previousContent);
}

/**
 * What these messages of the user did to memories the user can still see, by message id, each with the
 * `previousContent` its event showed. `changedSince` is true if the memory changed again after that, by anyone.
 */
export function memoryChanges(db: Database, userId: number, messageIds: number[]): Map<number, MemoryChange[]> {
  const byMessage = new Map<number, MemoryChange[]>();
  if (messageIds.length === 0) return byMessage;
  type Row = MemoryRow & {
    messageId: number;
    action: MemoryChange["action"];
    changedSince: number;
    shownPrevious: string | null;
  };
  const rows = db
    .query<Row, number[]>(
      `SELECT ${MEMORY_COLUMNS}, x.message_id AS messageId, x.action, m.updated_at != x.updated_at AS changedSince,
         x.previous_content AS shownPrevious
       FROM memory_changes x JOIN memories m ON m.id = x.memory_id
       JOIN messages msg ON msg.id = x.message_id JOIN conversations c ON c.id = msg.conversation_id AND c.user_id = ?
       WHERE x.message_id IN (${messageIds.map(() => "?").join(", ")}) AND ${MEMORY_VISIBLE} ORDER BY m.id`,
    )
    .all(userId, ...messageIds, userId);
  for (const { messageId, action, changedSince, shownPrevious, ...row } of rows) {
    // An entry changed since offers no earlier text: an Undo with the current version would pass its guard.
    const changed = changedSince === 1;
    const change = { ...toMemory(row), previousContent: changed ? null : shownPrevious, action, changedSince: changed };
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), change]);
  }
  return byMessage;
}

/**
 * The `sources` events of the turns of these assistant messages of the user, in order, by message id. A turn runs from
 * a user message to the next one, so a reply generated again after a failure keeps the sources of the stored rounds.
 * They go to the turn's last assistant message with text; its other messages get none. Each lookup walks the
 * conversation's index from the message to the turn's ends, so a page costs the same in a long conversation.
 */
export function replySources(db: Database, userId: number, messageIds: number[]): Map<number, unknown[]> {
  const byMessage = new Map<number, unknown[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = db
    .query<{ id: number; sources: string }, number[]>(
      `SELECT b.id, (SELECT json_group_array(json(s.sources) ORDER BY t.id) FROM messages t
           JOIN message_sources s ON s.message_id = t.id
           WHERE t.conversation_id = b.conversationId AND t.id > b.turnStart AND t.id < b.turnEnd
         ) AS sources
       FROM (
         SELECT m.id, m.conversation_id AS conversationId,
           coalesce((SELECT u.id FROM messages u WHERE u.conversation_id = m.conversation_id AND u.role = 'user'
             AND u.id < m.id ORDER BY u.id DESC LIMIT 1), 0) AS turnStart,
           coalesce((SELECT u.id FROM messages u WHERE u.conversation_id = m.conversation_id AND u.role = 'user'
             AND u.id > m.id ORDER BY u.id LIMIT 1), 9223372036854775807) AS turnEnd
         FROM messages m JOIN conversations c ON c.id = m.conversation_id AND c.user_id = ?
         WHERE m.id IN (${messageIds.map(() => "?").join(", ")}) AND m.role = 'assistant'
       ) b
       WHERE NOT EXISTS (SELECT 1 FROM messages n WHERE n.conversation_id = b.conversationId AND n.id > b.id
         AND n.id < b.turnEnd AND n.role = 'assistant' AND n.content != '')`,
    )
    .all(userId, ...messageIds);
  for (const { id, sources } of rows) byMessage.set(id, (JSON.parse(sources) as unknown[][]).flat());
  return byMessage;
}

/**
 * Changes content, scope, tags, the sensitive mark, the suggestion or the source message. Any member may edit a family
 * memory; only its author may make it private. Sharing or new content clears the suggestion.
 * Throws NotFoundError if the memory is not visible to the user, ForbiddenError for the author rule.
 */
export function updateMemory(
  db: Database,
  userId: number,
  id: number,
  changes: {
    content?: string;
    scope?: Memory["scope"];
    tags?: string[];
    sensitive?: boolean;
    suggestedScope?: "family" | null;
    sourceMessageId?: number;
    /** A tool wrote the text: if it changed, the extractor judges whether it is sensitive. */
    unjudged?: boolean;
  },
  now = Date.now(),
): Memory {
  return db.transaction(() => {
    const current = getMemory(db, userId, id);
    if (!current) throw new NotFoundError();
    if (changes.sourceMessageId !== undefined && !ownMessage(db, userId, changes.sourceMessageId)) {
      throw new NotFoundError();
    }
    const scope = changes.scope ?? current.scope;
    if (current.scope === "family" && scope === "user" && current.ownerUserId !== userId) {
      throw new ForbiddenError("Only the author can make a family memory private");
    }
    const written = writtenBy(db, userId);
    const content = changes.content === undefined ? current.content : written(changes.content.normalize("NFC"));
    const edited = content !== current.content;
    const tags = changes.tags?.map(written);
    const retagged = tags !== undefined && [...new Set(tags)].sort().join("\n") !== current.tags.join("\n");
    // Other members' saved prompts must not keep a line that changed or became private.
    if (edited || retagged || (current.scope === "family" && scope === "user")) scrubMemoryLines(db, id);
    // Sharing a private memory must not expose its earlier wording.
    const previous =
      current.scope === "user" && scope === "family" ? null : edited ? current.content : current.previousContent;
    // The WHERE repeats the access rule, so the write itself is scoped too. New text needs a new embedding.
    const sensitive = changes.sensitive ?? current.sensitive;
    // A given suggestion wins; otherwise new text drops the old one, which was for the old text. Family has none.
    const kept = edited ? null : current.suggestedScope;
    const suggested = scope === "family" ? null : changes.suggestedScope === undefined ? kept : changes.suggestedScope;
    // The version always moves forward, also when the clock repeats: `ifUpdatedAt` and `changedSince` rely on it.
    db.query(
      `UPDATE memories SET content = ?, scope = ?, previous_content = ?, sensitive = ?, suggested_scope = ?,
         updated_at = max(?, updated_at + 1),
         embedding = CASE WHEN ? THEN NULL ELSE embedding END,
         embedding_model = CASE WHEN ? THEN NULL ELSE embedding_model END
       WHERE id = ? AND (scope = 'family' OR owner_user_id = ?)`,
    ).run(content, scope, previous, sensitive ? 1 : 0, suggested, now, edited, edited, id, userId);
    if (edited && changes.unjudged) db.query("UPDATE memories SET unjudged = 1 WHERE id = ?").run(id);
    if (tags) setTags(db, id, tags);
    if (changes.sourceMessageId !== undefined) {
      db.query("UPDATE memories SET source_message_id = ? WHERE id = ?").run(changes.sourceMessageId, id);
    }
    const updated = getMemory(db, userId, id);
    if (!updated) throw new Error("Updated memory is not readable");
    if (changes.sourceMessageId !== undefined) {
      // Like the tool's event: an update that changed no text offers no earlier text.
      const shown = { ...updated, previousContent: edited ? updated.previousContent : null };
      recordMemoryChange(db, changes.sourceMessageId, shown, "updated");
    }
    return updated;
  })();
}

/**
 * Returns false if the memory is not visible to the user. Its line leaves every saved context block first; tags, index
 * entry, embedding and context links go with the row.
 */
export function deleteMemory(db: Database, userId: number, id: number): boolean {
  return db.transaction(() => {
    if (!getMemory(db, userId, id)) return false;
    scrubMemoryLines(db, id);
    db.query("DELETE FROM memories WHERE id = ? AND (scope = 'family' OR owner_user_id = ?)").run(id, userId);
    return true;
  })();
}

/**
 * Part of deleting a user, inside the caller's transaction: their private memories go, the family memories they wrote
 * stay without an author. No lines to scrub: a private memory is only ever shown in its owner's own conversations,
 * which go with the user.
 */
export function removeAuthor(db: Database, userId: number) {
  db.query("DELETE FROM memories WHERE owner_user_id = ? AND scope = 'user'").run(userId);
  db.query("UPDATE memories SET owner_user_id = NULL WHERE owner_user_id = ?").run(userId);
}

/** `text` without the lines of these memories (lines starting with `- #<id> `). */
export function withoutMemoryLines(text: string, memoryIds: number[]): string {
  const prefixes = memoryIds.map((id) => `- #${id} `);
  return text
    .split("\n")
    .filter((line) => !prefixes.some((prefix) => line.startsWith(prefix)))
    .join("\n");
}

/**
 * Removes the memory's line from all users' saved context blocks and stored tool results (`search_memory`), then their
 * links to it. The links are the only way to find those rows, so this runs before the memory is deleted, edited,
 * retagged or made private.
 */
function scrubMemoryLines(db: Database, memoryId: number) {
  const linked = db
    .query<{ id: number; role: Message["role"]; content: string; block: string | null }, [number]>(
      `SELECT m.id, m.role, m.content, m.context_block AS block FROM message_memories l
       JOIN messages m ON m.id = l.message_id WHERE l.memory_id = ?`,
    )
    .all(memoryId);
  for (const { id, role, content, block } of linked) {
    if (role === "tool") {
      db.query("UPDATE messages SET content = ? WHERE id = ?").run(withoutMemoryLines(content, [memoryId]), id);
    } else if (block !== null) {
      db.query("UPDATE messages SET context_block = ? WHERE id = ?").run(withoutMemoryLines(block, [memoryId]), id);
    }
  }
  db.query("DELETE FROM message_memories WHERE memory_id = ?").run(memoryId);
}

/**
 * Records which memories a stored message shows, so a later change can scrub them, and that its conversation showed
 * them (see markShown).
 */
export function linkMemories(db: Database, messageId: number, memoryIds: number[]) {
  for (const memoryId of new Set(memoryIds)) {
    db.query("INSERT INTO message_memories (message_id, memory_id) VALUES (?, ?)").run(messageId, memoryId);
  }
  const conversation = db
    .query<{ id: number }, [number]>("SELECT conversation_id AS id FROM messages WHERE id = ?")
    .get(messageId);
  if (conversation) markShown(db, conversation.id, memoryIds);
}

/**
 * Records that the conversation showed these memories, with their current text and tags as one line, added only if
 * that line is new; skips memories deleted meanwhile and those its user can no longer see (made private by a relative
 * since the search found them: their new text was never shown). Kept through edits and retags; gone with the memory or the
 * conversation.
 */
export function markShown(db: Database, conversationId: number, memoryIds: number[]) {
  for (const memoryId of new Set(memoryIds)) {
    db.query(
      `INSERT INTO conversation_memories (conversation_id, memory_id, shown)
       SELECT ?1, m.id, replace(m.content, char(10), ' ')
         || coalesce(' ' || (SELECT group_concat(tag, ' ') FROM (SELECT tag FROM memory_tags WHERE memory_id = m.id ORDER BY tag)), '')
       FROM memories m
       WHERE m.id = ?2
         AND (m.scope = 'family' OR m.owner_user_id = (SELECT user_id FROM conversations WHERE id = ?1))
       ON CONFLICT (conversation_id, memory_id) DO UPDATE SET shown = shown || char(10) || excluded.shown
       WHERE instr(char(10) || shown || char(10), char(10) || excluded.shown || char(10)) = 0`,
    ).run(conversationId, memoryId);
  }
}

/** Stores a memory's vector, unless its content changed since `content` was read. */
export function setEmbedding(db: Database, id: number, content: string, model: string, vector: Float32Array) {
  db.query("UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ?").run(
    new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
    model,
    id,
    content,
  );
}

/** The next memory that has no embedding of this model, except those in `skip`, or none. */
export function nextUnembedded(
  db: Database,
  model: string,
  skip: Set<number>,
): { id: number; content: string } | undefined {
  return (
    db
      .query<{ id: number; content: string }, [string, string]>(
        `SELECT id, content FROM memories WHERE (embedding IS NULL OR embedding_model IS NOT ?)
           AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`,
      )
      .get(model, JSON.stringify([...skip])) ?? undefined
  );
}

/** Vectors of this model of the memories the user can see, loaded with the access filter in SQL. */
export function visibleEmbeddings(
  db: Database,
  userId: number,
  model: string,
): { id: number; embedding: Uint8Array }[] {
  return db
    .query<{ id: number; embedding: Uint8Array }, [string, number]>(
      `SELECT m.id, m.embedding FROM memories m WHERE m.embedding_model = ? AND m.embedding IS NOT NULL AND ${MEMORY_VISIBLE}`,
    )
    .all(model, userId);
}

/** Visible memories with a digit in their text or saved from `from` to `to` (ms): what a search by time reads. */
export function datedMemories(db: Database, userId: number, from: number, to: number): Memory[] {
  return db
    .query<MemoryRow, number[]>(
      `SELECT ${MEMORY_COLUMNS} FROM memories m
       WHERE ${MEMORY_VISIBLE} AND (m.content GLOB '*[0-9]*' OR m.updated_at BETWEEN ? AND ?)`,
    )
    .all(userId, from, to)
    .map(toMemory);
}

/** Which of these tags (compared with ß as ss) a visible memory carries: a hidden tag never matches. */
export function visibleTags(db: Database, userId: number, tags: string[]): string[] {
  if (tags.length === 0) return [];
  return db
    .query<{ tag: string }, [number, string]>(
      `SELECT DISTINCT replace(t.tag, 'ß', 'ss') AS tag FROM memory_tags t JOIN memories m ON m.id = t.memory_id
       WHERE ${MEMORY_VISIBLE} AND replace(t.tag, 'ß', 'ss') IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, JSON.stringify(tags))
    .map((row) => row.tag);
}

/** Up to `limit` visible memories with this tag (compared with ß as ss), newest first, leaving out `skip`. */
export function taggedMemories(db: Database, userId: number, tag: string, skip: number[], limit: number): Memory[] {
  return db
    .query<MemoryRow, [number, string, string, number]>(
      `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE ${MEMORY_VISIBLE}
         AND EXISTS (SELECT 1 FROM memory_tags t WHERE t.memory_id = m.id AND replace(t.tag, 'ß', 'ss') = ?)
         AND m.id NOT IN (SELECT value FROM json_each(?))
       ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`,
    )
    .all(userId, tag, JSON.stringify(skip), limit)
    .map(toMemory);
}

/** Visible memories by id, in no particular order. */
export function getMemories(db: Database, userId: number, ids: number[]): Memory[] {
  if (ids.length === 0) return [];
  return db
    .query<MemoryRow, number[]>(
      `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE m.id IN (${ids.map(() => "?").join(", ")}) AND ${MEMORY_VISIBLE}`,
    )
    .all(...ids, userId)
    .map(toMemory);
}

/** The text, modality and saved context block of the user's own message. */
export function getUserMessage(
  db: Database,
  userId: number,
  id: number,
): { content: string; modality: Message["modality"]; contextBlock: string | null; createdAt: number } | undefined {
  return (
    db
      .query<
        { content: string; modality: Message["modality"]; contextBlock: string | null; createdAt: number },
        [number, number]
      >(
        `SELECT m.content, m.modality, m.context_block AS contextBlock, m.created_at AS createdAt FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ? AND c.user_id = ? AND m.role = 'user'`,
      )
      .get(id, userId) ?? undefined
  );
}

/** Memories in the saved context blocks of the conversation's active context, except the one of `exceptMessageId`. */
export function memoriesInContext(db: Database, userId: number, conversationId: number, exceptMessageId: number) {
  return new Set(
    db
      .query<{ id: number }, [number, number, number]>(
        `SELECT DISTINCT l.memory_id AS id FROM message_memories l JOIN messages m ON m.id = l.message_id
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = ? AND c.user_id = ? AND m.id >= coalesce(c.context_start_message_id, 0) AND m.id != ?`,
      )
      .all(conversationId, userId, exceptMessageId)
      .map((row) => row.id),
  );
}

/** Memories the conversation showed in a context block or a tool result, with the text and tags as shown. */
export function memoriesShownIn(db: Database, userId: number, conversationId: number): { id: number; shown: string }[] {
  return db
    .query<{ id: number; shown: string }, [number, number]>(
      `SELECT s.memory_id AS id, s.shown FROM conversation_memories s JOIN conversations c ON c.id = s.conversation_id
       WHERE s.conversation_id = ? AND c.user_id = ?`,
    )
    .all(conversationId, userId);
}

/** True if it is the user's own user message and no row follows it in its conversation. */
export function isLastMessage(db: Database, userId: number, messageId: number): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ? AND c.user_id = ? AND m.role = 'user'
           AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.conversation_id = m.conversation_id AND n.id > m.id)`,
      )
      .get(messageId, userId) !== null
  );
}

/**
 * Saves the context block of the user's message with the memories in it, replacing earlier ones. Only while no other
 * row follows the message, so a prompt the model has seen never changes. Returns false if nothing was written.
 */
export function setContextMemories(
  db: Database,
  userId: number,
  messageId: number,
  block: string,
  memoryIds: number[],
): boolean {
  return db.transaction(() => {
    if (!isLastMessage(db, userId, messageId)) return false;
    db.query("UPDATE messages SET context_block = ? WHERE id = ?").run(block, messageId);
    db.query("DELETE FROM message_memories WHERE message_id = ?").run(messageId);
    linkMemories(db, messageId, memoryIds);
    return true;
  })();
}

/** Adds text to the end of the user's own user message. */
export function appendToUserMessage(db: Database, userId: number, messageId: number, text: string) {
  const changed = db
    .query(
      `UPDATE messages SET content = content || ? WHERE id = ? AND role = 'user'
         AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)`,
    )
    .run(text.normalize("NFC"), messageId, userId);
  if (changed.changes === 0) throw new NotFoundError();
}

/**
 * Drops the last `unheard` characters of the user's assistant message, and trailing space, and marks it interrupted.
 * The message holds the end of the reply's text, so the caller counts from the end.
 */
export function cutAnswer(db: Database, userId: number, messageId: number, unheard: number) {
  db.transaction(() => {
    const row = db
      .query<{ content: string }, [number, number]>(
        `SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ? AND c.user_id = ? AND m.role = 'assistant' AND m.tool_calls IS NULL`,
      )
      .get(messageId, userId);
    if (!row) return;
    const content = row.content.slice(0, Math.max(0, row.content.length - unheard)).trimEnd();
    db.query("UPDATE messages SET content = ?, interrupted = 1 WHERE id = ?").run(content, messageId);
  })();
}

/**
 * Deletes the user's assistant message if it is the last message of its conversation and asked for no tools. Returns
 * false if it is not.
 */
export function deleteLastAnswer(db: Database, userId: number, messageId: number): boolean {
  return (
    db
      .query(
        `DELETE FROM messages WHERE id = ? AND role = 'assistant' AND tool_calls IS NULL
           AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)
           AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.conversation_id = messages.conversation_id AND n.id > messages.id)`,
      )
      .run(messageId, userId).changes > 0
  );
}

/** Keyword search over family memories and the user's own. */
export function searchMemories(db: Database, userId: number, input: string, limit = 10): Memory[] {
  return listMemories(db, userId, { q: input, limit });
}

/**
 * Conversations with messages after their extraction marker whose newest message is from `idleBefore` or earlier,
 * the longest idle first. Across all users: only the extractor uses it, and it reads each one as its owner.
 */
export function dueConversations(db: Database, idleBefore: number): { id: number; userId: number }[] {
  return db
    .query<{ id: number; userId: number }, [number]>(
      `WITH pending AS (
         SELECT c.id, c.user_id AS userId,
           (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id) AS lastAt
         FROM conversations c
         WHERE EXISTS (
           SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.id > coalesce(c.extracted_until_message_id, 0)
         )
       )
       SELECT id, userId FROM pending WHERE lastAt <= ? ORDER BY lastAt, id`,
    )
    .all(idleBefore);
}

export type ExtractMessage = {
  id: number;
  role: Message["role"];
  content: string;
  hasToolCalls: boolean;
  untrusted: boolean;
  createdAt: number;
};

/**
 * The private memories without the sensitive mark whose text a tool wrote and the extractor has not judged, oldest
 * first, of every user. A family memory keeps its flag and is judged once it is private again.
 */
export function unjudgedMemories(db: Database): { id: number; ownerUserId: number; content: string }[] {
  return db
    .query<{ id: number; ownerUserId: number; content: string }, []>(
      `SELECT id, owner_user_id AS ownerUserId, content FROM memories
       WHERE unjudged = 1 AND scope = 'user' AND sensitive = 0 ORDER BY id`,
    )
    .all();
}

/**
 * Records the judgement of this text: the mark if it is sensitive, else only the flag goes. A memory whose text
 * changed meanwhile keeps its flag, so its new text is judged; so does one that was shared meanwhile and is sensitive;
 * one deleted changes nothing. The version stays, so the chip's Undo, which names the version of its event, still works.
 */
export function settleJudgement(db: Database, id: number, content: string, sensitive: boolean) {
  db.query(
    sensitive
      ? `UPDATE memories SET sensitive = 1, suggested_scope = NULL, unjudged = 0
         WHERE id = ? AND scope = 'user' AND sensitive = 0 AND content = ?`
      : "UPDATE memories SET unjudged = 0 WHERE id = ? AND content = ?",
  ).run(id, content);
}

/** Up to `limit` messages of the user's conversation after its extraction marker, oldest first. */
export function messagesToExtract(
  db: Database,
  userId: number,
  conversationId: number,
  limit: number,
): ExtractMessage[] {
  return db
    .query<Omit<ExtractMessage, "hasToolCalls" | "untrusted"> & { hasToolCalls: number; untrusted: number }, number[]>(
      `SELECT m.id, m.role, m.content, m.tool_calls IS NOT NULL AS hasToolCalls, m.untrusted, m.created_at AS createdAt
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.conversation_id = ? AND c.user_id = ? AND m.id > coalesce(c.extracted_until_message_id, 0)
       ORDER BY m.id LIMIT ?`,
    )
    .all(conversationId, userId, limit)
    .map((row) => ({ ...row, hasToolCalls: row.hasToolCalls === 1, untrusted: row.untrusted === 1 }));
}

/** Id of the conversation's newest message, or undefined if it has none or is not the user's. */
export function newestMessageId(db: Database, userId: number, conversationId: number): number | undefined {
  return (
    db
      .query<{ id: number | null }, [number, number]>(
        `SELECT max(m.id) AS id FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.conversation_id = ? AND c.user_id = ?`,
      )
      .get(conversationId, userId)?.id ?? undefined
  );
}

export function setExtractedUntil(db: Database, userId: number, conversationId: number, messageId: number) {
  db.query("UPDATE conversations SET extracted_until_message_id = ? WHERE id = ? AND user_id = ?").run(
    messageId,
    conversationId,
    userId,
  );
}
