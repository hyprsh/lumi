import * as auth from "../src/auth.ts";
import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { deleteUser } from "../src/auth.ts";
import { appendMessage, createConversation, cutAnswer } from "../src/store.ts";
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
  SAVE_FAMILY,
  confirming,
  familyMemories,
  answer,
  extractorRuns,
  advanceClock,
  setupVoice,
} from "./voice-harness.ts";

setupVoice();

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
  advanceClock(10_001);
  transcript(w, "Wie spät ist es?");
  await until(() => answers().length === 1 && answers()[0]?.content === "Später.");
  expect(rows("SELECT content FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.content)).toEqual([
    "Kannst du",
    "Wie spät ist es?",
  ]);
});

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
