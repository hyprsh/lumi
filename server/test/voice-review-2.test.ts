import * as voiceModule from "../src/voice.ts";
import { expect, spyOn, test } from "bun:test";
import { gate, reply } from "./fake-llm.ts";
import {
  llm,
  worker,
  server,
  annaToken,
  restart,
  until,
  rows,
  open,
  sent,
  transcript,
  states,
  speaking,
  answers,
  confirming,
  familyMemories,
  setupVoice,
} from "./voice-harness.ts";

setupVoice();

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
