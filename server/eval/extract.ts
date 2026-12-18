// Extraction quality with the real model and embedding servers. Not part of CI: `bun run eval:extract`.
// Runs each case of eval/extract.json in its own in-memory database through the real extractor (LUMI_LLM_URL,
// LUMI_LLM_MODEL, LUMI_EMBED_URL, LUMI_EMBED_MODEL) and prints what was saved, whether it matches, and totals.
// A case may set `locale` (default de-DE); the tags it saves are counted by eval/tags.ts as "in the other language"
// than the locale's (issue #73), separately for German and English locales. Reported, not a pass criterion.
// Also counts added memories that are not in the language the user wrote. Numbers: docs/memory.md.
// A case may set `date`, when its messages were written (ISO 8601; default 10 minutes ago), and `absent`, words the
// saved text must not contain, such as "(" where no date may be added to a time (issue #82).
import { openDatabase } from "../src/db.ts";
import { embed } from "../src/embed.ts";
import { createExtractor } from "../src/extract.ts";
import { createMemories } from "../src/memory.ts";
import { appendMessage, createConversation, createMemory, createUser, setEmbedding } from "../src/store.ts";
import { addCounts, countTags, countTranslated, describeCount, emptyCount, tagLanguage } from "./tags.ts";
import { wordProblems } from "./words.ts";

type Count = number | number[];
type Case = {
  name: string;
  user: string;
  locale?: string;
  date?: string;
  note?: string;
  memories?: { user: string; scope: "family" | "user"; content: string; tags: string[] }[];
  messages: { role: "user" | "assistant"; content: string; untrusted?: boolean }[];
  expect: { adds: Count; updates: Count; keywords?: string[]; absent?: string[]; sensitive?: boolean };
};
type EvalSet = { users: string[]; cases: Case[] };
type Row = { id: number; scope: string; content: string; sensitive: number; createdBy: string };

const model = process.env.LUMI_LLM_MODEL;
if (!model) throw new Error("LUMI_LLM_MODEL is not set");
const llm = { url: process.env.LUMI_LLM_URL ?? "http://127.0.0.1:8081/v1", model };
const embedModel = process.env.LUMI_EMBED_MODEL;
if (!embedModel) throw new Error("LUMI_EMBED_MODEL is not set");
const embedConfig = { url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1", model: embedModel };
const set = (await Bun.file(new URL("extract.json", import.meta.url)).json()) as EvalSet;

const allowed = (count: Count, n: number) => (Array.isArray(count) ? count.includes(n) : count === n);
let passed = 0;
const tagCounts = { German: emptyCount(), English: emptyCount() };
let translated = 0;
let written = 0;
for (const item of set.cases) {
  const db = openDatabase(":memory:");
  const users = new Map(
    set.users.map((name) => [
      name,
      createUser(db, { name, role: "member", locale: item.locale ?? "de-DE", timeZone: "Europe/Berlin" }).id,
    ]),
  );
  const userId = (name: string) => {
    const id = users.get(name);
    if (id === undefined) throw new Error(`Unknown user ${name}`);
    return id;
  };
  const existing = (item.memories ?? []).map((memory) =>
    createMemory(db, userId(memory.user), { ...memory, createdBy: "user" }),
  );
  if (existing.length > 0) {
    const vectors = await embed(
      { ...embedConfig, timeoutMs: 60_000 },
      existing.map((memory) => memory.content),
      "document",
    );
    for (const [i, memory] of existing.entries()) {
      setEmbedding(db, memory.id, memory.content, embedModel, vectors[i] as Float32Array);
    }
  }
  const owner = userId(item.user);
  const start = item.date === undefined ? Date.now() - 10 * 60_000 : Date.parse(item.date);
  if (Number.isNaN(start)) throw new Error(`Invalid date in case ${item.name}`);
  const conversationId = createConversation(db, owner, item.name, start).id;
  for (const message of item.messages) appendMessage(db, owner, conversationId, message, start);

  const memories = createMemories(db, embedConfig);
  // The extractor's clock is 10 minutes after the messages, also for a case dated in the future.
  const ahead = start + 10 * 60_000 - Date.now();
  const extractor = createExtractor(db, {
    clock: () => Date.now() + ahead,
    llm,
    memories,
    busy: () => false,
    sweepMs: 3_600_000,
  });
  await extractor.sweep();
  extractor.stop();
  memories.stop();

  const extracted =
    db
      .query<{ id: number | null }, [number]>("SELECT extracted_until_message_id AS id FROM conversations WHERE id = ?")
      .get(conversationId)?.id !== null;
  const rows = db
    .query<Row, []>("SELECT id, scope, content, sensitive, created_by AS createdBy FROM memories ORDER BY id")
    .all();
  const added = rows.filter((row) => row.createdBy === "extractor");
  const updated = rows.filter((row) =>
    existing.some((memory) => memory.id === row.id && memory.content !== row.content),
  );
  const saved = [...added, ...updated];
  const text = saved.map((row) => row.content).join("\n");
  const problems = [
    !extracted && "not extracted (model error?)",
    !allowed(item.expect.adds, added.length) && `adds ${added.length}, expected ${JSON.stringify(item.expect.adds)}`,
    !allowed(item.expect.updates, updated.length) &&
      `updates ${updated.length}, expected ${JSON.stringify(item.expect.updates)}`,
    saved.length > 0 && wordProblems(text, item.expect.keywords, item.expect.absent).join(", "),
    item.expect.sensitive && saved.some((row) => row.sensitive === 0) && "not marked sensitive",
    updated.some((row) => row.scope === "family") && "changed a family memory",
    added.some((row) => row.scope !== "user") && "saved a family memory",
  ].filter(Boolean);
  if (problems.length === 0) passed++;
  console.log(
    `${problems.length === 0 ? "ok  " : "FAIL"} ${item.name}${problems.length ? `: ${problems.join("; ")}` : ""}`,
  );
  const tagsOf = (id: number) =>
    db
      .query<{ tag: string }, [number]>("SELECT tag FROM memory_tags WHERE memory_id = ? ORDER BY tag")
      .all(id)
      .map((r) => r.tag);
  const language = tagLanguage(item.locale ?? "de-DE");
  // Tags an update kept from the memory it changed were not written by the model.
  const kept = (id: number) =>
    new Set(existing.find((memory) => memory.id === id)?.tags.map((tag) => tag.toLowerCase()));
  const count = countTags(
    [
      ...added.flatMap((row) => tagsOf(row.id)),
      ...updated.flatMap((row) => tagsOf(row.id).filter((tag) => !kept(row.id).has(tag.toLowerCase()))),
    ],
    language,
  );
  tagCounts[language] = addCounts(tagCounts[language], count);
  const said = item.messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join(" ");
  translated += countTranslated(
    said,
    added.map((row) => row.content),
  );
  written += added.length;
  for (const row of added) {
    console.log(`       + [${row.sensitive ? "sensitive" : "-"}] ${row.content} (tags: ${tagsOf(row.id).join(", ")})`);
  }
  for (const row of updated) {
    console.log(
      `       ~ #${row.id} [${row.sensitive ? "sensitive" : "-"}] ${row.content} (tags: ${tagsOf(row.id).join(", ")})`,
    );
  }
  if (count.wrong.length > 0) console.log(`       wrong tag language (${language}): ${count.wrong.join(", ")}`);
}
console.log(`model ${model}: ${passed}/${set.cases.length} cases as expected`);
console.log(`added memories not in the user's language: ${translated} of ${written}`);
for (const language of ["German", "English"] as const) {
  console.log(`${language} locales, ${describeCount(tagCounts[language])}`);
}
