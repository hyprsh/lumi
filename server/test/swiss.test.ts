import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createPairingCode, defaultLocale, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { createExtractor } from "../src/extract.ts";
import { createMemories } from "../src/memory.ts";
import type { Options } from "../src/routes.ts";
import { startServer } from "../src/server.ts";
import { appendMessage, createConversation, createMemory, createUser, updateMemory } from "../src/store.ts";
import { isSwiss, spell, swiss } from "../src/swiss.ts";
import { defaultTools, webFetchTool } from "../src/tools.ts";
import type { SearchProvider } from "../src/web-search.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { callTools, reply, startFakeLlm } from "./fake-llm.ts";
import { startFakeWorker } from "./fake-worker.ts";

const MINUTE = 60_000;
const SHARP = /[ßẞ]/;
const MODEL_TEXT = "Die Straße heißt Großer Weg, groß, weiß, Fuß.";
const RELATIVE_MEMORY = "Der Schlüssel liegt unter der Fußmatte.";
const TYPED = "Grüße! Wo liegt der Schlüssel?";
const SPOKEN = "Wie heißt die Straße?";
const URL_WITH_SHARP_S = "https://de.wikipedia.org/wiki/Straße";

describe("swiss", () => {
  test("ß becomes ss and ẞ becomes SS, nothing else changes", () => {
    expect(swiss("Die Straße, der Fuß, weiß.")).toBe("Die Strasse, der Fuss, weiss.");
    expect(swiss("STRAẞE")).toBe("STRASSE");
    expect(swiss("Äpfel, Öl, Übel, é, ß")).toBe("Äpfel, Öl, Übel, é, ss");
    expect(swiss("äöüß süß, Füße")).toBe("äöüss süss, Füsse");
  });

  test("text without ß is returned as it is", () => {
    const text = "Grüezi mitenand, wie gaht's?";
    expect(swiss(text)).toBe(text);
    expect(swiss("")).toBe("");
  });

  test("a long text is converted completely and quickly", () => {
    const text = "Die Straße ist groß. ".repeat(50_000);
    const started = performance.now();
    const converted = swiss(text);
    expect(performance.now() - started).toBeLessThan(200);
    expect(converted).toBe("Die Strasse ist gross. ".repeat(50_000));
  });

  test("converting any split of a text piece by piece gives the converted text", () => {
    const text = "Straße ẞ groß";
    for (let i = 0; i <= text.length; i++) {
      expect(swiss(text.slice(0, i)) + swiss(text.slice(i))).toBe(swiss(text));
    }
  });

  test("only de-CH is Swiss", () => {
    expect(isSwiss({ locale: "de-CH" })).toBe(true);
    expect(isSwiss({ locale: "de-ch" })).toBe(true);
    for (const locale of ["de-DE", "de-AT", "fr-CH", "it-CH", "en-GB", "de"]) expect(isSwiss({ locale })).toBe(false);
    expect(spell({ locale: "de-CH" }, "Fuß")).toBe("Fuss");
    expect(spell({ locale: "de-DE" }, "Fuß")).toBe("Fuß");
  });
});

describe("LUMI_LOCALE", () => {
  test("defaults to de-DE, takes a valid locale and rejects an invalid one", () => {
    // Unset for the check: Bun fills the variable from a local .env file.
    const local = process.env.LUMI_LOCALE;
    delete process.env.LUMI_LOCALE;
    expect(defaultLocale()).toBe("de-DE");
    if (local !== undefined) process.env.LUMI_LOCALE = local;
    expect(defaultLocale("")).toBe("de-DE");
    expect(defaultLocale("de-CH")).toBe("de-CH");
    expect(() => defaultLocale("not a locale")).toThrow("LUMI_LOCALE is not a valid locale: not a locale");
  });
});

// --- Through the server ---

const embedder = startFakeEmbed();
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});
afterAll(() => embedder.stop());

type Env = ReturnType<typeof setUp>;

function setUp(options: Partial<Options> = {}) {
  const clock = { now: 1_800_000_000_000 };
  const llm = startFakeLlm();
  const worker = startFakeWorker();
  worker.state.auto = true;
  const db = openDatabase(":memory:");
  const provider: SearchProvider = {
    name: "fake",
    search: () => Promise.resolve([{ title: "Straßenverzeichnis", url: URL_WITH_SHARP_S, snippet: "Alle Straßen." }]),
  };
  const server = startServer(db, 0, {
    clock: () => clock.now,
    llm: { url: llm.url, model: "test-model" },
    embed: { url: embedder.url, model: "embed-test", timeoutMs: 100 },
    voice: { url: worker.url, playbackMs: 50 },
    search: { providers: [provider], timeoutMs: 1000 },
    extract: { sweepMs: 3_600_000 },
    ...options,
  });
  stops.push(
    () => llm.stop(),
    () => worker.stop(),
    () => server.stop(true),
  );
  const token = (userId: number) => {
    const { code } = createPairingCode(db, userId, clock.now);
    const paired = pairDevice(db, code, "Test", "ios", clock.now);
    if (!paired) throw new Error("pairing failed");
    return paired.token;
  };
  const call = async (path: string, init: { token: string; method?: string; json?: unknown }) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${init.token}` };
    if (init.json !== undefined) headers["Content-Type"] = "application/json";
    return fetch(new URL(path, server.url), {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    });
  };
  return { clock, llm, worker, db, server, token, call };
}

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error(`${what} not reached`);
}

type Event = { event: string; data: Record<string, unknown> };

/** Sends a chat message and reads the whole stream; every confirmation is answered yes. */
async function chat(env: Env, token: string, text: string): Promise<Event[]> {
  const response = await env.call("/api/chat", { token, method: "POST", json: { clientMessageId: text, text } });
  if (!response.body) throw new Error("no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const events: Event[] = [];
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return events;
    buffer += value;
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (block.startsWith(":")) continue;
      const event = {
        event: /^event: (.*)$/m.exec(block)?.[1] ?? "",
        data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") as Record<string, unknown>,
      };
      events.push(event);
      if (event.event === "confirm") {
        const id = String(event.data.confirmationId);
        await env.call(`/api/confirmations/${id}`, { token, method: "POST", json: { approve: true } });
      }
    }
  }
}

/** Every string in `value` with a ß, by path; URLs are never converted and are skipped. */
function sharpS(value: unknown, path: string): string[] {
  if (typeof value === "string") return SHARP.test(value) ? [`${path}: ${value}`] : [];
  if (Array.isArray(value)) return value.flatMap((item, i) => sharpS(item, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => (key === "url" ? [] : sharpS(item, `${path}.${key}`)));
  }
  return [];
}

/**
 * The issue's whole scenario for a user with `locale`: a relative (de-DE) wrote a family memory with ß; the user chats,
 * the model writes ß, saves and updates memories, saves for the family after a confirmation and searches the web; the
 * extractor adds a memory; a spoken turn with ß in the transcript asks a question; then the user reads everything.
 * Returns everything the user received, what the worker was sent, and the user's stored rows.
 */
async function scenario(locale: string) {
  const env = setUp();
  const { db, llm, worker, clock } = env;
  const anna = createUser(db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
  const user = createUser(db, { name: "Carla", role: "member", locale, timeZone: "Europe/Zurich" }).id;
  const token = env.token(user);
  createMemory(db, anna, { scope: "family", content: RELATIVE_MEMORY, tags: ["fußmatte"], createdBy: "user" });
  const received: { from: string; data: unknown }[] = [];

  // Text chat: model text, a saved and updated memory, a family save after a yes, a web search, an answer.
  llm.script(
    [
      { text: `${MODEL_TEXT} ` },
      ...callTools({
        name: "save_memory",
        args: { content: "Die Straße heißt Großer Weg.", scope: "user", tags: ["Straße"] },
      }),
    ],
    callTools({ name: "update_memory", args: { id: 2, content: "Der Große Weg ist weiß." } }),
    callTools({ name: "save_memory", args: { content: "Grüße an alle: Die Straße ist gesperrt.", scope: "family" } }),
    callTools({ name: "web_search", args: { query: "Straße gesperrt", lang: "de" } }),
    reply("Gemerkt: Fuß und Straße."),
  );
  const events = await chat(env, token, TYPED);
  received.push({ from: "chat", data: events });
  const userMessageId = Number(events[0]?.data.userMessageId);

  // The extractor adds a memory from that conversation.
  clock.now += 2 * MINUTE;
  const memories = createMemories(db, { url: embedder.url, model: "embed-test", timeoutMs: 100 });
  const extractor = createExtractor(db, {
    clock: () => clock.now,
    llm: { url: llm.url, model: "test-model" },
    memories,
    busy: () => false,
    sweepMs: 3_600_000,
  });
  stops.push(extractor.stop, memories.stop);
  const extracted = {
    action: "add",
    message: userMessageId,
    content: "Carla geht gern zu Fuß.",
    tags: ["Fuß"],
    sensitive: false,
    reason: "Test.",
    scope: "user",
    confidence: "high",
  };
  llm.script(reply(JSON.stringify({ memories: [extracted] })));
  await extractor.sweep();

  // A spoken turn: the recogniser writes ß; the reply asks a spoken question, answered from the device.
  const requests = llm.requests.length;
  const url = new URL("/api/voice", env.server.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url.href, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
  const device: Record<string, unknown>[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const message = JSON.parse(event.data) as Record<string, unknown>;
    device.push(message);
    if (message.type === "confirm") ws.send(JSON.stringify({ ...message, approve: true }));
  });
  await until(() => device.some((m) => m.type === "ready"), "ready");
  await until(() => llm.requests.length === requests + 1, "the warm-up");
  llm.script(
    [
      { text: "Die Straße heißt Großer Weg. Es sind 30 Grad. " },
      ...callTools({ name: "save_memory", args: { content: "Oma grüßt aus der Straße.", scope: "family" } }),
    ],
    reply("Gemerkt, Fuß."),
  );
  worker.last().send({ type: "speech.started" });
  worker.last().send({ type: "transcript", text: SPOKEN, final: true, lang: "de" });
  await until(() => device.some((m) => m.type === "response.end"), "response.end");
  ws.close();
  await until(() => worker.last().closed, "worker closed");
  received.push({ from: "device", data: device });

  // Everything the user reads.
  const get = async (path: string) => {
    const response = await env.call(path, { token });
    const data: unknown = await response.json();
    received.push({ from: `GET ${path}`, data });
    return data;
  };
  await get("/api/me");
  const conversations = (await get("/api/conversations")) as { id: number }[];
  for (const { id } of conversations) await get(`/api/conversations/${id}/messages`);
  await get("/api/memories");
  await get("/api/memories/tags");
  await get(`/api/search?q=${encodeURIComponent("Straße")}`);
  await get("/api/search?q=Strasse");

  const rows = (sql: string) => db.query<Record<string, unknown>, [number]>(sql).all(user);
  const stored = {
    messages: rows(
      `SELECT m.role, m.modality, m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = ? ORDER BY m.id`,
    ),
    titles: rows("SELECT title FROM conversations WHERE user_id = ? ORDER BY id"),
    memories: rows("SELECT content, previous_content FROM memories WHERE owner_user_id = ? ORDER BY id"),
    tags: rows("SELECT tag FROM memory_tags WHERE memory_id IN (SELECT id FROM memories WHERE owner_user_id = ?)"),
  };
  const sources = events.find((event) => event.event === "sources")?.data;
  return { received, worker: worker.last().received, stored, sources, prompts: llm.requests, events, device };
}

describe("de-CH: Swiss Standard German end to end", () => {
  test("no ß in anything the user receives, the worker is sent or the user's rows hold", async () => {
    const run = await scenario("de-CH");
    expect(run.received.flatMap(({ from, data }) => sharpS(data, from))).toEqual([]);
    expect(sharpS(run.worker, "worker")).toEqual([]);
    // The typed text is stored as typed; everything else of the user is written without ß. Tool results are what a
    // tool gave the model (here a web page) and are never shown to the user.
    const { messages, ...rest } = run.stored;
    const typed = messages.filter((m) => m.role === "user" && m.modality === "text");
    expect(typed).toEqual([{ role: "user", modality: "text", content: TYPED }]);
    const written = messages.filter((m) => !typed.includes(m) && m.role !== "tool");
    expect(written.filter((m) => m.role === "user")).toEqual([
      { role: "user", modality: "voice", content: "Wie heisst die Strasse?" },
    ]);
    expect(written.map((m) => m.content).join(" ")).toContain("Die Strasse heisst Grosser Weg, gross, weiss, Fuss.");
    expect(sharpS(written, "messages")).toEqual([]);
    expect(sharpS(rest, "stored")).toEqual([]);

    // What it looks like: the reply as the model wrote it but with ss, the transcript, numbers spoken.
    const deltas = run.events
      .filter((e) => e.event === "delta")
      .map((e) => e.data.text)
      .join("");
    expect(deltas).toContain("Die Strasse heisst Grosser Weg, gross, weiss, Fuss.");
    expect(run.device).toContainEqual({ type: "transcript", text: "Wie heisst die Strasse?", final: true, lang: "de" });
    const spoken = run.worker.filter((m) => m.type === "speak").map((m) => m.text);
    expect(spoken).toContain("Es sind dreissig Grad.");
    expect(spoken).toContain("Soll ich für die Familie speichern: Oma grüsst aus der Strasse?");
    expect(run.stored.titles).toEqual([{ title: "Grüsse! Wo liegt der Schlüssel?" }, { title: null }]);
    // The model reads the context's memory lines and the transcript with ss, the typed text as typed.
    const prompt = JSON.stringify(run.prompts[0]?.messages);
    expect(prompt).toContain("Fussmatte");
    expect(prompt).not.toContain("Fußmatte");
    expect(JSON.stringify(run.prompts.at(-1)?.messages)).toContain("Wie heisst die Strasse?");
  });

  test("the URLs of sources are left as they are, their titles are converted", async () => {
    const run = await scenario("de-CH");
    // The search parses each URL, which percent-encodes the ß; the server never converts a URL.
    expect(run.sources).toEqual({
      query: "Strasse gesperrt",
      items: [{ title: "Strassenverzeichnis", url: new URL(URL_WITH_SHARP_S).href }],
    });
  });

  test("the same scenario for a de-DE user keeps every ß", async () => {
    const run = await scenario("de-DE");
    const deltas = run.events
      .filter((e) => e.event === "delta")
      .map((e) => e.data.text)
      .join("");
    expect(deltas).toBe(`${MODEL_TEXT} Gemerkt: Fuß und Straße.`);
    expect(run.device).toContainEqual({ type: "transcript", text: SPOKEN, final: true, lang: "de" });
    const spoken = run.worker.filter((m) => m.type === "speak").map((m) => m.text);
    expect(spoken).toEqual([
      "Die Straße heißt Großer Weg.",
      "Es sind dreißig Grad.",
      "Soll ich für die Familie speichern: Oma grüßt aus der Straße?",
      "Gemerkt, Fuß.",
    ]);
    expect(run.sources).toEqual({
      query: "Straße gesperrt",
      items: [{ title: "Straßenverzeichnis", url: new URL(URL_WITH_SHARP_S).href }],
    });
    expect(run.stored.memories).toEqual([
      { content: "Der Große Weg ist weiß.", previous_content: "Die Straße heißt Großer Weg." },
      { content: "Grüße an alle: Die Straße ist gesperrt.", previous_content: null },
      { content: "Carla geht gern zu Fuß.", previous_content: null },
      { content: "Oma grüßt aus der Straße.", previous_content: null },
    ]);
    expect(run.stored.titles).toEqual([{ title: TYPED }, { title: null }]);
    const memories = run.received.find(({ from }) => from === "GET /api/memories")?.data as { content: string }[];
    expect(memories.map((m) => m.content)).toContain(RELATIVE_MEMORY);
    expect(JSON.stringify(run.prompts[0]?.messages)).toContain("Fußmatte");
    expect(JSON.stringify(run.prompts.at(-1)?.messages)).toContain(SPOKEN);
  });
});

describe("de-CH: reading and searching", () => {
  test("search finds both spellings, in both directions", async () => {
    const env = setUp();
    const anna = createUser(env.db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
    const carla = createUser(env.db, { name: "Carla", role: "member", locale: "de-CH", timeZone: "Europe/Zurich" }).id;
    const [annaToken, carlaToken] = [env.token(anna), env.token(carla)];
    createMemory(env.db, anna, { scope: "family", content: "Die Straße zum See ist gesperrt.", createdBy: "user" });
    const response = await env.call("/api/memories", {
      token: carlaToken,
      method: "POST",
      json: { content: "Die Strasse zum Wald ist offen.", scope: "family" },
    });
    expect(response.status).toBe(201);
    const search = async (token: string, q: string) => {
      const found = await env.call(`/api/memories?q=${encodeURIComponent(q)}`, { token });
      return ((await found.json()) as { content: string }[]).map((m) => m.content).sort();
    };
    expect(await search(carlaToken, "Strasse")).toEqual([
      "Die Strasse zum See ist gesperrt.",
      "Die Strasse zum Wald ist offen.",
    ]);
    expect(await search(annaToken, "Straße")).toEqual([
      "Die Strasse zum Wald ist offen.",
      "Die Straße zum See ist gesperrt.",
    ]);
  });

  test("a relative's tag with ß is shown with ss and still filters", async () => {
    const env = setUp();
    const anna = createUser(env.db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
    const carla = createUser(env.db, { name: "Carla", role: "member", locale: "de-CH", timeZone: "Europe/Zurich" }).id;
    const [annaToken, carlaToken] = [env.token(anna), env.token(carla)];
    createMemory(env.db, anna, { scope: "family", content: "Laterne kaputt.", tags: ["straße"], createdBy: "user" });
    await env.call("/api/memories", {
      token: carlaToken,
      method: "POST",
      json: { content: "Baustelle.", scope: "family", tags: ["Straße"] },
    });
    const json = async (path: string, token: string) => (await env.call(path, { token })).json();
    expect(await json("/api/memories/tags", carlaToken)).toEqual([{ tag: "strasse", count: 2 }]);
    const filtered = (await json("/api/memories?tag=strasse", carlaToken)) as { content: string; tags: string[] }[];
    expect(filtered.map((m) => [m.content, m.tags])).toEqual([
      ["Baustelle.", ["strasse"]],
      ["Laterne kaputt.", ["strasse"]],
    ]);
    // Anna sees the tags as stored.
    expect(await json("/api/memories/tags", annaToken)).toEqual([
      { tag: "strasse", count: 1 },
      { tag: "straße", count: 1 },
    ]);
  });

  test("what was stored before the switch is shown with ss, and stays stored as it was", async () => {
    const env = setUp();
    const carla = createUser(env.db, { name: "Carla", role: "member", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
    const token = env.token(carla);
    env.llm.script(reply(MODEL_TEXT));
    const [start] = await chat(env, token, TYPED);
    env.db.query("UPDATE users SET locale = 'de-CH' WHERE id = ?").run(carla);
    const replayed = await chat(env, token, TYPED);
    expect(replayed.find((e) => e.event === "delta")?.data.text).toBe(swiss(MODEL_TEXT));
    const json = async (path: string) => (await env.call(path, { token })).json();
    expect(await json("/api/conversations")).toEqual([
      expect.objectContaining({ title: swiss(TYPED), preview: swiss(MODEL_TEXT) }),
    ]);
    const messages = (await json(`/api/conversations/${String(start?.data.conversationId)}/messages`)) as {
      content: string;
    }[];
    expect(messages.map((m) => m.content)).toEqual([swiss(TYPED), swiss(MODEL_TEXT)]);
    const stored = env.db.query("SELECT content FROM messages ORDER BY id").all();
    expect(stored).toEqual([{ content: TYPED }, { content: MODEL_TEXT }]);
  });
});

describe("default locale of new users", () => {
  const admin = (options: Partial<Options>) => {
    const env = setUp(options);
    const anna = createUser(env.db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
    const token = env.token(anna);
    return async (json: object) => {
      const response = await env.call("/api/users", { token, method: "POST", json });
      return ((await response.json()) as { locale: string }).locale;
    };
  };

  test("POST /api/users uses the server's locale when none is given", async () => {
    const create = admin({ locale: "de-CH" });
    expect(await create({ name: "Carla" })).toBe("de-CH");
    expect(await create({ name: "Dora", locale: "de-DE" })).toBe("de-DE");
  });

  test("without a server locale it is de-DE as before", async () => {
    const create = admin({});
    expect(await create({ name: "Carla" })).toBe("de-DE");
  });
});

describe("de-CH: shown and written with ss, each place on its own", () => {
  const users = (env: ReturnType<typeof setUp>) => {
    const anna = createUser(env.db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
    const carla = createUser(env.db, { name: "Carla", role: "member", locale: "de-CH", timeZone: "Europe/Zurich" }).id;
    return { anna, carla, token: env.token(carla) };
  };
  const json = async (env: ReturnType<typeof setUp>, path: string, token: string) =>
    (await env.call(path, { token })).json();

  test("a relative's earlier wording is shown with ss", async () => {
    const env = setUp();
    const { anna, token } = users(env);
    const memory = createMemory(env.db, anna, { scope: "family", content: "Die Straße ist zu.", createdBy: "user" });
    updateMemory(env.db, anna, memory.id, { content: "Der Weg ist offen." });
    const [shown] = (await json(env, "/api/memories", token)) as { previousContent: string }[];
    expect(shown?.previousContent).toBe("Die Strasse ist zu.");
  });

  test("messages stored before the switch: their saved memories and search hits are shown with ss", async () => {
    const env = setUp();
    const { carla, token } = users(env);
    env.db.query("UPDATE users SET locale = 'de-DE' WHERE id = ?").run(carla);
    const conversationId = createConversation(env.db, carla, "Test").id;
    const message = { role: "user", content: "Die Straße ist zu.", contextBlock: "t" } as const;
    const { id } = appendMessage(env.db, carla, conversationId, message, Date.now());
    createMemory(env.db, carla, {
      scope: "user",
      content: "Die Straße ist zu.",
      createdBy: "tool",
      sourceMessageId: id,
    });
    env.db.query("UPDATE users SET locale = 'de-CH' WHERE id = ?").run(carla);
    const page = (await json(env, `/api/conversations/${conversationId}/messages`, token)) as {
      memories: { content: string }[];
    }[];
    expect(page[0]?.memories.map((m) => m.content)).toEqual(["Die Strasse ist zu."]);
    const found = (await json(env, "/api/search?q=Strasse", token)) as { messages: { content: string }[] };
    expect(found.messages.map((m) => m.content)).toEqual(["Die Strasse ist zu."]);
  });

  test("tags given on PATCH are stored with ss", async () => {
    const env = setUp();
    const { token } = users(env);
    const created = await env.call("/api/memories", {
      token,
      method: "POST",
      json: { content: "Baustelle.", scope: "user" },
    });
    const { id } = (await created.json()) as { id: number };
    await env.call(`/api/memories/${id}`, { token, method: "PATCH", json: { tags: ["Straße"] } });
    expect(env.db.query("SELECT tag FROM memory_tags").all()).toEqual([{ tag: "strasse" }]);
  });

  test("the title of a page web_fetch read is shown with ss, its URL as it is", async () => {
    const web = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          `<html><head><title>Straßenfest</title></head><body><article><p>${"Fest auf der Straße. ".repeat(20)}</p></article></body></html>`,
          {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        ),
    });
    stops.push(() => web.stop(true));
    const fetchTool = webFetchTool({
      lookup: () => Promise.resolve(["127.0.0.1"]),
      isPublic: () => true,
      ports: { "http:": Number(web.port), "https:": Number(web.port) },
    });
    const env = setUp({ tools: [...defaultTools.filter((tool) => tool.name !== "web_fetch"), fetchTool] });
    const { token } = users(env);
    env.llm.script(callTools({ name: "web_fetch", args: { url: "http://fest.test/" } }), reply("Ok."));
    const events = await chat(env, token, "Lies http://fest.test/");
    expect(events.find((e) => e.event === "sources")?.data).toEqual({
      items: [{ title: "Strassenfest", url: "http://fest.test/" }],
    });
  });
});

describe("de-CH: the web search privacy check folds ß and ss", () => {
  // Two sensitive memories found by "Mara", one written with ß by a de-DE relative and one with ss.
  const run = async (typed: string, query: string) => {
    const env = setUp();
    const anna = createUser(env.db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Zurich" }).id;
    const carla = createUser(env.db, { name: "Carla", role: "member", locale: "de-CH", timeZone: "Europe/Zurich" }).id;
    const memory = { scope: "family", sensitive: true, createdBy: "user" } as const;
    createMemory(env.db, anna, { ...memory, content: "Mara zieht heimlich an die Großstraße." });
    createMemory(env.db, carla, { ...memory, content: "Mara hat Schulden bei der Kreditbank." });
    env.llm.script(callTools({ name: "web_search", args: { query, lang: "de" } }), reply("Ok."));
    const events = await chat(env, env.token(carla), typed);
    return events.filter((e) => e.event === "confirm").map((e) => e.data.tool);
  };

  test("a query with the other spelling of a sensitive word asks", async () => {
    expect(await run("Was weisst du über Mara?", "Grossstrasse Wohnungen")).toEqual(["web_search"]);
    expect(await run("Was weisst du über Mara?", "Kreditbank Zinsen")).toEqual(["web_search"]);
    expect(await run("Was weisst du über Mara?", "Kreditbank Großstraße")).toEqual(["web_search"]);
  });

  test("a word the user said, in either spelling, does not ask", async () => {
    expect(await run("Was weisst du über Mara und die Großstraße?", "Grossstrasse Wohnungen")).toEqual([]);
    expect(await run("Was weisst du über Mara und die Grossstrasse?", "Großstraße Wohnungen")).toEqual([]);
  });
});
