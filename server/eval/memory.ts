// Retrieval quality of the memory search with the real embedding server. Not part of CI: `bun run eval:memory`.
// Loads eval/memories.json into an in-memory database, embeds through LUMI_EMBED_URL and LUMI_EMBED_MODEL, runs every
// query as its user, and prints hit rate at 1 and 5, false hits of the queries that should find nothing, and failures.
// Then the `context` questions, asked as a family member would: per kind, how many have every needed memory among the
// 8 that a chat turn puts into the context block (12 for a question about one tag, none for a greeting, thanks or
// goodbye alone), and none that must be absent. A kind passes at 90%. Every search gets the time leg and the
// asked-about tag, as in a chat turn, asked on the day the set states; the context questions also search with their
// parts (`questionParts`), as the chat turn does.
import { openDatabase } from "../src/db.ts";
import { embed } from "../src/embed.ts";
import {
  ABOUT_LIMIT,
  BEST_MARGIN,
  MIN_SIMILARITY,
  isSmallTalk,
  questionParts,
  searchMemoriesHybrid,
} from "../src/memory.ts";
import { modelConfig } from "../src/model-config.ts";
import { ASKED_AT, TIME_ZONE, loadMemorySet, readMemorySet } from "./memory-set.ts";

const { model, url } = modelConfig("EMBED");
const config = { url, model, timeoutMs: 60_000 };
const set = await readMemorySet();

const db = openDatabase(":memory:");
const { userId, names } = await loadMemorySet(db, set, config);
const asked = { now: ASKED_AT, timeZone: TIME_ZONE };

let at1 = 0;
let at5 = 0;
let expected = 0;
const falseHits: string[] = [];
const failures: string[] = [];
for (const query of set.queries) {
  const [vector] = await embed(config, [query.query], "query");
  // A question about one tag gets more than 5: only the first 5 count.
  const found = searchMemoriesHybrid(db, userId(query.user), query.query, vector && { model, vector }, 5, {
    time: asked,
    tags: true,
  })
    .slice(0, 5)
    .map((memory) => names.get(memory.id) ?? "?");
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

// As many as a chat turn shows: CONTEXT_MEMORIES in src/chat.ts, or ABOUT_LIMIT for a question about one tag.
const CONTEXT = 8;
const PASS = 0.9;
const kinds = new Map<string, { asked: number; right: number; needed: number; found: number; lines: string[] }>();
for (const question of set.context) {
  // As in a chat turn: the sentence and its parts in two requests, and a greeting, thanks or goodbye alone gets nothing.
  const partTexts = questionParts(question.query);
  const [[vector], parts] = await Promise.all([
    embed(config, [question.query], "query"),
    partTexts.length > 0 ? embed(config, partTexts, "query") : [],
  ]);
  const found = isSmallTalk(question.query)
    ? []
    : searchMemoriesHybrid(db, userId(question.user), question.query, vector && { model, vector, parts }, CONTEXT, {
        time: asked,
        tags: true,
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
console.log(`context questions, the ${CONTEXT} memories of a chat turn (${ABOUT_LIMIT} for one tag asked about):`);
for (const [name, kind] of kinds) {
  const share = kind.needed > 0 ? `, ${kind.found}/${kind.needed} needed memories shown` : "";
  console.log(
    `${kind.right / kind.asked >= PASS ? "pass" : "FAIL"} ${name}: ${kind.right}/${kind.asked} questions${share}`,
  );
  for (const line of kind.lines) console.log(line);
}
