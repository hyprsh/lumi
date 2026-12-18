import { expect, test } from "bun:test";
import { z } from "zod";
import { createPairingCode, revokeDevice } from "../src/auth.ts";
import { createConversation } from "../src/store.ts";
import { defaultTools, defineTool } from "../src/tools.ts";
import { callTools, gate, reply } from "./fake-llm.ts";
import {
  clock,
  db,
  llm,
  worker,
  server,
  anna,
  annaToken,
  ben,
  benToken,
  restart,
  until,
  rows,
  device,
  open,
  sent,
  transcript,
  states,
  speaking,
  answers,
  afterCancel,
  setupVoice,
} from "./voice-harness.ts";

setupVoice();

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
