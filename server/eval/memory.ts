// Retrieval quality of the memory search with the real embedding server. Not part of CI: `bun run eval:memory`.
// Loads eval/memories.json into an in-memory database, embeds through LUMI_EMBED_URL and LUMI_EMBED_MODEL, runs every
// query as its user, and prints hit rate at 1 and 5, false hits of the queries that should find nothing, and failures.
import { openDatabase } from "../src/db.ts";
import { embed } from "../src/embed.ts";
import { BEST_MARGIN, MIN_SIMILARITY, searchMemoriesHybrid } from "../src/memory.ts";
import { createMemory, createUser, setEmbedding } from "../src/store.ts";

type EvalSet = {
  users: string[];
  memories: { id: string; user: string; scope: "family" | "user"; content: string; tags: string[] }[];
  queries: { user: string; kind: string; query: string; expected: string | null }[];
};

const model = process.env.LUMI_EMBED_MODEL;
if (!model) throw new Error("LUMI_EMBED_MODEL is not set");
const config = { url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1", model, timeoutMs: 60_000 };
const set = (await Bun.file(new URL("memories.json", import.meta.url)).json()) as EvalSet;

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
const names = new Map<number, string>();
const vectors = await embed(
  config,
  set.memories.map((memory) => memory.content),
  "document",
);
for (const [i, memory] of set.memories.entries()) {
  const saved = createMemory(db, userId(memory.user), { ...memory, createdBy: "user" });
  setEmbedding(db, saved.id, saved.content, model, vectors[i] as Float32Array);
  names.set(saved.id, memory.id);
}

let at1 = 0;
let at5 = 0;
let expected = 0;
const falseHits: string[] = [];
const failures: string[] = [];
for (const query of set.queries) {
  const [vector] = await embed(config, [query.query], "query");
  const found = searchMemoriesHybrid(db, userId(query.user), query.query, vector && { model, vector }, 5).map(
    (memory) => names.get(memory.id) ?? "?",
  );
  if (query.expected === null) {
    if (found.length > 0) falseHits.push(`${query.user}: "${query.query}" → ${found.join(", ")}`);
    continue;
  }
  expected++;
  if (found[0] === query.expected) at1++;
  if (found.includes(query.expected)) at5++;
  else
    failures.push(
      `[${query.kind}] ${query.user}: "${query.query}" expected ${query.expected}, got ${found.join(", ") || "nothing"}`,
    );
}

const percent = (n: number) => `${((100 * n) / expected).toFixed(0)}%`;
console.log(`model ${model}, minimum similarity ${MIN_SIMILARITY}, margin to the best ${BEST_MARGIN}`);
console.log(`hit@1 ${at1}/${expected} (${percent(at1)}), hit@5 ${at5}/${expected} (${percent(at5)})`);
console.log(`false hits for queries that should find nothing: ${falseHits.length}/${set.queries.length - expected}`);
for (const line of falseHits) console.log(`  ${line}`);
console.log(`not in the top 5: ${failures.length}`);
for (const line of failures) console.log(`  ${line}`);
