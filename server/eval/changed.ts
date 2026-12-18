// Does the chat use the current fact when an outdated memory is shown next to it? Not part of CI:
// `bun run eval:changed [runs]`, default 3 runs, against the real servers (LUMI_LLM_URL, LUMI_LLM_MODEL,
// LUMI_EMBED_URL, LUMI_EMBED_MODEL). The `changed` questions of eval/memories.json go through the real chat as their
// users, each in a fresh conversation, at the day the set states. An answer is `current` if it names the current fact
// and not the old one, `both` if it names both, `old` if only the old one, `neither` otherwise. Read the printed
// answers: the words of `current` and `old` are a guide. Exit code 1 unless every answer is `current`.
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { ASKED_AT, loadMemorySet, readMemorySet } from "./memory-set.ts";
import { usedFact, type Use } from "./words.ts";

const model = process.env.LUMI_LLM_MODEL;
if (!model) throw new Error("LUMI_LLM_MODEL is not set");
const llm = { url: process.env.LUMI_LLM_URL ?? "http://127.0.0.1:8081/v1", model };
const embedModel = process.env.LUMI_EMBED_MODEL;
if (!embedModel) throw new Error("LUMI_EMBED_MODEL is not set");
const embedConfig = {
  url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1",
  model: embedModel,
  timeoutMs: 60_000,
};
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
      const post = (path: string, json: unknown) =>
        fetch(new URL(path, server.url), {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(json),
        });
      const response = await post("/api/chat", { clientMessageId: crypto.randomUUID(), text: question.query });
      if (!response.ok || !response.body) throw new Error(`chat failed: ${response.status}`);
      let text = "";
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") as Record<string, string> | null;
          if (event === "delta" && data) text += data.text;
          if (event === "confirm" && data) await post(`/api/confirmations/${data.confirmationId}`, { approve: false });
          if (event === "error") throw new Error(`chat failed: ${data?.code}`);
        }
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
print(`\nmodel ${model}, ${runs} runs`);
print(
  `${answers} answers: ${totals.current} current, ${totals.both} both, ${totals.old} old, ${totals.neither} neither`,
);
process.exit(totals.current === answers ? 0 : 1);
