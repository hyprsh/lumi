import { describe, expect, spyOn, test } from "bun:test";
import { EmbedError, embed } from "../src/embed.ts";
import { isSmallTalk, memoryLine, normalizeTags } from "../src/memory.ts";
import { deleteMemoryTool, shareMemory, updateMemoryTool, type ToolContext } from "../src/tools.ts";
import {
  appendMessage,
  createConversation,
  createMemory,
  deleteMemory,
  setContextMemories,
  getUser,
  setEmbedding,
  updateMemory,
} from "../src/store.ts";
import { fakeVector } from "./fake-embed.ts";
import {
  db,
  anna,
  ben,
  fake,
  config,
  memory,
  stored,
  vectorOf,
  ids,
  getMemoryRow,
  until,
  service,
  setupMemory,
} from "./memory-harness.ts";

setupMemory();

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

// Issue 108: a greeting, thanks or goodbye found memories by meaning ("Hallo Lumi, wie geht's?" got 8).
describe("small talk gets no memory search", () => {
  test.each([
    "Hallo Lumi, wie geht's?",
    "Danke, das war's.",
    "hallo",
    "HALLO LUMI!!!",
    "Guten Morgen, Lumi 🙂",
    "Danke schön 🙏",
    "Vielen Dank!",
    "Merci vilmal",
    "Grüezi mitenand",
    "Hoi Lumi",
    "Sali zäme",
    "Ade, bis morn!",
    "Uf Wiederluege",
    "Tschüss, bis später",
    "Gute Nacht",
    "Thanks!",
    "Thank you, Lumi.",
    "Hi, how are you?",
    "Good morning",
    "Bye, see you later",
    "Okay danke",
    "Guten Morgen Lumi!",
    "Wie geht's dir?",
    "Wie geht´s?",
    "Wie geht`s dir",
    "Grüessech",
    "Alles klar, danke dir!",
    "Das wär's, tschau.",
    "Thank you so much",
    "Bis morgen!",
    "Danke, bis dann.",
    "Hoi zäme",
    "Thanks, good night!",
    "Hallo Lumi, wie geht es dir?",
  ])("%p skips", (text) => {
    expect(isSmallTalk(text)).toBe(true);
  });

  test.each([
    "Hallo, wann hat Oma Geburtstag?",
    "Danke! Und was steht morgen an?",
    "Hi, what's the wifi password?",
    "Geburtstag?",
    "Pelle",
    "Lumi",
    "Lumi?",
    "",
    "   ",
    "🙂",
    "Was ist 17 mal 23?",
    "Wie geht's Oma?",
    "Danke für das Rezept von Oma",
    "Hallo Mara",
    "Morgen?",
    "Dann morgen?",
    "Später?",
    "Bis wann?",
    "Geht es?",
    "Super?",
    "Good?",
    "Wie?",
    "Lumi, morgen?",
  ])("%p searches", (text) => {
    expect(isSmallTalk(text)).toBe(false);
  });
});
