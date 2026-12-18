// Deleting a user (#76): their private data goes, the family memories they wrote stay. All data is invented.
import type { Database } from "bun:sqlite";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createPairingCode, deleteUser, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { createExtractor } from "../src/extract.ts";
import { createMemories } from "../src/memory.ts";
import { startServer } from "../src/server.ts";
import {
  appendMessage,
  createConversation,
  createMemory,
  createUser,
  deleteMemory,
  linkMemories,
  linkUrls,
  storeSources,
  listMemories,
  markShown,
} from "../src/store.ts";
import { fakeVector, startFakeEmbed } from "./fake-embed.ts";
import { gate, reply, startFakeLlm } from "./fake-llm.ts";

const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };
const MINUTE = 60_000;
let clock = 1_800_000_000_000;
let db: Database;
let llm: ReturnType<typeof startFakeLlm>;
const embedder = startFakeEmbed();
let server: ReturnType<typeof startServer>;
let anna: number;
let ben: number;
let cleo: number;
let annaToken: string;
let benToken: string;
let cleoToken: string;
let stops: (() => void)[] = [];

process.env.LUMI_URL = "https://lumi.example.test";

beforeEach(async () => {
  await server?.stop(true);
  await llm?.stop();
  llm = startFakeLlm();
  db = openDatabase(":memory:");
  server = startServer(db, 0, {
    clock: () => clock,
    llm: { url: llm.url, model: "test-model" },
    embed: { url: embedder.url, model: "embed-test", timeoutMs: 100 },
  });
  anna = createUser(db, { name: "Anna", role: "admin", ...profile }).id;
  ben = createUser(db, { name: "Ben", role: "member", ...profile }).id;
  cleo = createUser(db, { name: "Cleo", role: "member", locale: "de-CH", timeZone: "Europe/Zurich" }).id;
  annaToken = tokenFor(anna);
  benToken = tokenFor(ben);
  cleoToken = tokenFor(cleo);
});
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});
afterAll(async () => {
  await server.stop(true);
  await llm.stop();
  await embedder.stop();
});

function tokenFor(userId: number): string {
  const { code } = createPairingCode(db, userId, clock);
  const paired = pairDevice(db, code, "Test", "ios", clock);
  if (!paired) throw new Error("pairing failed");
  return paired.token;
}

function call(path: string, init: RequestInit & { token?: string; json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  return fetch(new URL(path, server.url), {
    ...init,
    headers,
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
}

async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error(`${what} not reached`);
}

type Row = Record<string, unknown>;
const rows = (sql: string, ...params: (string | number)[]) => db.query<Row, (string | number)[]>(sql).all(...params);
const count = (sql: string, ...params: (string | number)[]) =>
  db.query<{ n: number }, (string | number)[]>(sql).get(...params)?.n ?? 0;
/** Embeds all memories with the fake embedder, as the server's queue would after a write through the API. */
function embedAll() {
  const queue = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  stops.push(queue.stop);
  queue.wake();
}
const embedded = (id: number) => count("SELECT count(*) AS n FROM memories WHERE id = ? AND embedding IS NOT NULL", id);

/** Ben's data in every table, and Anna's links to his family memory. */
function benData() {
  const conversation = createConversation(db, ben, "Bens Gespräch", clock).id;
  const message = appendMessage(db, ben, conversation, { role: "user", content: "Ich mag Lakritz", contextBlock: "" });
  const secret = createMemory(db, ben, {
    scope: "user",
    content: "Ben mag Lakritz",
    tags: ["snack"],
    sensitive: true,
    createdBy: "user",
    sourceMessageId: message.id,
  });
  const suggested = createMemory(db, ben, {
    scope: "user",
    content: "Ben spielt Posaune",
    suggestedScope: "family",
    createdBy: "extractor",
  });
  const family = createMemory(db, ben, {
    scope: "family",
    content: "Das Familienauto ist blau",
    tags: ["auto"],
    sensitive: true,
    createdBy: "user",
    sourceMessageId: message.id,
  });
  linkMemories(db, message.id, [secret.id, family.id]);
  const result = appendMessage(db, ben, conversation, { role: "tool", content: "Treffer", toolCallId: "call_1" });
  linkUrls(db, result.id, ["https://example.test/lakritz"]);
  storeSources(db, result.id, [{ items: [{ title: "Lakritz", url: "https://example.test/lakritz" }] }]);
  db.query("UPDATE conversations SET context_start_message_id = ?, extracted_until_message_id = ? WHERE id = ?").run(
    message.id,
    message.id,
    conversation,
  );
  const annas = createConversation(db, anna, "Annas Gespräch", clock).id;
  const annaMessage = appendMessage(db, anna, annas, { role: "user", content: "Welches Auto?", contextBlock: "" });
  linkMemories(db, annaMessage.id, [family.id]);
  const annaMemory = createMemory(db, anna, { scope: "user", content: "Anna mag Kaffee", createdBy: "user" });
  createPairingCode(db, ben, clock);
  return { conversation, message, result, secret, suggested, family, annas, annaMessage, annaMemory };
}

const deleteBen = () => call(`/api/users/${ben}`, { method: "DELETE", token: annaToken });

/** Rows per table and foreign key that point at one of these rows, from the schema, so a new table is counted too. */
function references(gone: Record<string, number[]>) {
  const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name as string);
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const keys = rows(`SELECT "table" AS parent, "from" AS col FROM pragma_foreign_key_list('${table}')`);
    for (const { parent, col } of keys as { parent: string; col: string }[]) {
      const ids = gone[parent];
      if (!ids) throw new Error(`${table}.${col} points at ${parent}, which the test does not track`);
      const n = count(
        `SELECT count(*) AS n FROM "${table}" WHERE "${col}" IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      );
      counts[table] = (counts[table] ?? 0) + n;
    }
  }
  return counts;
}

test("deleting a user leaves no row that points at them, their memories, conversations, messages or devices", async () => {
  const data = benData();
  embedAll();
  await until(() => embedded(data.secret.id) === 1 && embedded(data.family.id) === 1, "embeddings");
  const ids = (sql: string) => rows(sql, ben).map((row) => row.id as number);
  const gone = {
    users: [ben],
    devices: ids("SELECT id FROM devices WHERE user_id = ?"),
    conversations: ids("SELECT id FROM conversations WHERE user_id = ?"),
    messages: ids("SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = ?"),
    memories: ids("SELECT id FROM memories WHERE owner_user_id = ? AND scope = 'user'"),
  };
  const before = references(gone);
  // The fixture fills every table that can point at Ben's data, so the check below is not empty.
  for (const [table, n] of Object.entries(before)) expect([table, n]).not.toEqual([table, 0]);
  expect(Object.keys(before).sort()).toEqual([
    "conversation_memories",
    "conversations",
    "devices",
    "memories",
    "memory_changes",
    "memory_tags",
    "message_memories",
    "message_sources",
    "message_urls",
    "messages",
    "pairing_codes",
  ]);

  expect((await deleteBen()).status).toBe(204);

  expect(Object.values(references(gone)).every((n) => n === 0)).toBe(true);
  expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  const memoryIds = JSON.stringify(gone.memories);
  const messageIds = JSON.stringify(gone.messages);
  expect(
    count("SELECT count(*) AS n FROM memories_fts WHERE rowid IN (SELECT value FROM json_each(?))", memoryIds),
  ).toBe(0);
  expect(
    count("SELECT count(*) AS n FROM messages_fts WHERE rowid IN (SELECT value FROM json_each(?))", messageIds),
  ).toBe(0);
  expect(count("SELECT count(*) AS n FROM users WHERE id = ?", ben)).toBe(0);
  // Kept: the family memory with its tags, index entry and embedding, and Anna's link to it.
  expect(
    rows("SELECT id, scope, owner_user_id AS owner, source_message_id AS source FROM memories ORDER BY id"),
  ).toEqual([
    { id: data.family.id, scope: "family", owner: null, source: null },
    { id: data.annaMemory.id, scope: "user", owner: anna, source: null },
  ]);
  expect(rows("SELECT tag FROM memory_tags WHERE memory_id = ?", data.family.id)).toEqual([{ tag: "auto" }]);
  expect(embedded(data.family.id)).toBe(1);
  expect(rows("SELECT message_id AS message FROM message_memories")).toEqual([{ message: data.annaMessage.id }]);
  expect(rows("SELECT conversation_id AS c, memory_id AS m FROM conversation_memories")).toEqual([
    { c: data.annas, m: data.family.id },
  ]);
  expect(rows("SELECT id FROM conversations")).toEqual([{ id: data.annas }]);
  expect(count("SELECT count(*) AS n FROM devices")).toBe(2);
});

test("after the delete the private memories are not findable, the family memory is, without an author", async () => {
  const data = benData();
  embedAll();
  await until(() => embedded(data.secret.id) === 1, "embedding");
  expect((await deleteBen()).status).toBe(204);

  const memories = (await (await call("/api/memories", { token: annaToken })).json()) as Row[];
  expect(memories.map((m) => m.content)).toEqual(["Anna mag Kaffee", "Das Familienauto ist blau"]);
  expect(memories.find((m) => m.id === data.family.id)).toMatchObject({
    mine: false,
    createdBy: null,
    scope: "family",
  });
  const search = (await (await call("/api/search?q=Lakritz", { token: annaToken })).json()) as { memories: Row[] };
  expect(search.memories).toEqual([]);
  expect(rows("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'Lakritz'")).toEqual([]);
  expect(rows("SELECT id FROM memories WHERE embedding IS NOT NULL ORDER BY id").map((r) => r.id)).not.toContain(
    data.secret.id,
  );
  const family = (await (await call("/api/search?q=Familienauto", { token: cleoToken })).json()) as {
    memories: Row[];
  };
  expect(family.memories).toMatchObject([{ id: data.family.id, mine: false, createdBy: null }]);
});

test("a family memory without an author can be edited and deleted by the others, but not made private", async () => {
  const { family } = benData();
  expect((await deleteBen()).status).toBe(204);

  const path = `/api/memories/${family.id}`;
  const privately = await call(path, { method: "PATCH", token: annaToken, json: { scope: "user" } });
  expect(privately.status).toBe(403);
  // Cleo writes Swiss Standard German: her edit is stored without ß, though the author is gone.
  const edited = await call(path, {
    method: "PATCH",
    token: cleoToken,
    json: { content: "Das Auto steht in der Straße" },
  });
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({ content: "Das Auto steht in der Strasse", mine: false, createdBy: null });
  expect(rows("SELECT content, owner_user_id AS owner FROM memories WHERE id = ?", family.id)).toEqual([
    { content: "Das Auto steht in der Strasse", owner: null },
  ]);
  expect((await call(path, { method: "DELETE", token: annaToken })).status).toBe(204);
  expect(count("SELECT count(*) AS n FROM memories WHERE id = ?", family.id)).toBe(0);
});

test("a family memory that the deleted user only edited keeps its author", async () => {
  const created = await call("/api/memories", {
    method: "POST",
    token: annaToken,
    json: { content: "Der Keller wird im Mai gestrichen", scope: "family" },
  });
  const { id } = (await created.json()) as { id: number };
  const edit = await call(`/api/memories/${id}`, {
    method: "PATCH",
    token: benToken,
    json: { content: "Der Keller wird im Juni gestrichen" },
  });
  expect(edit.status).toBe(200);
  expect((await deleteBen()).status).toBe(204);
  expect(rows("SELECT content, owner_user_id AS owner FROM memories WHERE id = ?", id)).toEqual([
    { content: "Der Keller wird im Juni gestrichen", owner: anna },
  ]);
});

test("the database refuses a private memory without an owner", () => {
  const { secret } = benData();
  expect(() => db.query("UPDATE memories SET owner_user_id = NULL WHERE id = ?").run(secret.id)).toThrow();
});

test("the deleted user's token and pairing code stop working", async () => {
  benData();
  const { code } = createPairingCode(db, ben, clock);
  expect((await deleteBen()).status).toBe(204);
  expect((await call("/api/me", { token: benToken })).status).toBe(401);
  expect((await call("/api/pair", { method: "POST", json: { code, deviceName: "Neu" } })).status).toBe(401);
  expect(count("SELECT count(*) AS n FROM pairing_codes")).toBe(0);
});

test("the preview counts what the delete removes and keeps; admin only; unknown is 404", async () => {
  benData();
  createConversation(db, ben, "Leer", clock);
  tokenFor(ben);
  const preview = await call(`/api/users/${ben}/deletion`, { token: annaToken });
  expect(preview.status).toBe(200);
  const counts = (await preview.json()) as Record<
    "privateMemories" | "familyMemories" | "conversations" | "devices",
    number
  >;
  expect(counts).toEqual({ privateMemories: 2, familyMemories: 1, conversations: 2, devices: 2 });
  expect((await call(`/api/users/${ben}/deletion`, { token: cleoToken })).status).toBe(403);
  expect((await call("/api/users/9999/deletion", { token: annaToken })).status).toBe(404);

  const before = {
    memories: count("SELECT count(*) AS n FROM memories"),
    conversations: count("SELECT count(*) AS n FROM conversations"),
    devices: count("SELECT count(*) AS n FROM devices"),
  };
  expect((await deleteBen()).status).toBe(204);
  expect(before.memories - count("SELECT count(*) AS n FROM memories")).toBe(counts.privateMemories);
  expect(count("SELECT count(*) AS n FROM memories WHERE scope = 'family' AND owner_user_id IS NULL")).toBe(
    counts.familyMemories,
  );
  expect(before.conversations - count("SELECT count(*) AS n FROM conversations")).toBe(counts.conversations);
  expect(before.devices - count("SELECT count(*) AS n FROM devices")).toBe(counts.devices);
  expect((await call(`/api/users/${ben}/deletion`, { token: annaToken })).status).toBe(404);
});

test("deleting yourself is 400, unknown users 404, members 403", async () => {
  benData();
  expect((await call(`/api/users/${anna}`, { method: "DELETE", token: annaToken })).status).toBe(400);
  expect((await call("/api/users/9999", { method: "DELETE", token: annaToken })).status).toBe(404);
  expect((await call(`/api/users/${anna}`, { method: "DELETE", token: benToken })).status).toBe(403);
  expect(count("SELECT count(*) AS n FROM memories WHERE owner_user_id = ?", ben)).toBe(3);
});

test("a running reply of the deleted user is ended and stores nothing", async () => {
  const errors = spyOn(console, "error");
  try {
    const wait = gate();
    llm.script([{ wait: wait.promise }, ...reply("Zu spät")]);
    const response = await call("/api/chat", {
      method: "POST",
      token: benToken,
      json: { clientMessageId: "m1", text: "Erzähl was" },
    });
    await until(() => llm.requests.length === 1, "the model request");
    expect((await deleteBen()).status).toBe(204);
    await until(() => llm.aborted.has(0), "the aborted model request");
    await response.text(); // the stream ends
    wait.open();
    expect(count("SELECT count(*) AS n FROM messages")).toBe(0);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

test("a waiting embedding of a deleted private memory stores nothing and logs no text", async () => {
  const wait = gate();
  const requests: string[] = [];
  const slow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { input: string[] };
      requests.push(...body.input);
      await wait.promise;
      return Response.json({ data: body.input.map((text, index) => ({ index, embedding: [...fakeVector(text)] })) });
    },
  });
  const logs = spyOn(console, "log");
  const errors = spyOn(console, "error");
  try {
    const secret = createMemory(db, ben, { scope: "user", content: "Ben mag Lakritz", createdBy: "user" });
    const later = createMemory(db, anna, { scope: "user", content: "Anna mag Kaffee", createdBy: "user" });
    const memories = createMemories(db, { url: new URL("v1", slow.url).href, model: "slow-test" });
    stops.push(memories.stop);
    memories.wake();
    await until(() => requests.length === 1, "the embedding request");
    expect(deleteUser(db, anna, ben)).toBe(true);
    wait.open();
    await until(() => embedded(later.id) === 1, "the next memory's embedding");
    expect(count("SELECT count(*) AS n FROM memories WHERE id = ?", secret.id)).toBe(0);
    const logged = JSON.stringify([...logs.mock.calls, ...errors.mock.calls]);
    expect(logged).not.toContain("Lakritz");
    expect(errors).not.toHaveBeenCalled();
  } finally {
    logs.mockRestore();
    errors.mockRestore();
    await slow.stop(true);
  }
});

test("a waiting extraction of a deleted user writes nothing and logs no text", async () => {
  const conversation = createConversation(db, ben, "Test", clock).id;
  const fact = appendMessage(db, ben, conversation, { role: "user", content: "Ich sammle Briefmarken." }, clock).id;
  clock += MINUTE;
  const wait = gate();
  const entry = { action: "add", message: fact, content: "Ben sammelt Briefmarken.", tags: [], sensitive: false };
  llm.script([
    { wait: wait.promise },
    ...reply(JSON.stringify({ memories: [{ reason: "Test.", scope: "user", confidence: "high", ...entry }] })),
  ]);
  const memories = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  const extractor = createExtractor(db, {
    clock: () => clock,
    llm: { url: llm.url, model: "test-model" },
    memories,
    busy: () => false,
    sweepMs: 3_600_000,
  });
  stops.push(extractor.stop, memories.stop);
  const logs = spyOn(console, "log");
  const errors = spyOn(console, "error");
  try {
    const sweeping = extractor.sweep();
    await until(() => llm.requests.length === 1, "the extraction request");
    expect(deleteUser(db, anna, ben)).toBe(true);
    wait.open();
    await sweeping;
    expect(count("SELECT count(*) AS n FROM memories")).toBe(0);
    const logged = JSON.stringify([...logs.mock.calls, ...errors.mock.calls]);
    expect(logged).not.toContain("Briefmarken");
    expect(errors).not.toHaveBeenCalled();
  } finally {
    logs.mockRestore();
    errors.mockRestore();
  }
});

test("005 opens a database made with 004 and keeps its memories, links, index and ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "lumi-mig-"));
  for (const name of [
    "001_init.sql",
    "002_suggested_scope.sql",
    "003_message_urls.sql",
    "004_conversation_memories.sql",
  ]) {
    cpSync(new URL(`../migrations/${name}`, import.meta.url), join(dir, name));
  }
  const path = join(dir, "test.db");
  const old = openDatabase(path, new URL(`file://${dir}/`));
  const oldAnna = createUser(old, { name: "Anna", role: "admin", ...profile }).id;
  const conversation = createConversation(old, oldAnna, "Alt", 1).id;
  const message = appendMessage(old, oldAnna, conversation, { role: "user", content: "Hallo", contextBlock: "" }, 1);
  const tea = createMemory(old, oldAnna, {
    scope: "user",
    content: "Anna mag Tee",
    tags: ["tee"],
    suggestedScope: "family",
    createdBy: "extractor",
  });
  // Set by hand: today's createMemory also writes memory_changes, which 004 does not have.
  old.query("UPDATE memories SET source_message_id = ? WHERE id = ?").run(message.id, tea.id);
  const family = createMemory(old, oldAnna, {
    scope: "family",
    content: "Der Müll geht am Montag raus",
    createdBy: "user",
  });
  linkMemories(old, message.id, [tea.id, family.id]);
  markShown(old, conversation, [family.id]);
  const last = createMemory(old, oldAnna, { scope: "user", content: "Gelöscht", createdBy: "user" });
  deleteMemory(old, oldAnna, last.id);
  const memoryColumns = "id, scope, owner_user_id, content, sensitive, suggested_scope, source_message_id, created_by";
  const snapshot = (db: Database) => ({
    memories: db.query(`SELECT ${memoryColumns} FROM memories ORDER BY id`).all(),
    tags: db.query("SELECT memory_id, tag FROM memory_tags ORDER BY 1, 2").all(),
    links: db.query("SELECT message_id, memory_id FROM message_memories ORDER BY 1, 2").all(),
    shown: db.query("SELECT conversation_id, memory_id, shown FROM conversation_memories ORDER BY 1, 2").all(),
  });
  const before = snapshot(old);
  expect(before.shown).toHaveLength(2);
  old.close();

  const current = openDatabase(path);
  expect(current.query<{ v: number }, []>("SELECT user_version AS v FROM pragma_user_version").get()?.v).toBe(6);
  expect(snapshot(current)).toEqual(before);
  expect(current.query("PRAGMA foreign_key_check").all()).toEqual([]);
  // The index triggers came back: old rows are found, a new and an edited one too.
  expect(listMemories(current, oldAnna, { q: "Muell" }).map((m) => m.id)).toEqual([family.id]);
  const next = createMemory(current, oldAnna, { scope: "user", content: "Anna mag Kekse", createdBy: "user" });
  expect(next.id).toBeGreaterThan(last.id);
  expect(listMemories(current, oldAnna, { q: "Kekse" }).map((m) => m.id)).toEqual([next.id]);
  current.query("UPDATE memories SET content = 'Anna mag Waffeln' WHERE id = ?").run(next.id);
  expect(listMemories(current, oldAnna, { q: "Kekse" })).toEqual([]);
  expect(listMemories(current, oldAnna, { q: "Waffeln" }).map((m) => m.id)).toEqual([next.id]);
  // Foreign keys are on again, and the author of a memory still cannot be deleted directly.
  expect(() => current.query("DELETE FROM users WHERE id = ?").run(oldAnna)).toThrow();
  current.close();
});
