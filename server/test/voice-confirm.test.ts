import { expect, test } from "bun:test";
import { createSplitter, prepareForSpeech } from "../src/speech-text.ts";
import { createMemory, updateMemory } from "../src/store.ts";
import { defaultTools } from "../src/tools.ts";
import { callTools, gate, reply } from "./fake-llm.ts";
import {
  profile,
  clock,
  db,
  llm,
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
  answers,
  SAVE_FAMILY,
  confirming,
  spoken,
  familyMemories,
  answer,
  PRIVATE_SENTENCE,
  TAGGED_SAVE,
  tagsOf,
  ON_SCREEN,
  GIFT_SAVE,
  onScreen,
  toolContext,
  toolNamed,
  setupVoice,
} from "./voice-harness.ts";

setupVoice();

// --- Confirmations ---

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
