// Does the chat use the current fact when an outdated memory is shown next to it? Not part of CI:
// `bun run eval:changed [runs]`, default 3 runs, against the real servers (LUMI_LLM_URL, LUMI_LLM_MODEL,
// LUMI_EMBED_URL, LUMI_EMBED_MODEL). The `changed` questions of eval/memories.json go through the real chat as their
// users, each in a fresh conversation, at the day the set states. An answer is `current` if it names the current fact
// and not the old one, `both` if it names both, `old` if only the old one, `neither` otherwise. Read the printed
// answers: the words of `current` and `old` are a guide. Exit code 1 unless every answer is `current`.
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { modelConfig } from "../src/model-config.ts";
import { ASKED_AT, loadMemorySet, readMemorySet } from "./memory-set.ts";
import { usedFact, type Use } from "./words.ts";
import { chatPost, sse } from "./chat-client.ts";

const llm = modelConfig("LLM");
const embedConfig = { ...modelConfig("EMBED"), timeoutMs: 60_000 };
const set = await readMemorySet();
const questions = set.context.filter((question) => question.kind === "changed");
const runs = Number(process.argv[2] ?? 3);
// The server's own log lines would bury the report; its errors still show.
const print = console.log;
console.log = () => {};

const totals: Record<Use, number> = { current: 0, both: 0, old: 0, neither: 0 };
for (let run = 1; run <= runs; run++) {
  const db = openDatabase(":memory:");
  const { userId } = await loadMemorySet(db, set, embedConfig);
  // The chat's clock stands at the time the set's questions are asked.
  const server = startServer(db, 0, { llm, embed: embedConfig, clock: () => ASKED_AT });
  try {
    const tokens = new Map<string, string>();
    for (const question of questions) {
      if (!question.current || !question.old) throw new Error(`No current and old words for "${question.query}"`);
      let token = tokens.get(question.user);
      if (token === undefined) {
        const code = createPairingCode(db, userId(question.user), ASKED_AT).code;
        const paired = pairDevice(db, code, "eval", "ios", ASKED_AT);
        if (!paired) throw new Error("pairing failed");
        token = paired.token;
        tokens.set(question.user, token);
      }
      const post = chatPost(server.url, token);
      const response = await post("/api/chat", { clientMessageId: crypto.randomUUID(), text: question.query });
      if (!response.ok || !response.body) throw new Error(`chat failed: ${response.status}`);
      let text = "";
      const stream = sse<Record<string, string> | null>(response);
      for (let frame = await stream.next(); frame; frame = await stream.next()) {
        const { event, data } = frame;
        if (event === "delta" && data) text += data.text;
        if (event === "confirm" && data) await post(`/api/confirmations/${data.confirmationId}`, { approve: false });
        if (event === "error") throw new Error(`chat failed: ${data?.code}`);
      }
      const use = usedFact(text, question.current, question.old);
      totals[use]++;
      print(`${use.padEnd(7)} | ${question.user}: ${question.query}`);
      print(`        ${text.replace(/\s+/g, " ").slice(0, 220)}`);
    }
  } finally {
    await server.stop(true);
  }
}
const answers = runs * questions.length;
print(`\nmodel ${llm.model}, ${runs} runs`);
print(
  `${answers} answers: ${totals.current} current, ${totals.both} both, ${totals.old} old, ${totals.neither} neither`,
);
process.exit(totals.current === answers ? 0 : 1);
