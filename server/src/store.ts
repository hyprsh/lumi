import type { Database } from "bun:sqlite";
import { buildSearchQuery } from "./search.ts";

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
};
export type Memory = {
  id: number;
  scope: "family" | "user";
  ownerUserId: number;
  content: string;
  previousContent: string | null;
  sensitive: boolean;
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
  lang?: string;
  sourceMessageId?: number;
};

const MEMORY_COLUMNS = `m.id, m.scope, m.owner_user_id AS ownerUserId, m.content, m.previous_content AS previousContent,
  m.sensitive, m.lang, m.created_by AS createdBy, m.updated_at AS updatedAt,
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

export function listConversations(db: Database, userId: number): Conversation[] {
  return db
    .query<Conversation, [number]>(
      "SELECT id, user_id AS userId, title, updated_at AS updatedAt FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, id DESC",
    )
    .all(userId);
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
      .query<{ id: number }, [number, string, string, string, string | null, string | null, number]>(
        `INSERT INTO messages (conversation_id, role, modality, content, lang, client_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(conversationId, message.role, modality, content, message.lang ?? null, message.clientMessageId ?? null, now);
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

/** Keyword search over the user's own user and assistant messages. */
export function searchMessages(db: Database, userId: number, input: string, limit = 10): Message[] {
  const query = buildSearchQuery(input);
  if (query.kind === "none") return [];
  if (query.kind === "like") {
    return db
      .query<Message, [number, string, number]>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.user_id = ? AND m.role IN ('user', 'assistant') AND m.content LIKE ? ESCAPE '\\'
         ORDER BY m.id DESC LIMIT ?`,
      )
      .all(userId, query.pattern, limit);
  }
  return db
    .query<Message, [string, number, number]>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
       JOIN conversations c ON c.id = m.conversation_id
       WHERE messages_fts MATCH ? AND c.user_id = ? ORDER BY messages_fts.rank, m.id DESC LIMIT ?`,
    )
    .all(query.match, userId, limit);
}

function setTags(db: Database, memoryId: number, tags: string[]) {
  db.query("DELETE FROM memory_tags WHERE memory_id = ?").run(memoryId);
  for (const tag of new Set(tags))
    db.query("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)").run(memoryId, tag);
}

export function createMemory(db: Database, userId: number, memory: NewMemory, now = Date.now()): Memory {
  return db.transaction(() => {
    if (memory.sourceMessageId !== undefined) {
      const own = db
        .query(
          `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.user_id = ?`,
        )
        .get(memory.sourceMessageId, userId);
      if (!own) throw new NotFoundError();
    }
    const row = db
      .query<{ id: number }, [string, number, string, number, string | null, number | null, string, number]>(
        `INSERT INTO memories (scope, owner_user_id, content, sensitive, lang, source_message_id, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        memory.scope,
        userId,
        memory.content.normalize("NFC"),
        memory.sensitive ? 1 : 0,
        memory.lang ?? null,
        memory.sourceMessageId ?? null,
        memory.createdBy,
        now,
      );
    if (!row) throw new Error("Insert returned no row");
    setTags(db, row.id, memory.tags ?? []);
    const created = getMemory(db, userId, row.id);
    if (!created) throw new Error("Created memory is not readable");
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

export function listMemories(db: Database, userId: number): Memory[] {
  return db
    .query<MemoryRow, [number]>(
      `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE ${MEMORY_VISIBLE} ORDER BY m.updated_at DESC, m.id DESC`,
    )
    .all(userId)
    .map(toMemory);
}

/**
 * Changes content, scope or tags. Any member may edit a family memory; only its author may make it private.
 * Throws NotFoundError if the memory is not visible to the user, ForbiddenError for the author rule.
 */
export function updateMemory(
  db: Database,
  userId: number,
  id: number,
  changes: { content?: string; scope?: Memory["scope"]; tags?: string[] },
  now = Date.now(),
): Memory {
  return db.transaction(() => {
    const current = getMemory(db, userId, id);
    if (!current) throw new NotFoundError();
    const scope = changes.scope ?? current.scope;
    if (current.scope === "family" && scope === "user" && current.ownerUserId !== userId) {
      throw new ForbiddenError("Only the author can make a family memory private");
    }
    const content = changes.content?.normalize("NFC") ?? current.content;
    // Sharing a private memory must not expose its earlier wording.
    const previous =
      current.scope === "user" && scope === "family"
        ? null
        : content === current.content
          ? current.previousContent
          : current.content;
    // The WHERE repeats the access rule, so the write itself is scoped too.
    db.query(
      `UPDATE memories SET content = ?, scope = ?, previous_content = ?, updated_at = ?
       WHERE id = ? AND (scope = 'family' OR owner_user_id = ?)`,
    ).run(content, scope, previous, now, id, userId);
    if (changes.tags) setTags(db, id, changes.tags);
    const updated = getMemory(db, userId, id);
    if (!updated) throw new Error("Updated memory is not readable");
    return updated;
  })();
}

/** Returns false if the memory is not visible to the user. Tags, index entry and context links go with it. */
export function deleteMemory(db: Database, userId: number, id: number): boolean {
  const result = db
    .query("DELETE FROM memories WHERE id = ? AND (scope = 'family' OR owner_user_id = ?)")
    .run(id, userId);
  return result.changes > 0;
}

/** Keyword search over family memories and the user's own. */
export function searchMemories(db: Database, userId: number, input: string, limit = 10): Memory[] {
  const query = buildSearchQuery(input);
  if (query.kind === "none") return [];
  if (query.kind === "like") {
    return db
      .query<MemoryRow, [number, string, number]>(
        `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE ${MEMORY_VISIBLE} AND m.content LIKE ? ESCAPE '\\'
         ORDER BY m.updated_at DESC LIMIT ?`,
      )
      .all(userId, query.pattern, limit)
      .map(toMemory);
  }
  return db
    .query<MemoryRow, [string, number, number]>(
      `SELECT ${MEMORY_COLUMNS} FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ? AND ${MEMORY_VISIBLE} ORDER BY memories_fts.rank, m.updated_at DESC LIMIT ?`,
    )
    .all(query.match, userId, limit)
    .map(toMemory);
}
