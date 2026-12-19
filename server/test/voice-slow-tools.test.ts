import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { createMemory, updateMemory } from "../src/store.ts";
import { defaultTools, defineTool } from "../src/tools.ts";
import { callTools, gate, reply } from "./fake-llm.ts";
import {
  db,
  llm,
  worker,
  server,
  anna,
  annaToken,
  benToken,
  restart,
  until,
  rows,
  open,
  sent,
  transcript,
  states,
  SAVE_FAMILY,
  spoken,
  WAIT,
  fakeSearch,
  withWait,
  slowSearch,
  storedAnswers,
  slowTurn,
  webPage,
  setupVoice,
} from "./voice-harness.ts";

setupVoice();

// --- Slow tools, spoken style, timestamps ---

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

test("a memory flagged as written beside web content, in the context block, makes a private save ask in voice", async () => {
  worker.state.auto = true;
  // Invented. Saved without a question while a web page was in an earlier conversation's context (#103).
  createMemory(db, anna, { scope: "user", content: "Anna mag Apfelkuchen.", createdBy: "tool", untrusted: true });
  const { d, w } = await open();
  llm.script(callTools({ name: "save_memory", args: { content: "Anna backt sonntags.", scope: "user" } }));
  transcript(w, "Was mag Anna? Apfelkuchen? Merk dir, ich backe sonntags");
  expect((await d.next("confirm")).summary).toBe("Nur für dich speichern: „Anna backt sonntags.“");
  expect(rows("SELECT content FROM memories")).toEqual([{ content: "Anna mag Apfelkuchen." }]);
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
