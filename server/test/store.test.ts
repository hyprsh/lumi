import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { buildSearchQuery } from "../src/search.ts";
import { webSearchTool, type ToolContext } from "../src/tools.ts";
import {
  ForbiddenError,
  NotFoundError,
  appendMessage,
  countToolRounds,
  createConversation,
  createMemory,
  createUser,
  deleteConversation,
  deleteMemory,
  dueConversations,
  fetchSources,
  findReply,
  getConversation,
  getMemory,
  getUser,
  keywordScores,
  lastMessageAt,
  listConversations,
  listMemories,
  linkUrls,
  listMessages,
  memoryChanges,
  type MemoryChange,
  searchMemories,
  searchMessages,
  setExtractedUntil,
  updateMemory,
} from "../src/store.ts";

let db: Database;
let anna: number;
let ben: number;

beforeEach(() => {
  db = openDatabase(":memory:");
  const base = { role: "member", locale: "de", timeZone: "Europe/Berlin" } as const;
  anna = createUser(db, { ...base, name: "Anna" }).id;
  ben = createUser(db, { ...base, name: "Ben" }).id;
});

const memory = (userId: number, content: string, scope: "family" | "user" = "user") =>
  createMemory(db, userId, { scope, content, createdBy: "user" });

test("extraction requires pending IDs and uses the greatest timestamp, even if it predates the marker", () => {
  const empty = createConversation(db, anna, "Empty", 1).id;
  const reversed = createConversation(db, anna, "Clock changed", 1).id;
  const tied = createConversation(db, ben, "Same time", 1).id;
  const older = createConversation(db, ben, "Older", 1).id;
  const message = { role: "user", content: "The kettle is green." } as const;
  const marker = appendMessage(db, anna, reversed, message, 20);
  setExtractedUntil(db, anna, reversed, marker.id);
  appendMessage(db, anna, reversed, message, 5);
  appendMessage(db, ben, tied, message, 20);
  const oldest = appendMessage(db, ben, older, message, 10);

  expect(lastMessageAt(db, anna, reversed)).toBe(20);
  expect(lastMessageAt(db, anna, empty)).toBeUndefined();
  expect(lastMessageAt(db, ben, reversed)).toBeUndefined();
  expect(dueConversations(db, 19)).toEqual([{ id: older, userId: ben }]);
  expect(dueConversations(db, 20)).toEqual([
    { id: older, userId: ben },
    { id: reversed, userId: anna },
    { id: tied, userId: ben },
  ]);
  setExtractedUntil(db, ben, older, oldest.id);
  expect(dueConversations(db, 19)).toEqual([]);
});

describe("migrations", () => {
  test("run once and are idempotent on reopen", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lumi-")), "test.db");
    const first = openDatabase(path);
    const version = first.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    expect(version).toBeGreaterThanOrEqual(1);
    first.exec("INSERT INTO users (name, role, locale, time_zone) VALUES ('Anna', 'admin', 'de', 'UTC')");
    first.close();
    const second = openDatabase(path);
    expect(second.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(version);
    expect(second.query("SELECT id FROM users").all()).toHaveLength(1);
    expect(second.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(second.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    second.close();
  });

  test("duplicate migration versions throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
    cpSync(new URL("../migrations/", import.meta.url), dir, { recursive: true });
    writeFileSync(join(dir, "002_a.sql"), "CREATE TABLE a (x);");
    writeFileSync(join(dir, "002_b.sql"), "CREATE TABLE b (x);");
    expect(() => openDatabase(":memory:", new URL(`file://${dir}/`))).toThrow("Duplicate migration version 2");
  });

  test("migration file names must be three digits, an underscore and a name", () => {
    for (const name of ["2_c.sql", "0x2_a.sql", "2.0_a.sql", "0002_a.sql"]) {
      const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
      writeFileSync(join(dir, name), "CREATE TABLE a (x);");
      expect(() => openDatabase(":memory:", new URL(`file://${dir}/`))).toThrow("Bad migration file name");
    }
  });

  test("a migration that leaves a broken foreign key throws and is not applied", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
    cpSync(new URL("../migrations/001_init.sql", import.meta.url), join(dir, "001_init.sql"));
    writeFileSync(
      join(dir, "002_broken.sql"),
      "INSERT INTO devices (user_id, name, platform, token_hash) VALUES (9, 'a', 'b', 'c');",
    );
    const path = join(dir, "test.db");
    expect(() => openDatabase(path, new URL(`file://${dir}/`))).toThrow(
      "Migration 002_broken.sql breaks a foreign key",
    );
    const reopened = new Database(path);
    expect(reopened.query("SELECT user_version AS v FROM pragma_user_version").get()).toEqual({ v: 1 });
    expect(reopened.query("SELECT count(*) AS n FROM devices").get()).toEqual({ n: 0 });
    reopened.close();
  });

  test("002 adds the suggestion column to a database made with 001 and keeps its rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
    cpSync(new URL("../migrations/001_init.sql", import.meta.url), join(dir, "001_init.sql"));
    const path = join(dir, "test.db");
    const old = openDatabase(path, new URL(`file://${dir}/`));
    old.exec("INSERT INTO users (name, role, locale, time_zone) VALUES ('Anna', 'admin', 'de', 'UTC')");
    old.exec(
      "INSERT INTO memories (scope, owner_user_id, content, created_by, updated_at) VALUES ('user', 1, 'Anna mag Tee', 'user', 1)",
    );
    old.close();
    const current = openDatabase(path);
    expect(current.query("SELECT content, suggested_scope AS suggested FROM memories").all()).toEqual([
      { content: "Anna mag Tee", suggested: null },
    ]);
    current.exec("UPDATE memories SET suggested_scope = 'family'");
    expect(() => current.exec("UPDATE memories SET suggested_scope = 'user'")).toThrow();
    current.close();
  });

  test("004 records, for each old conversation, every sensitive memory its owner can see, also one whose links are gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
    for (const name of ["001_init.sql", "002_suggested_scope.sql", "003_message_urls.sql"]) {
      cpSync(new URL(`../migrations/${name}`, import.meta.url), join(dir, name));
    }
    const path = join(dir, "test.db");
    const old = openDatabase(path, new URL(`file://${dir}/`));
    const annaId = createUser(old, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "UTC" }).id;
    const benId = createUser(old, { name: "Ben", role: "member", locale: "de-DE", timeZone: "UTC" }).id;
    const conversation = createConversation(old, annaId, "Alt", 1).id;
    const message = appendMessage(old, annaId, conversation, { role: "user", content: "Hallo", contextBlock: "" }, 1);
    // Invented. Inserted by hand: today's createMemory writes columns 003 does not have. The orchid memory was shown and
    // then retagged, which erased its link before 004 existed.
    const insert = old.query<{ id: number }, [string, number, string, number]>(
      `INSERT INTO memories (scope, owner_user_id, content, sensitive, created_by, updated_at)
       VALUES (?, ?, ?, ?, 'user', 1) RETURNING id`,
    );
    const memory = (scope: string, owner: number, content: string, sensitive = 0) => ({
      id: insert.get(scope, owner, content, sensitive)?.id as number,
    });
    const orchid = memory("user", annaId, "Orchidee", 1);
    const family = memory("family", benId, "Tinnitus", 1);
    memory("user", benId, "Bens Geheimnis", 1);
    memory("user", annaId, "Anna mag Tee");
    const shown = memory("user", annaId, "Anna mag Kaffee");
    old.query("INSERT INTO message_memories (message_id, memory_id) VALUES (?, ?)").run(message.id, shown.id);
    old.close();
    const current = openDatabase(path);
    expect(
      current
        .query("SELECT conversation_id AS c, memory_id AS m, shown FROM conversation_memories ORDER BY memory_id")
        .all(),
    ).toEqual([
      { c: conversation, m: orchid.id, shown: "Orchidee" },
      { c: conversation, m: family.id, shown: "Tinnitus" },
      { c: conversation, m: shown.id, shown: "Anna mag Kaffee" },
    ]);
    const user = getUser(current, annaId);
    if (!user) throw new Error("no user");
    const ctx = {
      db: current,
      user,
      conversationId: conversation,
      userMessageId: message.id,
      signal: new AbortController().signal,
      clock: () => 0,
      autoFamily: false,
      memories: {} as ToolContext["memories"],
      publish: () => {},
      roundMemoryIds: () => [],
    } satisfies ToolContext;
    const confirm = webSearchTool({ providers: [] }).confirm;
    expect(confirm?.({ query: "Orchidee pflegen", lang: "de" }, ctx)).toBe(true);
    expect(confirm?.({ query: "Tinnitus Hilfe", lang: "de" }, ctx)).toBe(true);
    expect(confirm?.({ query: "Bens Geheimnis", lang: "de" }, ctx)).toBe(false);
    current.close();
  });

  test("006 records each existing memory as saved by its source message, and never as safe to undo", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
    for (const name of [
      "001_init.sql",
      "002_suggested_scope.sql",
      "003_message_urls.sql",
      "004_conversation_memories.sql",
      "005_memory_without_author.sql",
    ]) {
      cpSync(new URL(`../migrations/${name}`, import.meta.url), join(dir, name));
    }
    const path = join(dir, "test.db");
    const old = openDatabase(path, new URL(`file://${dir}/`));
    const annaId = createUser(old, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "UTC" }).id;
    const conversation = createConversation(old, annaId, "Alt", 1).id;
    const message = appendMessage(old, annaId, conversation, { role: "user", content: "Hallo", contextBlock: "" }, 1);
    // Invented. Inserted by hand: today's createMemory also writes memory_changes, which 005 does not have.
    const insert = old.query<{ id: number }, [string, number, string, number | null, number]>(
      `INSERT INTO memories (scope, owner_user_id, content, source_message_id, created_by, updated_at)
       VALUES (?, ?, ?, ?, 'tool', ?) RETURNING id`,
    );
    // Saved from Anna's message into the family, then edited by another member: nothing records that edit.
    const tea = insert.get("family", annaId, "Anna mag Tee", message.id, 42)?.id;
    old
      .query("UPDATE memories SET content = 'Anna mag grünen Tee', previous_content = 'Anna mag Tee' WHERE id = ?")
      .run(tea ?? 0);
    insert.get("user", annaId, "Anna mag Kaffee", null, 43);
    old.close();
    const current = openDatabase(path);
    expect(current.query("SELECT message_id, memory_id, action, updated_at FROM memory_changes").all()).toEqual([
      { message_id: message.id, memory_id: tea, action: "saved", updated_at: 0 },
    ]);
    // So the reopened chat shows the entry as changed since, and the app offers no Undo.
    expect(memoryChanges(current, annaId, [message.id]).get(message.id)).toEqual([
      expect.objectContaining({ id: tea, action: "saved", changedSince: true, previousContent: null }) as MemoryChange,
    ]);
    current.close();
  });

  test("008 marks no existing memory as written beside untrusted content", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
    for (const name of [
      "001_init.sql",
      "002_suggested_scope.sql",
      "003_message_urls.sql",
      "004_conversation_memories.sql",
      "005_memory_without_author.sql",
      "006_memory_changes.sql",
      "007_message_lookups.sql",
    ]) {
      cpSync(new URL(`../migrations/${name}`, import.meta.url), join(dir, name));
    }
    const path = join(dir, "test.db");
    const old = openDatabase(path, new URL(`file://${dir}/`));
    const annaId = createUser(old, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "UTC" }).id;
    // Invented. Inserted by hand: today's createMemory writes the new column.
    const insert = old.query(
      "INSERT INTO memories (scope, owner_user_id, content, previous_content, created_by, updated_at) VALUES (?, ?, ?, ?, 'tool', 1)",
    );
    insert.run("user", annaId, "Anna mag Tee", "Anna mag Kaffee");
    insert.run("family", annaId, "Der Müll kommt dienstags", null);
    old.close();
    const current = openDatabase(path);
    expect(current.query("SELECT untrusted, previous_untrusted FROM memories ORDER BY id").all()).toEqual([
      { untrusted: 0, previous_untrusted: 0 },
      { untrusted: 0, previous_untrusted: 0 },
    ]);
    expect(() => current.exec("UPDATE memories SET untrusted = 2")).toThrow();
    current.close();
  });

  test("CHECK constraints reject unknown enum values", () => {
    expect(() =>
      db.exec("INSERT INTO users (name, role, locale, time_zone) VALUES ('X', 'root', 'de', 'UTC')"),
    ).toThrow();
  });
});

describe("conversations and messages never cross between users", () => {
  test("conversations", () => {
    const conversation = createConversation(db, anna, "Plan");
    expect(getConversation(db, anna, conversation.id)?.title).toBe("Plan");
    expect(getConversation(db, ben, conversation.id)).toBeUndefined();
    expect(listConversations(db, ben)).toEqual([]);
    expect(listConversations(db, anna)).toHaveLength(1);
  });

  test("messages: list, append and search", () => {
    const conversation = createConversation(db, anna);
    appendMessage(db, anna, conversation.id, { role: "user", content: "Der Schwimmkurs beginnt im Mai" });
    appendMessage(db, anna, conversation.id, { role: "tool", content: "Schwimmkurs tool output" });
    expect(listMessages(db, anna, conversation.id)).toHaveLength(2);
    expect(listMessages(db, ben, conversation.id)).toEqual([]);
    expect(() => appendMessage(db, ben, conversation.id, { role: "user", content: "hi" })).toThrow(NotFoundError);
    expect(() => appendMessage(db, ben, 9999, { role: "user", content: "hi" })).toThrow(NotFoundError);
    expect(listMessages(db, anna, conversation.id)).toHaveLength(2);

    expect(searchMessages(db, anna, "kurs").map((m) => m.role)).toEqual(["user"]);
    expect(searchMessages(db, ben, "kurs")).toEqual([]);
    expect(searchMessages(db, ben, "Mai")).toEqual([]);
    expect(searchMessages(db, anna, "Mai")).toHaveLength(1);
  });

  test("message index follows updates and deletes", () => {
    const conversation = createConversation(db, anna);
    const message = appendMessage(db, anna, conversation.id, { role: "user", content: "Katzenfutter kaufen" });
    db.query("UPDATE messages SET content = 'Hundefutter kaufen' WHERE id = ?").run(message.id);
    expect(searchMessages(db, anna, "Katzen")).toEqual([]);
    expect(searchMessages(db, anna, "Hundefutter")).toHaveLength(1);
    db.query("DELETE FROM messages WHERE id = ?").run(message.id);
    expect(searchMessages(db, anna, "Hundefutter")).toEqual([]);
  });
});

describe("memories", () => {
  test("private memories never cross; family memories are shared", () => {
    const secret = memory(anna, "Annas Geheimnis");
    const shared = memory(anna, "Der Familienurlaub ist im Juli", "family");
    expect(getMemory(db, ben, secret.id)).toBeUndefined();
    expect(getMemory(db, ben, shared.id)?.content).toBe("Der Familienurlaub ist im Juli");
    expect(listMemories(db, ben).map((m) => m.id)).toEqual([shared.id]);
    expect(listMemories(db, anna)).toHaveLength(2);
    expect(searchMemories(db, ben, "Geheimnis")).toEqual([]);
    expect(searchMemories(db, anna, "Geheimnis")).toHaveLength(1);
    expect(searchMemories(db, ben, "Familienurlaub")).toHaveLength(1);
  });

  test("updateMemory takes a source message of the user's own only", () => {
    const mine = memory(anna, "Anna mag Tee");
    const own = createConversation(db, anna, "A");
    const bens = createConversation(db, ben, "B");
    const ownMessage = appendMessage(db, anna, own.id, { role: "user", content: "Tee" }).id;
    const bensMessage = appendMessage(db, ben, bens.id, { role: "user", content: "Tee" }).id;
    expect(() => updateMemory(db, anna, mine.id, { content: "x", sourceMessageId: bensMessage })).toThrow(
      NotFoundError,
    );
    expect(getMemory(db, anna, mine.id)?.content).toBe("Anna mag Tee");
    updateMemory(db, anna, mine.id, { content: "Anna mag grünen Tee", sourceMessageId: ownMessage });
    expect(db.query("SELECT source_message_id AS s FROM memories WHERE id = ?").get(mine.id)).toEqual({
      s: ownMessage,
    });
  });

  test("user B cannot update or delete user A's private memory", () => {
    const secret = memory(anna, "Annas Geheimnis");
    expect(() => updateMemory(db, ben, secret.id, { content: "gehackt" })).toThrow(NotFoundError);
    expect(() => updateMemory(db, ben, secret.id, { scope: "family" })).toThrow(NotFoundError);
    expect(() => updateMemory(db, ben, secret.id, { tags: ["x"] })).toThrow(NotFoundError);
    expect(deleteMemory(db, ben, secret.id)).toBe(false);
    expect(getMemory(db, anna, secret.id)).toMatchObject({ content: "Annas Geheimnis", scope: "user", tags: [] });
    expect(searchMemories(db, anna, "Geheimnis")).toHaveLength(1);
  });

  test("a missing memory and someone else's private memory fail the same way", () => {
    const secret = memory(anna, "Annas Geheimnis");
    const errors = [secret.id, 9999].map((id) => {
      try {
        updateMemory(db, ben, id, { content: "x" });
      } catch (error) {
        return error;
      }
    });
    expect(errors[0]).toBeInstanceOf(NotFoundError);
    expect(errors[1]).toBeInstanceOf(NotFoundError);
    expect((errors[0] as Error).message).toBe((errors[1] as Error).message);
  });

  test("any member may edit or delete a family memory", () => {
    const shared = memory(anna, "Müllabfuhr am Dienstag", "family");
    const edited = updateMemory(db, ben, shared.id, { content: "Müllabfuhr am Mittwoch", tags: ["haus", "müll"] });
    expect(edited).toMatchObject({ content: "Müllabfuhr am Mittwoch", previousContent: "Müllabfuhr am Dienstag" });
    expect(edited.ownerUserId).toBe(anna);
    expect(edited.tags).toEqual(["haus", "müll"]);
    expect(deleteMemory(db, ben, shared.id)).toBe(true);
    expect(getMemory(db, anna, shared.id)).toBeUndefined();
  });

  test("only the author can make a family memory private", () => {
    const shared = memory(anna, "Familienrezept", "family");
    expect(() => updateMemory(db, ben, shared.id, { scope: "user" })).toThrow(ForbiddenError);
    expect(getMemory(db, ben, shared.id)?.scope).toBe("family");
    const made = updateMemory(db, anna, shared.id, { scope: "user" });
    expect(made.scope).toBe("user");
    expect(getMemory(db, ben, shared.id)).toBeUndefined();
    expect(searchMemories(db, ben, "Familienrezept")).toEqual([]);
  });

  test("a deleted memory is gone from search, tags and context links", () => {
    const conversation = createConversation(db, anna);
    const message = appendMessage(db, anna, conversation.id, { role: "assistant", content: "ok" });
    const saved = createMemory(db, anna, {
      scope: "user",
      content: "Zahnarzt Termin",
      createdBy: "tool",
      tags: ["arzt"],
    });
    db.query("INSERT INTO message_memories (message_id, memory_id) VALUES (?, ?)").run(message.id, saved.id);
    expect(searchMemories(db, anna, "Zahnarzt")).toHaveLength(1);
    expect(deleteMemory(db, anna, saved.id)).toBe(true);
    expect(searchMemories(db, anna, "Zahnarzt")).toEqual([]);
    expect(db.query("SELECT * FROM memory_tags").all()).toEqual([]);
    expect(db.query("SELECT * FROM message_memories").all()).toEqual([]);
    expect(db.query("SELECT * FROM memories_fts").all()).toEqual([]);
  });

  test("an edited memory is searchable by its new text only", () => {
    const saved = memory(anna, "Katzenfutter");
    updateMemory(db, anna, saved.id, { content: "Hundefutter" });
    expect(searchMemories(db, anna, "Katzen")).toEqual([]);
    expect(searchMemories(db, anna, "Hundefutter")).toHaveLength(1);
  });
});

describe("review fixes", () => {
  test("sourceMessageId must be the caller's own message, missing and foreign alike", () => {
    const conversation = createConversation(db, anna);
    const message = appendMessage(db, anna, conversation.id, { role: "user", content: "geheim" });
    const link = (id: number) => () =>
      createMemory(db, ben, { scope: "user", content: "x", createdBy: "user", sourceMessageId: id });
    expect(link(message.id)).toThrow(NotFoundError);
    expect(link(9999)).toThrow(NotFoundError);
    expect(
      createMemory(db, anna, { scope: "user", content: "x", createdBy: "user", sourceMessageId: message.id }).id,
    ).toBeGreaterThan(0);
  });

  test("sharing a private memory drops its previous content", () => {
    const saved = memory(anna, "secret");
    const shared = updateMemory(db, anna, saved.id, { scope: "family", content: "public" });
    expect(shared.previousContent).toBeNull();
    expect(getMemory(db, ben, saved.id)?.previousContent).toBeNull();
    const again = memory(anna, "old");
    updateMemory(db, anna, again.id, { content: "older" });
    expect(updateMemory(db, anna, again.id, { scope: "family" }).previousContent).toBeNull();
  });

  test("stop-word sentences find nothing", () => {
    memory(anna, "Pistazien kaufen");
    expect(buildSearchQuery("Wo ist er?")).toEqual({ kind: "none" });
    expect(buildSearchQuery("Und du?")).toEqual({ kind: "none" });
    expect(searchMemories(db, anna, "Wo ist er?")).toEqual([]);
  });

  // Issue 108: "das" and "mal" found memories for general questions ("mal" is part of "einmal").
  test.each(["Was ist das?", "Was ist 17 mal 23?"])("%p is only stop words", (sentence) => {
    expect(buildSearchQuery(sentence)).toEqual({ kind: "none" });
  });

  test("Unicode input and content are normalized to NFC", () => {
    memory(anna, "Müll rausbringen");
    expect(searchMemories(db, anna, "Müll".normalize("NFD"))).toHaveLength(1);
    memory(anna, "Grüße".normalize("NFD"));
    expect(searchMemories(db, anna, "gruesse")).toHaveLength(1);
    const conversation = createConversation(db, anna);
    appendMessage(db, anna, conversation.id, { role: "user", content: "Grüße".normalize("NFD") });
    expect(searchMessages(db, anna, "gruesse")).toHaveLength(1);
    const edited = memory(anna, "x1x");
    updateMemory(db, anna, edited.id, { content: "Käse".normalize("NFD") });
    expect(searchMemories(db, anna, "kaese")).toHaveLength(1);
  });

  test("capital ẞ is found by ss", () => {
    memory(anna, "HAUPTSTRAẞE 5");
    expect(searchMemories(db, anna, "strasse")).toHaveLength(1);
  });

  test("input with only short words falls back to LIKE", () => {
    memory(anna, "Termin mit Ed K am Montag");
    expect(buildSearchQuery("Ed K").kind).toBe("like");
    expect(searchMemories(db, anna, "Ed K")).toHaveLength(1);
    // SQLite rejects very long LIKE patterns, so long input without a searchable word finds nothing.
    expect(buildSearchQuery("ab ".repeat(40)).kind).toBe("none");
    expect(searchMemories(db, anna, "ab ".repeat(20000))).toEqual([]);
  });

  test("changing a message to a tool message removes it from the index", () => {
    const conversation = createConversation(db, anna);
    const message = appendMessage(db, anna, conversation.id, { role: "user", content: "Katzenfutter" });
    db.query("UPDATE messages SET role = 'tool', content = 'Hundefutter' WHERE id = ?").run(message.id);
    expect(searchMessages(db, anna, "Katzen")).toEqual([]);
    expect(searchMessages(db, anna, "Hundefutter")).toEqual([]);
    expect(db.query("SELECT * FROM messages_fts").all()).toEqual([]);
  });

  test("ids of deleted memories are not reused", () => {
    const first = memory(anna, "eins");
    deleteMemory(db, anna, first.id);
    expect(memory(ben, "zwei").id).toBeGreaterThan(first.id);
  });

  test("a user who authored a memory cannot be deleted", () => {
    memory(anna, "Familienrezept", "family");
    expect(() => db.query("DELETE FROM users WHERE id = ?").run(anna)).toThrow();
    expect(listMemories(db, ben)).toHaveLength(1);
  });

  test("two-character searches stay inside the user's own data", () => {
    const conversation = createConversation(db, anna);
    appendMessage(db, anna, conversation.id, { role: "user", content: "Mama kommt" });
    memory(anna, "Mama Geburtstag");
    memory(anna, "Mama Familie", "family");
    expect(searchMessages(db, anna, "Ma")).toHaveLength(1);
    expect(searchMessages(db, ben, "Ma")).toEqual([]);
    expect(searchMemories(db, ben, "Ma").map((m) => m.content)).toEqual(["Mama Familie"]);
    expect(searchMemories(db, anna, "Ma")).toHaveLength(2);
  });
});

describe("German search", () => {
  const found = (content: string, query: string) => {
    const other = createUser(db, { name: "Cara", role: "member", locale: "de", timeZone: "UTC" }).id;
    memory(other, content, "family");
    return searchMemories(db, anna, query).some((m) => m.content === content);
  };

  test.each([
    ["für", ["für", "fuer", "fur", "FÜR"]],
    ["Müll", ["muell", "mull", "müll", "MÜLL"]],
    ["Straße", ["straße", "strasse"]],
    ["Schwimmkurs", ["kurs", "Schwimm"]],
  ])("%s is found by its variants", (content, queries) => {
    for (const query of queries) expect(found(content, query)).toBe(true);
  });

  test("whole sentences drop stop words and match any remaining word", () => {
    memory(anna, "Der Schwimmkurs von Ben ist am Samstag");
    memory(anna, "Pianist am Montag");
    const results = searchMemories(db, anna, "Wann ist der Schwimmkurs von Ben?");
    expect(results.map((m) => m.content)).toEqual(["Der Schwimmkurs von Ben ist am Samstag"]);
    expect(buildSearchQuery("Wann ist der Schwimmkurs von Ben?")).toEqual({
      kind: "match",
      match: '"Schwimmkurs" OR "schwimmkurs" OR "Ben" OR "ben"',
      terms: ["Schwimmkurs", "schwimmkurs", "Ben", "ben"],
    });
  });

  test("FTS5 syntax in input is searched as plain words", () => {
    memory(anna, "Brot und Butter");
    for (const input of [
      '"Brot',
      "Bro*",
      "Brot AND",
      "(Brot)",
      "-Brot",
      "Brot OR NOT Butter",
      "NEAR(Brot Butter)",
      "col:Brot",
      '""',
      "***",
      "a:b",
    ]) {
      expect(() => searchMemories(db, anna, input)).not.toThrow();
      expect(() => searchMessages(db, anna, input)).not.toThrow();
    }
    expect(searchMemories(db, anna, '"Brot"')).toHaveLength(1);
    expect(searchMemories(db, anna, "(Butter)")).toHaveLength(1);
    expect(searchMemories(db, anna, "Brot AND Käse")).toHaveLength(1);
    expect(searchMemories(db, anna, "Käse*")).toEqual([]);
  });

  test("input under three characters uses an escaped LIKE", () => {
    memory(anna, "Ab 50% Rabatt");
    memory(anna, "Sonstiges");
    expect(searchMemories(db, anna, "50")).toHaveLength(1);
    expect(searchMemories(db, anna, "%")).toHaveLength(1);
    expect(searchMemories(db, anna, "_")).toEqual([]);
    expect(searchMemories(db, anna, "")).toEqual([]);
  });
});

const rankingTexts = [
  "lime pear",
  "pear pear pear and a long tail of other words here",
  "lime",
  "pear",
  "plum",
  "fig",
  "kiwi lime lime",
  "pear tree in the garden of the old house near the river bank",
];
const rankingQueries = ["pear", "lime", "lime pear", "pear tree", "kiwi lime"];

function expectBm25(source: "memories" | "messages") {
  const index = `${source}_fts`;
  for (const query of ["pear", "lime pear", "kiwi lime", "Müsli", "muesli", "aaaa", "pear tree", "Café"]) {
    const built = buildSearchQuery(query);
    if (built.kind !== "match") throw new Error(query);
    const fts = db
      .query<{ id: number; score: number }, [string]>(
        `SELECT rowid AS id, -bm25(${index}) AS score FROM ${index} WHERE ${index} MATCH ?`,
      )
      .all(built.match);
    const scores = keywordScores(db, anna, built.match, built.terms, source);
    expect(fts.length, query).toBeGreaterThan(0);
    for (const row of fts) expect(scores.get(row.id) ?? Number.NaN, query).toBeCloseTo(row.score, 9);
  }
}

describe("keyword ranking", () => {
  let now = 1000;
  const saved = (userId: number, content: string, scope: "family" | "user" = "user", tags: string[] = []) =>
    createMemory(db, userId, { scope, content, createdBy: "user", tags }, (now += 1000)).id;
  const order = (query: string) => searchMemories(db, anna, query).map((m) => m.id);

  // Issue 127: FTS5's bm25 counted every row of the index, so Ben's private "pear" made "pear" more common for Anna.
  test("another user's private memory does not change the order", () => {
    const lime = saved(anna, "lime", "user", ["ben"]);
    const pear = saved(anna, "pear", "user", ["ben"]);
    const before = order("lime pear ben");
    expect(before).toEqual([pear, lime]);
    saved(ben, "pear");
    expect(order("lime pear ben")).toEqual(before);
    expect(listMemories(db, anna, { q: "lime pear ben", limit: 30 }).map((m) => m.id)).toEqual(before);
  });

  test("a family memory of another user may change the order, because the user sees it", () => {
    const lime = saved(anna, "lime", "user", ["ben"]);
    const pear = saved(anna, "pear", "user", ["ben"]);
    const shared = saved(ben, "pear", "family");
    expect(order("lime pear ben")).toEqual([lime, shared, pear]);
    deleteMemory(db, ben, shared);
    expect(order("lime pear ben")).toEqual([pear, lime]);
  });

  test("another user's private memory, updated or deleted, does not change the order", () => {
    const lime = saved(anna, "lime");
    const pear = saved(anna, "pear");
    const other = saved(ben, "apple");
    updateMemory(db, ben, other, { content: "pear" });
    expect(order("lime pear")).toEqual([pear, lime]);
    const shared = saved(ben, "pear", "family");
    updateMemory(db, ben, shared, { scope: "user" });
    expect(order("lime pear")).toEqual([pear, lime]);
    deleteMemory(db, ben, other);
    deleteMemory(db, ben, shared);
    expect(order("lime pear")).toEqual([pear, lime]);
    // One row of Ben's: private, shared, private again, deleted. Anna sees it only while it is shared.
    const moving = saved(ben, "pear");
    expect(order("lime pear")).toEqual([pear, lime]);
    updateMemory(db, ben, moving, { scope: "family" });
    expect(order("lime pear")).toEqual([lime, moving, pear]);
    updateMemory(db, ben, moving, { scope: "user" });
    expect(order("lime pear")).toEqual([pear, lime]);
    deleteMemory(db, ben, moving);
    expect(order("lime pear")).toEqual([pear, lime]);
  });

  // Enough rows that the IDFs are off their floor, so row count, hit counts and average length all matter.
  test("many long or short private rows of another user with the words change nothing", () => {
    for (const content of rankingTexts) saved(anna, content);
    const before = rankingQueries.map(order);
    for (let i = 0; i < 20; i++) saved(ben, i % 2 ? "pear" : `lime ${"x".repeat(400)}`);
    expect(rankingQueries.map(order)).toEqual(before);
  });

  test("for a single user the order is FTS5's bm25 order", () => {
    for (const content of rankingTexts) saved(anna, content);
    for (const query of rankingQueries) {
      const built = buildSearchQuery(query);
      if (built.kind !== "match") throw new Error(`not a match query: ${query}`);
      const fts = db
        .query<{ id: number }, [string]>(
          "SELECT m.id FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid WHERE memories_fts MATCH ? ORDER BY memories_fts.rank, m.updated_at DESC",
        )
        .all(built.match)
        .map((row) => row.id);
      expect(order(query)).toEqual(fts);
    }
  });

  test("the limit keeps the best, not the newest", () => {
    const best = saved(anna, "pear pear pear");
    saved(anna, "pear and many other words in a long line");
    saved(anna, "a pear among words");
    expect(listMemories(db, anna, { q: "pear", limit: 1 }).map((m) => m.id)).toEqual([best]);
  });

  test("a ranked search without a limit, or with the SQL convention -1, returns every match", () => {
    for (const text of ["pear", "pear tree", "a pear"]) saved(anna, text);
    expect(listMemories(db, anna, { q: "pear" })).toHaveLength(3);
    expect(listMemories(db, anna, { q: "pear", limit: -1 })).toHaveLength(3);
  });

  test("one user: each score is FTS5's bm25", () => {
    const rows = [
      ...rankingTexts,
      "Müsli für die Kinder, Müsli ist alle",
      "Muesli von Oma",
      "aaaaaa",
      "pear ar x pe",
      "Café crème",
    ];
    for (const content of rows) saved(anna, content);
    expectBm25("memories");
  });

  test("ß and ss, umlauts, a hyphenated word and a quoted phrase rank as before", () => {
    const ids = new Map(
      [
        "Die Straße am Bahnhof ist gesperrt, Umleitung über die Hauptstrasse",
        "Strassenfest in der Schulstraße am Samstag",
        "Ben übt Klavier",
        "Müsli für die Kinder kaufen, Müsli ist alle",
        "Muesli Rezept von Oma mit Äpfeln",
        "Das E-Bike muss zum Service, E-Bike-Akku lädt schlecht",
        "Bike Tour im Juni",
        "Grüner Tee für Oma",
        "Füße und Fuesse",
      ].map((content, i) => [saved(anna, content), "abcdefghi"[i]]),
    );
    saved(ben, "Straße Strasse Müsli Muesli Bike Akku Oma Tee Füße");
    const letters = (query: string) => order(query).map((id) => ids.get(id));
    expect(letters("Straße")).toEqual(["b", "a"]);
    expect(letters("strasse")).toEqual(["b", "a"]);
    expect(letters("Müsli")).toEqual(["d", "e"]);
    expect(letters("muesli")).toEqual(["e", "d"]);
    expect(letters("E-Bike")).toEqual(["g", "f"]);
    expect(letters('"E-Bike Akku"')).toEqual(["f", "g"]);
    expect(letters("Oma Tee")).toEqual(["h", "e"]);
    expect(letters("Füße")).toEqual(["i"]);
    expect(letters("zzz")).toEqual([]);
  });
});

test("stored replies and tool rounds stop at the next user message", () => {
  const conversation = createConversation(db, anna, "Tea", 1).id;
  const add = (message: Parameters<typeof appendMessage>[3]) => appendMessage(db, anna, conversation, message, 1);
  const first = add({ role: "user", content: "Where is the tea?" });
  add({ role: "assistant", content: "I'll look. ", toolCalls: [], responseId: "tea" });
  const final = add({ role: "assistant", content: "On the shelf.", responseId: "tea" });
  const abandoned = add({ role: "user", content: "And the kettle?" });
  const newest = add({ role: "user", content: "Where are the cups?" });
  add({ role: "assistant", content: "I'll check.", toolCalls: [], responseId: "cups" });

  expect(countToolRounds(db, anna, first.id)).toBe(1);
  expect(countToolRounds(db, anna, abandoned.id)).toBe(0);
  expect(countToolRounds(db, anna, newest.id)).toBe(1);
  expect(countToolRounds(db, ben, first.id)).toBe(0);
  expect(findReply(db, anna, first.id)).toEqual({
    id: final.id,
    content: "I'll look. On the shelf.",
    interrupted: 0,
    responseId: "tea",
  });
  expect(findReply(db, anna, abandoned.id)).toBeUndefined();
  expect(findReply(db, ben, first.id)).toBeUndefined();
});

describe("chat search ranking", () => {
  const chats = new Map<number, number>();
  const say = (userId: number, content: string, role: "user" | "assistant" | "tool" = "user") => {
    let conversation = chats.get(userId);
    if (conversation === undefined) {
      conversation = createConversation(db, userId).id;
      chats.set(userId, conversation);
    }
    return appendMessage(db, userId, conversation, { role, content }).id;
  };
  const order = (userId: number, query: string, limit = 30) =>
    searchMessages(db, userId, query, limit).map((m) => m.id);
  beforeEach(() => chats.clear());

  // Issue 143: FTS5's bm25 counted every row of the index, so Ben's "pear" made "pear" more common for Anna.
  test("another user's message does not change the order", () => {
    const lime = say(anna, "lime");
    const pear = say(anna, "pear");
    const before = order(anna, "lime pear");
    expect(before).toEqual([pear, lime]);
    say(ben, "pear");
    expect(order(anna, "lime pear")).toEqual(before);
  });

  test("a message of her own may change the order", () => {
    const lime = say(anna, "lime");
    const pear = say(anna, "pear");
    expect(order(anna, "lime pear")).toEqual([pear, lime]);
    const another = say(anna, "pear");
    expect(order(anna, "lime pear")).toEqual([lime, another, pear]);
  });

  test("another user's messages deleted with their conversation change nothing", () => {
    for (const text of rankingTexts) say(anna, text);
    const before = rankingQueries.map((q) => order(anna, q));
    const bens = createConversation(db, ben).id;
    for (let i = 0; i < 12; i++) appendMessage(db, ben, bens, { role: "user", content: i % 2 ? "pear" : "lime" });
    expect(rankingQueries.map((q) => order(anna, q))).toEqual(before);
    deleteConversation(db, ben, bens);
    expect(rankingQueries.map((q) => order(anna, q))).toEqual(before);
  });

  // The row count, the total length and so the IDFs and the average length would move with Ben's rows.
  test("messages of another user without the words change nothing", () => {
    for (const text of rankingTexts) say(anna, text);
    const before = rankingQueries.map((q) => order(anna, q));
    for (let i = 0; i < 12; i++) say(ben, i % 2 ? "plum" : `fig ${"x".repeat(400)}`, i % 4 < 2 ? "user" : "assistant");
    expect(rankingQueries.map((q) => order(anna, q))).toEqual(before);
  });

  // The hit counts would make the words look more common.
  test("messages of another user with the words change nothing", () => {
    for (const text of rankingTexts) say(anna, text);
    const before = rankingQueries.map((q) => order(anna, q));
    for (let i = 0; i < 12; i++) say(ben, i % 2 ? "pear" : "lime", i % 4 < 2 ? "user" : "assistant");
    expect(rankingQueries.map((q) => order(anna, q))).toEqual(before);
  });

  test("tool results, hers or his, are not counted", () => {
    for (const text of rankingTexts) say(anna, text);
    const before = rankingQueries.map((q) => order(anna, q));
    for (let i = 0; i < 12; i++) say(i % 2 ? anna : ben, `pear lime ${"y".repeat(300)}`, "tool");
    expect(rankingQueries.map((q) => order(anna, q))).toEqual(before);
  });

  test("for a single user the order is FTS5's bm25 order", () => {
    for (const [i, text] of rankingTexts.entries()) say(anna, text, i % 2 ? "assistant" : "user");
    for (const query of rankingQueries) {
      const built = buildSearchQuery(query);
      if (built.kind !== "match") throw new Error(`not a match query: ${query}`);
      const fts = db
        .query<{ id: number }, [string]>(
          "SELECT m.id FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH ? ORDER BY messages_fts.rank, m.id DESC",
        )
        .all(built.match)
        .map((row) => row.id);
      expect(order(anna, query), query).toEqual(fts);
    }
  });

  test("one user: each score is FTS5's bm25", () => {
    const texts = [
      ...rankingTexts,
      "Müsli für die Kinder, Müsli ist alle",
      "Muesli von Oma",
      "aaaaaa",
      "Café crème",
      "pear 🍐 and 🍐 tree",
    ];
    for (const [i, text] of texts.entries()) say(anna, text, i % 3 ? "user" : "assistant");
    expectBm25("messages");
  });

  test("the limit keeps the best, not the newest", () => {
    say(anna, "pear and many other words in a long line");
    const best = say(anna, "pear pear pear");
    say(anna, "a pear among words");
    expect(order(anna, "pear", 1)).toEqual([best]);
    expect(order(anna, "pear", 0)).toEqual([]);
  });

  test("a limit of -1 returns every match, as in SQL", () => {
    for (const text of ["pear", "pear tree", "a pear"]) say(anna, text);
    expect(order(anna, "pear", -1)).toHaveLength(3);
    expect(order(anna, "zzzzz", -1)).toEqual([]);
  });

  test("another user's messages change no exact score", () => {
    const pearScores = () => {
      const built = buildSearchQuery("pear");
      if (built.kind !== "match") throw new Error("not a match query");
      return keywordScores(db, anna, built.match, built.terms, "messages");
    };
    for (const text of rankingTexts) say(anna, text);
    const before = pearScores();
    expect(before.size).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) say(ben, `fig ${"x".repeat(300)}`);
    expect(pearScores()).toEqual(before);
    for (let i = 0; i < 5; i++) say(ben, `pear ${"x".repeat(300)}`);
    expect(pearScores()).toEqual(before);
  });

  test("only the user's own matches are scored", () => {
    const annas = [say(anna, "pear"), say(anna, "pear tree")];
    const bens = [say(ben, "pear pear"), say(ben, "a pear")];
    const built = buildSearchQuery("pear");
    if (built.kind !== "match") throw new Error("not a match query");
    const ids = (userId: number) =>
      [...keywordScores(db, userId, built.match, built.terms, "messages").keys()].sort((a, b) => a - b);
    expect(ids(anna)).toEqual(annas);
    expect(ids(ben)).toEqual(bens);
  });

  test("a deleted conversation of her own stops counting", () => {
    for (const text of rankingTexts) say(anna, text);
    const built = buildSearchQuery("pear lime");
    if (built.kind !== "match") throw new Error("not a match query");
    const scores = () => keywordScores(db, anna, built.match, built.terms, "messages");
    const before = scores();
    const second = createConversation(db, anna).id;
    for (let i = 0; i < 6; i++) {
      appendMessage(db, anna, second, { role: "user", content: i % 2 ? "pear lime" : `plum ${"z".repeat(200)}` });
    }
    expect(scores()).not.toEqual(before);
    deleteConversation(db, anna, second);
    expect(scores()).toEqual(before);
  });
});

describe("URLs web_fetch may read", () => {
  test("only the user's own messages and stored result URLs of this conversation count; deleting removes them", () => {
    const conversation = createConversation(db, anna).id;
    const other = createConversation(db, anna).id;
    const bens = createConversation(db, ben).id;
    appendMessage(db, anna, conversation, { role: "user", content: "Lies http://lumi.test/a" });
    appendMessage(db, anna, conversation, { role: "assistant", content: "Siehe http://lumi.test/antwort" });
    const result = appendMessage(db, anna, conversation, { role: "tool", content: "[1] Fake\nhttp://lumi.test/text" });
    linkUrls(db, result.id, ["http://lumi.test/b", "http://lumi.test/b"]);
    linkUrls(db, appendMessage(db, anna, other, { role: "tool", content: "x" }).id, ["http://lumi.test/andere"]);
    linkUrls(db, appendMessage(db, ben, bens, { role: "tool", content: "x" }).id, ["http://lumi.test/ben"]);
    expect(fetchSources(db, anna, conversation)).toEqual({
      userTexts: ["Lies http://lumi.test/a"],
      urls: ["http://lumi.test/b"],
    });
    expect(fetchSources(db, ben, conversation)).toEqual({ userTexts: [], urls: [] });
    deleteConversation(db, anna, conversation);
    expect(db.query("SELECT url FROM message_urls").all()).toEqual([
      { url: "http://lumi.test/andere" },
      { url: "http://lumi.test/ben" },
    ]);
  });
});
