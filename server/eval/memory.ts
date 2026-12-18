// Retrieval quality of the memory search with the real embedding server. Not part of CI: `bun run eval:memory`.
// Loads eval/memories.json into an in-memory database, embeds through LUMI_EMBED_URL and LUMI_EMBED_MODEL, runs every
// query as its user, and prints hit rate at 1 and 5, false hits of the queries that should find nothing, and failures.
// Then the `context` questions, asked as a family member would: per kind, how many have every needed memory among the
// 8 that a chat turn puts into the context block, and none that must be absent. A kind passes at 90%. Every search
// gets the time leg, as in a chat turn, asked on the day the set states.
import { openDatabase } from "../src/db.ts";
import { embed } from "../src/embed.ts";
import { BEST_MARGIN, MIN_SIMILARITY, searchMemoriesHybrid } from "../src/memory.ts";
import { createMemory, createUser, setEmbedding } from "../src/store.ts";

type EvalSet = {
  users: string[];
  memories: { id: string; user: string; scope: "family" | "user"; content: string; tags: string[]; saved?: string }[];
  queries: { user: string; kind: string; query: string; expected: string | null }[];
  context: { user: string; kind: string; query: string; needs: string[]; absent?: string[] }[];
};

const model = process.env.LUMI_EMBED_MODEL;
if (!model) throw new Error("LUMI_EMBED_MODEL is not set");
const config = { url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1", model, timeoutMs: 60_000 };
const set = (await Bun.file(new URL("memories.json", import.meta.url)).json()) as EvalSet;

const db = openDatabase(":memory:");
const timeZone = "Europe/Berlin";
const users = new Map(
  set.users.map((name) => [name, createUser(db, { name, role: "member", locale: "de-DE", timeZone }).id]),
);
// Every question is asked at 10:00 on the day the set states, so "next week" has the same meaning in every run.
const asked = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone };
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
  const saved = createMemory(
    db,
    userId(memory.user),
    { ...memory, createdBy: "user" },
    // Without a day of its own a memory was saved when the set was written, so a run gives the same result on any day.
    Date.parse(memory.saved ?? "2026-12-18"),
  );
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
  const found = searchMemoriesHybrid(db, userId(query.user), query.query, vector && { model, vector }, 5, {
    time: asked,
  }).map((memory) => names.get(memory.id) ?? "?");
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

// As many as a chat turn shows: CONTEXT_MEMORIES in src/chat.ts.
const CONTEXT = 8;
const PASS = 0.9;
const kinds = new Map<string, { asked: number; right: number; needed: number; found: number; lines: string[] }>();
for (const question of set.context) {
  const [vector] = await embed(config, [question.query], "query");
  const found = searchMemoriesHybrid(db, userId(question.user), question.query, vector && { model, vector }, CONTEXT, {
    time: asked,
  }).map((memory) => names.get(memory.id) ?? "?");
  const missing = question.needs.filter((id) => !found.includes(id));
  const unwanted = question.needs.length === 0 ? found : (question.absent ?? []).filter((id) => found.includes(id));
  const kind = kinds.get(question.kind) ?? { asked: 0, right: 0, needed: 0, found: 0, lines: [] };
  kinds.set(question.kind, kind);
  kind.asked++;
  kind.needed += question.needs.length;
  kind.found += question.needs.length - missing.length;
  if (missing.length === 0 && unwanted.length === 0) kind.right++;
  else
    kind.lines.push(
      `  ${question.user}: "${question.query}"${missing.length ? ` missing ${missing.join(", ")}` : ""}${unwanted.length ? ` unwanted ${unwanted.join(", ")}` : ""}`,
    );
}
console.log(`context questions, the ${CONTEXT} memories of a chat turn:`);
for (const [name, kind] of kinds) {
  const share = kind.needed > 0 ? `, ${kind.found}/${kind.needed} needed memories shown` : "";
  console.log(
    `${kind.right / kind.asked >= PASS ? "pass" : "FAIL"} ${name}: ${kind.right}/${kind.asked} questions${share}`,
  );
  for (const line of kind.lines) console.log(line);
}
