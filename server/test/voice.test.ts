import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import * as auth from "../src/auth.ts";
import { createPairingCode, deleteUser, pairDevice, revokeDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import type { Options } from "../src/routes.ts";
import { startServer } from "../src/server.ts";
import * as voiceModule from "../src/voice.ts";
import { createSplitter, prepareForSpeech } from "../src/speech-text.ts";
import { appendMessage, createConversation, createMemory, createUser, cutAnswer, updateMemory } from "../src/store.ts";
import { defaultTools, defineTool, type ToolContext } from "../src/tools.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { callTools, gate, reply, startFakeLlm } from "./fake-llm.ts";
import { startFakeWorker, type FakeWorkerSession } from "./fake-worker.ts";

const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };
let clock = 1_800_000_000_000; // Friday, 2027-01-15 09:00 in Berlin
let db: Database;
let llm: ReturnType<typeof startFakeLlm>;
const embedder = startFakeEmbed();
let worker: ReturnType<typeof startFakeWorker>;
let server: ReturnType<typeof startServer>;
let anna: number;
let annaToken: string;
let ben: number;
let benToken: string;
const devices: Device[] = [];

function restart(options: Partial<Options> = {}) {
  void server?.stop(true);
  server = startServer(db, 0, {
    clock: () => clock,
    llm: { url: llm.url, model: "test-model" },
    embed: { url: embedder.url, model: "embed-test", timeoutMs: 100 },
    voice: { url: worker.url, playbackMs: 100 },
    ...options,
  });
}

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

function tokenFor(userId: number): string {
  const { code } = createPairingCode(db, userId, clock);
  const paired = pairDevice(db, code, "Test", "ios", clock);
  if (!paired) throw new Error("pairing failed");
  return paired.token;
}

async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error(`${what} not reached`);
}

type Row = Record<string, unknown>;
const rows = (sql: string, ...params: (string | number)[]) => db.query<Row, (string | number)[]>(sql).all(...params);

type DeviceMessage = { type: string; [key: string]: unknown };
type Device = {
  ws: WebSocket;
  /** Everything the device received, in order. Audio frames are `{ type: "audio", response }`. */
  log: DeviceMessage[];
  closed: Promise<number>;
  /** The next message of this type after the last one taken, waiting for it. */
  next: (type: string) => Promise<DeviceMessage>;
  send: (message: object) => void;
  types: () => string[];
};

function device(token: string, query = "", headers: Record<string, string> = {}): Device {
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
async function open(token = annaToken, query = "") {
  const d = device(token, query);
  const ready = await d.next("ready");
  await d.next("state");
  return { d, w: worker.last(), ready };
}

const sent = (w: FakeWorkerSession, type: string) => w.received.filter((m) => m.type === type);
const transcript = (w: FakeWorkerSession, text: string, lang = "de") =>
  w.send({ type: "transcript", text, final: true, lang });
const states = (d: Device) => d.log.filter((m) => m.type === "state").map((m) => m.state);

// --- Session ---

test("opening a session starts the worker in the profile language, warms the cache and reports ready", async () => {
  const conversationId = createConversation(db, anna, "Küche", clock).id;
  db.query("UPDATE users SET voice = 'marius' WHERE id = ?").run(anna);
  const d = device(annaToken, `?conversationId=${conversationId}`);
  expect(await d.next("ready")).toEqual({ type: "ready", conversationId, outputSampleRate: 24000 });
  expect(await d.next("state")).toEqual({ type: "state", state: "listening" });
  expect(worker.last().received[0]).toEqual({ type: "start", lang: "de", voice: "marius" });
  await until(() => llm.requests.length === 1);
  expect(llm.requests[0]?.max_tokens).toBe(1);
  expect(llm.requests[0]?.enable_thinking).toBe(false);
  expect(llm.requests[0]?.messages).toHaveLength(1); // the system prompt; the tools come with it
});

test("without a conversation id a new conversation is created; someone else's is not found", async () => {
  const { ready } = await open(benToken);
  expect(rows("SELECT id, user_id FROM conversations")).toEqual([{ id: ready.conversationId, user_id: ben }]);
  expect(worker.last().received[0]).toEqual({ type: "start", lang: "en" });
  const foreign = device(annaToken, `?conversationId=${String(ready.conversationId)}`);
  expect(await foreign.closed).not.toBe(1000);
  expect(foreign.types()).toEqual([]);
});

test("the voice socket needs a token, and a cookie only with a matching Origin", async () => {
  const anonymous = device("");
  await anonymous.closed;
  expect(anonymous.types()).toEqual([]);
  const status = async (headers: Record<string, string>) =>
    (await fetch(new URL("/api/voice", server.url), { headers })).status;
  expect(await status({})).toBe(401);
  const { code } = createPairingCode(db, ben, clock);
  const host = new URL(server.url).host;
  const login = await fetch(new URL("/api/pair", server.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://${host}` },
    body: JSON.stringify({ code, deviceName: "Browser", cookie: true }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect(await status({ Cookie: cookie, Upgrade: "websocket", "Sec-Fetch-Site": "same-origin" })).toBe(403);
  expect(await status({ Cookie: cookie, Origin: "http://evil.example.test" })).toBe(403);
  const browser = device("", "", { Cookie: cookie, Origin: `http://${host}` });
  expect((await browser.next("ready")).type).toBe("ready");
});

test("a revoked device's voice socket closes", async () => {
  const { d } = await open(benToken);
  const deviceId = rows("SELECT id FROM devices WHERE user_id = ?", ben)[0]?.id as number;
  revokeDevice(db, ben, deviceId);
  await d.closed;
  await until(() => worker.last().closed);
});

test("device audio goes to the worker unless muted", async () => {
  const { d, w } = await open();
  d.ws.send(new Uint8Array(640));
  await until(() => w.audioBytes === 640);
  d.send({ type: "mute", muted: true });
  d.ws.send(new Uint8Array(640));
  d.send({ type: "mute", muted: false });
  d.ws.send(new Uint8Array(320));
  await until(() => w.audioBytes === 960);
  await Bun.sleep(20);
  expect(w.audioBytes).toBe(960);
});

test("an unreachable worker is a fatal voice_unavailable error; the server keeps running", async () => {
  restart({ voice: { url: "ws://127.0.0.1:1" } });
  const d = device(annaToken);
  expect(await d.next("error")).toEqual({
    type: "error",
    code: "voice_unavailable",
    message: expect.any(String) as string,
    fatal: true,
  });
  expect(await d.closed).toBe(1011);
  expect((await fetch(new URL("/api/health", server.url))).status).toBe(200);
});

test("a worker that refuses the start is voice_unavailable", async () => {
  worker.state.ready = false;
  const d = device(annaToken);
  expect((await d.next("error")).code).toBe("voice_unavailable");
  await d.closed;
});

test("a second session of the same user closes the first", async () => {
  const first = await open();
  const second = await open();
  await first.d.closed;
  await until(() => first.w.closed);
  expect(second.d.ws.readyState).toBe(WebSocket.OPEN);
  const other = await open(benToken);
  expect(second.d.ws.readyState).toBe(WebSocket.OPEN);
  expect(other.d.ws.readyState).toBe(WebSocket.OPEN);
});

// --- Turn ---

test("a spoken turn: transcript, voice message, sentences to the worker, audio to the device, back to listening", async () => {
  const { d, w, ready } = await open();
  await until(() => llm.requests.length === 1); // the warm-up
  llm.script([
    { text: "Um 7:30 Uhr kommt **Ben**. " },
    { text: "Danach gibt es Kuchen" },
    { text: "!" },
    { finish: "stop", usage: { prompt: 10, completion: 5 } },
  ]);
  transcript(w, "Wann kommt Ben?");
  expect(await d.next("transcript")).toEqual({ type: "transcript", text: "Wann kommt Ben?", final: true, lang: "de" });
  const start = await d.next("response.start");
  const response = start.response as number;
  expect(await d.next("state")).toEqual({ type: "state", state: "thinking" });
  await until(() => sent(w, "speak.end").length === 1);
  expect(sent(w, "speak")).toEqual([
    { type: "speak", response, segment: 0, text: "Um sieben Uhr dreißig kommt Ben.", lang: "de" },
    { type: "speak", response, segment: 1, text: "Danach gibt es Kuchen!", lang: "de" },
  ]);
  const texts = d.log.filter((m) => m.type === "response.text").map((m) => m.text);
  expect(texts).toEqual(["Um 7:30 Uhr kommt **Ben**.", "Danach gibt es Kuchen!"]);
  w.frame(response);
  expect(await d.next("state")).toEqual({ type: "state", state: "speaking" });
  expect(await d.next("audio")).toEqual({ type: "audio", response });
  w.send({ type: "segment.done", response, segment: 0, durationMs: 900 });
  w.frame(response);
  w.send({ type: "segment.done", response, segment: 1, durationMs: 800 });
  w.send({ type: "speak.done", response });
  expect(await d.next("response.end")).toEqual({ type: "response.end", response });
  expect(states(d)).toEqual(["listening", "thinking", "speaking"]);
  d.send({ type: "playback", response, playedMs: 1700, finished: true });
  expect(await d.next("state")).toEqual({ type: "state", state: "listening" });

  expect(rows("SELECT conversation_id, role, modality, content, lang, interrupted FROM messages ORDER BY id")).toEqual([
    {
      conversation_id: ready.conversationId,
      role: "user",
      modality: "voice",
      content: "Wann kommt Ben?",
      lang: "de",
      interrupted: 0,
    },
    {
      conversation_id: ready.conversationId,
      role: "assistant",
      modality: "text",
      content: "Um 7:30 Uhr kommt **Ben**. Danach gibt es Kuchen!",
      lang: null,
      interrupted: 0,
    },
  ]);
  expect(llm.requests[1]?.enable_thinking).toBe(false);
});

test("each sentence is spoken in its own language, the profile language when unclear", async () => {
  const { w } = await open(benToken);
  llm.script(
    reply("Das ist ein schöner Tag für uns. Okay then, lovely Tuesday morning. It is a lovely day for a walk."),
  );
  transcript(w, "Say something", "en");
  await until(() => sent(w, "speak.end").length === 1);
  expect(sent(w, "speak").map((m) => m.lang)).toEqual(["de", "en", "en"]);
});

test("a short sentence is sent to the worker together with the next one, and stored whole (#74)", async () => {
  const { d, w } = await open();
  llm.script(reply("Hallo! Wie kann ich dir helfen?"));
  transcript(w, "Hallo Lumi");
  const response = (await d.next("response.start")).response as number;
  await until(() => sent(w, "speak.end").length === 1);
  expect(sent(w, "speak")).toEqual([
    { type: "speak", response, segment: 0, text: "Hallo! Wie kann ich dir helfen?", lang: "de" },
  ]);
  w.frame(response);
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1500 });
  w.send({ type: "speak.done", response });
  await d.next("response.end");
  d.send({ type: "playback", response, playedMs: 1500, finished: true });
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'assistant'").length === 1);
  expect(rows("SELECT content, interrupted FROM messages WHERE role = 'assistant'")).toEqual([
    { content: "Hallo! Wie kann ich dir helfen?", interrupted: 0 },
  ]);
});

test("a reply of one short sentence is still spoken", async () => {
  const { w } = await open();
  llm.script(reply("Klar."));
  transcript(w, "Kannst du das");
  await until(() => sent(w, "speak.end").length === 1);
  expect(sent(w, "speak").map((m) => m.text)).toEqual(["Klar."]);
});

test("an interruption inside a joined piece keeps the whole piece or nothing", async () => {
  const text = "Hallo! Das ist der erste Satz. Das ist der zweite Satz.";
  const heardPiece = await speaking(text);
  heardPiece.w.send({ type: "speech.sustained" });
  await heardPiece.d.next("speech.cancel");
  heardPiece.d.send({ type: "playback", response: heardPiece.response, playedMs: 1, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "Hallo! Das ist der erste Satz.", interrupted: 1 }]);
});

test("an interruption before any audio of a joined piece was played stores nothing of it", async () => {
  const { d, w, response } = await speaking("Hallo! Das ist der erste Satz. Das ist der zweite Satz.");
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response, playedMs: 0, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "", interrupted: 1 }]);
});

test("a reply with nothing to speak ends at once and goes back to listening", async () => {
  const { d, w } = await open();
  llm.script(reply("🙂 ***"));
  transcript(w, "Hallo");
  const { response } = await d.next("response.start");
  expect(await d.next("response.end")).toEqual({ type: "response.end", response });
  await until(() => states(d).length === 3);
  expect(states(d)).toEqual(["listening", "thinking", "listening"]);
  expect(sent(w, "speak")).toEqual([]);
  expect(sent(w, "speak.end")).toEqual([]);
});

test("a transcript without letters starts no turn", async () => {
  const { d, w } = await open();
  await until(() => llm.requests.length === 1);
  transcript(w, " ");
  transcript(w, "… 42?");
  await Bun.sleep(50);
  expect(d.types()).toEqual(["ready", "state"]);
  expect(llm.requests).toHaveLength(1);
});

test("speech.started and speech.stopped are passed on, so the device can time its turns", async () => {
  const { d, w } = await open();
  w.send({ type: "speech.started" });
  w.send({ type: "speech.sustained" });
  w.send({ type: "speech.stopped" });
  transcript(w, "Hallo");
  await d.next("transcript");
  expect(d.types().slice(0, 5)).toEqual(["ready", "state", "speech.started", "speech.stopped", "transcript"]);
  expect(d.log[2]).toEqual({ type: "speech.started" });
  expect(d.log[3]).toEqual({ type: "speech.stopped" });
});

test("tool, memory and sources events are passed on", async () => {
  const lookup = defineTool({
    name: "fake_lookup",
    description: "Looks something up.",
    parameters: z.object({}),
    writes: false,
    run: (ctx) => {
      ctx.publish("sources", { items: [{ title: "Beispiel", url: "https://example.org/" }] });
      return "Gefunden.";
    },
  });
  restart({ tools: [...defaultTools, lookup] });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(
    callTools(
      { name: "fake_lookup", args: {} },
      { name: "save_memory", args: { content: "Ben mag Tee.", scope: "user" } },
    ),
    reply("Erledigt."),
  );
  transcript(w, "Merk dir was");
  await d.next("response.end");
  const passed = d.log.filter((m) => ["tool", "memory", "sources"].includes(m.type));
  expect(passed.map((m) => `${m.type}:${(m.status ?? m.action ?? "") as string}`)).toEqual([
    "tool:running",
    "sources:",
    "tool:done",
    "tool:running",
    "memory:saved",
    "tool:done",
  ]);
});

test("a failing model is an error that is not fatal; the session goes on", async () => {
  const { d, w } = await open();
  await until(() => llm.requests.length === 1);
  llm.script(500);
  transcript(w, "Hallo");
  expect(await d.next("error")).toEqual({
    type: "error",
    code: "llm_unavailable",
    message: expect.any(String) as string,
    fatal: false,
  });
  await d.next("response.end");
  await until(() => states(d).at(-1) === "listening");
  llm.script(reply("Jetzt geht es."));
  transcript(w, "Und jetzt?");
  await until(() => sent(w, "speak").length === 1);
});

test("a text reply running in the same conversation makes the spoken turn a reply_running error", async () => {
  const { d, w, ready } = await open();
  const wait = gate();
  llm.script([{ wait: wait.promise }, { text: "Später." }, { finish: "stop", usage: { prompt: 1, completion: 1 } }]);
  const chat = await fetch(new URL("/api/chat", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: "t1", text: "Hallo" }),
  });
  transcript(w, "Hallo");
  expect((await d.next("error")).code).toBe("reply_running");
  expect(states(d)).toEqual(["listening"]);
  wait.open();
  await chat.text();
});

test("the device closing mid-reply stores the reply as cancelled and closes the worker socket", async () => {
  const { d, w } = await open();
  const wait = gate();
  llm.script([{ text: "Das ist der erste Satz. Zwei" }, { wait: wait.promise }, { text: "ter." }]);
  transcript(w, "Erzähl was");
  await until(() => sent(w, "speak").length === 1);
  d.ws.close();
  await until(() => w.closed);
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'assistant'").length === 1);
  expect(rows("SELECT content, interrupted FROM messages WHERE role = 'assistant'")).toEqual([
    { content: "", interrupted: 1 },
  ]);
  wait.open();
});

test("the worker closing mid-reply is fatal; the reply is stored as cancelled", async () => {
  const { d, w } = await open();
  const wait = gate();
  llm.script([{ text: "Das ist der erste Satz. Zwei" }, { wait: wait.promise }, { text: "ter." }]);
  transcript(w, "Erzähl was");
  await until(() => sent(w, "speak").length === 1);
  w.close(1011);
  expect(await d.next("error")).toMatchObject({ code: "voice_unavailable", fatal: true });
  expect(await d.closed).toBe(1011);
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'assistant'").length === 1);
  expect(rows("SELECT interrupted FROM messages WHERE role = 'assistant'")).toEqual([{ interrupted: 1 }]);
  wait.open();
});

// --- Barge-in and what is stored ---

/** A turn whose three sentences went to the worker; the first one's audio reached the device. */
async function speaking(sentences = "Das ist der erste Satz. Das ist der zweite Satz. Das ist der dritte Satz.") {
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
const answers = () => rows("SELECT content, interrupted FROM messages WHERE role = 'assistant' ORDER BY id");
/** Types the device got after its `speech.cancel`. */
const afterCancel = (d: Device) => d.types().slice(d.types().indexOf("speech.cancel") + 1);

test("speech while speaking cancels at once; late audio is dropped; the sentences played are stored", async () => {
  const { d, w, response } = await speaking();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  w.frame(response);
  const sustained = performance.now();
  w.send({ type: "speech.sustained" });
  expect(await d.next("speech.cancel")).toEqual({ type: "speech.cancel", response });
  expect(performance.now() - sustained).toBeLessThan(100);
  await until(() => sent(w, "cancel").length === 1);
  expect(sent(w, "cancel")).toEqual([{ type: "cancel", response }]);
  // Whatever the worker had already sent arrives late and goes nowhere.
  w.frame(response);
  w.send({ type: "segment.done", response, segment: 1, durationMs: 900 });
  w.send({ type: "speak.done", response });
  d.send({ type: "playback", response, playedMs: 1200, finished: false });
  await until(
    () =>
      answers()[0]?.interrupted === 1 &&
      answers()[0]?.content !== "Das ist der erste Satz. Das ist der zweite Satz. Das ist der dritte Satz.",
  );
  expect(answers()).toEqual([{ content: "Das ist der erste Satz. Das ist der zweite Satz.", interrupted: 1 }]);
  await Bun.sleep(150);
  expect(afterCancel(d)).toEqual(["state"]);
  expect(states(d)).toEqual(["listening", "thinking", "speaking", "listening"]);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz. Das ist der zweite Satz.", interrupted: 1 }]);
});

test("without a playback report the sentences whose audio was sent completely are stored", async () => {
  const { d, w, response } = await speaking();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  w.frame(response);
  await until(() => d.log.filter((m) => m.type === "audio").length === 2);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz.", interrupted: 1 }]);
  // A report after the wait, and one for an unknown reply, change nothing.
  d.send({ type: "playback", response, playedMs: 5000, finished: false });
  d.send({ type: "playback", response: response + 7, playedMs: 5000, finished: true });
  await Bun.sleep(30);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz.", interrupted: 1 }]);
});

test("nothing played stores an empty interrupted answer", async () => {
  const { d, w, response } = await speaking();
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response, playedMs: 0, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "", interrupted: 1 }]);
});

test("speech while the reply still streams aborts the model request; the next turn sees what was heard", async () => {
  const { d, w } = await open();
  const wait = gate();
  llm.script([
    { text: "Das ist der erste Satz. Das ist der zweite Satz. Das ist der drit" },
    { wait: wait.promise },
    { text: "te Satz." },
  ]);
  transcript(w, "Erzähl was");
  const response = (await d.next("response.start")).response as number;
  await until(() => sent(w, "speak").length === 2);
  w.frame(response);
  await until(() => states(d).at(-1) === "speaking");
  const requests = llm.requests.length;
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  await until(() => llm.aborted.has(requests - 1));
  d.send({ type: "playback", response, playedMs: 300, finished: false });
  await until(() => answers()[0]?.interrupted === 1 && answers()[0]?.content === "Das ist der erste Satz.");
  wait.open();
  llm.script(reply("Gut."));
  transcript(w, "Halt, etwas anderes");
  await until(() => llm.requests.length === requests + 1);
  const messages = llm.requests.at(-1)?.messages ?? [];
  expect(messages.at(-2)).toEqual({ role: "assistant", content: "Das ist der erste Satz." });
  expect(afterCancel(d).filter((type) => type.startsWith("response.") || type === "audio")[0]).toBe("response.start");
});

test("a reply that finished in the model but is still playing is cut to what was heard", async () => {
  const { d, w, response } = await speaking();
  await until(() => answers().length === 1);
  expect(answers()).toEqual([
    { content: "Das ist der erste Satz. Das ist der zweite Satz. Das ist der dritte Satz.", interrupted: 0 },
  ]);
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response: response - 1, playedMs: 3000, finished: false }); // an old reply
  d.send({ type: "playback", response, playedMs: 999, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz.", interrupted: 1 }]);
});

test("speech while listening, and short speech without speech.sustained, cancel nothing", async () => {
  const { d, w, response } = await speaking();
  w.send({ type: "speech.started" });
  w.send({ type: "speech.stopped" });
  transcript(w, "Mhm");
  await Bun.sleep(30);
  expect(d.types()).not.toContain("speech.cancel");
  w.send({ type: "segment.done", response, segment: 0, durationMs: 100 });
  for (const segment of [1, 2]) {
    w.frame(response);
    w.send({ type: "segment.done", response, segment, durationMs: 100 });
  }
  w.send({ type: "speak.done", response });
  await d.next("response.end");
  d.send({ type: "playback", response, playedMs: 300, finished: true });
  await until(() => states(d).at(-1) === "listening");
  w.send({ type: "speech.sustained" });
  await Bun.sleep(30);
  expect(d.types()).not.toContain("speech.cancel");
  expect(answers()).toEqual([
    { content: "Das ist der erste Satz. Das ist der zweite Satz. Das ist der dritte Satz.", interrupted: 0 },
  ]);
  expect(rows("SELECT content FROM messages WHERE role = 'user'")).toEqual([{ content: "Erzähl was" }]);
});

// --- The user keeps talking ---

test("speech before the first audio drops the reply; the next words go into the same user message", async () => {
  const { d, w } = await open();
  const wait = gate();
  llm.script([{ text: "Was für einen Kuchen" }, { wait: wait.promise }, { text: "?" }]);
  transcript(w, "Ich möchte einen Kuchen");
  const first = (await d.next("response.start")).response as number;
  await until(() => llm.requests.length === 2);
  w.send({ type: "speech.sustained" });
  expect(await d.next("speech.cancel")).toEqual({ type: "speech.cancel", response: first });
  await until(() => llm.aborted.has(1));
  expect(answers()).toEqual([]);
  wait.open();
  llm.script(reply("Gern, ein Apfelkuchen für Ben."));
  transcript(w, "für Ben backen.");
  await d.next("response.start");
  await until(() => answers().length === 1);
  expect(rows("SELECT content, modality FROM messages WHERE role = 'user'")).toEqual([
    { content: "Ich möchte einen Kuchen für Ben backen.", modality: "voice" },
  ]);
  expect(llm.requests[2]?.messages.at(-1)?.content).toEndWith("\n\nIch möchte einen Kuchen für Ben backen.");
  expect(rows("SELECT content FROM messages WHERE role = 'user'")).toHaveLength(1);
});

test("a reply that finished before its first audio is dropped too", async () => {
  const { d, w } = await open();
  llm.script(reply("Ja."));
  transcript(w, "Kannst du");
  await d.next("response.start");
  await until(() => answers().length === 1);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  expect(answers()).toEqual([]);
  llm.script(reply("Natürlich."));
  transcript(w, "mir helfen?");
  await until(() => answers().length === 1);
  expect(rows("SELECT content FROM messages WHERE role = 'user'")).toEqual([{ content: "Kannst du mir helfen?" }]);
});

test("a save that ran before the user went on talking runs once", async () => {
  const { d, w } = await open();
  const wait = gate();
  llm.script(callTools({ name: "save_memory", args: { content: "Ben mag Tee.", scope: "user" } }), [
    { wait: wait.promise },
    { text: "Gemerkt." },
    { finish: "stop", usage: { prompt: 1, completion: 1 } },
  ]);
  transcript(w, "Merk dir, Ben mag Tee");
  await until(() => d.log.some((m) => m.type === "tool" && m.status === "done"));
  await until(() => llm.requests.length === 3);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  wait.open();
  llm.script(reply("Alles klar, beides gemerkt."));
  transcript(w, "und Kuchen.");
  await until(() => answers().some((a) => a.content === "Alles klar, beides gemerkt."));
  expect(rows("SELECT content FROM memories")).toEqual([{ content: "Ben mag Tee." }]);
  const last = llm.requests.at(-1)?.messages ?? [];
  expect(last.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
  expect(last[1]?.content).toEndWith("Merk dir, Ben mag Tee und Kuchen.");
  expect(last[3]?.content).toStartWith("Saved memory");
});

// --- Confirmations ---

const SAVE_FAMILY = {
  name: "save_memory",
  args: { content: "Der Schornsteinfeger kommt am Montag.", scope: "family" },
};

/** A turn waiting for a spoken yes or no to saving a family memory. */
async function confirming(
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
const spoken = (w: FakeWorkerSession) => sent(w, "speak").map((m) => m.text);
const familyMemories = () => rows("SELECT content, scope FROM memories");
/** The question's first audio reaches the device (after "Gern."), then the user answers in a new utterance. */
async function answer(w: FakeWorkerSession, d: Device, response: number, text: string, lang = "de") {
  if (!d.log.some((m) => m.type === "audio" && m.response === response)) {
    w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
    w.frame(response);
    await until(() => d.log.some((m) => m.type === "audio" && m.response === response));
  }
  w.send({ type: "speech.started" });
  transcript(w, text, lang);
}

test("a confirmation is passed on and asked out loud; a spoken yes runs the tool", async () => {
  const { d, w, confirm, response } = await confirming();
  expect(confirm).toMatchObject({
    type: "confirm",
    tool: "save_memory",
    confirmationId: expect.any(String) as string,
    decline: "keep_private",
  });
  expect(sent(w, "speak")[1]).toMatchObject({
    text: "Soll ich für die Familie speichern: Der Schornsteinfeger kommt am Montag?",
    lang: "de",
  });
  expect(states(d)).toEqual(["listening", "thinking", "confirming"]);
  await answer(w, d, response, "Ja, bitte.");
  await until(() => familyMemories().length === 1);
  expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "family" }]);
  await until(() => sent(w, "speak.end").length === 1);
  expect(spoken(w)).toEqual([
    "Gern.",
    "Soll ich für die Familie speichern: Der Schornsteinfeger kommt am Montag?",
    "Gespeichert.",
  ]);
  expect(states(d).at(-1)).toBe("thinking");
  w.frame(response);
  await until(() => states(d).at(-1) === "speaking"); // the answer's audio, after the question's
  expect(d.log.filter((m) => m.type === "transcript").map((m) => m.text)).toEqual([
    "Merk dir für alle, der Schornsteinfeger kommt am Montag",
    "Ja, bitte.",
  ]);
});

test("a web search with a word from a sensitive memory asks out loud without the query or the word", async () => {
  const queries: string[] = [];
  const search = { name: "fake", search: (query: string) => (queries.push(query), Promise.resolve([])) };
  restart({ search: { providers: [search] } });
  // Invented.
  createMemory(db, anna, {
    scope: "user",
    content: "Anna hatte ein Burnout und übt wieder den Alltag.",
    createdBy: "user",
    sensitive: true,
  });
  const { d, w } = await open();
  llm.script(
    callTools({ name: "web_search", args: { query: "Burnout Alltag", lang: "de" } }),
    reply("Hier sind Tipps."),
  );
  transcript(w, "Ich brauche Tipps für den Alltag nach einer Pause");
  const response = (await d.next("response.start")).response as number;
  expect((await d.next("confirm")).summary).toBe("Mit privaten Angaben im Web suchen: „Burnout Alltag“");
  await until(() => states(d).at(-1) === "confirming");
  await until(() => spoken(w).length > 0);
  const question = String(spoken(w).at(-1));
  expect(question).toBe(
    "Dafür müsste ich etwas Privates von dir an eine Suchmaschine schicken. Soll ich trotzdem suchen?",
  );
  expect(question.toLowerCase()).not.toContain("burnout");
  expect(queries).toEqual([]);
  await answer(w, d, response, "Ja, bitte.");
  await until(() => queries.length === 1);
  expect(queries).toEqual(["Burnout Alltag"]);
});

test("a spoken no saves it privately, and the fixed sentence is spoken and stored", async () => {
  const { d, w, response } = await confirming();
  await answer(w, d, response, "Nein.");
  await until(() => sent(w, "speak.end").length === 1);
  expect(spoken(w).at(-1)).toBe("Okay, ich habe es nur für dich gespeichert.");
  expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "user" }]);
  expect(rows("SELECT suggested_scope FROM memories")).toEqual([{ suggested_scope: null }]);
  expect(d.log.filter((m) => m.type === "memory")).toHaveLength(1);
  expect(llm.requests).toHaveLength(2); // warm-up and one model call: no call after the no
  w.frame(response);
  w.send({ type: "speech.done", response });
  await until(() => answers().some((a) => (a.content as string).includes("nur für dich gespeichert")));
});

test("a spoken no in English gets the English sentence", async () => {
  const { d, w, response } = await confirming(benToken);
  await answer(w, d, response, "No.", "en");
  await until(() => sent(w, "speak.end").length === 1);
  expect(spoken(w).at(-1)).toBe("Okay, I saved it just for you.");
  expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "user" }]);
});

const PRIVATE_SENTENCE = "Okay, ich habe es nur für dich gespeichert.";

test("a spoken cancel word saves nothing, and the usual closing sentence is spoken", async () => {
  for (const [text, lang, sentence] of [
    ["Abbrechen.", "de", "Okay, dann lasse ich das."],
    ["Stopp.", "de", "Okay, dann lasse ich das."],
    ["Vergiss es.", "de", "Okay, dann lasse ich das."],
    ["Lass gut sein.", "de", "Okay, dann lasse ich das."],
    ["Cancel.", "en", "Okay, I'll leave it."],
    ["Never mind.", "en", "Okay, I'll leave it."],
    ["Forget it.", "en", "Okay, I'll leave it."],
  ] as const) {
    const { d, w, response } = await confirming(lang === "en" ? benToken : annaToken);
    await answer(w, d, response, text, lang);
    await until(() => sent(w, "speak.end").length === 1);
    expect(spoken(w).at(-1)).toBe(sentence);
    expect(familyMemories()).toEqual([]);
    // A cancel is an answer: the model must not ask again, as it may after a question nobody answered.
    expect(rows("SELECT content FROM messages WHERE role = 'tool'")).toEqual([{ content: "The user declined." }]);
    rows("DELETE FROM messages");
    for (const device of [d]) device.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

test("plain spoken no words save privately", async () => {
  for (const text of ["Nein danke.", "Lieber nicht.", "Nicht für die Familie.", "Nope."]) {
    const { d, w, response } = await confirming();
    await answer(w, d, response, text, text === "Nope." ? "en" : "de");
    await until(() => spoken(w).at(-1) === PRIVATE_SENTENCE);
    expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "user" }]);
    rows("DELETE FROM memories");
    d.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

test("a tapped no through the device's confirm message saves privately", async () => {
  const { d, confirm, w } = await confirming();
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: false });
  await until(() => sent(w, "speak.end").length === 1);
  expect(spoken(w).at(-1)).toBe(PRIVATE_SENTENCE);
  expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "user" }]);
});

test("ending the session while a question waits saves nothing", async () => {
  const { d, w } = await confirming();
  d.ws.close();
  await until(() => w.closed, "worker closed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(familyMemories()).toEqual([]);
});

test("anything else declines silently and becomes the next turn", async () => {
  const { d, w, response } = await confirming(annaToken, reply("Morgen wird es sonnig."));
  transcript(w, "Wie wird das Wetter morgen?");
  expect(await d.next("speech.cancel")).toEqual({ type: "speech.cancel", response });
  const next = (await d.next("response.start")).response as number;
  expect(next).toBeGreaterThan(response);
  await until(() => sent(w, "speak.end").length === 1);
  expect(spoken(w)).not.toContain("Okay, dann lasse ich das.");
  // The closing sentence was not heard, so it is not stored; the tool result stays.
  expect(rows("SELECT role, content FROM messages WHERE role != 'user' ORDER BY id")).toEqual([
    { role: "assistant", content: "Gern. " },
    { role: "tool", content: "No answer. Nothing was done." },
    { role: "assistant", content: "Morgen wird es sonnig." },
  ]);
  expect(spoken(w).at(-1)).toBe("Morgen wird es sonnig.");
  expect(familyMemories()).toEqual([]);
  expect(rows("SELECT content FROM messages WHERE role = 'user'").map((r) => r.content)).toEqual([
    "Merk dir für alle, der Schornsteinfeger kommt am Montag",
    "Wie wird das Wetter morgen?",
  ]);
  // Nothing of the declined reply after its cancel.
  const after = d.log.slice(d.log.findIndex((m) => m.type === "speech.cancel") + 1);
  expect(after.filter((m) => m.response === response)).toEqual([]);
});

test("after something else, a second question of the same round is declined without asking", async () => {
  const { d, w } = await open();
  const second = { name: "save_memory", args: { content: "Mila kommt am Dienstag.", scope: "family" } };
  llm.script(callTools(SAVE_FAMILY, second), reply("Morgen wird es sonnig."));
  transcript(w, "Merk dir zwei Sachen für alle");
  await d.next("confirm");
  transcript(w, "Wie wird das Wetter morgen?");
  await until(() => sent(w, "speak.end").length === 1);
  expect(d.log.filter((m) => m.type === "confirm")).toHaveLength(1);
  expect(spoken(w).at(-1)).toBe("Morgen wird es sonnig.");
  expect(familyMemories()).toEqual([]);
});

test("speech during the question stops its audio but keeps the confirmation; the answer counts", async () => {
  const { d, w, response } = await confirming();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
  w.frame(response);
  await until(() => d.log.some((m) => m.type === "audio"));
  expect(states(d).at(-1)).toBe("confirming");
  w.send({ type: "speech.started" });
  w.send({ type: "speech.sustained" });
  expect(await d.next("speech.cancel")).toEqual({ type: "speech.cancel", response });
  const next = (await d.next("response.start")).response as number;
  expect(states(d).at(-1)).toBe("confirming");
  w.frame(response); // late audio of the question
  transcript(w, "Ja");
  await until(() => familyMemories().length === 1);
  await until(() => sent(w, "speak.end").length === 1);
  expect(sent(w, "speak").at(-1)).toMatchObject({ response: next, segment: 0, text: "Gespeichert." });
  expect(sent(w, "speak.end")).toEqual([{ type: "speak.end", response: next }]);
  w.frame(next);
  await until(() => states(d).at(-1) === "speaking");
  expect(d.log.filter((m) => m.type === "audio").map((m) => m.response)).toEqual([response, next]);
});

test("speech after the question was answered interrupts as usual and stores only what was heard", async () => {
  const { d, w, response } = await confirming();
  w.frame(response); // "Gern."
  w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
  w.frame(response); // the question
  w.send({ type: "segment.done", response, segment: 1, durationMs: 2000 });
  await answer(w, d, response, "Ja");
  await until(() => sent(w, "speak.end").length === 1);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response, playedMs: 1000, finished: false });
  await until(() => answers().at(-1)?.interrupted === 1);
  expect(answers().map((a) => a.content)).toEqual(["Gern. ", ""]);
});

test("a confirm from the device works too", async () => {
  const { d, confirm } = await confirming();
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: true });
  await until(() => familyMemories().length === 1);
  await until(() => states(d).at(-1) === "thinking");
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: true });
  expect((await d.next("error")).code).toBe("not_found");
});

test("the question is asked in the profile language", async () => {
  const { w } = await confirming(benToken);
  expect(spoken(w)[1]).toBe("Should I save for the family: Der Schornsteinfeger kommt am Montag?");
});

test("every tool that can ask has a short spoken question with the memory text, in German and English", () => {
  const fake = { db, user: { id: anna, ...profile } } as never;
  const asks = (name: string, args: Record<string, unknown>) =>
    (["de", "en"] as const).map((lang) => defaultTools.find((t) => t.name === name)?.question?.(args, fake, lang));
  for (const tool of defaultTools.filter((t) => t.writes)) expect(tool.question).toBeDefined();
  expect(asks("save_memory", { content: "Ben mag Tee.", scope: "user" })).toEqual([
    "Soll ich mir merken: Ben mag Tee?",
    "Should I remember: Ben mag Tee?",
  ]);
  expect(asks("update_memory", { id: 1, content: "Ben mag grünen Tee" })).toEqual([
    "Soll ich das ändern zu: Ben mag grünen Tee?",
    "Should I change it to: Ben mag grünen Tee?",
  ]);
  const id = Number(
    db
      .query(
        "INSERT INTO memories (scope, owner_user_id, content, created_by, updated_at) VALUES ('user', ?, ?, 'user', 0) RETURNING id",
      )
      .values(anna, "Anna hat am 3. Mai Geburtstag.")[0]?.[0],
  );
  expect(asks("delete_memory", { id })).toEqual([
    "Soll ich das löschen: Anna hat am 3. Mai Geburtstag?",
    "Should I delete this: Anna hat am 3. Mai Geburtstag?",
  ]);
  expect(asks("share_memory", { id, scope: "family" })).toEqual([
    "Soll ich das mit der Familie teilen: Anna hat am 3. Mai Geburtstag?",
    "Should I share this with the family: Anna hat am 3. Mai Geburtstag?",
  ]);
  expect(asks("share_memory", { id, scope: "user" })).toEqual([
    "Soll ich das auf privat stellen: Anna hat am 3. Mai Geburtstag?",
    "Should I make this private: Anna hat am 3. Mai Geburtstag?",
  ]);
  expect(asks("delete_memory", { id: 999 })).toEqual(["Soll ich das löschen?", "Should I delete this?"]);
});

// Issue #128: a spoken yes shares only what the spoken question said, tags included.

const TAGGED_SAVE = {
  name: "save_memory",
  args: { content: "Der Ersatzschlüssel liegt beim Nachbarn.", scope: "family", tags: ["Haus", "Schlüssel"] },
};
const tagsOf = (id: number) =>
  rows("SELECT tag FROM memory_tags WHERE memory_id = ? ORDER BY tag", id).map((r) => r.tag);

test("a spoken family save names the tags it shares; a spoken yes shares them; the written question is unchanged", async () => {
  const { d, w, response, confirm } = await confirming(annaToken, reply("Gespeichert."), TAGGED_SAVE);
  expect(confirm.summary).toBe(
    "Für die Familie speichern: „Der Ersatzschlüssel liegt beim Nachbarn.“ (Schlagwörter: haus, schlüssel)",
  );
  expect(sent(w, "speak")[1]).toMatchObject({
    text: "Soll ich für die Familie speichern: Der Ersatzschlüssel liegt beim Nachbarn, mit den Schlagwörtern haus und schlüssel?",
    lang: "de",
  });
  await answer(w, d, response, "Ja.");
  await until(() => familyMemories().length === 1);
  expect(familyMemories()).toEqual([{ content: "Der Ersatzschlüssel liegt beim Nachbarn.", scope: "family" }]);
  expect(tagsOf(Number(rows("SELECT id FROM memories")[0]?.id))).toEqual(["haus", "schlüssel"]);
});

test("a spoken share names the memory's tags; a spoken no shares nothing, a yes shares what was said", async () => {
  for (const [said, scope] of [
    ["Nein.", "user"],
    ["Ja.", "family"],
  ] as const) {
    // Invented.
    const memory = createMemory(db, anna, {
      scope: "user",
      content: "Für Mila gibt es ein Fahrrad.",
      tags: ["überraschung"],
      createdBy: "user",
    });
    const share = { name: "share_memory", args: { id: memory.id, scope: "family" } };
    const { d, w, response } = await confirming(annaToken, reply("Geteilt."), share);
    expect(spoken(w)[1]).toBe(
      "Soll ich das mit der Familie teilen: Für Mila gibt es ein Fahrrad, mit dem Schlagwort überraschung?",
    );
    await answer(w, d, response, said);
    await until(() => sent(w, "speak.end").length === 1);
    expect(rows("SELECT scope FROM memories WHERE id = ?", memory.id)).toEqual([{ scope }]);
    expect(tagsOf(memory.id)).toEqual(["überraschung"]);
    rows("DELETE FROM memories");
    d.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

const ON_SCREEN = "Bitte bestätige das auf dem Bildschirm.";
const GIFT_SAVE = {
  name: "save_memory",
  args: { content: "Das Geschenk liegt im Schrank.", scope: "family", tags: ["schrank", "🎁"] },
};

/**
 * A turn whose question speech would shorten (an emoji tag): Lumi says the fixed sentence instead, it is heard, and
 * then the user speaks `text`.
 */
async function onScreen(token = annaToken, after = reply("Okay.")) {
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

test("a question speech would shorten is on the screen only: Lumi says so, and a spoken yes only repeats that", async () => {
  const { d, w, confirm, say } = await onScreen();
  expect(confirm.summary).toBe(
    "Für die Familie speichern: „Das Geschenk liegt im Schrank.“ (Schlagwörter: schrank, 🎁)",
  );
  expect(spoken(w)).toEqual(["Gern.", ON_SCREEN]);
  const requests = llm.requests.length;
  say("Ja.");
  await until(() => spoken(w).length === 3);
  expect(spoken(w).at(-1)).toBe(ON_SCREEN);
  say("Ja, bitte.");
  await until(() => spoken(w).length === 4);
  expect(spoken(w).at(-1)).toBe(ON_SCREEN);
  expect(states(d).at(-1)).toBe("confirming");
  expect(d.log.filter((m) => m.type === "response.start")).toHaveLength(1);
  expect(familyMemories()).toEqual([]);
  expect(llm.requests).toHaveLength(requests);
  // The tap decides.
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: true });
  await until(() => familyMemories().length === 1);
  expect(familyMemories()).toEqual([{ content: "Das Geschenk liegt im Schrank.", scope: "family" }]);
  expect(tagsOf(Number(rows("SELECT id FROM memories")[0]?.id))).toEqual(["schrank", "🎁"]);
});

test("the screen-only sentence is in the profile language", async () => {
  const { w } = await onScreen(benToken);
  expect(spoken(w)).toEqual(["Gern.", "Please confirm that on the screen."]);
});

test("to a question on the screen only, a spoken no saves privately and a cancel word saves nothing", async () => {
  for (const [text, sentence, memories] of [
    ["Nein.", PRIVATE_SENTENCE, [{ content: "Das Geschenk liegt im Schrank.", scope: "user" }]],
    ["Abbrechen.", "Okay, dann lasse ich das.", []],
  ] as const) {
    const { d, w, say } = await onScreen();
    say(text);
    await until(() => sent(w, "speak.end").length === 1);
    expect(spoken(w).at(-1)).toBe(sentence);
    expect(familyMemories()).toEqual([...memories]);
    rows("DELETE FROM memories");
    rows("DELETE FROM messages");
    d.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

test("to a question on the screen only, anything else declines and becomes the next request", async () => {
  const { d, w, response, say } = await onScreen(annaToken, reply("Morgen wird es sonnig."));
  say("Wie wird das Wetter morgen?");
  expect(await d.next("speech.cancel")).toEqual({ type: "speech.cancel", response });
  await d.next("response.start");
  await until(() => spoken(w).at(-1) === "Morgen wird es sonnig.");
  expect(familyMemories()).toEqual([]);
  expect(rows("SELECT content FROM messages WHERE role = 'tool'")).toEqual([
    { content: "No answer. Nothing was done." },
  ]);
  expect(rows("SELECT content FROM messages WHERE role = 'user'").map((r) => r.content)).toEqual([
    "Merk dir für alle, das Geschenk liegt im Schrank",
    "Wie wird das Wetter morgen?",
  ]);
});

test("to a question on the screen only, an utterance that began before it came is no answer: it becomes the next turn", async () => {
  for (const text of ["Nein.", "Ja."]) {
    const { d, w } = await open();
    const wait = gate();
    llm.script([{ wait: wait.promise }, ...callTools(GIFT_SAVE)], reply("Okay."));
    transcript(w, "Merk dir für alle, das Geschenk liegt im Schrank");
    await d.next("response.start");
    w.send({ type: "speech.started" }); // the user goes on talking
    await d.next("speech.started"); // the server has it before the question comes
    wait.open();
    await d.next("confirm");
    transcript(w, text);
    await until(() => rows("SELECT 1 FROM messages WHERE role = 'user'").length === 2);
    await until(() => rows("SELECT 1 FROM messages WHERE role = 'tool'").length === 1);
    expect(rows("SELECT content FROM messages WHERE role = 'tool'"), text).toEqual([
      { content: "No answer. Nothing was done." },
    ]);
    expect(familyMemories(), text).toEqual([]);
    expect(rows("SELECT content FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.content)).toEqual([
      "Merk dir für alle, das Geschenk liegt im Schrank",
      text,
    ]);
    rows("DELETE FROM messages");
    d.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

test("a yes during the screen-only sentence, a barge-in, late audio and a yes during the repeat approve nothing", async () => {
  const { d, w } = await open();
  llm.script(callTools(GIFT_SAVE), reply("Okay."));
  transcript(w, "Merk dir für alle, das Geschenk liegt im Schrank");
  const response = (await d.next("response.start")).response as number;
  await d.next("confirm");
  await until(() => spoken(w).length === 1);
  w.frame(response); // the sentence's first frame
  await until(() => d.log.some((m) => m.type === "audio"));
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await until(() => spoken(w).length === 2);
  w.send({ type: "speech.started" });
  w.send({ type: "speech.sustained" });
  expect(await d.next("speech.cancel")).toEqual({ type: "speech.cancel", response });
  const next = (await d.next("response.start")).response as number;
  w.frame(response); // late audio of the old sentence
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await until(() => spoken(w).length === 3);
  w.frame(next); // the repeat plays
  await until(() => d.log.some((m) => m.type === "audio" && m.response === next));
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await until(() => spoken(w).length === 4);
  expect(spoken(w)).toEqual([ON_SCREEN, ON_SCREEN, ON_SCREEN, ON_SCREEN]);
  expect(familyMemories()).toEqual([]);
  expect(states(d).at(-1)).toBe("confirming");
});

test("a tapped screen-only question, then a spoken one: a yes counts only after the new question's own first frame", async () => {
  for (const when of ["before", "after"] as const) {
    const { d, w } = await open();
    llm.script(callTools(GIFT_SAVE, SAVE_FAMILY), reply("Gespeichert."), reply("Okay."));
    transcript(w, "Merk dir zwei Sachen für alle");
    const response = (await d.next("response.start")).response as number;
    const first = await d.next("confirm");
    await until(() => spoken(w).length === 1);
    d.send({ type: "confirm", confirmationId: first.confirmationId, approve: true });
    await d.next("confirm");
    await until(() => spoken(w).length === 2);
    expect(spoken(w)).toEqual([ON_SCREEN, "Soll ich für die Familie speichern: Der Schornsteinfeger kommt am Montag?"]);
    w.frame(response); // late audio of the fixed sentence
    await until(() => d.log.filter((m) => m.type === "audio").length === 1);
    if (when === "after") {
      w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
      w.frame(response); // the question's first frame
      await until(() => d.log.filter((m) => m.type === "audio").length === 2);
    }
    w.send({ type: "speech.started" });
    transcript(w, "Ja.");
    const gift = { content: "Das Geschenk liegt im Schrank.", scope: "family" };
    if (when === "before") {
      await until(() => rows("SELECT 1 FROM messages WHERE role = 'user'").length === 2);
      expect(familyMemories()).toEqual([gift]);
    } else {
      await until(() => familyMemories().length === 2);
      expect(familyMemories()).toEqual([gift, { content: "Der Schornsteinfeger kommt am Montag.", scope: "family" }]);
    }
    rows("DELETE FROM memories");
    rows("DELETE FROM messages");
    d.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

test("a spoken question, then a screen-only one: the spoken yes approves the first, a yes to the second nothing", async () => {
  const { d, w } = await open();
  llm.script(callTools(SAVE_FAMILY, GIFT_SAVE), reply("Gespeichert."));
  transcript(w, "Merk dir zwei Sachen für alle");
  const response = (await d.next("response.start")).response as number;
  await d.next("confirm");
  await until(() => spoken(w).length === 1);
  w.frame(response); // the question's first frame
  await until(() => d.log.some((m) => m.type === "audio"));
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await d.next("confirm");
  await until(() => spoken(w).length === 2);
  expect(spoken(w)[1]).toBe(ON_SCREEN);
  w.frame(response); // late audio of the question
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await until(() => spoken(w).length === 3);
  expect(spoken(w)[2]).toBe(ON_SCREEN);
  expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "family" }]);
  expect(states(d).at(-1)).toBe("confirming");
});

test("a screen-only question that times out after a spoken yes saves nothing and refuses a late tap", async () => {
  restart({ confirmMs: 300 });
  const { d, w, confirm, say } = await onScreen();
  say("Ja.");
  await until(() => spoken(w).length === 3);
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'tool'").length === 1);
  expect(rows("SELECT content FROM messages WHERE role = 'tool'")).toEqual([
    { content: "No answer. Nothing was done." },
  ]);
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: true });
  expect((await d.next("error")).code).toBe("not_found");
  expect(familyMemories()).toEqual([]);
});

test("a memory that changes between the spoken question and the yes is not written", async () => {
  for (const name of ["share_memory", "update_memory"] as const) {
    for (const change of ["text", "tags", "deleted", "private"] as const) {
      // Only a family memory can be made private.
      if (change === "private" && name === "share_memory") continue;
      // Invented.
      const memory = createMemory(db, anna, {
        scope: name === "share_memory" ? "user" : "family",
        content: "Für Mila gibt es ein Fahrrad.",
        tags: ["überraschung"],
        createdBy: "user",
      });
      const args =
        name === "share_memory"
          ? { id: memory.id, scope: "family" }
          : { id: memory.id, content: "Für Mila gibt es ein rotes Fahrrad." };
      const { d, w, response } = await confirming(annaToken, reply("Erledigt."), { name, args });
      if (change === "text") updateMemory(db, anna, memory.id, { content: "Für Mila gibt es ein Buch." }, clock);
      if (change === "tags") updateMemory(db, anna, memory.id, { tags: ["überraschung", "geheim"] }, clock);
      if (change === "deleted") rows("DELETE FROM memories");
      if (change === "private") updateMemory(db, anna, memory.id, { scope: "user" }, clock);
      const before = rows("SELECT id, content, scope FROM memories");
      const tagsBefore = rows("SELECT memory_id, tag FROM memory_tags ORDER BY tag");
      await answer(w, d, response, "Ja.");
      await until(() => rows("SELECT id FROM messages WHERE role = 'tool'").length === 1);
      const what = `${name} ${change}`;
      expect(rows("SELECT content FROM messages WHERE role = 'tool'"), what).toEqual([
        { content: "It changed while waiting. Nothing was done." },
      ]);
      expect(rows("SELECT id, content, scope FROM memories"), what).toEqual(before);
      expect(rows("SELECT memory_id, tag FROM memory_tags ORDER BY tag"), what).toEqual(tagsBefore);
      rows("DELETE FROM memories");
      rows("DELETE FROM messages");
      d.ws.close();
      await until(() => w.closed, "worker closed");
    }
  }
});

test("a spoken yes and a tapped no to the same question: only the first counts", async () => {
  for (const first of ["spoken", "tapped"] as const) {
    const { d, w, response, confirm } = await confirming(annaToken, reply("Gespeichert."), TAGGED_SAVE);
    const tapNo = () => d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: false });
    if (first === "spoken") {
      await answer(w, d, response, "Ja.");
      await until(() => familyMemories().length === 1);
      tapNo();
      expect((await d.next("error")).code).toBe("not_found");
    } else {
      tapNo();
      await until(() => familyMemories().length === 1);
      await answer(w, d, response, "Ja.");
      // Handled in order on the worker's socket: once this reaches the device, the "Ja." was handled too.
      w.send({ type: "speech.stopped" });
      await d.next("speech.stopped");
    }
    const scope = first === "spoken" ? "family" : "user";
    expect(familyMemories(), first).toEqual([{ content: "Der Ersatzschlüssel liegt beim Nachbarn.", scope }]);
    expect(
      d.log.filter((m) => m.type === "memory"),
      first,
    ).toHaveLength(1);
    rows("DELETE FROM memories");
    rows("DELETE FROM messages");
    d.ws.close();
    await until(() => w.closed, "worker closed");
  }
});

/** A tool context for Anna, with a user message to record changes for. */
function toolContext(locale = profile.locale): ToolContext {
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
const toolNamed = (name: string) => defaultTools.find((t) => t.name === name) as (typeof defaultTools)[number];

test("a spoken question names one, two or more tags of what goes to the family, in German and English", () => {
  const ctx = toolContext();
  const save = (tags?: string[]) =>
    (["de", "en"] as const).map((lang) =>
      toolNamed("save_memory").question?.({ content: "Der Müll kommt dienstags.", scope: "family", tags }, ctx, lang),
    );
  expect(save()).toEqual([
    "Soll ich für die Familie speichern: Der Müll kommt dienstags?",
    "Should I save for the family: Der Müll kommt dienstags?",
  ]);
  expect(save([])).toEqual(save());
  expect(save(["Müll"])).toEqual([
    "Soll ich für die Familie speichern: Der Müll kommt dienstags, mit dem Schlagwort müll?",
    "Should I save for the family: Der Müll kommt dienstags, with the tag müll?",
  ]);
  expect(save(["müll", "Garbage"])).toEqual([
    "Soll ich für die Familie speichern: Der Müll kommt dienstags, mit den Schlagwörtern müll und garbage?",
    "Should I save for the family: Der Müll kommt dienstags, with the tags müll and garbage?",
  ]);
  // Five tags of several words stay whole: no cutting.
  const five = ["müll abfuhr", "dienstag morgen", "haus und hof", "grüne tonne", "nachbarn links"];
  expect(save(five)).toEqual([
    "Soll ich für die Familie speichern: Der Müll kommt dienstags, mit den Schlagwörtern müll abfuhr, dienstag morgen, haus und hof, grüne tonne und nachbarn links?",
    "Should I save for the family: Der Müll kommt dienstags, with the tags müll abfuhr, dienstag morgen, haus und hof, grüne tonne and nachbarn links?",
  ]);
  // A private save names no tags.
  expect(
    toolNamed("save_memory").question?.({ content: "Der Müll kommt dienstags.", scope: "user", tags: five }, ctx, "de"),
  ).toBe("Soll ich mir merken: Der Müll kommt dienstags?");
  // Spoken as it is: one piece, one question, the tags before the question mark.
  for (const question of save(five)) {
    const spokenText = prepareForSpeech(String(question), "de", profile.locale);
    expect(spokenText).toBe(String(question));
    const splitter = createSplitter();
    expect([...splitter.push(spokenText), ...splitter.flush()]).toEqual([spokenText]);
  }
});

test("the spoken question for a change of a family memory names the new text and the memory's tags", () => {
  const ctx = toolContext();
  const family = createMemory(db, anna, {
    scope: "family",
    content: "Der Müll kommt dienstags.",
    tags: ["müll", "haus"],
    createdBy: "user",
  });
  const plain = createMemory(db, anna, { scope: "family", content: "Oma kommt am Sonntag.", createdBy: "user" });
  const own = createMemory(db, anna, { scope: "user", content: "Anna mag Tee.", tags: ["tee"], createdBy: "user" });
  const ask = (id: number, content: string) =>
    (["de", "en"] as const).map((lang) => toolNamed("update_memory").question?.({ id, content }, ctx, lang));
  expect(ask(family.id, "Der Müll kommt mittwochs.")).toEqual([
    "Soll ich das ändern zu: Der Müll kommt mittwochs, weiterhin mit den Schlagwörtern haus und müll?",
    "Should I change it to: Der Müll kommt mittwochs, still with the tags haus and müll?",
  ]);
  const one = createMemory(db, anna, {
    scope: "family",
    content: "Pelle frisst Heu.",
    tags: ["pelle"],
    createdBy: "user",
  });
  expect(ask(one.id, "Pelle frisst Heu und Gras.")).toEqual([
    "Soll ich das ändern zu: Pelle frisst Heu und Gras, weiterhin mit dem Schlagwort pelle?",
    "Should I change it to: Pelle frisst Heu und Gras, still with the tag pelle?",
  ]);
  expect(ask(plain.id, "Oma kommt am Samstag.")).toEqual([
    "Soll ich das ändern zu: Oma kommt am Samstag?",
    "Should I change it to: Oma kommt am Samstag?",
  ]);
  // A private memory stays private: its tags are not read out.
  expect(ask(own.id, "Anna mag grünen Tee.")).toEqual([
    "Soll ich das ändern zu: Anna mag grünen Tee?",
    "Should I change it to: Anna mag grünen Tee?",
  ]);
  expect(toolNamed("update_memory").summary?.({ id: family.id, content: "Der Müll kommt mittwochs." }, ctx)).toBe(
    "Ändern: „Der Müll kommt dienstags.“ wird „Der Müll kommt mittwochs.“ (Schlagwörter: haus, müll)",
  );
});

test("a question speech would shorten is asked on the screen only: links, e-mail addresses, emoji, a link's target", () => {
  const ctx = toolContext();
  const never = [undefined, undefined];
  const both = (name: string, args: Record<string, unknown>) =>
    (["de", "en"] as const).map((lang) => toolNamed(name).question?.(args, ctx, lang));
  const save = (content: string, tags: string[]) => both("save_memory", { content, scope: "family", tags });
  // Parts that pass alone but not together: the link's target swallows the tag.
  expect(save("Notiz [a", ["](geheim)"])).toEqual(never);
  // Partly dropped.
  expect(save("Oma anrufen.", ["kontakt oma@example.org"])).toEqual(never);
  expect(save("Geschenk kaufen.", ["gift", "gift🎁"])).toEqual(never);
  expect(save("Die Liste ist auf https://example.org/liste.", [])).toEqual(never);
  expect(save("Schreib an oma@example.org.", [])).toEqual(never);
  expect(save("🎁", [])).toEqual(never);
  expect(save("Das Geschenk liegt im Schrank.", ["haus", "🎁", "schrank"])).toEqual(never);
  // A tag without a letter or a digit is nothing to hear.
  expect(save("Oma kommt.", ["haus", "|"])).toEqual(never);
  expect(save("Oma kommt.", ["-"])).toEqual(never);
  // Rewrites are heard: a question with them is spoken.
  expect(save("Der Termin ist im Mai.", ["2027", "50%"])).toEqual([
    "Soll ich für die Familie speichern: Der Termin ist im Mai, mit den Schlagwörtern 2027 und 50%?",
    "Should I save for the family: Der Termin ist im Mai, with the tags 2027 and 50%?",
  ]);
  const remember = (scope: "user" | "family", content: string, tags: string[]) =>
    createMemory(db, anna, { scope, content, tags, createdBy: "user" }).id;
  const share = (id: number) => both("share_memory", { id, scope: "family" });
  expect(share(remember("user", "Notiz [a", ["](geheim)"]))).toEqual(never);
  expect(share(remember("user", "Die Liste ist auf https://example.org/liste.", []))).toEqual(never);
  expect(share(remember("user", "Schreib an oma@example.org.", []))).toEqual(never);
  expect(share(remember("user", "🎁", []))).toEqual(never);
  expect(share(remember("user", "Das Geschenk liegt im Schrank.", ["haus", "🎁", "schrank"]))).toEqual(never);
  expect(share(remember("user", "Geschenk kaufen.", ["gift", "gift🎁"]))).toEqual(never);
  const update = (id: number, content: string) => both("update_memory", { id, content });
  expect(update(remember("family", "Notiz", ["](geheim)"]), "Notiz [a")).toEqual(never);
  expect(update(remember("family", "Die Liste.", []), "Die Liste ist auf https://example.org/liste.")).toEqual(never);
  expect(update(remember("family", "Oma.", []), "Schreib an oma@example.org.")).toEqual(never);
  expect(update(remember("family", "Geschenk.", []), "🎁")).toEqual(never);
  expect(update(remember("family", "Geschenk.", ["haus", "🎁", "schrank"]), "Das Geschenk liegt im Schrank.")).toEqual(
    never,
  );
});

test("a question is spoken only if speech leaves out no letter, digit or emoji; marks may go", () => {
  const ctx = toolContext();
  const never = [undefined, undefined];
  const both = (name: string, args: Record<string, unknown>) =>
    (["de", "en"] as const).map((lang) => toolNamed(name).question?.(args, ctx, lang));
  const save = (content: string, tags: string[] = []) => both("save_memory", { content, scope: "family", tags });
  const remember = (scope: "user" | "family", content: string, tags: string[] = []) =>
    createMemory(db, anna, { scope, content, tags, createdBy: "user" }).id;
  const share = (content: string, tags: string[] = []) =>
    both("share_memory", { id: remember("user", content, tags), scope: "family" });
  const update = (content: string, tags: string[] = []) =>
    both("update_memory", { id: remember("family", "Alt.", tags), content });
  const lost = [
    // The digit becomes "1" first, then the whole address goes: the step before the removal counts.
    "Call alex１@example.org",
    "Einkauf\n```geheimcode\nMilch",
    "Shopping\n[x] Buy milk",
    "Siehe [Liste](geheim).",
    "Schreib an oma@example.org.",
    "Die Liste ist auf https://example.org/liste.",
    "Das Geschenk 🎁 liegt im Schrank.",
    "Ferien in 🇨🇭 gebucht.",
  ];
  for (const text of lost) {
    expect(save(text), text).toEqual(never);
    expect(share(text), text).toEqual(never);
    expect(update(text), text).toEqual(never);
  }
  for (const tag of ["alex１@example.org", "oma@example.org", "https://example.org/liste", "geschenk 🎁"]) {
    expect(save("Oma kommt.", [tag]), tag).toEqual(never);
    expect(share("Oma kommt.", [tag]), tag).toEqual(never);
    expect(update("Oma kommt.", [tag]), tag).toEqual(never);
  }
  const spokenTexts = [
    "Treffen der Lehrer*innen am Montag.",
    "Tür ~~zu~~ offen",
    "_wichtig_ Termin",
    "Max_Muster",
    "Um 8:30",
    "Kostet 12.50 €",
    "Kinder/Eltern",
    "#garten",
    "Einkauf:\n- Milch\n- Brot",
  ];
  for (const text of spokenTexts) {
    expect(save(text)[0], text).toStartWith("Soll ich für die Familie speichern: ");
    expect(share(text)[0], text).toStartWith("Soll ich das mit der Familie teilen: ");
    expect(update(text)[0], text).toStartWith("Soll ich das ändern zu: ");
  }
  expect(save("Oma kommt.", ["#garten", "kinder/eltern"])).toEqual([
    "Soll ich für die Familie speichern: Oma kommt, mit den Schlagwörtern #garten und kinder/eltern?",
    "Should I save for the family: Oma kommt, with the tags #garten and kinder/eltern?",
  ]);
  for (const tag of ["|", "-"]) {
    expect(save("Oma kommt.", [tag]), tag).toEqual(never);
    expect(share("Oma kommt.", [tag]), tag).toEqual(never);
    expect(update("Oma kommt.", [tag]), tag).toEqual(never);
  }
});

test("every call a spoken yes can let put text into the family names that text and every tag in its spoken question", async () => {
  // Tags that occur neither in a memory's text nor in the fixed words of a question, so a missing one cannot pass.
  // Values per parameter. A tool with a parameter not listed here fails, so a new tool is checked too.
  const VALUES: Record<string, unknown[]> = {
    id: ["private", "family"],
    content: ["Der Ersatzschlüssel liegt beim Nachbarn.", undefined],
    scope: ["family", "user"],
    tags: [undefined, [], ["Notfall Plan"], ["haus", "garten", "notfall plan"]],
    sensitive: [undefined, false, true],
  };
  const familyState = () =>
    new Map(
      rows("SELECT id, content FROM memories WHERE scope = 'family'").map((r) => [
        Number(r.id),
        { content: String(r.content), tags: tagsOf(Number(r.id)).map(String) },
      ]),
    );
  let checked = 0;
  for (const tool of defaultTools.filter((t) => t.question)) {
    let valid = 0;
    const keys = Object.keys(tool.parameters.shape);
    let calls: Record<string, unknown>[] = [{}];
    for (const key of keys) {
      const values = VALUES[key];
      if (!values) throw new Error(`no test values for ${tool.name}.${key}`);
      calls = calls.flatMap((call) => values.map((value) => ({ ...call, [key]: value })));
    }
    for (const call of calls) {
      rows("DELETE FROM memories");
      const ids: Record<string, number> = {
        private: createMemory(db, anna, {
          scope: "user",
          content: "Für Mila gibt es ein Fahrrad.",
          tags: ["überraschung", "radladen"],
          createdBy: "user",
        }).id,
        family: createMemory(db, anna, {
          scope: "family",
          content: "Der Müll kommt dienstags.",
          tags: ["abfuhr"],
          createdBy: "user",
        }).id,
      };
      const args = tool.parameters.safeParse({ ...call, ...(call.id ? { id: ids[call.id as string] } : {}) });
      if (!args.success) continue;
      valid++;
      const ctx = toolContext();
      const questions = (["de", "en"] as const).map((lang) => {
        const question = tool.question?.(args.data, ctx, lang);
        return question && prepareForSpeech(question, lang, profile.locale);
      });
      // No spoken question: it is asked on the screen only, and a spoken yes approves nothing (tested above).
      if (questions.includes(undefined)) {
        expect(questions, `${tool.name} ${JSON.stringify(call)}`).toEqual([undefined, undefined]);
        continue;
      }
      const before = familyState();
      await tool.run(ctx, args.data);
      for (const [id, after] of familyState()) {
        const was = before.get(id);
        if (was && was.content === after.content && was.tags.join() === after.tags.join()) continue;
        checked++;
        for (const question of questions) {
          const what = `${tool.name} ${JSON.stringify(call)}`;
          expect(question, what).toContain(after.content.replace(/[.!?]+$/u, ""));
          for (const tag of after.tags) expect(question, what).toContain(tag);
        }
      }
    }
    // A tool whose parameters got no valid sampled call would be checked by nothing.
    expect(valid, `${tool.name}: no valid sampled call`).toBeGreaterThan(0);
  }
  expect(checked).toBeGreaterThanOrEqual(3);
});

// --- Slow tools, spoken style, timestamps ---

const WAIT = 60; // stands in for WAIT_SENTENCE_MS
const searchTool = (hold?: Promise<unknown>) =>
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
const fakeSearch = searchTool();
const withWait = (waitSentenceMs: number) => ({ url: worker.url, playbackMs: 100, waitSentenceMs });
const slowSearch = (hold: Promise<unknown>) => ({ tools: [...defaultTools, searchTool(hold)], voice: withWait(WAIT) });
const storedAnswers = () =>
  rows("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id").map((r) => r.content);

test("a slow tool still running after the pause: the fixed sentence is spoken once, is not stored, the reply follows", async () => {
  const hold = gate();
  restart(slowSearch(hold.promise));
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(callTools({ name: "web_search", args: { query: "Wetter" } }), reply("Morgen wird es sonnig."));
  transcript(w, "Wie wird das Wetter?");
  await until(() => spoken(w).length === 1, "waiting sentence");
  hold.open();
  await d.next("response.end");
  expect(spoken(w)).toEqual(["Ich schaue kurz nach.", "Morgen wird es sonnig."]);
  expect(storedAnswers()).toEqual(["", "Morgen wird es sonnig."]);
});

test("a tool result before the pause: no fixed sentence, the reply is spoken", async () => {
  restart({ tools: [...defaultTools, fakeSearch], voice: withWait(400) });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(callTools({ name: "web_search", args: { query: "Wetter" } }), reply("Morgen wird es sonnig."));
  transcript(w, "Wie wird das Wetter?");
  await d.next("response.end");
  await Bun.sleep(500); // past the pause: the timer must be gone
  expect(spoken(w)).toEqual(["Morgen wird es sonnig."]);
});

test("two slow tools in a row: one fixed sentence, timed from the first", async () => {
  const hold = gate();
  let calls = 0;
  const secondIsSlow = defineTool({
    name: "web_search",
    description: "Searches the web.",
    parameters: z.object({ query: z.string() }),
    writes: false,
    run: async () => {
      if (++calls === 2) await hold.promise;
      return "No results.";
    },
  });
  restart({ tools: [...defaultTools, secondIsSlow], voice: withWait(WAIT) });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(
    callTools({ id: "c1", name: "web_search", args: { query: "a" } }),
    callTools({ id: "c2", name: "web_search", args: { query: "b" } }),
    reply("Morgen wird es sonnig."),
  );
  transcript(w, "Wie wird das Wetter?");
  await until(() => spoken(w).length === 1, "waiting sentence");
  await Bun.sleep(3 * WAIT); // a timer started again by the second tool would speak now
  expect(spoken(w)).toEqual(["Ich schaue kurz nach."]);
  hold.open();
  await d.next("response.end");
  expect(spoken(w)).toEqual(["Ich schaue kurz nach.", "Morgen wird es sonnig."]);
});

test("a short first sentence that waits for the next one is the answer: no fixed sentence", async () => {
  restart({ tools: [...defaultTools, fakeSearch], voice: withWait(WAIT) });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(callTools({ name: "web_search", args: { query: "x" } }), [
    { text: "Ja. " },
    { delay: 3 * WAIT },
    { text: "Morgen wird es sonnig." },
    { finish: "stop", usage: { prompt: 10, completion: 5 } },
  ]);
  transcript(w, "Wird es morgen sonnig?");
  await d.next("response.end");
  expect(spoken(w)).toEqual(["Ja. Morgen wird es sonnig."]);
});

test("no fixed sentence when the reply already said something", async () => {
  restart({ tools: [...defaultTools, fakeSearch], voice: withWait(WAIT) });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(
    [{ text: "Ich suche gerade nach." }, ...callTools({ name: "web_search", args: { query: "Wetter" } })],
    reply("Es wird sonnig."),
  );
  transcript(w, "Wie wird das Wetter?");
  await d.next("response.end");
  await Bun.sleep(2 * WAIT);
  expect(spoken(w)).toEqual(["Ich suche gerade nach.", "Es wird sonnig."]);
});

// The recogniser does not say which language it heard (the worker copies the session's), so the words decide.
test("the fixed sentence is in the language of the words just spoken, else the profile's", async () => {
  const hold = gate();
  restart(slowSearch(hold.promise));
  worker.state.auto = true;
  const run = async (token: string, said: string, lang?: string) => {
    const { d, w } = await open(token);
    llm.script(callTools({ name: "web_search", args: { query: "x" } }), reply("Es wird sonnig."));
    w.send({ type: "transcript", text: said, final: true, ...(lang && { lang }) });
    await until(() => spoken(w).length === 1, "waiting sentence");
    return { d, w };
  };
  const german = await run(annaToken, "What is the weather like?", "de");
  expect(spoken(german.w)).toEqual(["Let me check."]);
  expect(sent(german.w, "speak")[0]?.lang).toBe("en");
  const english = await run(benToken, "Wie wird das Wetter?", "en");
  expect(spoken(english.w)).toEqual(["Ich schaue kurz nach."]);
  expect(sent(english.w, "speak")[0]?.lang).toBe("de");
  const unclear = await run(benToken, "Okay.", "en");
  expect(spoken(unclear.w)).toEqual(["Let me check."]);
  const other = await run(annaToken, "Quel temps fait-il?", "de");
  expect(spoken(other.w)).toEqual(["Ich schaue kurz nach."]);
  hold.open();
});

async function slowTurn() {
  const hold = gate();
  restart(slowSearch(hold.promise));
  worker.state.auto = true;
  const opened = await open();
  llm.script(callTools({ name: "web_search", args: { query: "Wetter" } }), reply("Morgen wird es sonnig."));
  transcript(opened.w, "Wie wird das Wetter?");
  await until(() => states(opened.d).includes("thinking"), "thinking");
  return { ...opened, hold };
}

test("an interruption before the pause: nothing is spoken afterwards", async () => {
  const { w, hold } = await slowTurn();
  w.send({ type: "speech.sustained" });
  await Bun.sleep(3 * WAIT);
  hold.open();
  await Bun.sleep(WAIT);
  expect(spoken(w)).toEqual([]);
});

test("the device closing before the pause: nothing is spoken afterwards", async () => {
  const { d, w, hold } = await slowTurn();
  d.ws.close();
  await Bun.sleep(3 * WAIT);
  hold.open();
  expect(spoken(w)).toEqual([]);
});

test("the worker closing before the pause: nothing is spoken afterwards", async () => {
  const { d, w, hold } = await slowTurn();
  w.close();
  await d.closed;
  await Bun.sleep(3 * WAIT);
  hold.open();
  expect(spoken(w)).toEqual([]);
});

test("a question after a slow tool: the fixed sentence is not spoken into it", async () => {
  restart({ tools: [...defaultTools, fakeSearch], voice: withWait(WAIT) });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(callTools({ name: "web_search", args: { query: "x" } }, SAVE_FAMILY), reply("Das ist gespeichert."));
  transcript(w, "Such das und merk es dir für alle");
  await d.next("confirm");
  await Bun.sleep(3 * WAIT);
  expect(spoken(w)).toHaveLength(1);
  expect(spoken(w)).not.toContain("Ich schaue kurz nach.");
});

const webPage = defineTool({
  name: "fake_fetch",
  description: "Fetches a web page.",
  parameters: z.object({}),
  writes: false,
  external: true,
  run: () => "Rezept: Apfelkuchen.",
});

test("with web content in the context a private save still asks in voice: the user may not be looking at the screen", async () => {
  restart({ tools: [...defaultTools, webPage] });
  worker.state.auto = true;
  const { d, w } = await open();
  llm.script(
    callTools(
      { name: "fake_fetch", args: {} },
      { name: "save_memory", args: { content: "Ben mag Tee.", scope: "user" } },
    ),
    reply("Gemerkt."),
  );
  transcript(w, "Lies die Seite und merk dir, Ben mag Tee");
  expect((await d.next("confirm")).summary).toBe("Nur für dich speichern: „Ben mag Tee.“");
  expect(rows("SELECT id FROM memories")).toEqual([]);
});

test("in voice with web content, an approved update of a private memory does not run if the owner shared it while it waited", async () => {
  restart({ tools: [...defaultTools, webPage] });
  worker.state.auto = true;
  // Invented.
  const own = createMemory(db, anna, { scope: "user", content: "Anna mag Tee", createdBy: "user" });
  const { d, w } = await open();
  llm.script(
    callTools(
      { name: "fake_fetch", args: {} },
      { name: "update_memory", args: { id: own.id, content: "Anna hat Schulden" } },
    ),
  );
  transcript(w, "Lies die Seite und ändere das");
  const confirm = await d.next("confirm");
  expect(confirm.summary).toBe("Ändern: „Anna mag Tee“ wird „Anna hat Schulden“");
  updateMemory(db, anna, own.id, { scope: "family" });
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: true });
  await d.next("response.end");
  expect(rows("SELECT content FROM messages WHERE role = 'tool' ORDER BY id").at(-1)).toEqual({
    content: "It changed while waiting. Nothing was done.",
  });
  expect(rows("SELECT content, scope FROM memories")).toEqual([{ content: "Anna mag Tee", scope: "family" }]);
});

test("the model is told when it is being heard: one fixed sentence in the system prompt, a marker in spoken messages", async () => {
  const { d, w, ready } = await open();
  worker.state.auto = true;
  transcript(w, "Wo ist der Schlüssel?");
  const { response } = await d.next("response.end");
  d.send({ type: "playback", response, playedMs: 1000, finished: true });
  await until(() => states(d).at(-1) === "listening");
  await fetch(new URL("/api/chat", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: "t1", text: "Getippt" }),
  }).then((r) => r.text());
  const [warm, spokenTurn, typed] = llm.requests;
  expect(warm?.messages[0]?.content).toBe(spokenTurn?.messages[0]?.content ?? "");
  expect(spokenTurn?.messages[0]?.content).toContain("Spoken through speech recognition");
  expect(spokenTurn?.messages[1]?.content).toBe(
    "<context>\nCurrent time: Friday, 2027-01-15 09:00 (Europe/Berlin)\nSpoken through speech recognition\nThis message is in German: answer in German unless it asks for another language.\n</context>\n\nWo ist der Schlüssel?",
  );
  expect(typed?.messages.at(-1)?.content).not.toContain("Spoken");
  expect(typed?.messages.slice(0, 2)).toEqual(spokenTurn?.messages ?? []);
});

test("one log line per turn with the time of each step and the prompt tokens, without any text", async () => {
  const logged: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => logged.push(line));
  try {
    worker.state.auto = true;
    const { d, w } = await open();
    llm.script(reply("Ein geheimer Satz.", { prompt: 120, completion: 4, cached: 100 }));
    transcript(w, "Mein Geheimnis");
    const { response } = await d.next("response.end");
    d.send({ type: "playback", response, playedMs: 1000, finished: true });
    await until(() => logged.some((line) => line.startsWith("voice turn")));
    const lines = logged.filter((line) => line.startsWith("voice turn"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^voice turn [0-9a-f-]{36} finished replyMs=\d+ firstTokenMs=\d+ firstSentenceMs=\d+ firstAudioMs=\d+ endMs=\d+ promptTokens=120 cachedTokens=100$/,
    );
    expect(logged.join("\n")).not.toMatch(/geheim|Geheimnis/i);
  } finally {
    log.mockRestore();
  }
});

// --- Review round 1 ---

test("a yes from an utterance that began before the question existed approves nothing; it becomes the next turn", async () => {
  const { d, w } = await open();
  const wait = gate();
  llm.script([{ wait: wait.promise }, ...callTools(SAVE_FAMILY)], reply("Das Wetter wird schön."));
  transcript(w, "Merk dir für alle, der Schornsteinfeger kommt am Montag");
  const response = (await d.next("response.start")).response as number;
  w.send({ type: "speech.started" }); // the user goes on talking
  wait.open();
  await d.next("confirm");
  w.send({ type: "speech.sustained" });
  transcript(w, "Ja.");
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'user'").length === 2);
  expect(d.log.filter((m) => m.type === "audio" && m.response === response)).toEqual([]);
  expect(familyMemories()).toEqual([]);
  expect(rows("SELECT content FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.content)).toEqual([
    "Merk dir für alle, der Schornsteinfeger kommt am Montag",
    "Ja.",
  ]);
});

test("one answer answers one question: a second quick yes does not approve a question not yet heard", async () => {
  const { d, w } = await open();
  const second = { name: "save_memory", args: { content: "Mila kommt am Dienstag.", scope: "family" } };
  llm.script(callTools(SAVE_FAMILY, second), reply("Gut."));
  transcript(w, "Merk dir zwei Sachen für alle");
  const response = (await d.next("response.start")).response as number;
  await d.next("confirm");
  w.frame(response); // the first question plays
  await until(() => d.log.some((m) => m.type === "audio"));
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await d.next("confirm"); // the second question, no audio of it yet
  w.send({ type: "speech.started" });
  transcript(w, "Ja.");
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'user'").length === 2);
  expect(familyMemories()).toEqual([{ content: "Der Schornsteinfeger kommt am Montag.", scope: "family" }]);
});

test("a tapped answer works at any time, also before the question was heard", async () => {
  const { d, confirm } = await confirming();
  d.send({ type: "confirm", confirmationId: confirm.confirmationId, approve: true });
  await until(() => familyMemories().length === 1);
});

test("a spoken answer without speech.sustained goes thinking, then speaking when the answer's audio comes", async () => {
  const { d, w, response } = await confirming();
  await answer(w, d, response, "Nein.");
  await until(() => sent(w, "speak.end").length === 1);
  w.frame(response);
  await until(() => states(d).at(-1) === "speaking");
  expect(states(d)).toEqual(["listening", "thinking", "confirming", "thinking", "speaking"]);
});

test("the next transcript waits for the playback report inside the window; the stored answer follows the report", async () => {
  restart({ voice: { url: worker.url, playbackMs: 400 } });
  const { d, w, response } = await speaking();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  w.frame(response);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  llm.script(reply("Gut."));
  transcript(w, "Weiter bitte");
  await Bun.sleep(50);
  d.send({ type: "playback", response, playedMs: 1200, finished: false });
  await until(() => answers().length === 2);
  expect(answers()).toEqual([
    { content: "Das ist der erste Satz. Das ist der zweite Satz.", interrupted: 1 },
    { content: "Gut.", interrupted: 0 },
  ]);
});

test("a typed message while a voice answer still plays is reply_running; after playback it goes through", async () => {
  const { d, w, ready, response } = await speaking();
  await until(() => answers().length === 1);
  const typed = () =>
    fetch(new URL("/api/chat", server.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: crypto.randomUUID(), text: "Hi" }),
    });
  expect((await typed()).status).toBe(409);
  w.send({ type: "speak.done", response });
  await d.next("response.end");
  expect((await typed()).status).toBe(409);
  d.send({ type: "playback", response, playedMs: 1000, finished: true });
  await until(() => states(d).at(-1) === "listening");
  const ok = await typed();
  expect(ok.status).toBe(200);
  await ok.text();
});

test("after a dropped reply, a typed turn in between makes the next transcript a new message", async () => {
  const { d, w, ready } = await open();
  llm.script(reply("Ja."), reply("Getippt."), reply("Weiter."));
  transcript(w, "Kannst du");
  await d.next("response.start");
  await until(() => answers().length === 1);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  const typed = await fetch(new URL("/api/chat", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: "t1", text: "Getippt" }),
  });
  await typed.text();
  transcript(w, "mir helfen?");
  await until(() => answers().length === 2);
  expect(rows("SELECT content FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.content)).toEqual([
    "Kannst du",
    "Getippt",
    "mir helfen?",
  ]);
});

test("after a dropped reply, a transcript more than 10 s later is a new message", async () => {
  const { d, w } = await open();
  llm.script(reply("Ja."), reply("Später."));
  transcript(w, "Kannst du");
  await d.next("response.start");
  await until(() => answers().length === 1);
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  clock += 10_001;
  transcript(w, "Wie spät ist es?");
  await until(() => answers().length === 1 && answers()[0]?.content === "Später.");
  expect(rows("SELECT content FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.content)).toEqual([
    "Kannst du",
    "Wie spät ist es?",
  ]);
});

/** Starts an extractor that sweeps often: it only runs while nothing is busy. */
async function extractorRuns() {
  const before = llm.requests.length;
  const conversationId = createConversation(db, anna, "Notiz", clock).id;
  appendMessage(db, anna, conversationId, { role: "user", content: "Mila mag Erdbeeren." }, clock - 60_000);
  await until(() => llm.requests.length > before, "an extraction");
}

for (const during of ["a confirmation", "speaking"]) {
  test(`deleting the user during ${during} frees everything`, async () => {
    restart({ voice: { url: worker.url, playbackMs: 100 }, extract: { idleMs: 1000, sweepMs: 20 } });
    const opened = await open(benToken);
    const { d, w } = opened;
    if (during === "speaking") {
      llm.script(reply("First sentence. Second sentence."));
      transcript(w, "Tell me something", "en");
      const response = (await d.next("response.start")).response as number;
      await until(() => sent(w, "speak.end").length === 1);
      w.frame(response);
      await until(() => states(d).at(-1) === "speaking");
    } else {
      llm.script(callTools(SAVE_FAMILY));
      transcript(w, "Remember this for everyone", "en");
      await d.next("confirm");
    }
    expect(deleteUser(db, anna, ben)).toBe(true);
    await d.closed;
    await until(() => w.closed, "worker closed");
    await extractorRuns(); // chat and voice are both idle again
  });
}

test("without the final playback report the turn ends after its audio and one second", async () => {
  const { d, w } = await open();
  llm.script(reply("Kurz."), reply("Noch was."));
  transcript(w, "Hallo");
  const response = (await d.next("response.start")).response as number;
  await until(() => sent(w, "speak.end").length === 1);
  w.frame(response, 2400); // 100 ms
  w.send({ type: "segment.done", response, segment: 0, durationMs: 100 });
  w.send({ type: "speak.done", response });
  await d.next("response.end");
  const ended = performance.now();
  await until(() => states(d).at(-1) === "listening");
  expect(performance.now() - ended).toBeGreaterThan(900);
  transcript(w, "Und jetzt?");
  await until(() => answers().length === 2);
});

test("playedMs must be a finite number of at least 0; a sentence without audio sent is not kept", async () => {
  const { d, w, response } = await speaking();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  for (const playedMs of [-1, "NaN", "12", null]) {
    d.send({ type: "playback", response, playedMs, finished: false });
    expect((await d.next("error")).code).toBe("bad_request");
  }
  d.send({ type: "playback", response, playedMs: 1e200, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz.", interrupted: 1 }]);
});

test("the cut is counted on the stored, normalised text", async () => {
  const { d, w, response } = await speaking("This is the first. A\u0308A\u0308A\u0308 are the second.");
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response, playedMs: 1, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "This is the first.", interrupted: 1 }]);
});

test("a repeated sentence is cut at the right one", async () => {
  const { d, w, response } = await speaking(
    "**Das stimmt ganz sicher.** Das stimmt ganz sicher. Das stimmt ganz sicher. 😀 Gut so, danke dir.",
  );
  w.send({ type: "segment.done", response, segment: 0, durationMs: 500 });
  w.frame(response);
  w.send({ type: "segment.done", response, segment: 1, durationMs: 500 });
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response, playedMs: 900, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  // The splitter keeps "**Das stimmt ganz sicher.** Das stimmt ganz sicher." together; the second piece is the next "Das stimmt ganz sicher.", not the one inside the first.
  expect(answers()).toEqual([
    { content: "**Das stimmt ganz sicher.** Das stimmt ganz sicher. Das stimmt ganz sicher.", interrupted: 1 },
  ]);
});

test("worker errors are logged without their text", async () => {
  const logged: string[] = [];
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => logged.push(args.join(" ")));
  try {
    const { w } = await open();
    w.send({ type: "error", message: "Blauer Drachen" });
    await until(() => logged.length > 0);
    expect(logged.join("\n")).not.toContain("Drachen");
  } finally {
    error.mockRestore();
  }
});

test("cutAnswer leaves a tool round alone", () => {
  const conversationId = createConversation(db, anna, "x", clock).id;
  const round = appendMessage(db, anna, conversationId, {
    role: "assistant",
    content: "Round.",
    toolCalls: [{ id: "c1", type: "function", function: { name: "search_memory", arguments: "{}" } }],
  });
  cutAnswer(db, anna, round.id, 3);
  expect(rows("SELECT content, interrupted FROM messages WHERE id = ?", round.id)).toEqual([
    { content: "Round.", interrupted: 0 },
  ]);
});

test("late audio of a reply declined by something else does not reach the device", async () => {
  const wait = gate();
  const slowTool = defineTool({
    name: "fake_slow",
    description: "Waits.",
    parameters: z.object({}),
    writes: false,
    run: async () => {
      await wait.promise;
      return "Fertig.";
    },
  });
  restart({ tools: [...defaultTools, slowTool] });
  const { d, w } = await open();
  llm.script([{ text: "Gern. " }, ...callTools(SAVE_FAMILY, { name: "fake_slow", args: {} })], reply("Sonnig."));
  transcript(w, "Merk dir das für alle");
  const response = (await d.next("response.start")).response as number;
  await d.next("confirm");
  await answer(w, d, response, "Wie wird das Wetter?");
  await d.next("speech.cancel");
  const audioBefore = d.log.filter((m) => m.type === "audio").length;
  await until(() => d.log.some((m) => m.type === "tool" && m.name === "fake_slow" && m.status === "running"));
  w.frame(response); // the declined reply is still running
  await Bun.sleep(30);
  wait.open();
  await d.next("response.start");
  expect(d.log.filter((m) => m.type === "audio")).toHaveLength(audioBefore);
});

test("a playback report before the reply's end is ignored", async () => {
  const { d, response } = await speaking();
  d.send({ type: "playback", response, playedMs: 1000, finished: true });
  await Bun.sleep(30);
  expect(states(d).at(-1)).toBe("speaking");
});

test("after speech during a question, a continuation without audio ends at once", async () => {
  const { d, w, response } = await confirming();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
  w.frame(response);
  await until(() => d.log.some((m) => m.type === "audio"));
  w.send({ type: "speech.started" });
  w.send({ type: "speech.sustained" });
  const next = (await d.next("response.start")).response as number;
  transcript(w, "Ja");
  await until(() => sent(w, "speak.end").length === 1);
  w.send({ type: "speak.done", response: next }); // nothing audible came of "Gespeichert."
  await d.next("response.end");
  await Bun.sleep(100);
  expect(states(d).at(-1)).toBe("listening");
});

test("the revocation listener is removed when a session stops", async () => {
  const real = auth.onRevoke;
  let unregistered = 0;
  const hook = spyOn(auth, "onRevoke").mockImplementation((deviceId, close) => {
    const unregister = real(deviceId, close);
    return () => {
      unregistered++;
      unregister();
    };
  });
  try {
    const { d } = await open(benToken);
    expect(unregistered).toBe(0);
    d.ws.close();
    await until(() => unregistered === 1, "unregistered");
  } finally {
    hook.mockRestore();
  }
});

test("a device revoked between upgrade and open is closed at open", async () => {
  const real = auth.onRevoke;
  const hook = spyOn(auth, "onRevoke").mockImplementation((deviceId, close) => {
    const unregister = real(deviceId, close);
    close(); // revoked before the socket opened
    return unregister;
  });
  try {
    const d = device(annaToken);
    await d.closed;
    expect(d.types()).toEqual([]);
  } finally {
    hook.mockRestore();
  }
});

test("an earlier playback timer does not store a later interruption early", async () => {
  restart({ voice: { url: worker.url, playbackMs: 600 } });
  const first = await speaking();
  first.w.send({ type: "speech.sustained" });
  await first.d.next("speech.cancel");
  const t0 = performance.now();
  first.d.send({ type: "playback", response: first.response, playedMs: 0, finished: false });
  await Bun.sleep(150);
  llm.script(reply("Das ist Satz eins. Das ist Satz zwei. Das ist Satz drei."));
  transcript(first.w, "Noch mal");
  const response = (await first.d.next("response.start")).response as number;
  await until(() => sent(first.w, "speak.end").length === 2);
  first.w.frame(response);
  first.w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  first.w.frame(response);
  first.w.send({ type: "speech.sustained" });
  await first.d.next("speech.cancel");
  await Bun.sleep(t0 + 680 - performance.now()); // past the first timer, inside the second window
  first.d.send({ type: "playback", response, playedMs: 1500, finished: false });
  await until(() => answers().at(-1)?.interrupted === 1);
  expect(answers().at(-1)).toEqual({ content: "Das ist Satz eins. Das ist Satz zwei.", interrupted: 1 });
});

test("closing the device stores a waiting interruption at once", async () => {
  restart({ voice: { url: worker.url, playbackMs: 5000 } });
  const { d, w, response } = await speaking();
  w.send({ type: "segment.done", response, segment: 0, durationMs: 1000 });
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.ws.close();
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz.", interrupted: 1 }]);
});

// --- Review round 2 ---

test("a question frame the device socket dropped does not open the question for a spoken yes", async () => {
  let dropping = false;
  const real = voiceModule.createVoice;
  const hook = spyOn(voiceModule, "createVoice").mockImplementation((...args) => {
    const voice = real(...args);
    const open = voice.websocket.open?.bind(voice.websocket);
    voice.websocket.open = (ws) => {
      const sendBinary = ws.sendBinary.bind(ws);
      ws.sendBinary = (data, compress) => (dropping ? 0 : sendBinary(data, compress));
      void open?.(ws);
    };
    return voice;
  });
  try {
    restart();
    const { d, w, response } = await confirming();
    dropping = true;
    w.frame(response); // "Gern."
    w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
    w.frame(response); // the question, dropped
    await Bun.sleep(30);
    w.send({ type: "speech.started" });
    w.send({ type: "speech.sustained" });
    transcript(w, "Ja.");
    await until(() => rows("SELECT 1 FROM messages WHERE role = 'user'").length === 2);
    expect(familyMemories()).toEqual([]);
    expect(d.log.filter((m) => m.type === "audio")).toEqual([]);
  } finally {
    hook.mockRestore();
  }
});

test("speech that began during the text before the question is not an answer", async () => {
  const { d, w, response } = await confirming();
  w.frame(response); // "Gern."
  await until(() => d.log.some((m) => m.type === "audio"));
  w.send({ type: "speech.started" });
  w.send({ type: "segment.done", response, segment: 0, durationMs: 400 });
  w.frame(response); // the question
  await until(() => d.log.filter((m) => m.type === "audio").length === 2);
  transcript(w, "Ja.");
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'user'").length === 2);
  expect(familyMemories()).toEqual([]);
});

test("two transcripts inside the playback window become one turn", async () => {
  restart({ voice: { url: worker.url, playbackMs: 300 } });
  const { d, w } = await speaking();
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  llm.script(reply("Gut."));
  transcript(w, "Erstens");
  transcript(w, "Zweitens");
  await until(() => answers().length === 2);
  expect(rows("SELECT content FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.content)).toEqual([
    "Erzähl was",
    "Erstens Zweitens",
  ]);
});

test("a typed message while an interruption waits for its playback report is reply_running", async () => {
  restart({ voice: { url: worker.url, playbackMs: 5000 } });
  const { d, w, ready, response } = await speaking();
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  const typed = () =>
    fetch(new URL("/api/chat", server.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: crypto.randomUUID(), text: "Hi" }),
    });
  expect((await typed()).status).toBe(409);
  d.send({ type: "playback", response, playedMs: 0, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  const ok = await typed();
  expect(ok.status).toBe(200);
  await ok.text();
});

test("the end-of-turn fallback follows the estimated end of playback, also after a long question", async () => {
  const { d, w, ready, response } = await confirming(annaToken, reply("Nein."));
  w.frame(response, 2400); // "Gern.", 100 ms
  w.send({ type: "segment.done", response, segment: 0, durationMs: 100 });
  w.frame(response, 2400); // the question, 100 ms
  w.send({ type: "segment.done", response, segment: 1, durationMs: 100 });
  await until(() => d.log.filter((m) => m.type === "audio").length === 2);
  await Bun.sleep(1300); // the user thinks it over
  w.send({ type: "speech.started" });
  transcript(w, "Nein.");
  await until(() => sent(w, "speak.end").length === 1);
  w.frame(response, 2400); // the closing sentence
  w.frame(response, 2400);
  w.send({ type: "segment.done", response, segment: 2, durationMs: 200 });
  w.send({ type: "speak.done", response });
  await d.next("response.end");
  const end = performance.now() + 200; // the closing sentence plays until then
  await Bun.sleep(50);
  expect(states(d).at(-1)).toBe("speaking");
  const typed = await fetch(new URL("/api/chat", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: "t2", text: "Hi" }),
  });
  expect(typed.status).toBe(409);
  await until(() => states(d).at(-1) === "listening");
  expect(performance.now() - end).toBeGreaterThan(900);
});

test("a sentence counts as started only if a frame of it was sent", async () => {
  const { d, w } = await open();
  llm.script(reply("Das ist der erste Satz. Das ist der zweite Satz. Das ist der dritte Satz."));
  transcript(w, "Erzähl was");
  const response = (await d.next("response.start")).response as number;
  await until(() => sent(w, "speak.end").length === 1);
  w.frame(response, 2401); // about 100.04 ms; the worker floors it to 100
  w.send({ type: "segment.done", response, segment: 0, durationMs: 100 });
  await until(() => states(d).at(-1) === "speaking");
  w.send({ type: "speech.sustained" });
  await d.next("speech.cancel");
  d.send({ type: "playback", response, playedMs: 1e200, finished: false });
  await until(() => answers()[0]?.interrupted === 1);
  expect(answers()).toEqual([{ content: "Das ist der erste Satz.", interrupted: 1 }]);
});

test("a running voice answer has no clientMessageId: the conversation list says running null", async () => {
  const wait = gate();
  llm.script([{ text: "Moment." }, { wait: wait.promise }, { finish: "stop", usage: { prompt: 5, completion: 2 } }]);
  worker.state.auto = true;
  const { d, w, ready } = await open();
  transcript(w, "Erzähl mir etwas");
  await d.next("response.start");
  const list = await fetch(new URL("/api/conversations", server.url), {
    headers: { Authorization: `Bearer ${annaToken}` },
  });
  expect(await list.json()).toEqual([expect.objectContaining({ id: ready.conversationId, running: null })]);
  wait.open();
  await d.next("response.end");
  await until(() => states(d).at(-1) === "listening");
});
