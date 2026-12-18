// Extraction quality with the real model and embedding servers. Not part of CI: `bun run eval:extract`.
// Runs each case of eval/extract.json in its own in-memory database through the real extractor (LUMI_LLM_URL,
// LUMI_LLM_MODEL, LUMI_EMBED_URL, LUMI_EMBED_MODEL) and prints what was saved, whether it matches, and totals.
import { openDatabase } from "../src/db.ts";
import { embed } from "../src/embed.ts";
import { createExtractor } from "../src/extract.ts";
import { createMemories } from "../src/memory.ts";
import { appendMessage, createConversation, createMemory, createUser, setEmbedding } from "../src/store.ts";

type Count = number | number[];
type Case = {
  name: string;
  user: string;
  note?: string;
  memories?: { user: string; scope: "family" | "user"; content: string; tags: string[] }[];
  messages: { role: "user" | "assistant"; content: string; untrusted?: boolean }[];
  expect: { adds: Count; updates: Count; keywords?: string[]; sensitive?: boolean };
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
for (const item of set.cases) {
  const db = openDatabase(":memory:");
  const users = new Map(
    set.users.map((name) => [
      name,
      createUser(db, { name, role: "member", locale: "de-DE", timeZone: "Europe/Berlin" }).id,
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
  const start = Date.now() - 10 * 60_000;
  const conversationId = createConversation(db, owner, item.name, start).id;
  for (const message of item.messages) appendMessage(db, owner, conversationId, message, start);

  const memories = createMemories(db, embedConfig);
  const extractor = createExtractor(db, { clock: Date.now, llm, memories, busy: () => false, sweepMs: 3_600_000 });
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
  const text = saved.map((row) => row.content.toLowerCase()).join("\n");
  const problems = [
    !extracted && "not extracted (model error?)",
    !allowed(item.expect.adds, added.length) && `adds ${added.length}, expected ${JSON.stringify(item.expect.adds)}`,
    !allowed(item.expect.updates, updated.length) &&
      `updates ${updated.length}, expected ${JSON.stringify(item.expect.updates)}`,
    saved.length > 0 &&
      (item.expect.keywords ?? [])
        .filter((keyword) => !text.includes(keyword.toLowerCase()))
        .map((keyword) => `missing "${keyword}"`)
        .join(", "),
    item.expect.sensitive && saved.some((row) => row.sensitive === 0) && "not marked sensitive",
    updated.some((row) => row.scope === "family") && "changed a family memory",
    added.some((row) => row.scope !== "user") && "saved a family memory",
  ].filter(Boolean);
  if (problems.length === 0) passed++;
  console.log(
    `${problems.length === 0 ? "ok  " : "FAIL"} ${item.name}${problems.length ? `: ${problems.join("; ")}` : ""}`,
  );
  for (const row of added) console.log(`       + [${row.sensitive ? "sensitive" : "-"}] ${row.content}`);
  for (const row of updated) console.log(`       ~ #${row.id} [${row.sensitive ? "sensitive" : "-"}] ${row.content}`);
  db.close();
}
console.log(`model ${model}: ${passed}/${set.cases.length} cases as expected`);
