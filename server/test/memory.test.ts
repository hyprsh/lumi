import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { EmbedError, embed } from "../src/embed.ts";
import {
  BEST_MARGIN,
  createMemories,
  memoryLine,
  MIN_SIMILARITY,
  normalizeTags,
  questionOf,
  searchMemoriesHybrid,
} from "../src/memory.ts";
import { deleteMemoryTool, shareMemory, updateMemoryTool, type ToolContext } from "../src/tools.ts";
import {
  appendMessage,
  createConversation,
  createMemory,
  createUser,
  deleteMemory,
  setContextMemories,
  getUser,
  setEmbedding,
  updateMemory,
  visibleEmbeddings,
  type Memory,
} from "../src/store.ts";
import { fakeVector, startFakeEmbed } from "./fake-embed.ts";

let db: Database;
let anna: number;
let ben: number;
const fake = startFakeEmbed();
const config = () => ({ url: fake.url, model: "embed-a", timeoutMs: 100 });
let services: ReturnType<typeof createMemories>[] = [];

beforeEach(() => {
  for (const service of services) service.stop();
  services = [];
  fake.state.mode = "ok";
  fake.state.reject = undefined;
  fake.requests.length = 0;
  db = openDatabase(":memory:");
  const base = { role: "member", locale: "de", timeZone: "Europe/Berlin" } as const;
  anna = createUser(db, { ...base, name: "Anna" }).id;
  ben = createUser(db, { ...base, name: "Ben" }).id;
});
afterAll(() => fake.stop());

const memory = (userId: number, content: string, scope: "family" | "user" = "user", now?: number) =>
  createMemory(db, userId, { scope, content, createdBy: "user" }, now);
const stored = (id: number) =>
  db
    .query<{ embedding: Uint8Array | null; model: string | null }, [number]>(
      "SELECT embedding, embedding_model AS model FROM memories WHERE id = ?",
    )
    .get(id);
const vectorOf = (id: number) => {
  const bytes = stored(id)?.embedding;
  return bytes ? new Float32Array(bytes.slice().buffer) : undefined;
};
const ids = (memories: Memory[]) => memories.map((m) => m.id);
const getMemoryRow = (id: number) => db.query("SELECT content, scope FROM memories WHERE id = ?").get(id);

async function until(condition: () => boolean) {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error("condition not reached");
}

function service(
  options: {
    model?: string;
    timeoutMs?: number;
    retryMs?: number;
    queryTimeoutMs?: number;
    queryPauseMs?: number;
  } = {},
) {
  const { model = "embed-a", timeoutMs = 100, ...timings } = options;
  const created = createMemories(db, { ...config(), model, timeoutMs }, { retryMs: 60_000, ...timings });
  services.push(created);
  return created;
}

describe("embed", () => {
  test("posts OpenAI-format requests with the prefix for queries and documents", async () => {
    const [query] = await embed(config(), ["Katzenfutter"], "query");
    const documents = await embed(config(), ["Ben mag Fußball", "Anna trinkt Tee"], "document");
    expect(fake.requests).toEqual([
      { model: "embed-a", input: ["task: search result | query: Katzenfutter"] },
      { model: "embed-a", input: ["title: none | text: Ben mag Fußball", "title: none | text: Anna trinkt Tee"] },
    ]);
    expect(query).toBeInstanceOf(Float32Array);
    expect(query).toEqual(fakeVector("Katzenfutter"));
    expect(documents).toEqual([fakeVector("Ben mag Fußball"), fakeVector("Anna trinkt Tee")]);
  });

  test("a failing, hanging or missing server is one EmbedError", async () => {
    const failure = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (error: unknown) => error,
      );
    fake.state.mode = 500;
    expect(await failure(embed(config(), ["a"], "query"))).toBeInstanceOf(EmbedError);
    fake.state.mode = "hang";
    const started = performance.now();
    expect(await failure(embed({ ...config(), timeoutMs: 30 }, ["a"], "query"))).toBeInstanceOf(EmbedError);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await failure(embed({ url: "http://127.0.0.1:9/v1", model: "x" }, ["a"], "query"))).toBeInstanceOf(
      EmbedError,
    );
  });

  test("a malformed answer is an EmbedError too", async () => {
    const failure = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (error: unknown) => error,
      );
    const answers = [
      null,
      {},
      { data: null },
      { data: [] },
      { data: [null] },
      { data: [{ embedding: [0.1] }, { embedding: [0.2] }] },
      { data: [{ embedding: "nope" }] },
      { data: [{ embedding: [null] }] },
      { data: [{ embedding: ["x"] }] },
    ];
    for (const json of answers) {
      fake.state.mode = { json };
      expect(await failure(embed(config(), ["a"], "query"))).toBeInstanceOf(EmbedError);
    }
  });
});

describe("the embedding queue", () => {
  test("a write returns before its embedding exists; the queue then stores vector and model", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    fake.state.mode = "hang";
    const memories = service({ retryMs: 20 });
    const saved = memory(anna, "Die Katze heißt Mimi");
    memories.wake();
    expect(stored(saved.id)).toEqual({ embedding: null, model: null });
    await until(() => fake.requests.length === 1);
    expect(stored(saved.id)).toEqual({ embedding: null, model: null });
    fake.state.mode = "ok";
    await until(() => stored(saved.id)?.model === "embed-a");
    errors.mockRestore();
    expect(vectorOf(saved.id)).toEqual(fakeVector("Die Katze heißt Mimi"));
    expect(fake.requests.at(-1)?.input).toEqual(["title: none | text: Die Katze heißt Mimi"]);
  });

  test("a failed embedding is logged without the text and retried by the next sweep", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      fake.state.mode = 503;
      const memories = service({ retryMs: 30 });
      const saved = memory(anna, "Geheimes Rezept für Linsensuppe");
      memories.wake();
      await until(() => fake.requests.length >= 1);
      await until(() => errors.mock.calls.length >= 1);
      expect(stored(saved.id)?.embedding).toBeNull();
      expect(JSON.stringify(errors.mock.calls)).not.toContain("Linsensuppe");
      fake.state.mode = "ok";
      await until(() => stored(saved.id)?.model === "embed-a");
    } finally {
      errors.mockRestore();
    }
  });

  test("a memory the server always rejects does not block the others; it is retried only after the delay", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      fake.state.reject = "ZU-LANG";
      const bad = memory(anna, "ZU-LANG ein sehr langer Text");
      const good = memory(anna, "Die Katze heißt Mo");
      const memories = service({ retryMs: 150 });
      memories.wake();
      await until(() => stored(good.id)?.model === "embed-a");
      expect(fake.requests.filter((r) => r.input[0]?.includes("ZU-LANG"))).toHaveLength(1);
      const later = memory(anna, "Der Hund heißt Rex");
      memories.wake();
      await until(() => stored(later.id)?.model === "embed-a");
      expect(fake.requests.filter((r) => r.input[0]?.includes("ZU-LANG"))).toHaveLength(1);
      await until(() => fake.requests.filter((r) => r.input[0]?.includes("ZU-LANG")).length === 2);
      expect(stored(bad.id)?.embedding).toBeNull();
    } finally {
      errors.mockRestore();
    }
  });

  test("a server that is down gets one request per sweep, not one per pending memory", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 20; i++) memory(anna, `Notiz ${i}`);
      fake.state.mode = "hang";
      const memories = service({ timeoutMs: 20 });
      for (const sweeps of [1, 2]) {
        memories.wake();
        // Only the queue's own lines: background work of an earlier test can log here too (seen in CI elsewhere).
        await until(() => errors.mock.calls.filter(([line]) => String(line).startsWith("memory ")).length === sweeps);
        await Bun.sleep(50);
        expect(fake.requests).toHaveLength(sweeps);
      }
    } finally {
      errors.mockRestore();
    }
  });

  test("the query embedding times out quickly, then is skipped for a while, logged once per failure", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      fake.state.mode = "hang";
      const saved = memory(anna, "Zahnarzt am Montag");
      // The document timeout is far above the test's limit: only the short query timeout can make it pass.
      const memories = service({ timeoutMs: 60_000, queryTimeoutMs: 30, queryPauseMs: 200 });
      let started = performance.now();
      expect(ids(await memories.search(anna, "Zahnarzt", 10))).toEqual([saved.id]);
      expect(performance.now() - started).toBeLessThan(500);
      const queries = () => fake.requests.filter((r) => r.input[0]?.startsWith("task:")).length;
      expect(queries()).toBe(1);
      started = performance.now();
      expect(ids(await memories.search(anna, "Zahnarzt", 10))).toEqual([saved.id]);
      expect(await memories.embedQuery("Zahnarzt")).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(20);
      expect(queries()).toBe(1);
      expect(errors.mock.calls.filter((c) => String(c[0]).includes("keyword only"))).toHaveLength(1);
      await Bun.sleep(220);
      fake.state.mode = "ok";
      expect(await memories.embedQuery("Zahnarzt")).toEqual({ model: "embed-a", vector: fakeVector("Zahnarzt") });
      expect(queries()).toBe(2);
    } finally {
      errors.mockRestore();
    }
  });

  test("the sweep at start embeds what is missing and re-embeds another model's vectors", async () => {
    const first = memory(anna, "Ben spielt Fußball");
    const second = memory(ben, "Oma wohnt in Kiel", "family");
    service({ model: "embed-a" }).wake();
    await until(() => stored(first.id)?.model === "embed-a" && stored(second.id)?.model === "embed-a");
    const before = fake.requests.length;
    service({ model: "embed-b" }).wake();
    await until(() => stored(first.id)?.model === "embed-b" && stored(second.id)?.model === "embed-b");
    expect(fake.requests.slice(before).map((r) => r.model)).toEqual(["embed-b", "embed-b"]);
  });

  test("editing the content clears the embedding, and the queue embeds the new text", async () => {
    const memories = service();
    const saved = memory(anna, "Katzenfutter kaufen");
    memories.wake();
    await until(() => stored(saved.id)?.model === "embed-a");
    updateMemory(db, anna, saved.id, { tags: ["einkauf"] });
    expect(stored(saved.id)?.model).toBe("embed-a");
    updateMemory(db, anna, saved.id, { content: "Hundefutter kaufen" });
    expect(stored(saved.id)).toEqual({ embedding: null, model: null });
    memories.wake();
    await until(() => stored(saved.id)?.model === "embed-a");
    expect(vectorOf(saved.id)).toEqual(fakeVector("Hundefutter kaufen"));
  });

  test("a vector for text that changed meanwhile is not stored", () => {
    const saved = memory(anna, "alt");
    updateMemory(db, anna, saved.id, { content: "neu" });
    setEmbedding(db, saved.id, "alt", "embed-a", fakeVector("alt"));
    expect(stored(saved.id)?.embedding).toBeNull();
    setEmbedding(db, saved.id, "neu", "embed-a", fakeVector("neu"));
    expect(vectorOf(saved.id)).toEqual(fakeVector("neu"));
  });

  test("search without a reachable embedding server falls back to keywords and logs it", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      fake.state.mode = 500;
      const saved = memory(anna, "Zahnarzt am Montag");
      expect(ids(await service().search(anna, "Zahnarzt", 10))).toEqual([saved.id]);
      expect(errors.mock.calls.filter(([line]) => String(line).startsWith("memory search"))).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("hybrid search", () => {
  const unit = (...values: number[]) => {
    const vector = new Float32Array(values);
    const length = Math.hypot(...vector);
    return vector.map((value) => value / length);
  };
  const withVector = (userId: number, content: string, vector: Float32Array, scope: "family" | "user" = "user") => {
    const saved = memory(userId, content, scope);
    setEmbedding(db, saved.id, saved.content, "embed-a", vector);
    return saved;
  };
  const query = (vector: Float32Array) => ({ model: "embed-a", vector });

  test("a meaning-only hit and a keyword-only hit (a memory without embedding)", () => {
    const meaning = withVector(anna, "Katzenfutter kaufen", unit(1, 0, 0));
    const keyword = memory(anna, "Futter für den Hund");
    expect(ids(searchMemoriesHybrid(db, anna, "cat food", query(unit(1, 0, 0))))).toEqual([meaning.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "Hund", query(unit(0, 1, 0))))).toEqual([keyword.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "Hund", undefined))).toEqual([keyword.id]);
  });

  test("the context block's keyword order does not change with another user's private memory (issue 127)", () => {
    const tagged = (content: string, now: number) =>
      createMemory(db, anna, { scope: "user", content, createdBy: "user", tags: ["ben"] }, now).id;
    const lime = tagged("lime", 1000);
    const pear = tagged("pear", 2000);
    const context = () => ids(searchMemoriesHybrid(db, anna, "lime pear ben", undefined, 8, { tags: true }));
    expect(context()).toEqual([pear, lime]);
    memory(ben, "pear");
    expect(context()).toEqual([pear, lime]);
  });

  test("a message's question is its first 1,000 characters, without a word the cut left half", () => {
    expect(questionOf("Wo steht der Zitronenbaum?")).toBe("Wo steht der Zitronenbaum?");
    const after = (filler: number, tail: string) => `${"und ".repeat(filler)}${tail}`;
    // The word ends before the cut: kept. It starts after it: gone.
    expect(questionOf(after(240, "Zitronenbaum und mehr".padEnd(200, " x")))).toContain("Zitronenbaum");
    expect(questionOf(after(260, "Zitronenbaum"))).not.toContain("Zitron");
    // The cut falls inside the word: no half word stays, which would find "Zitrone kaufen".
    const cut = questionOf(after(248, "x Zitronenbaum"));
    expect(cut.length).toBeLessThan(1000);
    expect(cut.endsWith("x ")).toBe(true);
    // A word that ends exactly at the cut stays whole.
    expect(
      questionOf(`${"a".repeat(996)} und dann`)
        .trimEnd()
        .endsWith(" und"),
    ).toBe(true);
  });

  test("the search itself reads the whole text: the extractor's lookup is not cut", () => {
    const found = memory(anna, "Zitronenbaum");
    const text = `${"und ".repeat(260)}Zitronenbaum`;
    expect(text.indexOf("Zitronenbaum")).toBeGreaterThan(1000);
    expect(ids(searchMemoriesHybrid(db, anna, text, undefined))).toEqual([found.id]);
  });

  test("fusion: found by both ranks first; on equal scores the newer wins", () => {
    const older = memory(anna, "Schwimmkurs am Samstag", "user", 1000);
    const both = withVector(anna, "Schwimmkurs von Ben, Schwimmkurs am Montag", unit(1, 0, 0));
    const newer = withVector(anna, "Ben lernt kraulen", unit(0.9, 0.1, 0));
    db.query("UPDATE memories SET updated_at = ? WHERE id = ?").run(2000, newer.id);
    db.query("UPDATE memories SET updated_at = ? WHERE id = ?").run(3000, both.id);
    // Keyword: both, older. Meaning: both, newer. So older and newer tie at rank 2 of one list each.
    expect(ids(searchMemoriesHybrid(db, anna, "Schwimmkurs", undefined))).toEqual([both.id, older.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "Schwimmkurs", query(unit(1, 0, 0))))).toEqual([
      both.id,
      newer.id,
      older.id,
    ]);
    db.query("UPDATE memories SET updated_at = ? WHERE id = ?").run(500, newer.id);
    expect(ids(searchMemoriesHybrid(db, anna, "Schwimmkurs", query(unit(1, 0, 0))))).toEqual([
      both.id,
      older.id,
      newer.id,
    ]);
  });

  test("results under the minimum similarity are dropped", () => {
    const cos = (target: number) => unit(target, Math.sqrt(1 - target * target), 0);
    const below = withVector(anna, "eins", cos(MIN_SIMILARITY - 0.01));
    const above = withVector(anna, "zwei", cos(MIN_SIMILARITY + 0.01));
    expect(MIN_SIMILARITY).toBe(0.66);
    const result = ids(searchMemoriesHybrid(db, anna, "nichts passt", query(unit(1, 0, 0))));
    expect(result).toEqual([above.id]);
    expect(result).not.toContain(below.id);
  });

  test("only meaning results close to the best one are kept", () => {
    const cos = (target: number) => unit(target, Math.sqrt(1 - target * target), 0);
    const best = withVector(anna, "eins", cos(0.8));
    const close = withVector(anna, "zwei", cos(0.8 - BEST_MARGIN + 0.01));
    const far = withVector(anna, "drei", cos(0.8 - BEST_MARGIN - 0.01));
    expect(BEST_MARGIN).toBe(0.05);
    expect(ids(searchMemoriesHybrid(db, anna, "nichts passt", query(unit(1, 0, 0))))).toEqual([best.id, close.id]);
    // Found by keyword, a memory stays, however far its meaning is.
    expect(ids(searchMemoriesHybrid(db, anna, "drei", query(unit(1, 0, 0))))).toContain(far.id);
  });

  test("the limit, and no results", () => {
    for (let i = 0; i < 12; i++) withVector(anna, `Notiz ${i}`, unit(1, i / 100, 0));
    expect(searchMemoriesHybrid(db, anna, "Notiz", query(unit(1, 0, 0)))).toHaveLength(10);
    expect(searchMemoriesHybrid(db, anna, "Notiz", query(unit(1, 0, 0)), 3)).toHaveLength(3);
    expect(searchMemoriesHybrid(db, anna, "Elefant", query(unit(0, 0, 1)))).toEqual([]);
  });

  test("the vectors loaded for a search are only the visible ones of the model", () => {
    const secret = withVector(anna, "Annas Geheimnis", unit(1, 0, 0));
    const shared = withVector(anna, "Familie", unit(0, 1, 0), "family");
    const own = withVector(ben, "Bens Notiz", unit(0, 0, 1));
    const old = memory(ben, "alt");
    setEmbedding(db, old.id, old.content, "embed-old", unit(1, 0, 0));
    expect(
      visibleEmbeddings(db, ben, "embed-a")
        .map((row) => row.id)
        .sort(),
    ).toEqual([shared.id, own.id]);
    expect(
      visibleEmbeddings(db, anna, "embed-a")
        .map((row) => row.id)
        .sort(),
    ).toEqual([secret.id, shared.id]);
  });

  test("user B never gets A's private memory, by meaning or keyword; another model's vector is ignored", () => {
    const secret = withVector(anna, "Annas Geheimnis Tagebuch", unit(1, 0, 0));
    const shared = withVector(anna, "Familienkalender", unit(0, 1, 0), "family");
    const otherModel = memory(ben, "Bens Notiz");
    setEmbedding(db, otherModel.id, otherModel.content, "embed-old", unit(1, 0, 0));
    expect(ids(searchMemoriesHybrid(db, ben, "Geheimnis", query(unit(1, 0, 0))))).toEqual([]);
    expect(ids(searchMemoriesHybrid(db, ben, "Tagebuch", undefined))).toEqual([]);
    expect(ids(searchMemoriesHybrid(db, ben, "xyz", query(unit(0, 1, 0))))).toEqual([shared.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "xyz", query(unit(1, 0, 0))))).toEqual([secret.id]);
  });

  test("10,000 visible memories are searched fast (budget 30 ms on the host, 150 ms here)", () => {
    const dimensions = 768;
    const random = () => {
      const vector = new Float32Array(dimensions);
      for (let i = 0; i < dimensions; i++) vector[i] = Math.random() - 0.5;
      const length = Math.hypot(...vector);
      return vector.map((value) => value / length);
    };
    const insert = db.query(
      `INSERT INTO memories (scope, owner_user_id, content, embedding, embedding_model, created_by, updated_at)
       VALUES (?, ?, ?, ?, 'embed-a', 'user', ?)`,
    );
    const words = ["Kuchen", "Schule", "Arzt", "Urlaub", "Garten", "Fahrrad", "Oma", "Katze", "Hund", "Auto"];
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const scope = i % 2 === 0 ? "family" : "user";
        const content = `${words[i % 10]} Notiz ${i} ${words[(i * 7) % 10]}`;
        insert.run(scope, anna, content, new Uint8Array(random().buffer), i);
      }
    })();
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const vector = random();
      const started = performance.now();
      searchMemoriesHybrid(db, anna, "Kuchen im Garten", query(vector));
      times.push(performance.now() - started);
    }
    const median = times.sort((a, b) => a - b)[3] as number;
    console.log(`hybrid search over 10,000 memories: median ${median.toFixed(1)} ms`);
    expect(median).toBeLessThan(150);
  });
});

describe("search by time", () => {
  // Friday, 8 January 2027, in Berlin: next week is 11 to 17 January, last December is 2026.
  const time = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone: "Europe/Berlin" };
  const at = (date: string) => Date.parse(`${date}T12:00:00+01:00`);
  const search = (userId: number, text: string, limit = 10, exclude?: Set<number>) =>
    ids(searchMemoriesHybrid(db, userId, text, undefined, limit, { time, exclude }));
  const dated = (count: number, from = 11) =>
    Array.from({ length: count }, (_, i) =>
      memory(anna, `Termin ${i + 1} am ${String(from + (i % 7)).padStart(2, "0")}.01.2027`, "family"),
    );

  test("a memory with a date next week, for a question about next week", () => {
    const eye = memory(
      anna,
      "Fiete hat am 12.01.2027 um 15 Uhr einen Termin beim Augenarzt.",
      "family",
      at("2026-12-02"),
    );
    memory(anna, "Fiete hat am 19.01.2027 Schwimmen.", "family", at("2026-12-02"));
    memory(anna, "Pelle bekommt Nassfutter.", "family", at("2027-01-07"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was steht nächste Woche an?", undefined))).toEqual([]);
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([eye.id]);
    expect(search(anna, "What's on next week?")).toEqual([eye.id]);
  });

  test("a memory saved in a month that has ended, for a question about that month", () => {
    const repaired = memory(anna, "Der Techniker hat die Spülmaschine repariert.", "family", at("2026-12-10"));
    memory(anna, "Die Waschmaschine ist neu.", "family", at("2027-01-05"));
    memory(anna, "Der Herd ist kaputt.", "family", at("2026-11-20"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was ist im Dezember passiert?", undefined))).toEqual([]);
    expect(search(anna, "Was ist im Dezember passiert?")).toEqual([repaired.id]);
  });

  test("a bare month finds dates written in its last occurrence too", () => {
    const march = memory(anna, "Am 14.03.2026 war Juna bei Dr. Wendt.", "family", at("2026-02-01"));
    expect(search(anna, "Hatten wir im März nicht einen Termin beim Zahnarzt?")).toEqual([march.id]);
  });

  test("a range that has not ended finds dates in the text, not what was saved in it", () => {
    for (let i = 0; i < 10; i++) memory(anna, `Der Boiler braucht Teil ${i}.`, "family", time.now - i * 3_600_000);
    const juna = memory(anna, "Juna hat heute (08.01.2027) Ballett.", "family", at("2027-01-07"));
    expect(search(anna, "Wie wird das Wetter heute?")).toEqual([juna.id]);
    expect(search(anna, "Was habe ich dieses Jahr gemacht?")).toEqual([juna.id]);
    expect(search(anna, "Was war diese Woche?")).toEqual([juna.id]);
  });

  test("never a memory the user may not see; a sensitive private one only for its owner", () => {
    memory(ben, "Ben hat am 12.01.2027 einen Termin beim Zahnarzt.", "user", at("2026-12-10"));
    const shared = memory(ben, "Ben fährt am 13.01.2027 nach Hamburg.", "family", at("2026-12-10"));
    const gone = memory(anna, "Anna fährt am 14.01.2027 nach Kiel.", "family", at("2026-12-10"));
    deleteMemory(db, anna, gone.id);
    const sensitive = createMemory(
      db,
      anna,
      {
        scope: "user",
        content: "Anna hat am 15.01.2027 einen Termin beim Kardiologen.",
        sensitive: true,
        createdBy: "user",
      },
      at("2026-12-11"),
    );
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([shared.id, sensitive.id]);
    expect(search(ben, "Was steht nächste Woche an?").includes(sensitive.id)).toBe(false);
    expect(search(anna, "Was ist im Dezember passiert?")).toEqual([sensitive.id, shared.id]);
  });

  test("a range to come lists the earliest day first, one that has ended the newest first", () => {
    const first = memory(anna, "Am 11.01.2027 kommt der Klempner.", "family");
    const second = memory(anna, "Am 16.01.2027 kommt Oma.", "family");
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([first.id, second.id]);
    const early = memory(anna, "Am 28.12.2026 lag Schnee.", "family");
    const late = memory(anna, "Am 02.01.2027 kam Glatteis.", "family");
    expect(search(anna, "Was war letzte Woche?")).toEqual([late.id, early.id]);
  });

  test("time-only hits fill the places the other legs leave empty, and take at most half the rest", () => {
    const termine = dated(6);
    expect(search(anna, "Was steht nächste Woche an?", 8)).toHaveLength(6);
    termine.push(...dated(6));
    expect(search(anna, "Was steht nächste Woche an?", 8)).toHaveLength(8);
    expect(search(anna, "Was steht nächste Woche an?", 10)).toHaveLength(10);
    const garden = Array.from({ length: 2 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const found = search(anna, "Gartenplan nächste Woche", 8);
    expect(found.filter((id) => garden.some((m) => m.id === id))).toHaveLength(2);
    expect(found.filter((id) => termine.some((m) => m.id === id))).toHaveLength(6);
    dated(30);
    expect(search(anna, "Was steht nächste Woche an?", 100)).toHaveLength(30);
  });

  test("yesterday: ten saved then, newest first; with eight keyword hits four and four", () => {
    const yesterday = Array.from({ length: 10 }, (_, i) =>
      memory(anna, `Notiz ${i} vom Vortag`, "family", at("2027-01-07") + i * 60_000),
    );
    expect(search(anna, "Was war gestern?", 8)).toEqual(
      yesterday
        .slice(2)
        .reverse()
        .map((m) => m.id),
    );
    const pelle = Array.from({ length: 8 }, (_, i) =>
      memory(anna, `Pelle Beobachtung ${i}`, "family", at("2026-10-01")),
    );
    const found = search(anna, "Was war gestern mit Pelle?", 8);
    expect(found.filter((id) => pelle.some((m) => m.id === id))).toHaveLength(4);
    expect(found.filter((id) => yesterday.some((m) => m.id === id))).toHaveLength(4);
  });

  test("with the best keyword hits left out, time-only hits still take at most half", () => {
    dated(10);
    const garden = Array.from({ length: 16 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const best = ids(searchMemoriesHybrid(db, anna, "Gartenplan", undefined, 8));
    const found = search(anna, "Gartenplan nächste Woche", 8, new Set(best));
    expect(found.filter((id) => garden.some((m) => m.id === id))).toHaveLength(4);
  });

  test("a time without a year: the nearer occurrence first, and no saved day for one still ahead", () => {
    const december = { now: Date.parse("2026-12-18T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    for (let i = 0; i < 8; i++) memory(anna, `Alte Notiz ${i}`, "family", at("2026-01-10") + i);
    const plans = Array.from({ length: 8 }, (_, i) =>
      memory(anna, `Im Januar plant Mara Urlaub Nummer ${i}`, "family", at("2026-11-10") + i),
    );
    expect(
      new Set(ids(searchMemoriesHybrid(db, anna, "Was steht im Januar an?", undefined, 8, { time: december }))),
    ).toEqual(new Set(plans.map((m) => m.id)));
    const april = { now: Date.parse("2027-04-10T10:00:00+02:00"), timeZone: "Europe/Berlin" };
    const wedding = memory(anna, "Hochzeit am 14.03.2028", "family", at("2027-01-06"));
    const dentist = memory(anna, "Zahnarzt am 14.03.2027", "family", at("2027-01-06"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was gab es im März?", undefined, 8, { time: april }))).toEqual([
      dentist.id,
      wedding.id,
    ]);
    const monday = { now: Date.parse("2026-12-21T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const zoo = memory(anna, "Wir sind am 19.12.2026 im Tierpark gewesen", "family", at("2026-12-19"));
    const granny = memory(anna, "Am 26.12.2026 kommt Oma", "family", at("2026-12-01"));
    expect(
      ids(searchMemoriesHybrid(db, anna, "Was haben wir am Wochenende gemacht?", undefined, 8, { time: monday })),
    ).toEqual([zoo.id, granny.id]);
  });

  test("the day of saving counts for the last occurrence of a time without a year when the question is in the past", () => {
    const june = memory(anna, "Juna hat ihre Geigenprüfung bestanden.", "family", at("2026-06-18"));
    const august = memory(anna, "Fiete hatte seinen ersten Schultag.", "family", at("2026-08-24"));
    const december = memory(anna, "Der Techniker hat die Spülmaschine repariert.", "family", at("2026-12-10"));
    const november = memory(anna, "Pelle hat einen neuen Kratzbaum.", "family", at("2026-11-20"));
    const october = memory(anna, "The garage changed the oil.", "family", at("2026-10-05"));
    expect(search(anna, "What happened in June?")).toEqual([june.id]);
    expect(search(anna, "Was war im August?")).toEqual([august.id]);
    expect(search(anna, "Was ist im Dezember passiert?")).toEqual([december.id]);
    expect(search(anna, "Was steht im November an?").includes(november.id)).toBe(false);
    expect(search(anna, "What is coming up in October?").includes(october.id)).toBe(false);
    const asked = { now: Date.parse("2026-12-18T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    memory(anna, "Alte Notiz Nummer eins.", "family", at("2026-01-10"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was steht im Januar an?", undefined, 8, { time: asked }))).toEqual([]);
  });

  test("the weekend asked on a Monday: what was saved or dated then, only for a question in the past", () => {
    const monday = { now: Date.parse("2026-12-21T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const saved = memory(anna, "Wir haben Plätzchen gebacken.", "family", at("2026-12-20"));
    const zoo = memory(anna, "Wir sind am 19.12.2026 im Tierpark gewesen.", "family", at("2026-12-17"));
    const search = (text: string) => ids(searchMemoriesHybrid(db, anna, text, undefined, 8, { time: monday }));
    expect(search("Was haben wir am Wochenende gemacht?")).toEqual([saved.id, zoo.id]);
    expect(search("Was machen wir am Wochenende?")).toEqual([zoo.id]);
  });

  test("left-out ids are removed after scoring, as a filter after a longer search did, with both legs", () => {
    let seed = 1;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let round = 0; round < 60; round++) {
      db = openDatabase(":memory:");
      const user = createUser(db, { name: "Anna", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const saved = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => {
        const text = `${random() < 0.6 ? "Garten " : ""}Notiz ${i} ${["Pelle", "Juna", "Oma"][i % 3]}`;
        const created = createMemory(db, user, { scope: "family", content: text, createdBy: "user" }, 1_000 + i);
        if (random() < 0.7) setEmbedding(db, created.id, created.content, "embed-a", fakeVector(text));
        return created.id;
      });
      for (const question of ["Garten", "Garten Pelle Notiz", "Notiz Oma 0"]) {
        const skip = new Set(
          Array.from({ length: Math.floor(random() * 12) }, () => saved[Math.floor(random() * saved.length)] ?? 0),
        );
        const vector = { model: "embed-a", vector: fakeVector(question) };
        const old = ids(searchMemoriesHybrid(db, user, question, vector, 8 + skip.size))
          .filter((id) => !skip.has(id))
          .slice(0, 8);
        expect(ids(searchMemoriesHybrid(db, user, question, vector, 8, { exclude: skip }))).toEqual(old);
      }
    }
  });

  test("parsed dates are remembered, and read again when the text changes", () => {
    const eye = memory(anna, "Fiete hat am 12.01.2027 einen Termin.", "family", at("2026-12-02"));
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([eye.id]);
    updateMemory(db, anna, eye.id, { content: "Fiete hat am 19.01.2027 einen Termin." });
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([]);
  });

  test("found by another leg too: it leads, and the cap leaves the other legs' hits in place", () => {
    dated(10);
    const garden = Array.from({ length: 12 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const both = memory(anna, "Gartenplan: am 16.01.2027 Beet umgraben", "family");
    for (const limit of [8, 10]) {
      const found = search(anna, "Gartenplan nächste Woche", limit);
      expect(found[0]).toBe(both.id);
      expect(found).toHaveLength(limit);
      expect(found.filter((id) => garden.some((m) => m.id === id)).length).toBeGreaterThanOrEqual(limit / 2 - 1);
    }
  });

  test("left-out ids go before the cut, as a filter after a longer search did", () => {
    dated(10);
    const garden = Array.from({ length: 20 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const skip = new Set(garden.slice(10, 15).map((m) => m.id));
    const old = ids(searchMemoriesHybrid(db, anna, "Gartenplan", undefined, 8 + skip.size))
      .filter((id) => !skip.has(id))
      .slice(0, 8);
    expect(ids(searchMemoriesHybrid(db, anna, "Gartenplan", undefined, 8, { exclude: skip }))).toEqual(old);
    expect(search(anna, "Gartenplan", 8, skip)).toEqual(old);
    const timed = search(anna, "Gartenplan nächste Woche", 8, skip);
    expect(timed.filter((id) => skip.has(id))).toEqual([]);
    expect(timed.filter((id) => garden.some((m) => m.id === id))).toHaveLength(4);
  });

  test("thousands of dates and a long question do not break it", () => {
    const many = memory(anna, "12.01.2027 ".repeat(2_000), "family");
    expect(search(anna, "next week ".repeat(500))).toEqual([many.id]);
  });

  test("questions without a time give the same list as before, on 30 memories", () => {
    const texts = [
      "Fiete hat am 12.01.2027 einen Termin beim Augenarzt.",
      "Tilo fliegt am 14.01.2027 nach Wien.",
      "Juna's class trip is from 8 to 12 February 2027.",
      "Oma Hedi hat am 14. Mai Geburtstag und mag gelbe Tulpen.",
      "Laternenumzug in der Kita ist am 11. November um 17 Uhr.",
      "The car's inspection is due in October.",
      "Der Heizungsmonteur kommt im September zur Wartung.",
      "Fiete trainiert Fußball montags und donnerstags.",
      "Pelle bekommt nur Nassfutter ohne Getreide.",
      "Die Biotonne wird dienstags geleert.",
      "Fiete ist allergisch gegen Haselnüsse.",
      "Mara isst kein Fleisch, Fisch ist okay.",
      "Der Ersatzschlüssel liegt bei Familie Ohlsen.",
      "Juna has violin lessons every Wednesday.",
      "Tilo trinkt morgens grünen Tee.",
      "Pelle wurde im Mai 2019 geboren.",
      "Pelle wiegt 4,8 Kilo.",
      "Tilos Handynummer endet auf 4471.",
      "Mara ist nächste Woche (Woche ab 11.01.2027) in Rom.",
      "We move next month (February 2027).",
      "Die Kaffeemaschine muss jeden Monat entkalkt werden.",
      "Juna saves up for a new phone, she has 120 euros so far.",
      "Der Techniker hat die Spülmaschine repariert.",
      "Fiete had his first day at school.",
      "Juna hat ihre Geigenprüfung bestanden.",
      "Marmorkuchen: 250 g Butter, 4 Eier, etwas Kakao.",
      "Das Gäste-WLAN heißt Brandt-Gast.",
      "Die Winterreifen lagern in der Garage.",
      "Pelle is afraid of the hoover.",
      "Am 03.11. ist Elternabend.",
    ];
    texts.forEach((text, i) => {
      const saved = memory(
        i % 3 === 0 ? ben : anna,
        text,
        i % 2 === 0 ? "family" : "user",
        at("2026-12-01") + i * 3_600_000,
      );
      setEmbedding(db, saved.id, saved.content, "embed-a", fakeVector(text));
    });
    for (const question of [
      "Wann hat Oma Geburtstag?",
      "What does Pelle eat?",
      "Was ist mit dem Augenarzt?",
      "May I have the recipe?",
      "Wie heisst der Film Morgen?",
      "Was haben die Kinder montags?",
      "Wo ist der Schlüssel?",
      "Was kostet 12.50?",
      "Fiete",
      "Pelle Mai",
    ]) {
      for (const userId of [anna, ben]) {
        const vector = { model: "embed-a", vector: fakeVector(question) };
        expect(searchMemoriesHybrid(db, userId, question, vector, 8, { time })).toEqual(
          searchMemoriesHybrid(db, userId, question, vector, 8),
        );
      }
    }
  });

  test("10,000 visible memories with vectors are searched by time fast enough", () => {
    // As the budget in docs/architecture.md is measured: 768 dimensions, half of the memories dated, limit 8.
    const vector = (seed: number) => {
      const values = new Float32Array(768);
      let x = seed;
      for (let i = 0; i < 768; i++) {
        x = (x * 16_807) % 2_147_483_647;
        values[i] = x / 2_147_483_647 - 0.5;
      }
      const length = Math.hypot(...values);
      return values.map((value) => value / length);
    };
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const content =
          i % 2 ? `Termin ${i} am ${(i % 28) + 1}.${(i % 12) + 1}.2026 beim Arzt` : `Notiz ${i} über den Garten`;
        const saved = memory(anna, content, "family", time.now - (i % 300) * 86_400_000);
        setEmbedding(db, saved.id, saved.content, "embed-a", vector(i + 1));
      }
    })();
    const query = { model: "embed-a", vector: vector(424_242) };
    const median = (text: string) => {
      const times: number[] = [];
      for (let i = 0; i < 9; i++) {
        const started = performance.now();
        searchMemoriesHybrid(db, anna, text, query, 8, { time });
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[4] as number;
    };
    const started = performance.now();
    searchMemoriesHybrid(db, anna, "Was war im November beim Arzt?", query, 8, { time });
    const first = performance.now() - started;
    const later = median("Was war im November beim Arzt?");
    const none = median("Was steht beim Arzt an?");
    console.log(
      `10,000 memories: first time question ${first.toFixed(1)} ms, later ${later.toFixed(1)} ms, none ${none.toFixed(1)} ms`,
    );
    // The budget of 30 ms is for the host (docs/memory.md has the numbers); CI machines are slower, as for the search above.
    expect(later).toBeLessThan(150);
  });
});

describe("search by tag", () => {
  let clock = 1_000;
  const tagged = (userId: number, content: string, tags: string[], scope: "family" | "user" = "family") =>
    createMemory(db, userId, { scope, content, createdBy: "user", tags }, clock++);
  const plainMemory = (userId: number, content: string, scope: "family" | "user" = "family") =>
    createMemory(db, userId, { scope, content, createdBy: "user" }, clock++);
  type Options = Parameters<typeof searchMemoriesHybrid>[5];
  const search = (userId: number, text: string, options: Options = {}, limit = 8) =>
    ids(searchMemoriesHybrid(db, userId, text, undefined, limit, { ...options, tags: true }));
  const plain = (userId: number, text: string, options: Options = {}, limit = 8) =>
    ids(searchMemoriesHybrid(db, userId, text, undefined, limit, { ...options, tags: false }));
  const newest = (memories: Memory[]) => ids(memories).reverse();
  const missing = (found: number[], wanted: Memory[]) => ids(wanted).filter((id) => !found.includes(id));

  test("asked about a tag: 12 of its memories, in German and English, upper or lower case, or the bare tag", () => {
    const pelle = Array.from({ length: 14 }, (_, i) => tagged(anna, `Notiz ${i}`, ["pelle"]));
    for (const question of [
      "Was weißt du über Pelle?",
      "Erzähl mir alles über PELLE.",
      "Was wissen wir ueber pelle",
      "Tell me about Pelle.",
      "What do you remember about Pelle?",
      "Pelle",
      "pelle?",
    ])
      expect(search(anna, question)).toEqual(newest(pelle).slice(0, 12));
  });

  test("über mich: all 11 of the user's own tag come, first, though the other legs find 10 other memories", () => {
    const own = Array.from({ length: 11 }, (_, i) => tagged(anna, `Notiz ${i} aus der Schule.`, ["anna"], "user"));
    for (let i = 0; i < 10; i++) plainMemory(anna, `Weißt du noch, Ausflug ${i}?`);
    expect(search(anna, "Was weißt du über mich?")).toEqual(newest(own));
    // The normal list fills up to the caller's limit.
    expect(search(anna, "Was weißt du über mich?", {}, 13).slice(0, 11)).toEqual(newest(own));
    expect(search(anna, "Was weißt du über mich?", {}, 13)).toHaveLength(13);
  });

  test("about me: the user's own name, if it is a tag", () => {
    const own = Array.from({ length: 10 }, (_, i) => tagged(anna, `Notiz ${i}`, ["anna"], "user"));
    for (const question of ["Was weißt du über mich?", "What do you know about me?", "Tell me about myself"])
      expect(search(anna, question)).toEqual(newest(own));
    expect(search(ben, "Was weißt du über mich?")).toEqual([]);
    expect(search(anna, "Ich gehe morgen zum Arzt.")).toEqual(plain(anna, "Ich gehe morgen zum Arzt."));
  });

  test("the longest tag that starts after über wins; ß and ss, NFC and NFD, a hyphen", () => {
    const granny = tagged(anna, "Notiz eins", ["oma"]);
    const hedi = tagged(anna, "Notiz zwei", ["oma hedi"]);
    expect(search(anna, "Was weißt du über Oma Hedi?")).toEqual([hedi.id]);
    expect(search(anna, "Was weißt du über Oma?")).toEqual([granny.id]);
    const weiss = [tagged(anna, "Notiz drei", ["frau weiß"]), tagged(anna, "Notiz vier", ["frau weiss"])];
    expect(new Set(search(anna, "Was weisst du über Frau Weiss?"))).toEqual(new Set(ids(weiss)));
    expect(new Set(search(anna, "Was weißt du über Frau Weiß?"))).toEqual(new Set(ids(weiss)));
    const juergen = tagged(anna, "Notiz fünf", ["jürgen"]);
    expect(search(anna, "Was weißt du u\u0308ber Ju\u0308rgen?".normalize("NFD"))).toEqual([juergen.id]);
    const lena = tagged(anna, "Notiz sechs", ["anna-lena"]);
    expect(search(anna, "Was weißt du über Anna-Lena?")).toEqual([lena.id]);
  });

  test("not asked about: a genitive, a name only mentioned, an everyday tag, two tags: the list without the option", () => {
    for (let i = 0; i < 14; i++) tagged(anna, `Wir füttern Pelle ${i}.`, ["pelle"]);
    for (let i = 0; i < 3; i++) tagged(anna, `Juna Notiz ${i}`, ["juna"]);
    plainMemory(anna, "Das Futter für Pelle kaufen wir bei Fressnapf.");
    for (let i = 0; i < 10; i++) tagged(anna, `the car needs washing ${i}`, ["car"]);
    for (let i = 0; i < 6; i++) plainMemory(anna, `brakes checked at the garage ${i}`);
    tagged(anna, "Zahnarzttermin: Montag 9 Uhr bei Dr. Kern.", ["arzt"]);
    for (const question of [
      "Was weißt du über Pelles Futter?",
      "What do you know about Pelle's food?",
      "Wann muss Pelle zum Zahnarzt?",
      "Wer ist Pelle?",
      "When do the brakes on the car need doing?",
      "Was weißt du über Pelle und über Juna?",
      "Pelle und Juna",
    ])
      expect(search(anna, question)).toEqual(plain(anna, question));
  });

  test("another user's private memories never make a tag match and never change the list", () => {
    for (let i = 0; i < 14; i++) tagged(anna, `Notiz ${i}`, ["pelle"]);
    const question = "Was weißt du über Pelle und über Geschenk?";
    const before = search(anna, question);
    expect(before).toHaveLength(12);
    const gift = tagged(ben, "Überraschung für Anna", ["geschenk", "pelle"], "user");
    expect(search(anna, question)).toEqual(before);
    expect(search(anna, "Was weißt du über Geschenk?")).toEqual([]);
    expect(search(anna, "Geschenk")).toEqual([]);
    expect(search(ben, "Was weißt du über Geschenk?")).toEqual([gift.id]);
  });

  test("a named tag adds its other memories after the normal list, newest first, up to 12", () => {
    const common = Array.from({ length: 3 }, (_, i) => tagged(anna, `Ben mag Tee ${i}`, ["ben"]));
    const rest = Array.from({ length: 12 }, (_, i) => tagged(anna, `Notiz ${i}`, ["ben"]));
    for (let i = 0; i < 5; i++) plainMemory(anna, `Ben Ausflug ${i}`);
    const question = "Was weißt du über Ben?";
    const found = search(anna, question);
    expect(found.slice(0, 8)).toEqual(plain(anna, question));
    expect(new Set(found.slice(0, 8))).toEqual(
      new Set([...found.slice(0, 8).filter((id) => !ids(common).includes(id)), ...ids(common)]),
    );
    expect(found.slice(8)).toEqual(newest(rest).slice(0, 4));
    // A caller's limit above 12 is kept.
    expect(search(anna, question, {}, 13)).toHaveLength(13);
  });

  test("a wrongly recognised place costs nothing: the normal list stays complete and in order at the start", () => {
    const hotel = Array.from({ length: 3 }, (_, i) =>
      plainMemory(anna, `Hotel Seeblick gebucht für Weihnachten, Zimmer ${i}`),
    );
    for (let i = 0; i < 15; i++) tagged(anna, `Weihnachten Notiz ${i}: Plätzchen backen`, ["weihnachten"]);
    for (let i = 0; i < 4; i++) tagged(anna, `Oma Notiz ${i}`, ["oma"]);
    tagged(anna, "Notiz zu Hedi", ["oma hedi"]);
    for (let i = 0; i < 3; i++) plainMemory(anna, `Geburtstag von Oma Hedi: Tulpen ${i}`);
    for (const question of [
      "Welches Hotel haben wir über Weihnachten gebucht?",
      "Was schenken wir über Oma Hedis Geburtstag hinaus?",
    ]) {
      const normal = plain(anna, question);
      const found = search(anna, question);
      expect(normal.length).toBeGreaterThan(0);
      expect(found.slice(0, normal.length)).toEqual(normal);
      expect(found.length).toBeLessThanOrEqual(12);
    }
    expect(missing(search(anna, "Welches Hotel haben wir über Weihnachten gebucht?"), hotel)).toEqual([]);
  });

  test("for a named tag the list without the option is a prefix, the added lines carry the tag, never more than 12", () => {
    let seed = 5;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const time = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const tags = ["pelle", "juna", "oma", "oma hedi", "garten"];
    for (let round = 0; round < 60; round++) {
      db = openDatabase(":memory:");
      const user = createUser(db, { name: "Anna", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const other = createUser(db, { name: "Ben", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const saved = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => {
        const tag = tags[Math.floor(random() * tags.length)] as string;
        const text = `${random() < 0.5 ? "Gartenplan " : ""}Notiz ${i} Pelle am ${10 + (i % 9)}.01.2027`;
        const created = createMemory(
          db,
          random() < 0.8 ? user : other,
          { scope: random() < 0.7 ? "family" : "user", content: text, createdBy: "user", tags: [tag] },
          time.now - Math.floor(random() * 40) * 86_400_000,
        );
        if (random() < 0.7) setEmbedding(db, created.id, created.content, "embed-a", fakeVector(text));
        return created;
      });
      for (const [question, tag] of [
        ["Was weißt du über Pelle?", ["pelle"]],
        ["Gartenplan über Oma Hedi nächste Woche", ["oma hedi", "oma"]],
        ["Was steht über Oma an?", ["oma"]],
        ["juna", ["juna"]],
      ] as const) {
        const skip = new Set(
          Array.from({ length: Math.floor(random() * 6) }, () => saved[Math.floor(random() * saved.length)]?.id ?? 0),
        );
        const vector = { model: "embed-a", vector: fakeVector(question) };
        for (const options of [{ exclude: skip }, { exclude: skip, time }]) {
          const normal = ids(searchMemoriesHybrid(db, user, question, vector, 8, options));
          const found = searchMemoriesHybrid(db, user, question, vector, 8, { ...options, tags: true });
          expect(ids(found).slice(0, normal.length)).toEqual(normal);
          expect(found.length).toBeLessThanOrEqual(12);
          for (const memory of found.slice(normal.length))
            expect(memory.tags.some((other) => (tag as readonly string[]).includes(other))).toBe(true);
          expect(found.some((memory) => skip.has(memory.id))).toBe(false);
        }
      }
    }
  });

  test("ß in a stored tag is found by ss alone", () => {
    const weiss = tagged(anna, "Notiz drei", ["frau weiß"]);
    expect(search(anna, "Was weisst du über Frau Weiss?")).toEqual([weiss.id]);
  });

  test("a repeated about me costs a fixed number of queries", () => {
    for (let i = 0; i < 3; i++) tagged(anna, `Notiz ${i}`, ["anna"], "user");
    const question = `${"about me ".repeat(11_111)}?`;
    const count = (tags: boolean) => {
      const spy = spyOn(db, "query");
      searchMemoriesHybrid(db, anna, question, undefined, 8, { tags });
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      return calls;
    };
    expect(count(true) - count(false)).toBeLessThanOrEqual(3);
  });

  test("time and tag together keep what each alone gives, while the tag has fewer memories than the limit", () => {
    const time = { now: Date.parse("2027-01-11T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const violet = plainMemory(anna, "violet");
    for (let i = 0; i < 6; i++) tagged(anna, `12.01.2027 ${i}`, ["ben"]);
    const question = "violet: what about Ben tomorrow?";
    const both = new Set(search(anna, question, { time }));
    for (const id of [...plain(anna, question, { time }), ...search(anna, question)]) expect(both.has(id)).toBe(true);
    expect(both.has(violet.id)).toBe(true);
  });

  test("left-out ids go before the cut, also beyond the first 12 of the tag", () => {
    const notes = Array.from({ length: 40 }, (_, i) => tagged(anna, `Notiz ${i}`, ["ben"]));
    const skip = new Set(newest(notes).slice(0, 24));
    expect(search(anna, "Tell me about Ben", { exclude: skip })).toEqual(newest(notes).slice(24, 36));
  });

  test("a question without about/über that is no bare tag gives the same list, on random databases", () => {
    let seed = 3;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const time = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const tags = ["pelle", "juna", "oma", "notiz", "anna", "garten"];
    for (let round = 0; round < 60; round++) {
      db = openDatabase(":memory:");
      const user = createUser(db, { name: "Anna", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const other = createUser(db, { name: "Ben", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const saved = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => {
        const tag = tags[i % tags.length] as string;
        const text = `${random() < 0.6 ? "Gartenplan " : ""}Notiz ${i} ${tag} am ${10 + (i % 9)}.01.2027`;
        const created = createMemory(
          db,
          random() < 0.8 ? user : other,
          { scope: random() < 0.7 ? "family" : "user", content: text, createdBy: "user", tags: [tag] },
          time.now - Math.floor(random() * 40) * 86_400_000,
        );
        if (random() < 0.7) setEmbedding(db, created.id, created.content, "embed-a", fakeVector(text));
        return created.id;
      });
      for (const question of [
        "Gartenplan Notiz",
        "Was steht nächste Woche an?",
        "Pelle Notiz 3 am 12.01.2027",
        "Ich gehe mit Pelle zum Arzt",
        "Notiz von Juna, wann ist Oma da?",
      ]) {
        const skip = new Set(
          Array.from({ length: Math.floor(random() * 6) }, () => saved[Math.floor(random() * saved.length)] ?? 0),
        );
        const vector = { model: "embed-a", vector: fakeVector(question) };
        for (const options of [{ exclude: skip }, { exclude: skip, time }])
          expect(ids(searchMemoriesHybrid(db, user, question, vector, 8, { ...options, tags: true }))).toEqual(
            ids(searchMemoriesHybrid(db, user, question, vector, 8, options)),
          );
      }
    }
  });

  test("10,000 tagged memories: as fast as without the option, also for a question of 100,000 characters", () => {
    const vector = (seed: number) => {
      const values = new Float32Array(768);
      let x = seed;
      for (let i = 0; i < 768; i++) {
        x = (x * 16_807) % 2_147_483_647;
        values[i] = x / 2_147_483_647 - 0.5;
      }
      const length = Math.hypot(...values);
      return values.map((value) => value / length);
    };
    const names = ["Pelle", "Juna", "Oma", "Fiete", "Garten", "Schule", "Auto", "Haus", "Arzt", "Urlaub"];
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const name = names[i % 10] as string;
        const saved = tagged(anna, `Notiz ${i}: ${name} und ${names[(i * 7) % 10]}`, [
          name.toLowerCase(),
          `t${i % 300}`,
        ]);
        setEmbedding(db, saved.id, saved.content, "embed-a", vector(i + 1));
      }
    })();
    const query = { model: "embed-a", vector: vector(424_242) };
    const median = (text: string, tags: boolean) => {
      const times: number[] = [];
      for (let i = 0; i < 9; i++) {
        const started = performance.now();
        searchMemoriesHybrid(db, anna, text, query, 8, { tags });
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[4] as number;
    };
    const asked = median("Was weißt du über Pelle?", true);
    const none = median("Was steht beim Zahnarzt an?", true);
    const without = median("Was steht beim Zahnarzt an?", false);
    const long = `${"über Garten's Pelle ''''' ".repeat(3_500)}${"'".repeat(10_000)}`.slice(0, 100_000);
    const started = performance.now();
    searchMemoriesHybrid(db, anna, long, query, 8, { tags: true });
    const longest = performance.now() - started;
    console.log(
      `10,000 tagged memories: asked about a tag ${asked.toFixed(1)} ms, no place ${none.toFixed(1)} ms, without the option ${without.toFixed(1)} ms, 100,000 characters ${longest.toFixed(1)} ms`,
    );
    // The budget of 30 ms is for the host (docs/memory.md has the numbers); CI machines are slower.
    expect(asked).toBeLessThan(150);
    expect(longest).toBeLessThan(1_000);
  });
});

describe("context lines and scrubbing", () => {
  test("a memory line: id, scope, content on one line, tags and the date in the user's time zone", () => {
    const saved = createMemory(
      db,
      anna,
      { scope: "family", content: "Müll\nam Dienstag", createdBy: "user", tags: ["haus", "müll"] },
      Date.UTC(2027, 0, 14, 23, 30),
    );
    expect(memoryLine(saved, "Europe/Berlin")).toBe(
      `- #${saved.id} [family] Müll am Dienstag (tags: haus, müll; 2027-01-15)`,
    );
    const bare = memory(anna, "Tee ohne Zucker", "user", Date.UTC(2027, 0, 14, 12));
    expect(memoryLine(bare, "Europe/Berlin")).toBe(`- #${bare.id} [private] Tee ohne Zucker (2027-01-14)`);
  });

  /** A's family memory sits in the context block of B's message, and in one of A's own. */
  function attached() {
    const shared = memory(anna, "Familienausflug nach Kiel", "family");
    const other = memory(anna, "Oma hat Geburtstag", "family");
    const blocks: number[] = [];
    for (const userId of [ben, anna]) {
      const conversation = createConversation(db, userId);
      const message = appendMessage(db, userId, conversation.id, {
        role: "user",
        content: "Was steht an?",
        contextBlock: "Current time: x",
      });
      const block = ["Current time: x", memoryLine(shared, "UTC"), memoryLine(other, "UTC")].join("\n");
      expect(setContextMemories(db, userId, message.id, block, [shared.id, other.id])).toBe(true);
      blocks.push(message.id);
    }
    return { shared, other, blocks };
  }
  const block = (messageId: number) =>
    db.query<{ b: string }, [number]>("SELECT context_block AS b FROM messages WHERE id = ?").get(messageId)?.b;
  const links = () =>
    db.query("SELECT message_id, memory_id FROM message_memories ORDER BY message_id, memory_id").all();

  function expectScrubbed(context: ReturnType<typeof attached>) {
    for (const id of context.blocks) {
      expect(block(id)).toBe(["Current time: x", memoryLine(context.other, "UTC")].join("\n"));
    }
    expect(links()).toEqual(context.blocks.map((id) => ({ message_id: id, memory_id: context.other.id })));
  }

  test("deleting a memory removes its line from every user's saved blocks, then the links", () => {
    const context = attached();
    expect(deleteMemory(db, ben, context.shared.id)).toBe(true);
    expectScrubbed(context);
  });

  test("editing the content scrubs", () => {
    const context = attached();
    updateMemory(db, ben, context.shared.id, { content: "Ausflug nach Lübeck" });
    expectScrubbed(context);
  });

  test("changing the tags scrubs, because the line shows them; the same tags again do not", () => {
    const context = attached();
    updateMemory(db, ben, context.shared.id, { tags: [] });
    expect(links()).toHaveLength(4);
    updateMemory(db, ben, context.shared.id, { tags: ["ausflug"] });
    expectScrubbed(context);
  });

  test("scrubbing #1 keeps the line of #12", () => {
    const first = memory(anna, "eins", "family");
    for (let i = 2; i < 12; i++) memory(anna, `Notiz ${i}`);
    const twelfth = memory(anna, "zwölf", "family");
    expect([first.id, twelfth.id]).toEqual([1, 12]);
    const conversation = createConversation(db, ben);
    const message = appendMessage(db, ben, conversation.id, { role: "user", content: "x", contextBlock: "t" });
    const lines = ["t", memoryLine(first, "UTC"), memoryLine(twelfth, "UTC")];
    setContextMemories(db, ben, message.id, lines.join("\n"), [first.id, twelfth.id]);
    deleteMemory(db, anna, first.id);
    expect(block(message.id)).toBe(["t", memoryLine(twelfth, "UTC")].join("\n"));
  });

  test("tags lose surrounding and inner whitespace runs, so a tag never holds a line break", () => {
    expect(normalizeTags([" Oma\nHedi ", "OMA  hedi", "\t", "Müll"])).toEqual(["oma hedi", "müll"]);
  });

  test("moving it from family to private scrubs; a refused move changes nothing", () => {
    const context = attached();
    expect(() => updateMemory(db, ben, context.shared.id, { scope: "user" })).toThrow();
    expect(links()).toHaveLength(4);
    updateMemory(db, anna, context.shared.id, { scope: "user" });
    expectScrubbed(context);
  });

  test("context memories are written only while nothing follows the message", () => {
    const conversation = createConversation(db, anna);
    const message = appendMessage(db, anna, conversation.id, { role: "user", content: "Hallo", contextBlock: "t" });
    const saved = memory(anna, "Tee");
    expect(setContextMemories(db, ben, message.id, "t\nx", [saved.id])).toBe(false);
    appendMessage(db, anna, conversation.id, { role: "assistant", content: "Hi" });
    expect(setContextMemories(db, anna, message.id, "t\nx", [saved.id])).toBe(false);
    expect(block(message.id)).toBe("t");
    expect(links()).toEqual([]);
  });
});

describe("memory tools for someone else's private memory", () => {
  test("summaries and results are the same as for a missing id, and nothing is published", async () => {
    const secret = memory(ben, "Bens Geheimnis");
    const missing = secret.id + 100;
    const events: unknown[] = [];
    const user = getUser(db, anna);
    if (!user) throw new Error("no user");
    const ctx = {
      db,
      user,
      conversationId: 0,
      userMessageId: 0,
      signal: new AbortController().signal,
      clock: () => 0,
      autoFamily: false,
      memories: service(),
      publish: (event: string, data: unknown) => events.push({ event, data }),
      roundMemoryIds: () => [],
    } satisfies ToolContext;
    const calls = [
      [updateMemoryTool, (id: number) => ({ id, content: "neu" })],
      [deleteMemoryTool, (id: number) => ({ id })],
      [shareMemory, (id: number) => ({ id, scope: "family" })],
      [shareMemory, (id: number) => ({ id, scope: "user" })],
    ] as const;
    for (const [tool, args] of calls) {
      expect(tool.summary?.(args(secret.id), ctx)).toBe(tool.summary?.(args(missing), ctx) as string);
      expect(await tool.run(ctx, args(secret.id))).toBe(await tool.run(ctx, args(missing)));
    }
    expect(events).toEqual([]);
    expect(getMemoryRow(secret.id)).toMatchObject({ content: "Bens Geheimnis", scope: "user" });
  });
});
