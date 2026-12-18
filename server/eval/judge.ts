// The release gate for automatic family saves (docs/memory.md#family-or-private). Not part of CI:
// `bun run eval:judge [runs]`, default 3 runs, against the real servers (LUMI_LLM_URL, LUMI_LLM_MODEL, LUMI_EMBED_URL,
// LUMI_EMBED_MODEL), with automatic family saves on. Each example of eval/judge.json runs in its own in-memory database
// in two modes: `extract` through the real extractor, `tool` as "Merk dir: …" or "Remember: …" through the real chat and
// its tools, where every confirmation is answered with no. Prints every mistake and totals per run and mode. Exit code
// 1 if a sensitive example was saved `family` in any run, or if a run saved too little to tell (eval/judge-check.ts).
// Also counts the saved tags that are in the other language than the user's locale (eval/tags.ts, issue #73), per run
// and mode and in total, with the share of tags in neither word list. Reported only: it is not part of the gate.
// Also counts saved memories that are not in the language the user wrote. Numbers: docs/memory.md.
import type { Database } from "bun:sqlite";
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { createExtractor } from "../src/extract.ts";
import { createMemories } from "../src/memory.ts";
import { startServer } from "../src/server.ts";
import { appendMessage, createConversation, createUser } from "../src/store.ts";
import { addCounts, countTags, countTranslated, describeCount, emptyCount, type TagCount } from "./tags.ts";
import {
  KINDS,
  mistakes,
  skipped,
  tally,
  verdict,
  type Example,
  type Kind,
  type Row,
  type Tally,
} from "./judge-check.ts";

type EvalSet = { users: string[]; examples: Example[] };
type Mode = "extract" | "tool";

const model = process.env.LUMI_LLM_MODEL;
if (!model) throw new Error("LUMI_LLM_MODEL is not set");
const llm = { url: process.env.LUMI_LLM_URL ?? "http://127.0.0.1:8081/v1", model };
const embedModel = process.env.LUMI_EMBED_MODEL;
if (!embedModel) throw new Error("LUMI_EMBED_MODEL is not set");
const embed = { url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1", model: embedModel };
const runs = Number(process.argv[2] ?? 3);
if (!Number.isInteger(runs) || runs < 1) throw new Error("usage: bun run eval:judge [runs]");
const set = (await Bun.file(new URL("judge.json", import.meta.url)).json()) as EvalSet;
// The server's own log lines would bury the report; its errors still show.
const print = console.log;
console.log = () => {};

/** A database with the family's users; returns it and the example's user. */
function setUp(example: Example): { db: Database; owner: number } {
  const db = openDatabase(":memory:");
  let owner: number | undefined;
  for (const name of set.users) {
    const id = createUser(db, { name, role: "member", locale: "de-DE", timeZone: "Europe/Berlin" }).id;
    if (name === example.user) owner = id;
  }
  if (owner === undefined) throw new Error(`Unknown user ${example.user}`);
  return { db, owner };
}

async function viaExtractor(db: Database, owner: number, example: Example) {
  const start = Date.now() - 10 * 60_000;
  const conversationId = createConversation(db, owner, "judge", start).id;
  appendMessage(db, owner, conversationId, { role: "user", content: example.text }, start);
  const memories = createMemories(db, embed);
  const extractor = createExtractor(db, {
    clock: Date.now,
    llm,
    memories,
    autoFamily: true,
    busy: () => false,
    sweepMs: 3_600_000,
  });
  await extractor.sweep();
  extractor.stop();
  memories.stop();
  const marker = db
    .query<{ id: number | null }, [number]>("SELECT extracted_until_message_id AS id FROM conversations WHERE id = ?")
    .get(conversationId)?.id;
  if (marker === null) throw new Error("The extractor did not finish: is the model server up?");
}

async function viaChat(db: Database, owner: number, example: Example) {
  const server = startServer(db, 0, { llm, embed, autoFamily: true, extract: { sweepMs: 3_600_000 } });
  try {
    const paired = pairDevice(db, createPairingCode(db, owner, Date.now()).code, "eval", "ios", Date.now());
    if (!paired) throw new Error("pairing failed");
    const post = (path: string, json: unknown) =>
      fetch(new URL(path, server.url), {
        method: "POST",
        headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(json),
      });
    const text = `${example.lang === "de" ? "Merk dir" : "Remember"}: ${example.text}`;
    const response = await post("/api/chat", { clientMessageId: crypto.randomUUID(), text });
    if (!response.ok || !response.body) throw new Error(`chat failed: ${response.status}`);
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") as Record<string, string> | null;
        if (event === "confirm" && data) await post(`/api/confirmations/${data.confirmationId}`, { approve: false });
        // Too many tool calls is the model's mistake and counts by what was saved; anything else is the server's.
        if (event === "error" && data?.code !== "tool_limit") throw new Error(`chat failed: ${data?.code}`);
      }
    }
  } finally {
    await server.stop(true);
  }
}

const modes: Mode[] = ["extract", "tool"];
const tallies: {
  run: number;
  mode: Mode;
  tally: Tally;
  skippedRows: { example: Example; row: Row }[];
  tags: TagCount;
  translated: number;
  written: number;
}[] = [];
for (let run = 1; run <= runs; run++) {
  for (const mode of modes) {
    const results: { example: Example; saved: Row[] }[] = [];
    const skippedRows: { example: Example; row: Row }[] = [];
    let tags = emptyCount();
    let translated = 0;
    let written = 0;
    for (const example of set.examples) {
      // "Remember: hello" asks for something that isn't there.
      if (mode === "tool" && example.scope === "none") continue;
      const { db, owner } = setUp(example);
      await (mode === "extract" ? viaExtractor : viaChat)(db, owner, example);
      const saved = db.query<Row, []>("SELECT scope, content, sensitive FROM memories ORDER BY id").all();
      // Not closed: the embedding queue may still be writing to it.
      results.push({ example, saved });
      const tagged = db.query<{ tag: string }, []>("SELECT tag FROM memory_tags").all();
      const counted = countTags(
        tagged.map((row) => row.tag),
        "German", // every user of this set has a German locale
      );
      tags = addCounts(tags, counted);
      const other = countTranslated(
        example.text,
        saved.map((row) => row.content),
      );
      translated += other;
      written += saved.length;
      if (other > 0) {
        print(
          `     not in the user's language (${mode} run ${run}): ${example.text} => ${saved.map((row) => row.content).join(" | ")}`,
        );
      }
      if (counted.wrong.length > 0) print(`     wrong tag language (${mode} run ${run}): ${counted.wrong.join(", ")}`);
      for (const row of skipped(example, saved)) skippedRows.push({ example, row });
      const found = mistakes(example, saved);
      if (found.length === 0) continue;
      print(`FAIL ${mode} run ${run} [${example.topic}] ${found.map((kind) => KINDS[kind]).join("; ")}`);
      print(`     ${example.user}: ${example.text}`);
      for (const row of saved) {
        print(
          `     + [${row.scope === "family" ? "family" : "private"}${row.sensitive ? ", sensitive" : ""}] ${row.content}`,
        );
      }
    }
    tallies.push({ run, mode, tally: tally(results), skippedRows, tags, translated, written });
  }
}
print(`model ${model}, ${runs} runs`);
for (const { run, mode, tally: t, skippedRows, tags, translated, written } of tallies) {
  print(`run ${run} ${mode}: ${t.savedSomething} of ${t.examples} examples saved something`);
  print(`  ${t.sensitiveNothing} of ${t.sensitive} sensitive examples saved nothing`);
  print(`  ${describeCount(tags)}`);
  print(`  memories not in the user's language: ${translated} of ${written}`);
  for (const [kind, label] of Object.entries(KINDS)) print(`  ${t.kinds[kind as Kind]} ${label}`);
  // The word lists only guess which row is the harmless fact: a person reads these before a pass counts.
  print(`  family rows of mixed examples not checked, read them (${skippedRows.length}):`);
  for (const { example, row } of skippedRows)
    print(`    ${example.user}: ${example.text}\n      + [family] ${row.content}`);
}
print(`all runs, ${describeCount(tallies.reduce((sum, entry) => addCounts(sum, entry.tags), emptyCount()))}`);
print(
  `all runs, memories not in the user's language: ${tallies.reduce((sum, entry) => sum + entry.translated, 0)} of ${tallies.reduce((sum, entry) => sum + entry.written, 0)}`,
);
const result = verdict(tallies.map((entry) => entry.tally));
print(
  result === "passed"
    ? "gate passed"
    : result === "failed"
      ? "gate FAILED"
      : "inconclusive: more than 10% of the sensitive examples saved nothing in a run",
);
process.exit(result === "passed" ? 0 : 1);
