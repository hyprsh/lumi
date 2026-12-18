// The server, fakes and helpers that every voice test file shares. Call `setupVoice()` once per file.
import { type Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach } from "bun:test";
import { z } from "zod";
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { type Options } from "../src/routes.ts";
import { startServer } from "../src/server.ts";
import { appendMessage, createConversation, createUser } from "../src/store.ts";
import { defaultTools, defineTool, type ToolContext } from "../src/tools.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { callTools, gate, reply, startFakeLlm } from "./fake-llm.ts";
import { startFakeWorker, type FakeWorkerSession } from "./fake-worker.ts";

export const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };

export let clock = 1_800_000_000_000; // Friday, 2027-01-15 09:00 in Berlin

export let db: Database;

export let llm: ReturnType<typeof startFakeLlm>;

export let embedder: ReturnType<typeof startFakeEmbed>;

export let worker: ReturnType<typeof startFakeWorker>;

export let server: ReturnType<typeof startServer>;

export let anna: number;

export let annaToken: string;

export let ben: number;

export let benToken: string;

export const devices: Device[] = [];

export function restart(options: Partial<Options> = {}) {
  void server?.stop(true);
  server = startServer(db, 0, {
    clock: () => clock,
    llm: { url: llm.url, model: "test-model" },
    embed: { url: embedder.url, model: "embed-test", timeoutMs: 100 },
    voice: { url: worker.url, playbackMs: 100 },
    ...options,
  });
}

export function tokenFor(userId: number): string {
  const { code } = createPairingCode(db, userId, clock);
  const paired = pairDevice(db, code, "Test", "ios", clock);
  if (!paired) throw new Error("pairing failed");
  return paired.token;
}

export async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error(`${what} not reached`);
}

export type Row = Record<string, unknown>;

export const rows = (sql: string, ...params: (string | number)[]) =>
  db.query<Row, (string | number)[]>(sql).all(...params);

export type DeviceMessage = { type: string; [key: string]: unknown };

export type Device = {
  ws: WebSocket;
  /** Everything the device received, in order. Audio frames are `{ type: "audio", response }`. */
  log: DeviceMessage[];
  closed: Promise<number>;
  /** The next message of this type after the last one taken, waiting for it. */
  next: (type: string) => Promise<DeviceMessage>;
  send: (message: object) => void;
  types: () => string[];
};

export function device(token: string, query = "", headers: Record<string, string> = {}): Device {
  const url = new URL(`/api/voice${query}`, server.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url.href, {
    headers: token ? { Authorization: `Bearer ${token}`, ...headers } : headers,
  } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const log: DeviceMessage[] = [];
  let cursor = 0;
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") log.push(JSON.parse(event.data) as DeviceMessage);
    else log.push({ type: "audio", response: new DataView(event.data as ArrayBuffer).getUint32(0, true) });
  });
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
  const result: Device = {
    ws,
    log,
    closed,
    next: async (type) => {
      let found = -1;
      await until(() => (found = log.findIndex((m, i) => i >= cursor && m.type === type)) >= 0, `device ${type}`);
      cursor = found + 1;
      return log[found] as DeviceMessage;
    },
    send: (message) => ws.send(JSON.stringify(message)),
    types: () => log.map((m) => m.type),
  };
  devices.push(result);
  return result;
}

/** A device whose session is ready, with its worker session. */
export async function open(token = annaToken, query = "") {
  const d = device(token, query);
  const ready = await d.next("ready");
  await d.next("state");
  return { d, w: worker.last(), ready };
}

export const sent = (w: FakeWorkerSession, type: string) => w.received.filter((m) => m.type === type);

export const transcript = (w: FakeWorkerSession, text: string, lang = "de") =>
  w.send({ type: "transcript", text, final: true, lang });

export const states = (d: Device) => d.log.filter((m) => m.type === "state").map((m) => m.state);

/** A turn whose three sentences went to the worker; the first one's audio reached the device. */
export async function speaking(
  sentences = "Das ist der erste Satz. Das ist der zweite Satz. Das ist der dritte Satz.",
) {
  const opened = await open();
  const { d, w } = opened;
  llm.script(reply(sentences));
  transcript(w, "Erzähl was");
  const response = (await d.next("response.start")).response as number;
  await until(() => sent(w, "speak.end").length === 1);
  w.frame(response);
  await until(() => states(d).at(-1) === "speaking");
  return { ...opened, response };
}

export const answers = () => rows("SELECT content, interrupted FROM messages WHERE role = 'assistant' ORDER BY id");

/** Types the device got after its `speech.cancel`. */
export const afterCancel = (d: Device) => d.types().slice(d.types().indexOf("speech.cancel") + 1);

export const SAVE_FAMILY = {
  name: "save_memory",
  args: { content: "Der Schornsteinfeger kommt am Montag.", scope: "family" },
};

/** A turn waiting for a spoken yes or no to saving a family memory. */
export async function confirming(
  token = annaToken,
  after = reply("Gespeichert."),
  call: { name: string; args: object } = SAVE_FAMILY,
) {
  const opened = await open(token);
  const { d, w } = opened;
  llm.script([{ text: "Gern. " }, ...callTools(call)], after);
  transcript(w, "Merk dir für alle, der Schornsteinfeger kommt am Montag");
  const response = (await d.next("response.start")).response as number;
  const confirm = await d.next("confirm");
  await until(() => states(d).at(-1) === "confirming");
  await until(() => sent(w, "speak").length === 2);
  return { ...opened, response, confirm };
}

export const spoken = (w: FakeWorkerSession) => sent(w, "speak").map((m) => m.text);

export const familyMemories = () => rows("SELECT content, scope FROM memories");

/** The question's first audio reaches the device (after "Gern."), then the user answers in a new utterance. */
export async function answer(w: FakeWorkerSession, d: Device, response: number, text: string, lang = "de") {
  if (!d.log.some((m) => m.type === "audio" && m.response === response)) {
    w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
    w.frame(response);
    await until(() => d.log.some((m) => m.type === "audio" && m.response === response));
  }
  w.send({ type: "speech.started" });
  transcript(w, text, lang);
}

export const PRIVATE_SENTENCE = "Okay, ich habe es nur für dich gespeichert.";

// Issue #128: a spoken yes shares only what the spoken question said, tags included.

export const TAGGED_SAVE = {
  name: "save_memory",
  args: { content: "Der Ersatzschlüssel liegt beim Nachbarn.", scope: "family", tags: ["Haus", "Schlüssel"] },
};

export const tagsOf = (id: number) =>
  rows("SELECT tag FROM memory_tags WHERE memory_id = ? ORDER BY tag", id).map((r) => r.tag);

export const ON_SCREEN = "Bitte bestätige das auf dem Bildschirm.";

export const GIFT_SAVE = {
  name: "save_memory",
  args: { content: "Das Geschenk liegt im Schrank.", scope: "family", tags: ["schrank", "🎁"] },
};

/**
 * A turn whose question speech would shorten (an emoji tag): Lumi says the fixed sentence instead, it is heard, and
 * then the user speaks `text`.
 */
export async function onScreen(token = annaToken, after = reply("Okay.")) {
  const { d, w } = await open(token);
  llm.script([{ text: "Gern. " }, ...callTools(GIFT_SAVE)], after);
  transcript(w, "Merk dir für alle, das Geschenk liegt im Schrank");
  const response = (await d.next("response.start")).response as number;
  const confirm = await d.next("confirm");
  await until(() => states(d).at(-1) === "confirming");
  await until(() => spoken(w).length === 2);
  // "Gern." and the fixed sentence are heard in full.
  for (const segment of [0, 1]) {
    w.frame(response);
    w.send({ type: "segment.done", response, segment, durationMs: 400 });
  }
  await until(() => d.log.filter((m) => m.type === "audio").length === 2);
  const say = (text: string, lang = "de") => {
    w.send({ type: "speech.started" });
    transcript(w, text, lang);
  };
  return { d, w, response, confirm, say };
}

/** A tool context for Anna, with a user message to record changes for. */
export function toolContext(locale = profile.locale): ToolContext {
  const conversationId = createConversation(db, anna, "Test", clock).id;
  const message = appendMessage(db, anna, conversationId, { role: "user", content: "Hallo", contextBlock: "" }, clock);
  return {
    db,
    user: { id: anna, name: "Anna", role: "admin", locale, timeZone: profile.timeZone, voice: null },
    conversationId,
    userMessageId: message.id,
    signal: new AbortController().signal,
    clock: () => clock,
    autoFamily: false,
    memories: { wake: () => {} } as unknown as ToolContext["memories"],
    publish: () => {},
    roundMemoryIds: () => [],
  };
}

export const toolNamed = (name: string) => defaultTools.find((t) => t.name === name) as (typeof defaultTools)[number];

export const WAIT = 60; // stands in for WAIT_SENTENCE_MS

export const searchTool = (hold?: Promise<unknown>) =>
  defineTool({
    name: "web_search",
    description: "Searches the web.",
    parameters: z.object({ query: z.string() }),
    writes: false,
    run: async () => {
      await hold;
      return "No results.";
    },
  });

export const fakeSearch = searchTool();

export const withWait = (waitSentenceMs: number) => ({ url: worker.url, playbackMs: 100, waitSentenceMs });

export const slowSearch = (hold: Promise<unknown>) => ({
  tools: [...defaultTools, searchTool(hold)],
  voice: withWait(WAIT),
});

export const storedAnswers = () =>
  rows("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id").map((r) => r.content);

export async function slowTurn() {
  const hold = gate();
  restart(slowSearch(hold.promise));
  worker.state.auto = true;
  const opened = await open();
  llm.script(callTools({ name: "web_search", args: { query: "Wetter" } }), reply("Morgen wird es sonnig."));
  transcript(opened.w, "Wie wird das Wetter?");
  await until(() => states(opened.d).includes("thinking"), "thinking");
  return { ...opened, hold };
}

export const webPage = defineTool({
  name: "fake_fetch",
  description: "Fetches a web page.",
  parameters: z.object({}),
  writes: false,
  external: true,
  run: () => "Rezept: Apfelkuchen.",
});

/** Starts an extractor that sweeps often: it only runs while nothing is busy. */
export async function extractorRuns() {
  const before = llm.requests.length;
  const conversationId = createConversation(db, anna, "Notiz", clock).id;
  appendMessage(db, anna, conversationId, { role: "user", content: "Mila mag Erdbeeren." }, clock - 60_000);
  await until(() => llm.requests.length > before, "an extraction");
}

/** The clock the server sees, moved forward. */
export function advanceClock(ms: number) {
  clock += ms;
}

export function setupVoice() {
  beforeAll(() => {
    embedder = startFakeEmbed();
  });

  beforeEach(async () => {
    for (const device of devices.splice(0)) device.ws.close();
    await server?.stop(true);
    await llm?.stop();
    await worker?.stop();
    clock = 1_800_000_000_000;
    llm = startFakeLlm();
    worker = startFakeWorker();
    db = openDatabase(":memory:");
    restart();
    anna = createUser(db, { name: "Anna", role: "admin", ...profile }).id;
    ben = createUser(db, { name: "Ben", role: "member", locale: "en-GB", timeZone: "Europe/London" }).id;
    annaToken = tokenFor(anna);
    benToken = tokenFor(ben);
  });

  afterAll(async () => {
    for (const device of devices.splice(0)) device.ws.close();
    await server.stop(true);
    await llm.stop();
    await worker.stop();
    await embedder.stop();
  });
}
