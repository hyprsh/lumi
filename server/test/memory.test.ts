import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { EmbedError, embed } from "../src/embed.ts";
import {
  BEST_MARGIN,
  MIN_SIMILARITY,
  createMemories,
  memoryLine,
  normalizeTags,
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
