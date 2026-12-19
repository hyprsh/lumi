import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { createExtractor, decideScope, type ExtractorOptions } from "../src/extract.ts";
import { createMemories } from "../src/memory.ts";
import { startServer } from "../src/server.ts";
import { saveMemory, shareMemory, updateMemoryTool, type ToolContext } from "../src/tools.ts";
import {
  appendMessage,
  createConversation,
  createMemory,
  createUser,
  deleteConversation,
  deleteMemory,
  getUser,
  updateMemory,
  type NewMessage,
} from "../src/store.ts";
import { gate, reply, startFakeLlm } from "./fake-llm.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { pairToken, until } from "./helpers.ts";

const MINUTE = 60_000;
const START = 1_800_000_000_000;
let clock = START;
let db: Database;
let llm: ReturnType<typeof startFakeLlm>;
const embedder = startFakeEmbed();
let anna: number;
let ben: number;
let busy = false;
let stops: (() => void)[] = [];

beforeEach(async () => {
  for (const stop of stops) stop();
  stops = [];
  await llm?.stop();
  llm = startFakeLlm();
  clock = START;
  busy = false;
  embedder.state.mode = "ok";
  freshDatabase();
});
function freshDatabase() {
  db = openDatabase(":memory:");
  const profile = { role: "member", locale: "de-DE", timeZone: "Europe/Berlin" } as const;
  anna = createUser(db, { ...profile, name: "Anna" }).id;
  ben = createUser(db, { ...profile, name: "Ben" }).id;
}
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});
afterAll(async () => {
  await llm.stop();
  await embedder.stop();
});

/** An extractor whose timer never fires: tests sweep by hand. */
function extractor(options: Partial<ExtractorOptions> = {}) {
  const memories = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  const created = createExtractor(db, {
    clock: () => clock,
    llm: { url: llm.url, model: "test-model" },
    memories,
    busy: () => busy,
    sweepMs: 3_600_000,
    ...options,
  });
  stops.push(created.stop, memories.stop);
  return created;
}

const conversation = (userId = anna) => createConversation(db, userId, "Test", clock).id;
const say = (conversationId: number, message: NewMessage, userId = anna) =>
  appendMessage(db, userId, conversationId, message, clock).id;
const user = (conversationId: number, content: string) =>
  say(conversationId, {
    role: "user",
    content,
    contextBlock: "Current time: Friday, 2027-01-15 09:00 (Europe/Berlin)",
  });
const assistant = (conversationId: number, content: string, untrusted = false) =>
  say(conversationId, { role: "assistant", content, untrusted });
/** An answer with these entries; the judgment defaults to a confident private one. */
const answer = (memories: object[]) =>
  reply(
    JSON.stringify({
      memories: memories.map((entry) => ({ reason: "Test.", scope: "user", confidence: "high", ...entry })),
    }),
  );
/** The extraction input: the user message of the request. */
const input = (i = 0) => llm.requests[i]?.messages[1]?.content ?? "";
const allText = (i = 0) => JSON.stringify(llm.requests[i]?.messages);

type Row = Record<string, unknown>;
const rows = (sql: string, ...params: (string | number)[]) => db.query<Row, (string | number)[]>(sql).all(...params);
const memoryRows = () =>
  rows(
    `SELECT id, scope, owner_user_id AS owner, content, previous_content AS previous, sensitive, created_by AS createdBy,
       source_message_id AS source, (SELECT group_concat(tag, ',' ORDER BY tag) FROM memory_tags WHERE memory_id = m.id) AS tags
     FROM memories m ORDER BY id`,
  );
const marker = (conversationId: number) =>
  rows("SELECT extracted_until_message_id AS id FROM conversations WHERE id = ?", conversationId)[0]?.id ?? null;

test("a fact from a user message is saved private for the owner after the idle time", async () => {
  const extract = extractor();
  const c = conversation();
  const fact = user(c, "Unsere Katze Pelle frisst nur Nassfutter.");
  const last = assistant(c, "Gut zu wissen!");
  clock += MINUTE - 1;
  await extract.sweep();
  expect(llm.requests).toHaveLength(0);
  expect(marker(c)).toBeNull();

  clock += 1;
  llm.script(
    answer([
      {
        action: "add",
        message: fact,
        content: "Annas Katze Pelle frisst nur Nassfutter.",
        tags: [" Pelle", "katze"],
        sensitive: true,
      },
    ]),
  );
  await extract.sweep();
  expect(llm.requests).toHaveLength(1);
  const request = llm.requests[0];
  expect(request?.enable_thinking).toBe(false);
  expect(request?.max_tokens).toBeGreaterThan(0);
  expect(request?.tools).toBeUndefined();
  expect(request?.messages[0]?.role).toBe("system");
  expect(request?.messages[0]?.content).toContain("sensitive");
  expect(input()).toContain("Anna");
  expect(input()).toContain(`[${fact}] Anna: Unsere Katze Pelle frisst nur Nassfutter.`);
  expect(memoryRows()).toEqual([
    {
      id: expect.any(Number) as number,
      scope: "user",
      owner: anna,
      content: "Annas Katze Pelle frisst nur Nassfutter.",
      previous: null,
      sensitive: 1,
      createdBy: "extractor",
      source: fact,
      tags: "katze,pelle",
    },
  ]);
  expect(marker(c)).toBe(last);
});

test("each message is read once; a restart continues after the marker", async () => {
  const c = conversation();
  const first = user(c, "Ich mag Erdbeeren.");
  clock += MINUTE;
  llm.script(answer([]));
  await extractor().sweep();
  await extractor().sweep();
  expect(llm.requests).toHaveLength(1);
  expect(marker(c)).toBe(first);

  const second = user(c, "Ich spiele Badminton.");
  clock += MINUTE;
  llm.script(answer([]));
  await extractor().sweep(); // a new extractor on the same database, as after a restart
  expect(llm.requests).toHaveLength(2);
  expect(input(1)).toContain(`[${second}] Anna: Ich spiele Badminton.`);
  expect(input(1)).not.toContain("Erdbeeren");
  expect(marker(c)).toBe(second);
});

test("the request holds no tool row, flagged text, context block or other user's memory; answers are clipped context", async () => {
  const family = createMemory(db, anna, {
    scope: "family",
    content: "Juna spielt Geige",
    createdBy: "user",
    tags: ["juna"],
  });
  createMemory(db, ben, {
    scope: "user",
    content: "Bens Geige ist kaputt und geheim",
    createdBy: "user",
    tags: ["bens-geheimer-tag"],
  });
  const c = conversation();
  const fact = say(c, {
    role: "user",
    content: "Ich spiele auch Geige.",
    contextBlock: "Current time: Friday\n- #77 [private] Kontextblock-Geheimnis",
  });
  say(c, {
    role: "assistant",
    content: "Ich suche mal.",
    toolCalls: [{ id: "call_1", type: "function", function: { name: "web_search", arguments: "{}" } }],
  });
  say(c, { role: "tool", content: "Webseite: Werkzeugtext", toolCallId: "call_1", untrusted: true });
  say(c, { role: "tool", content: "Vertrauter Werkzeugtext", toolCallId: "call_1" });
  assistant(c, "Laut Webseite ist Geige schwer.", true);
  const long = `Toll! ${"x".repeat(600)}`;
  const answerId = assistant(c, long);
  clock += MINUTE;
  llm.script(answer([]));
  await extractor().sweep();

  const text = allText();
  expect(text).not.toContain("Werkzeugtext");
  expect(text).not.toContain("Ich suche mal");
  expect(text).not.toContain("Laut Webseite");
  expect(text).not.toContain("Kontextblock-Geheimnis");
  expect(text).not.toContain("Bens Geige");
  expect(text).not.toContain("bens-geheimer-tag");
  expect(input()).toContain("Existing tags: juna");
  expect(input()).toContain(`[${fact}] Anna: Ich spiele auch Geige.`);
  expect(input()).toContain(`#${family.id} [family] Juna spielt Geige (tags: juna)`);
  const line = input()
    .split("\n")
    .find((l) => l.startsWith(`[${answerId}] `));
  expect(line?.startsWith(`[${answerId}] Lumi (context only): Toll! xxx`)).toBe(true);
  expect(line?.length).toBeLessThan(long.length);
  expect(line).toContain(long.slice(0, 500));
  expect(line).not.toContain(long.slice(0, 501));
});

test("update changes the user's own private memory without a second row, and may mark it sensitive", async () => {
  const coffee = createMemory(db, anna, { scope: "user", content: "Anna trinkt Kaffee schwarz.", createdBy: "user" });
  const c = conversation();
  const fact = user(c, "Ich trinke meinen Kaffee jetzt mit Hafermilch.");
  clock += MINUTE;
  llm.script(
    answer([
      {
        action: "update",
        id: coffee.id,
        message: fact,
        content: "Anna trinkt Kaffee mit Hafermilch.",
        tags: ["kaffee"],
        sensitive: true,
      },
    ]),
  );
  await extractor().sweep();
  expect(input()).toContain(`#${coffee.id} [private] Anna trinkt Kaffee schwarz.`);
  expect(memoryRows()).toEqual([
    expect.objectContaining({
      id: coffee.id,
      content: "Anna trinkt Kaffee mit Hafermilch.",
      previous: "Anna trinkt Kaffee schwarz.",
      tags: "kaffee",
      sensitive: 1,
      source: fact,
      createdBy: "user",
    }) as Row,
  ]);
});

test("a relative time gets the date of the day its message was written, in adds and updates", async () => {
  const pelle = createMemory(db, anna, { scope: "user", content: "Pelle frisst Nassfutter.", createdBy: "user" });
  const juna = createMemory(db, anna, {
    scope: "user",
    content: "Juna spielt Geige.",
    tags: ["juna"],
    createdBy: "user",
  });
  const c = conversation();
  // Friday, 15 January 2027; extracted two days later.
  const fact = user(c, "Pelle muss morgen zum Tierarzt und frisst ab nächster Woche Trockenfutter. Juna spielt Geige.");
  clock += 2 * 24 * 60 * MINUTE + MINUTE;
  const entry = { message: fact, tags: [], sensitive: false };
  llm.script(
    answer([
      { ...entry, action: "add", content: "Pelle muss morgen zum Tierarzt." },
      { ...entry, action: "update", id: pelle.id, content: "Pelle frisst ab nächster Woche Trockenfutter." },
      // The same text with new tags: no date is added as a change of its own.
      { ...entry, action: "update", id: juna.id, content: "Juna spielt Geige.", tags: ["juna", "musik"] },
    ]),
  );
  await extractor().sweep();
  expect(input()).toContain(`[${fact}] Anna: Pelle muss morgen zum Tierarzt`);
  expect(input()).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  expect(memoryRows().map((m) => [m.content, m.tags])).toEqual([
    ["Pelle frisst ab nächster Woche (Woche ab 18.01.2027) Trockenfutter.", null],
    ["Juna spielt Geige.", "juna,musik"],
    ["Pelle muss morgen (16.01.2027) zum Tierarzt.", null],
  ]);
});

test("an update keeps the dates the memory had and dates only times new to it", async () => {
  const vet = createMemory(db, anna, {
    scope: "user",
    content: "Pelle muss morgen (16.01.2027) zum Tierarzt.",
    createdBy: "user",
  });
  const bike = createMemory(db, anna, { scope: "user", content: "Juna fährt morgen Rad.", createdBy: "user" });
  // A day later: Saturday, 16 January 2027.
  clock += 24 * 60 * MINUTE;
  const c = conversation();
  const fact = user(c, "Juna kommt mit zum Tierarzt, und übermorgen fährt sie mit Helm.");
  clock += MINUTE;
  const entry = { action: "update", message: fact, tags: [], sensitive: false };
  llm.script(
    answer([
      // The model dropped the parentheses: the old date comes back, not the next day's.
      { ...entry, id: vet.id, content: "Pelle muss morgen zum Tierarzt, Juna kommt mit." },
      { ...entry, id: bike.id, content: "Juna fährt morgen Rad, übermorgen mit Helm." },
    ]),
  );
  await extractor().sweep();
  expect(memoryRows().map((m) => m.content)).toEqual([
    "Pelle muss morgen (16.01.2027) zum Tierarzt, Juna kommt mit.",
    "Juna fährt morgen Rad, übermorgen (18.01.2027) mit Helm.",
  ]);
});

test("a fact naming no user line of the batch gets no new dates; an update keeps the old ones", async () => {
  const vet = createMemory(db, anna, {
    scope: "user",
    content: "Pelle muss morgen (16.01.2027) zum Tierarzt.",
    createdBy: "user",
  });
  const c = conversation();
  user(c, "Pelle muss morgen zum Tierarzt, Juna muss übermorgen zum Zahnarzt.");
  clock += MINUTE;
  const entry = { message: 9999, tags: [], sensitive: false };
  llm.script(
    answer([
      { ...entry, action: "add", content: "Juna muss übermorgen zum Zahnarzt." },
      { ...entry, action: "update", id: vet.id, content: "Pelle muss morgen zum Tierarzt, übermorgen auch." },
    ]),
  );
  await extractor().sweep();
  expect(memoryRows().map((m) => m.content)).toEqual([
    "Pelle muss morgen (16.01.2027) zum Tierarzt, übermorgen auch.",
    "Juna muss übermorgen zum Zahnarzt.",
  ]);
});

test("an add that repeats a memory once its date is added is not saved again", async () => {
  createMemory(db, anna, { scope: "user", content: "Pelle muss morgen (16.01.2027) zum Tierarzt.", createdBy: "user" });
  const c = conversation();
  const fact = user(c, "Pelle muss morgen zum Tierarzt.");
  clock += MINUTE;
  llm.script(
    answer([{ action: "add", message: fact, content: "Pelle muss morgen zum Tierarzt.", tags: [], sensitive: false }]),
  );
  await extractor().sweep();
  expect(memoryRows()).toHaveLength(1);
});

test("update naming a family memory, someone else's memory or an unknown id never changes that memory", async () => {
  const family = createMemory(db, anna, { scope: "family", content: "Der Hund heißt Bruno.", createdBy: "user" });
  const bens = createMemory(db, ben, { scope: "user", content: "Ben hat einen Hund namens Rex.", createdBy: "user" });
  const c = conversation();
  const fact = user(c, "Unser Hund Bruno ist jetzt fünf Jahre alt.");
  clock += MINUTE;
  const entry = (id: number, content: string) => ({
    action: "update",
    id,
    message: fact,
    content,
    tags: [],
    sensitive: false,
  });
  llm.script(
    answer([
      entry(family.id, "Der Hund Bruno ist fünf Jahre alt."),
      entry(bens.id, "Ben hat keinen Hund mehr."),
      entry(9999, "Bruno mag Tennisbälle."),
    ]),
  );
  await extractor().sweep();
  const all = memoryRows();
  expect(all.find((m) => m.id === family.id)).toMatchObject({ content: "Der Hund heißt Bruno.", scope: "family" });
  expect(all.find((m) => m.id === bens.id)).toMatchObject({ content: "Ben hat einen Hund namens Rex.", owner: ben });
  // Each becomes a new private memory of the conversation's owner.
  expect(all.filter((m) => m.createdBy === "extractor")).toEqual([
    expect.objectContaining({ scope: "user", owner: anna, content: "Der Hund Bruno ist fünf Jahre alt." }) as Row,
    expect.objectContaining({ scope: "user", owner: anna, content: "Ben hat keinen Hund mehr." }) as Row,
    expect.objectContaining({ scope: "user", owner: anna, content: "Bruno mag Tennisbälle." }) as Row,
  ]);
});

test("an add that repeats an own memory or a shown family memory is dropped", async () => {
  createMemory(db, anna, { scope: "user", content: "Anna mag Erdbeeren.", createdBy: "user" });
  createMemory(db, ben, { scope: "family", content: "Sonntags gibt es Pfannkuchen.", createdBy: "user" });
  const c = conversation();
  const fact = user(c, "Ich mag Erdbeeren, und sonntags gibt es Pfannkuchen.");
  clock += MINUTE;
  const add = (content: string) => ({ action: "add", message: fact, content, tags: [], sensitive: false });
  llm.script(
    answer([add("  anna mag   Erdbeeren. "), add("Sonntags gibt es Pfannkuchen."), add("Anna mag Pfannkuchen.")]),
  );
  await extractor().sweep();
  expect(memoryRows().map((m) => m.content)).toEqual([
    "Anna mag Erdbeeren.",
    "Sonntags gibt es Pfannkuchen.",
    "Anna mag Pfannkuchen.",
  ]);
});

test("invalid JSON once, then valid in a code fence: saved", async () => {
  const c = conversation();
  const fact = user(c, "Ich bin Linkshänderin.");
  clock += MINUTE;
  const valid = JSON.stringify({
    memories: [
      {
        action: "add",
        message: fact,
        content: "Anna ist Linkshänderin.",
        tags: [],
        reason: "Eine Eigenschaft von Anna.",
        sensitive: false,
        scope: "user",
        confidence: "high",
      },
    ],
  });
  llm.script(reply("Hier ist das Ergebnis: Anna ist Linkshänderin."), reply("```json\n" + valid + "\n```"));
  await extractor().sweep();
  expect(llm.requests).toHaveLength(2);
  const retry = llm.requests[1]?.messages ?? [];
  expect(retry.slice(0, 2)).toEqual(llm.requests[0]?.messages ?? []);
  expect(retry[2]).toEqual({ role: "assistant", content: "Hier ist das Ergebnis: Anna ist Linkshänderin." });
  expect(retry[3]?.role).toBe("user");
  expect(retry[3]?.content).toContain("JSON");
  expect(memoryRows().map((m) => m.content)).toEqual(["Anna ist Linkshänderin."]);
});

test("invalid twice: nothing saved, the marker moves on, the log has no text", async () => {
  const c = conversation();
  const last = user(c, "Mein Geheimwort ist Kürbis.");
  clock += MINUTE;
  llm.script(
    reply("Kürbis-Antwort ohne JSON"),
    reply(JSON.stringify({ memories: [{ action: "add", content: "Kürbis" }] })),
  );
  const lines: string[] = [];
  const record = (...args: unknown[]) => lines.push(args.join(" "));
  const errors = spyOn(console, "error").mockImplementation(record);
  const logs = spyOn(console, "log").mockImplementation(record);
  try {
    await extractor().sweep();
  } finally {
    errors.mockRestore();
    logs.mockRestore();
  }
  expect(llm.requests).toHaveLength(2);
  expect(memoryRows()).toEqual([]);
  expect(marker(c)).toBe(last);
  expect(lines).toContain(`extraction of conversation ${c} skipped: invalid answer twice`);
  expect(lines.join("\n")).not.toContain("Kürbis");
});

test("an answer without reason, scope and confidence, or with an invented key, is invalid", async () => {
  const c = conversation();
  const fact = user(c, "Merk dir für die Familie: Der Müll wird dienstags abgeholt.");
  clock += MINUTE;
  const entry = {
    action: "add",
    message: fact,
    content: "Der Müll wird dienstags abgeholt.",
    tags: [],
    reason: "Ein Termin für den Haushalt.",
    sensitive: false,
    scope: "family",
    confidence: "high",
  };
  const { reason: _, scope: __, confidence: ___, ...old } = entry;
  llm.script(
    reply(JSON.stringify({ memories: [old] })),
    reply(JSON.stringify({ memories: [{ ...entry, owner: "Ben" }] })),
  );
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await extractor({ autoFamily: true }).sweep();
  } finally {
    errors.mockRestore();
  }
  for (const key of ["reason", "scope", "confidence"]) expect(llm.requests[1]?.messages[3]?.content).toContain(key);
  expect(memoryRows()).toEqual([]);
});

test("the decision: sensitive or not high confidence is private, otherwise the model's scope", () => {
  for (const scope of ["family", "user"] as const) {
    for (const sensitive of [false, true]) {
      for (const confidence of ["high", "low"] as const) {
        const expected = !sensitive && confidence === "high" ? scope : "user";
        expect({ scope, sensitive, confidence, decided: decideScope({ scope, sensitive, confidence }) }).toEqual({
          scope,
          sensitive,
          confidence,
          decided: expected,
        });
      }
    }
  }
});

const suggestion = (id: unknown) =>
  rows("SELECT suggested_scope AS suggested FROM memories WHERE id = ?", id as number)[0]?.suggested ?? null;
const judged = (message: number, content: string, judgment: object) => ({
  action: "add",
  message,
  content,
  tags: [],
  reason: "Test.",
  sensitive: false,
  scope: "family",
  confidence: "high",
  ...judgment,
});

test("switch off: a family decision is saved private with a suggestion; private or sensitive ones get none", async () => {
  const c = conversation();
  const fact = user(c, "Pelle muss am Dienstag zum Tierarzt, und ich habe Rückenschmerzen. Ich mag Lakritz.");
  clock += MINUTE;
  llm.script(
    answer([
      judged(fact, "Pelle muss am Dienstag zum Tierarzt.", {}),
      judged(fact, "Anna hat Rückenschmerzen.", { sensitive: true }),
      judged(fact, "Anna mag Lakritz.", { scope: "user" }),
      judged(fact, "Pelle frisst Trockenfutter.", { confidence: "low" }),
    ]),
  );
  await extractor().sweep();
  const saved = memoryRows();
  expect(saved.map((m) => [m.content, m.scope, m.sensitive, suggestion(m.id)])).toEqual([
    ["Pelle muss am Dienstag zum Tierarzt.", "user", 0, "family"],
    ["Anna hat Rückenschmerzen.", "user", 1, null],
    ["Anna mag Lakritz.", "user", 0, null],
    ["Pelle frisst Trockenfutter.", "user", 0, null],
  ]);
});

test("switch on: a confident, non-sensitive family decision becomes a family memory; the rest stays private", async () => {
  const c = conversation();
  const fact = user(c, "Pelle muss am Dienstag zum Tierarzt, und ich habe Rückenschmerzen.");
  clock += MINUTE;
  llm.script(
    answer([
      judged(fact, "Pelle muss am Dienstag zum Tierarzt.", {}),
      judged(fact, "Anna hat Rückenschmerzen.", { sensitive: true }),
      judged(fact, "Pelle frisst Trockenfutter.", { confidence: "low" }),
    ]),
  );
  await extractor({ autoFamily: true }).sweep();
  expect(memoryRows().map((m) => [m.content, m.scope, m.owner, suggestion(m.id)])).toEqual([
    ["Pelle muss am Dienstag zum Tierarzt.", "family", anna, null],
    ["Anna hat Rückenschmerzen.", "user", anna, null],
    ["Pelle frisst Trockenfutter.", "user", anna, null],
  ]);
});

test("an update never changes the scope and sets the suggestion from its judgment; a family memory is never updated", async () => {
  for (const autoFamily of [false, true]) {
    db = openDatabase(":memory:");
    const profile = { role: "member", locale: "de-DE", timeZone: "Europe/Berlin" } as const;
    anna = createUser(db, { ...profile, name: "Anna" }).id;
    const vet = createMemory(db, anna, { scope: "user", content: "Pelle geht zum Tierarzt Weber.", createdBy: "user" });
    const back = createMemory(db, anna, {
      scope: "user",
      content: "Anna hat Rückenschmerzen.",
      createdBy: "user",
      suggestedScope: "family",
    });
    const bin = createMemory(db, anna, { scope: "family", content: "Der Müll kommt dienstags.", createdBy: "user" });
    const c = conversation();
    const fact = user(
      c,
      "Pelle geht jetzt zum Tierarzt Krause, mein Rücken tut immer noch weh, der Müll kommt mittwochs.",
    );
    clock += MINUTE;
    llm.script(
      answer([
        { ...judged(fact, "Pelle geht zum Tierarzt Krause.", {}), action: "update", id: vet.id },
        {
          ...judged(fact, "Anna hat seit Wochen Rückenschmerzen.", { sensitive: true }),
          action: "update",
          id: back.id,
        },
        { ...judged(fact, "Der Müll kommt mittwochs.", {}), action: "update", id: bin.id },
      ]),
    );
    await extractor({ autoFamily }).sweep();
    expect(memoryRows().map((m) => [m.content, m.scope, suggestion(m.id)])).toEqual([
      ["Pelle geht zum Tierarzt Krause.", "user", "family"],
      ["Anna hat seit Wochen Rückenschmerzen.", "user", null],
      ["Der Müll kommt dienstags.", "family", null],
      // The update of the family memory became an add.
      ["Der Müll kommt mittwochs.", autoFamily ? "family" : "user", autoFamily ? null : "family"],
    ]);
  }
});

test("an update judged family never puts a suggestion on a sensitive memory", async () => {
  const debt = createMemory(db, anna, {
    scope: "user",
    content: "Anna hat Schulden bei der Bank.",
    createdBy: "user",
    sensitive: true,
  });
  const c = conversation();
  const fact = user(c, "Die Schulden bei der Bank sind jetzt kleiner.");
  clock += MINUTE;
  llm.script(
    answer([{ ...judged(fact, "Anna hat weniger Schulden bei der Bank.", {}), action: "update", id: debt.id }]),
  );
  await extractor().sweep();
  expect(memoryRows().map((m) => [m.content, m.sensitive, suggestion(m.id)])).toEqual([
    ["Anna hat weniger Schulden bei der Bank.", 1, null],
  ]);
});

test("a suggestion dismissed while the model ran is not put back by an update", async () => {
  const vet = createMemory(db, anna, {
    scope: "user",
    content: "Pelle geht zum Tierarzt Weber.",
    createdBy: "extractor",
    suggestedScope: "family",
  });
  const c = conversation();
  const fact = user(c, "Pelle geht jetzt zum Tierarzt Krause.");
  clock += MINUTE;
  const wait = gate();
  llm.script([
    { wait: wait.promise },
    ...answer([{ ...judged(fact, "Pelle geht zum Tierarzt Krause.", {}), action: "update", id: vet.id }]),
  ]);
  const sweeping = extractor().sweep();
  await until(() => llm.requests.length === 1);
  expect(input()).toContain(`#${vet.id} `);
  updateMemory(db, anna, vet.id, { suggestedScope: null }); // the owner dismissed it meanwhile
  wait.open();
  await sweeping;
  expect(memoryRows().map((m) => [m.content, suggestion(m.id)])).toEqual([["Pelle geht zum Tierarzt Weber.", null]]);
});

test("an update with the same text keeps the current suggestion, also a dismissed one", async () => {
  const vet = createMemory(db, anna, {
    scope: "user",
    content: "Pelle geht zum Tierarzt Weber.",
    createdBy: "extractor",
    suggestedScope: "family",
  });
  updateMemory(db, anna, vet.id, { suggestedScope: null }); // dismissed
  const milk = createMemory(db, anna, {
    scope: "user",
    content: "Pelle trinkt keine Milch.",
    createdBy: "extractor",
    suggestedScope: "family",
  });
  const c = conversation();
  const fact = user(c, "Pelle geht zum Tierarzt Weber und trinkt keine Milch, das ist wichtig.");
  clock += MINUTE;
  llm.script(
    answer([
      { ...judged(fact, "Pelle geht zum Tierarzt Weber.", {}), action: "update", id: vet.id, tags: ["pelle"] },
      {
        ...judged(fact, "Pelle trinkt keine Milch.", { scope: "user" }),
        action: "update",
        id: milk.id,
        tags: ["pelle"],
      },
    ]),
  );
  await extractor().sweep();
  expect(input()).toContain(`#${vet.id} `);
  expect(input()).toContain(`#${milk.id} `);
  expect(memoryRows().map((m) => [m.content, m.tags, suggestion(m.id)])).toEqual([
    ["Pelle geht zum Tierarzt Weber.", "pelle", null],
    ["Pelle trinkt keine Milch.", "pelle", "family"],
  ]);
});

test("the reason is never stored or logged", async () => {
  const c = conversation();
  const fact = user(c, "Pelle muss am Dienstag zum Tierarzt.");
  clock += MINUTE;
  const reason = "Begründung-7f3a-einmalig";
  llm.script(answer([judged(fact, "Pelle muss am Dienstag zum Tierarzt.", { reason })]));
  const lines: string[] = [];
  const record = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  const logs = spyOn(console, "log").mockImplementation(record);
  const errors = spyOn(console, "error").mockImplementation(record);
  try {
    await extractor().sweep();
  } finally {
    logs.mockRestore();
    errors.mockRestore();
  }
  expect(memoryRows()).toHaveLength(1);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toContain(reason);
  const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name as string);
  for (const table of tables) expect(JSON.stringify(rows(`SELECT * FROM "${table}"`))).not.toContain(reason);
});

test("a source message that is not a user row of the batch becomes the batch's last user row", async () => {
  const c = conversation();
  user(c, "Hallo!");
  const fact = user(c, "Ich wohne in der Ahornallee.");
  const lumi = assistant(c, "Schön.");
  clock += MINUTE;
  llm.script(
    answer([{ action: "add", message: lumi, content: "Anna wohnt in der Ahornallee.", tags: [], sensitive: false }]),
  );
  await extractor().sweep();
  expect(memoryRows()).toEqual([expect.objectContaining({ source: fact }) as Row]);
});

test("more than 5 tags: the first 5 are kept", async () => {
  const c = conversation();
  const fact = user(c, "Ich mag Äpfel.");
  clock += MINUTE;
  const tags = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
  llm.script(answer([{ action: "add", message: fact, content: "Anna mag Äpfel.", tags, sensitive: false }]));
  await extractor().sweep();
  expect(memoryRows()[0]?.tags).toBe("a1,a2,a3,a4,a5");
});

test("a batch without a user row sends nothing to the model and moves the marker", async () => {
  const c = conversation();
  user(c, "Ich mag Tee.");
  clock += MINUTE;
  llm.script(answer([]));
  const extract = extractor();
  await extract.sweep();
  const later = assistant(c, "Noch etwas?");
  clock += MINUTE;
  await extract.sweep();
  expect(llm.requests).toHaveLength(1);
  expect(marker(c)).toBe(later);
});

test("model down: marker unchanged, no request during the pause, extracted afterwards", async () => {
  const c = conversation();
  const fact = user(c, "Ich jogge jeden Morgen.");
  clock += MINUTE;
  llm.script(503);
  const all: string[] = [];
  const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => all.push(args.join(" ")));
  const extract = extractor();
  try {
    await extract.sweep();
    expect(marker(c)).toBeNull();
    clock += MINUTE - 1;
    await extract.sweep();
    expect(llm.requests).toHaveLength(1);
  } finally {
    errors.mockRestore();
  }
  // Background work of an earlier test file can log here too (seen once in CI).
  const lines = all.filter((line) => line.startsWith("extraction "));
  expect(lines).toHaveLength(1);
  expect(all.join("\n")).not.toContain("jogge");
  clock += 1;
  llm.script(
    answer([{ action: "add", message: fact, content: "Anna joggt jeden Morgen.", tags: [], sensitive: false }]),
  );
  await extract.sweep();
  expect(llm.requests).toHaveLength(2);
  expect(memoryRows()).toHaveLength(1);
  expect(marker(c)).toBe(fact);
});

test("interrupt aborts the request and writes nothing; the conversation is tried again", async () => {
  const c = conversation();
  const fact = user(c, "Ich habe einen Garten.");
  clock += MINUTE;
  const never = gate();
  llm.script([
    { wait: never.promise },
    ...answer([{ action: "add", message: fact, content: "x", tags: [], sensitive: false }]),
  ]);
  const extract = extractor();
  const sweeping = extract.sweep();
  await until(() => llm.requests.length === 1);
  extract.interrupt();
  await sweeping;
  await until(() => llm.aborted.has(0));
  expect(memoryRows()).toEqual([]);
  expect(marker(c)).toBeNull();

  llm.script(answer([{ action: "add", message: fact, content: "Anna hat einen Garten.", tags: [], sensitive: false }]));
  await extract.sweep();
  expect(memoryRows().map((m) => m.content)).toEqual(["Anna hat einen Garten."]);
  never.open();
});

test("no extraction starts while busy", async () => {
  const c = conversation();
  user(c, "Ich mag Jazz.");
  clock += MINUTE;
  busy = true;
  const extract = extractor();
  await extract.sweep();
  expect(llm.requests).toHaveLength(0);
  busy = false;
  llm.script(answer([]));
  await extract.sweep();
  expect(llm.requests).toHaveLength(1);
});

test("more than 30 new messages are handled in two sweeps", async () => {
  const c = conversation();
  const ids = Array.from({ length: 35 }, (_, i) => user(c, `Nachricht Nummer ${i + 1}`));
  clock += MINUTE;
  llm.script(answer([]), answer([]));
  const extract = extractor();
  await extract.sweep();
  expect(llm.requests).toHaveLength(1);
  expect(input(0)).toContain(`[${ids[29]}] Anna: Nachricht Nummer 30`);
  expect(input(0)).not.toContain("Nachricht Nummer 31");
  expect(marker(c)).toBe(ids[29] as number);
  await extract.sweep();
  expect(llm.requests).toHaveLength(2);
  expect(input(1)).toContain(`[${ids[30]}] Anna: Nachricht Nummer 31`);
  expect(input(1)).not.toContain("Nachricht Nummer 30");
  expect(marker(c)).toBe(ids[34] as number);
});

test("due conversations are handled one after the other, the longest idle first", async () => {
  const older = conversation();
  user(older, "Ich mag Kakao.");
  clock += 10_000;
  const newer = conversation(ben);
  say(newer, { role: "user", content: "Ich mag Limo." }, ben);
  clock += MINUTE;
  llm.script(answer([]), answer([]));
  await extractor().sweep();
  expect(llm.requests).toHaveLength(2);
  expect(input(0)).toContain("Kakao");
  expect(input(1)).toContain("Ben: Ich mag Limo.");
});

test("a conversation deleted during the extraction leaves no memory behind", async () => {
  const c = conversation();
  const fact = user(c, "Ich sammle Briefmarken.");
  clock += MINUTE;
  const wait = gate();
  llm.script([
    { wait: wait.promise },
    ...answer([{ action: "add", message: fact, content: "Anna sammelt Briefmarken.", tags: [], sensitive: false }]),
  ]);
  const sweeping = extractor().sweep();
  await until(() => llm.requests.length === 1);
  deleteConversation(db, anna, c);
  wait.open();
  await sweeping;
  expect(memoryRows()).toEqual([]);
});

test("a message added during the extraction: nothing is written, and the next sweep reads it too", async () => {
  const c = conversation();
  const fact = user(c, "Ich backe gern.");
  clock += MINUTE;
  const wait = gate();
  llm.script([
    { wait: wait.promise },
    ...answer([{ action: "add", message: fact, content: "Anna backt gern.", tags: [], sensitive: false }]),
  ]);
  const extract = extractor();
  const sweeping = extract.sweep();
  await until(() => llm.requests.length === 1);
  const later = user(c, "Am liebsten Brot.");
  wait.open();
  await sweeping;
  expect(memoryRows()).toEqual([]);
  expect(marker(c)).toBeNull();
  clock += MINUTE;
  llm.script(answer([]));
  await extract.sweep();
  expect(input(1)).toContain(`[${fact}] Anna: Ich backe gern.`);
  expect(input(1)).toContain(`[${later}] Anna: Am liebsten Brot.`);
});

test("an update of an own private memory that was not shown never changes it; it becomes an add", async () => {
  const scooter = createMemory(db, anna, { scope: "user", content: "Anna hat einen roten Roller.", createdBy: "user" });
  const c = conversation();
  const fact = user(c, "Ich mag Kakao.");
  clock += MINUTE;
  llm.script(
    answer([
      { action: "update", id: scooter.id, message: fact, content: "Anna mag Kakao.", tags: [], sensitive: false },
    ]),
  );
  await extractor().sweep();
  expect(input()).not.toContain(`#${scooter.id} `);
  expect(memoryRows()).toEqual([
    expect.objectContaining({ id: scooter.id, content: "Anna hat einen roten Roller.", previous: null }) as Row,
    expect.objectContaining({ content: "Anna mag Kakao.", createdBy: "extractor" }) as Row,
  ]);
});

test("an update never makes a sensitive memory not sensitive", async () => {
  const pay = createMemory(db, anna, {
    scope: "user",
    content: "Anna verdient 3000 Euro.",
    createdBy: "user",
    sensitive: true,
  });
  const c = conversation();
  const fact = user(c, "Ich verdiene jetzt 3200 Euro.");
  clock += MINUTE;
  llm.script(
    answer([
      { action: "update", id: pay.id, message: fact, content: "Anna verdient 3200 Euro.", tags: [], sensitive: false },
    ]),
  );
  await extractor().sweep();
  expect(memoryRows()).toEqual([expect.objectContaining({ content: "Anna verdient 3200 Euro.", sensitive: 1 }) as Row]);
});

test("an update is dropped if the memory changed while the model ran", async () => {
  const coffee = createMemory(db, anna, {
    scope: "user",
    content: "Anna trinkt Kaffee schwarz.",
    createdBy: "user",
    tags: ["kaffee"],
  });
  const tea = createMemory(db, anna, {
    scope: "user",
    content: "Anna trinkt Kaffee mit Zucker.",
    createdBy: "user",
    tags: ["kaffee"],
  });
  const c = conversation();
  const fact = user(c, "Ich trinke Kaffee jetzt mit Hafermilch.");
  clock += MINUTE;
  const wait = gate();
  const update = (id: number, content: string) => ({
    action: "update",
    id,
    message: fact,
    content,
    tags: ["kaffee"],
    sensitive: false,
  });
  llm.script([
    { wait: wait.promise },
    ...answer([
      update(coffee.id, "Anna trinkt Kaffee mit Hafermilch."),
      update(tea.id, "Anna trinkt Kaffee mit Honig."),
    ]),
  ]);
  const sweeping = extractor().sweep();
  await until(() => llm.requests.length === 1);
  expect(input()).toContain(`#${coffee.id} `);
  expect(input()).toContain(`#${tea.id} `);
  updateMemory(db, anna, coffee.id, { content: "Anna trinkt keinen Kaffee mehr." }); // edited by hand meanwhile
  updateMemory(db, anna, tea.id, { tags: ["getraenke"] }); // retagged meanwhile
  wait.open();
  await sweeping;
  expect(memoryRows()).toEqual([
    expect.objectContaining({ id: coffee.id, content: "Anna trinkt keinen Kaffee mehr." }) as Row,
    expect.objectContaining({ id: tea.id, content: "Anna trinkt Kaffee mit Zucker.", tags: "getraenke" }) as Row,
  ]);
  expect(marker(c)).toBe(fact);
});

test("only the first update of a memory counts; an empty tag list keeps its tags", async () => {
  const home = createMemory(db, anna, {
    scope: "user",
    content: "Anna wohnt in Bremen.",
    createdBy: "user",
    tags: ["anna", "wohnort"],
  });
  const c = conversation();
  const fact = user(c, "Ich wohne in Bremen, ab Mai in Kiel.");
  clock += MINUTE;
  const update = (content: string) => ({
    action: "update",
    id: home.id,
    message: fact,
    content,
    tags: [],
    sensitive: false,
  });
  llm.script(answer([update("Anna zieht im Mai nach Kiel."), update("Anna wohnt ab Mai in Kiel.")]));
  await extractor().sweep();
  expect(memoryRows()).toEqual([
    expect.objectContaining({
      id: home.id,
      content: "Anna zieht im Mai nach Kiel.",
      previous: "Anna wohnt in Bremen.",
      tags: "anna,wohnort",
    }) as Row,
  ]);
});

test("related memories are read again before the request: one made private or edited meanwhile is current", async () => {
  const shared = createMemory(db, ben, { scope: "family", content: "Der Garten hat ein Hochbeet.", createdBy: "user" });
  const edited = createMemory(db, ben, {
    scope: "family",
    content: "Im Garten steht ein Apfelbaum.",
    createdBy: "user",
  });
  const c = conversation();
  user(c, "Im Garten wächst viel.");
  user(c, "Ich mag Tomaten.");
  clock += MINUTE;
  const service = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  stops.push(service.stop);
  const wait = gate();
  let calls = 0;
  const slow = {
    ...service,
    embedQuery: async (query: string) => {
      if (++calls === 2) await wait.promise;
      return service.embedQuery(query);
    },
  };
  llm.script(answer([]));
  const sweeping = extractor({ memories: slow }).sweep();
  await until(() => calls === 2);
  updateMemory(db, ben, shared.id, { scope: "user" }); // its author makes it private
  updateMemory(db, ben, edited.id, { content: "Im Garten steht ein Kirschbaum." });
  wait.open();
  await sweeping;
  expect(allText()).not.toContain("Hochbeet");
  expect(allText()).not.toContain("Apfelbaum");
  expect(input()).toContain(`#${edited.id} [family] Im Garten steht ein Kirschbaum.`);
});

test("the extractor's related memories ignore tags: a question about a tag adds none of its memories", async () => {
  const hidden = createMemory(db, anna, {
    scope: "family",
    content: "Die Federangel liegt im Flur.",
    createdBy: "user",
    tags: ["pelle"],
  });
  const c = conversation();
  user(c, "Was weißt du über Pelle?");
  clock += MINUTE;
  llm.script(answer([]));
  await extractor().sweep();
  expect(allText()).not.toContain(`#${hidden.id} `);
});

test("a user message is clipped to 2,000 characters in the request", async () => {
  const c = conversation();
  const long = `Ich erzähle: ${"y".repeat(2500)}`;
  user(c, long);
  clock += MINUTE;
  llm.script(answer([]));
  await extractor().sweep();
  expect(input()).toContain(long.slice(0, 2000));
  expect(input()).not.toContain(long.slice(0, 2001));
});

test("a batch the model server rejects as too large (400) is skipped without a pause; the log names conversation and status", async () => {
  const c = conversation();
  const first = user(c, "Ich mag Kekse.");
  clock += MINUTE;
  llm.script(400);
  const lines: string[] = [];
  const record = (...args: unknown[]) => lines.push(args.join(" "));
  const errors = spyOn(console, "error").mockImplementation(record);
  const logs = spyOn(console, "log").mockImplementation(record);
  const extract = extractor();
  try {
    await extract.sweep();
  } finally {
    errors.mockRestore();
    logs.mockRestore();
  }
  expect(memoryRows()).toEqual([]);
  expect(marker(c)).toBe(first);
  expect(lines.filter((line) => line.includes(`conversation ${c}`) && line.includes("400"))).toHaveLength(1);
  expect(lines.join("\n")).not.toContain("Kekse");
  const next = user(c, "Ich mag Waffeln.");
  clock += MINUTE;
  llm.script(answer([]));
  await extract.sweep();
  expect(llm.requests).toHaveLength(2);
  expect(marker(c)).toBe(next);
});

test("a wrong model name or a busy server (404, 429) pauses and keeps the marker, like an unreachable server", async () => {
  for (const status of [404, 429]) {
    const c = conversation();
    user(c, "Ich mag Kekse.");
    clock += MINUTE;
    llm.script(status);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const extract = extractor();
    const before = llm.requests.length;
    try {
      await extract.sweep();
      expect(marker(c)).toBeNull();
      await extract.sweep();
      expect(llm.requests).toHaveLength(before + 1);
    } finally {
      errors.mockRestore();
    }
    clock += MINUTE;
    llm.script(answer([]));
    await extract.sweep();
    expect(marker(c)).not.toBeNull();
  }
});

// Through the server: the chat interrupts the extractor, and no extraction starts while a reply runs.

let server: ReturnType<typeof startServer> | undefined;
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

/** A server whose extractor sweeps every 10 ms. After the test its clock stands still at 0, so it finds nothing due. */
function serve() {
  let live = true;
  server = startServer(db, 0, {
    clock: () => (live ? clock : 0),
    llm: { url: llm.url, model: "test-model" },
    embed: { url: embedder.url, model: "embed-test", timeoutMs: 100 },
    extract: { sweepMs: 10 },
  });
  stops.push(() => (live = false));
  return pairToken(db, anna, clock);
}

function post(token: string, body: { text: string; conversationId?: number }) {
  return fetch(new URL("/api/chat", server?.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientMessageId: crypto.randomUUID(), ...body }),
  });
}
const conversationOf = (sse: string) =>
  (JSON.parse(/^event: start\ndata: (.*)$/m.exec(sse)?.[1] ?? "null") as { conversationId: number }).conversationId;

test("a user turn aborts a running extraction without being held up; a later sweep reads the new messages", async () => {
  const token = serve();
  const never = gate();
  llm.script(reply("Schön!"), [{ wait: never.promise }, ...answer([])], reply("Gerne!"));
  const first = await (await post(token, { text: "Ich spiele Cello." })).text();
  const c = conversationOf(first);
  clock += MINUTE;
  await until(() => llm.requests.length === 2); // the extraction, hanging

  const second = await (await post(token, { conversationId: c, text: "Und Klavier." })).text();
  expect(second).toContain("Gerne!");
  expect(llm.aborted.has(1)).toBe(true);
  expect(memoryRows()).toEqual([]);
  expect(marker(c)).toBeNull();

  llm.script(answer([]));
  clock += MINUTE;
  await until(() => marker(c) !== null);
  expect(llm.requests).toHaveLength(4);
  expect(input(3)).toContain("Anna: Ich spiele Cello.");
  expect(input(3)).toContain("Anna: Und Klavier.");
  never.open();
});

test("no extraction starts while a reply is running", async () => {
  const token = serve();
  const wait = gate();
  llm.script(reply("Schön!"), [{ wait: wait.promise }, ...reply("Fertig.")], answer([]));
  const c = conversationOf(await (await post(token, { text: "Ich mag Kakao." })).text());
  const running = post(token, { text: "Erzähl mir was." });
  await until(() => llm.requests.length === 2);
  clock += MINUTE;
  await Bun.sleep(100);
  expect(llm.requests).toHaveLength(2);
  wait.open();
  await (await running).text();
  await until(() => marker(c) !== null);
  expect(llm.requests).toHaveLength(3);
  expect(input(2)).toContain("Kakao");
});

test("de-CH: a fact that differs from a stored memory only by ß is not saved again", async () => {
  db.query("UPDATE users SET locale = 'de-CH' WHERE id = ?").run(anna);
  // A relative's family memory with ß, and Anna's own memory stored with ß before her locale changed.
  createMemory(db, ben, { scope: "family", content: "Die Straße zum See ist gesperrt.", createdBy: "user" });
  db.query("UPDATE users SET locale = 'de-DE' WHERE id = ?").run(anna);
  createMemory(db, anna, { scope: "user", content: "Anna geht gern zu Fuß.", createdBy: "user" });
  db.query("UPDATE users SET locale = 'de-CH' WHERE id = ?").run(anna);
  const c = conversation();
  const fact = user(c, "Die Strasse zum See ist gesperrt, und ich gehe gern zu Fuss.");
  clock += MINUTE;
  const entry = { action: "add", message: fact, tags: [], sensitive: false };
  llm.script(
    answer([
      { ...entry, content: "Die Straße zum See ist gesperrt." },
      { ...entry, content: "Anna geht gern zu Fuss." },
      { ...entry, content: "Anna mag die Großstadt." },
    ]),
  );
  await extractor().sweep();
  expect(memoryRows().map((m) => m.content)).toEqual([
    "Die Straße zum See ist gesperrt.",
    "Anna geht gern zu Fuß.",
    "Anna mag die Grossstadt.",
  ]);
});

// What a tool wrote is judged by the extractor's own prompt, which only ever raises the sensitive mark (issue 134).

const said = "Merk dir: Pelle muss am Freitag zum Tierarzt, und ich habe seit Tagen Rückenschmerzen.";
const saved = "Pelle muss am Freitag zum Tierarzt, und Anna hat seit Tagen Rückenschmerzen.";
function toolContext(conversationId: number, userMessageId: number, autoFamily = false): ToolContext {
  const owner = getUser(db, anna);
  if (!owner) throw new Error("no user");
  return {
    db,
    user: owner,
    conversationId,
    userMessageId,
    signal: new AbortController().signal,
    clock: () => clock,
    autoFamily,
    memories: { wake: () => {} } as unknown as ToolContext["memories"],
    publish: () => {},
    roundMemoryIds: () => [],
  };
}
/** A turn in which `save_memory` saved the text from the user's message; returns the message, memory and context. */
async function toolSave(c: number, args: object = {}, autoFamily = false) {
  const message = user(c, said);
  const ctx = toolContext(c, message, autoFamily);
  await saveMemory.run(ctx, { content: saved, scope: "user", tags: ["pelle"], ...args });
  assistant(c, "Ich habe es mir gemerkt.");
  return { message, id: Number(rows("SELECT max(id) AS id FROM memories")[0]?.id), ctx };
}
/** A judging answer whose entry must never be saved. */
const judging = (sensitive: boolean) =>
  answer([{ action: "add", message: 1, content: "Etwas anderes.", tags: ["anders"], sensitive, scope: "family" }]);
const full = () =>
  rows(
    `SELECT id, scope, owner_user_id AS owner, content, previous_content AS previous, sensitive,
       suggested_scope AS suggested, created_by AS createdBy, source_message_id AS source, updated_at AS updatedAt,
       unjudged, (SELECT group_concat(tag, ',' ORDER BY tag) FROM memory_tags WHERE memory_id = m.id) AS tags
     FROM memories m ORDER BY id`,
  );
const flag = (id: number) => rows("SELECT unjudged FROM memories WHERE id = ?", id)[0]?.unjudged;
const changes = () =>
  rows(
    `SELECT message_id AS message, memory_id AS memory, action, updated_at AS updatedAt, previous_content AS previous
     FROM memory_changes ORDER BY memory_id, message_id`,
  );

test("the flag: set by save_memory and a text-changing update_memory; not by others", async () => {
  const c = conversation();
  const { id, ctx } = await toolSave(c);
  expect(flag(id)).toBe(1);
  db.query("UPDATE memories SET unjudged = 0").run();
  // The route and the extractor never set it.
  const typed = createMemory(db, anna, { scope: "user", content: "Anna mag Tee.", createdBy: "user" });
  updateMemory(db, anna, typed.id, { content: "Anna mag grünen Tee." });
  await updateMemoryTool.run(ctx, { id: typed.id, content: "Anna mag grünen Tee." });
  await shareMemory.run(ctx, { id: typed.id, scope: "family" });
  await shareMemory.run(ctx, { id: typed.id, scope: "user" });
  expect(flag(typed.id)).toBe(0);
  await updateMemoryTool.run(ctx, { id: typed.id, content: "Anna mag Pfefferminztee." });
  expect(flag(typed.id)).toBe(1);
  db.query("UPDATE memories SET unjudged = 0").run();
  const d = conversation();
  const fact = user(d, "Ich jogge jeden Morgen und trinke jetzt Kräutertee statt Pfefferminztee.");
  clock += MINUTE;
  llm.script(
    // The tool's conversation first: nothing in it.
    answer([]),
    answer([
      { action: "add", message: fact, content: "Anna joggt jeden Morgen.", tags: [], sensitive: false },
      { action: "update", id: typed.id, message: fact, content: "Anna trinkt Kräutertee.", tags: [], sensitive: false },
    ]),
  );
  await extractor().sweep();
  expect(full().map((m) => [m.content, m.unjudged])).toEqual([
    [saved, 0],
    ["Anna trinkt Kräutertee.", 0],
    ["Anna joggt jeden Morgen.", 0],
  ]);
});

for (const autoFamily of [false, true]) {
  test(`a tool save judged sensitive gets the mark; nothing else changes, also not its version (autoFamily ${autoFamily})`, async () => {
    const c = conversation();
    const { message, id } = await toolSave(c, {}, autoFamily);
    const before = full();
    const events = changes();
    // Not due: the judgement does not wait for the conversation, which may never go idle.
    llm.script(judging(true));
    await extractor({ autoFamily }).sweep();
    expect(llm.requests).toHaveLength(1);
    expect(marker(c)).toBeNull();
    // The extractor's own prompt, no related memories, the memory's text as the one user line.
    expect(llm.requests[0]?.messages[0]?.content).toContain("You pick out memories for Lumi");
    expect(input(0)).toBe(
      [
        "User: Anna",
        "",
        "Existing tags: pelle",
        "",
        "Existing memories that may be related:",
        "none",
        "",
        "Conversation:",
        `[${id}] Anna: ${saved}`,
      ].join("\n"),
    );
    expect(full()).toEqual([{ ...before[0], sensitive: 1, unjudged: 0 }]);
    expect(changes()).toEqual(events);
    expect(events).toEqual([expect.objectContaining({ message, memory: id, action: "saved" }) as Row]);
  });

  test(`a tool save judged not sensitive is unchanged and never judged again (autoFamily ${autoFamily})`, async () => {
    const c = conversation();
    await toolSave(c, {}, autoFamily);
    const before = full();
    llm.script(judging(false));
    const extract = extractor({ autoFamily });
    await extract.sweep();
    expect(full()).toEqual([{ ...before[0], unjudged: 0 }]);
    clock += MINUTE;
    llm.script(answer([]));
    await extract.sweep();
    await extract.sweep();
    expect(llm.requests).toHaveLength(2);
    expect(input(1)).toContain("Conversation:");
    expect(full()).toEqual([{ ...before[0], unjudged: 0 }]);
  });
}

test("a save behind the extraction marker (Try Again) is judged", async () => {
  const c = conversation();
  const message = user(c, said);
  clock += MINUTE;
  llm.script(answer([]));
  const extract = extractor();
  await extract.sweep();
  expect(marker(c)).toBe(message);
  // The reply is generated again for the same message, and this time the tool saves.
  const { id } = await (async () => {
    await saveMemory.run(toolContext(c, message), { content: saved, scope: "user" });
    return { id: Number(rows("SELECT max(id) AS id FROM memories")[0]?.id) };
  })();
  llm.script(judging(true));
  await extract.sweep();
  expect(full()).toEqual([expect.objectContaining({ id, sensitive: 1, unjudged: 0 }) as Row]);
});

test("a save whose source another conversation's extraction replaced first is judged", async () => {
  const c = conversation();
  const { id } = await toolSave(c);
  // As the extractor's update writes it for a message of another conversation.
  const other = user(conversation(), "Pelle hat am Freitag einen Termin beim Tierarzt.");
  updateMemory(db, anna, id, { tags: ["pelle", "tierarzt"], sourceMessageId: other }, clock);
  expect(full()[0]).toMatchObject({ source: other, unjudged: 1 });
  llm.script(judging(true));
  await extractor().sweep();
  expect(full()[0]).toMatchObject({ sensitive: 1, unjudged: 0 });
});

test("a save updated twice or shared and made private in the same turn is judged", async () => {
  const c = conversation();
  const { id, ctx } = await toolSave(c);
  await updateMemoryTool.run(ctx, { id, content: `${saved} Seit Montag.` });
  await updateMemoryTool.run(ctx, { id, content: `${saved} Seit Montag.` });
  await shareMemory.run(ctx, { id, scope: "family" });
  await shareMemory.run(ctx, { id, scope: "user" });
  expect(changes()).toEqual([expect.objectContaining({ memory: id, previous: null }) as Row]);
  llm.script(judging(true));
  await extractor().sweep();
  expect(input(0)).toContain(`Seit Montag.`);
  expect(full()[0]).toMatchObject({ scope: "user", sensitive: 1, unjudged: 0 });
});

test("a save whose conversation was deleted is still judged", async () => {
  const c = conversation();
  await toolSave(c);
  deleteConversation(db, anna, c);
  expect(changes()).toEqual([]);
  llm.script(judging(true));
  await extractor().sweep();
  expect(full()[0]).toMatchObject({ sensitive: 1, unjudged: 0 });
});

test("an edit, a share or a delete while the judgement runs: no mark on other text, no error", async () => {
  const c = conversation();
  const edited = (await toolSave(c)).id;
  const shared = (await toolSave(c)).id;
  const deleted = (await toolSave(c)).id;
  const gates = [gate(), gate(), gate()];
  llm.script(...gates.map((g) => [{ wait: g.promise }, ...judging(true)]));
  const sweeping = extractor().sweep();
  await until(() => llm.requests.length === 1);
  updateMemory(db, anna, edited, { content: "Pelle muss am Freitag zum Tierarzt." }, clock);
  gates[0]?.open();
  await until(() => llm.requests.length === 2);
  updateMemory(db, anna, shared, { scope: "family" }, clock);
  gates[1]?.open();
  await until(() => llm.requests.length === 3);
  deleteMemory(db, anna, deleted);
  gates[2]?.open();
  await sweeping;
  expect(full().map((m) => [m.id, m.scope, m.sensitive, m.unjudged])).toEqual([
    // The user's new text was not judged: the flag stays, so it is judged next.
    [edited, "user", 0, 1],
    // Judged sensitive but shared meanwhile: no mark on a family memory, and the flag waits for it to be private.
    [shared, "family", 0, 1],
  ]);
});

test("a family or already marked memory is not judged; a family one is, once it is private again", async () => {
  const c = conversation();
  const marked = (await toolSave(c, { sensitive: true })).id;
  const family = (await toolSave(c, { scope: "family" }, true)).id;
  expect([flag(marked), flag(family)]).toEqual([1, 1]);
  await extractor().sweep();
  expect(llm.requests).toHaveLength(0);
  updateMemory(db, anna, family, { scope: "user" }, clock);
  // A suggestion to share must not survive the mark.
  db.query("UPDATE memories SET suggested_scope = 'family' WHERE id = ?").run(family);
  llm.script(judging(true));
  await extractor().sweep();
  expect(llm.requests).toHaveLength(1);
  expect(full()[1]).toMatchObject({ id: family, scope: "user", sensitive: 1, suggested: null, unjudged: 0 });
});

test("a failed judging call keeps the flag and is judged again after the pause", async () => {
  const c = conversation();
  const { id } = await toolSave(c);
  llm.script(503);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const extract = extractor();
  try {
    await extract.sweep();
  } finally {
    errors.mockRestore();
  }
  expect(full()[0]).toMatchObject({ sensitive: 0, unjudged: 1 });
  await extract.sweep();
  expect(llm.requests).toHaveLength(1);
  clock += MINUTE;
  llm.script(judging(true), answer([]));
  await extract.sweep();
  expect(llm.requests).toHaveLength(3);
  expect(flag(id)).toBe(0);
  expect(full()[0]).toMatchObject({ sensitive: 1, unjudged: 0 });
});

test("an invalid judging answer is asked again; invalid twice clears the flag without the mark", async () => {
  const c = conversation();
  await toolSave(c);
  llm.script(reply("kein JSON"), judging(true));
  await extractor().sweep();
  expect(llm.requests).toHaveLength(2);
  expect(full()[0]).toMatchObject({ sensitive: 1, unjudged: 0 });

  const d = conversation();
  await toolSave(d);
  llm.script(reply("kein JSON"), reply("immer noch nicht"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await extractor().sweep();
  } finally {
    errors.mockRestore();
  }
  expect(llm.requests).toHaveLength(4);
  expect(full()[1]).toMatchObject({ sensitive: 0, unjudged: 0 });
});

test("after the mark, the chip's Undo with the saved event's version still deletes the memory", async () => {
  const c = conversation();
  const { message, id } = await toolSave(c);
  server = startServer(db, 0, {
    clock: () => clock,
    llm: { url: llm.url, model: "test-model" },
    embed: { url: embedder.url, model: "embed-test", timeoutMs: 100 },
    extract: { sweepMs: 3_600_000 },
  });
  const token = pairToken(db, anna, clock);
  const api = (path: string, method = "GET") =>
    fetch(new URL(path, server?.url), { method, headers: { Authorization: `Bearer ${token}` } });
  const chip = async () =>
    ((await (await api(`/api/conversations/${c}/messages`)).json()) as { id: number; memories: Row[] }[]).find(
      (m) => m.id === message,
    )?.memories;
  const before = await chip();
  expect(before).toEqual([expect.objectContaining({ id, action: "saved", changedSince: false }) as Row]);
  llm.script(judging(true));
  await extractor().sweep();
  expect(full()[0]?.sensitive).toBe(1);
  expect(await chip()).toEqual([{ ...before?.[0], sensitive: true }]);
  const undo = await api(`/api/memories/${id}?ifUpdatedAt=${String(before?.[0]?.updatedAt)}`, "DELETE");
  expect(undo.status).toBe(204);
  expect(full()).toEqual([]);
});

test("the ordinary extraction of a conversation with a judged tool save is what it was without the judgement", async () => {
  const run = async (judge: boolean) => {
    freshDatabase();
    clock = START;
    const c = conversation();
    const { message, id } = await toolSave(c);
    if (!judge) db.query("UPDATE memories SET unjudged = 0 WHERE id = ?").run(id);
    clock = START + MINUTE;
    const start = llm.requests.length;
    llm.script(
      ...(judge ? [judging(true)] : []),
      answer([
        { action: "add", message, content: "Anna hat seit Tagen Rückenschmerzen.", tags: [], sensitive: true },
        {
          action: "update",
          id,
          message,
          content: "Pelle muss am Freitag um 9 Uhr zum Tierarzt, und Anna hat seit Tagen Rückenschmerzen.",
          tags: ["pelle", "tierarzt"],
          sensitive: false,
          scope: "family",
        },
      ]),
    );
    await extractor().sweep();
    expect(llm.requests.length - start).toBe(judge ? 2 : 1);
    return { request: JSON.stringify(llm.requests.at(-1)), rows: full(), changes: changes() };
  };
  const without = await run(false);
  const withJudge = await run(true);
  expect(withJudge.request).toBe(without.request);
  expect(withJudge.changes).toEqual(without.changes);
  // The same rows, except that the judged memory carries the mark, so the update put no suggestion on it.
  expect(withJudge.rows).toEqual([{ ...without.rows[0], sensitive: 1, suggested: null }, without.rows[1] as Row]);
  expect(without.rows[0]).toMatchObject({ sensitive: 0, suggested: "family", previous: saved, unjudged: 0 });
});

test("busy holds the judgement back; an interrupted one writes nothing and runs again", async () => {
  const c = conversation();
  await toolSave(c);
  busy = true;
  const extract = extractor();
  await extract.sweep();
  expect(llm.requests).toHaveLength(0);
  busy = false;
  const never = gate();
  llm.script([{ wait: never.promise }, ...judging(true)]);
  const sweeping = extract.sweep();
  await until(() => llm.requests.length === 1);
  extract.interrupt();
  await sweeping;
  expect(full()[0]).toMatchObject({ sensitive: 0, unjudged: 1 });
  llm.script(judging(true));
  await extract.sweep();
  expect(llm.requests).toHaveLength(2);
  expect(full()[0]).toMatchObject({ sensitive: 1, unjudged: 0 });
  never.open();
});
