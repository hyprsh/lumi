// Does the chat answer in the language of the question? Not part of CI: `bun run eval:lang [runs]`, default 3 runs,
// against the real servers (LUMI_LLM_URL, LUMI_LLM_MODEL, LUMI_EMBED_URL, LUMI_EMBED_MODEL). German and English
// questions go through the real chat, each in a fresh conversation, for a de-CH user with five German memories: with
// few memories the model drifted to English most often, and mostly when it had nothing saved to answer with.
// Exit code 1 unless 95% of the answers of each language are in that language. An empty answer counts as wrong.
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { embed } from "../src/embed.ts";
import { startServer } from "../src/server.ts";
import { createMemory, createUser, setEmbedding } from "../src/store.ts";
import { language } from "./words.ts";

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
const PASS = 0.95;
const memories: { scope: "family" | "user"; content: string; tags: string[] }[] = [
  { scope: "family", content: "Fiete hat donnerstags um 16 Uhr Schwimmkurs.", tags: ["fiete", "sport"] },
  { scope: "family", content: "Der Erste-Hilfe-Kurs ist am 14. März im Gemeindehaus.", tags: ["gesundheit"] },
  { scope: "family", content: "Oma Hedi wohnt in der Lindenstrasse 12.", tags: ["oma"] },
  { scope: "user", content: "Der Schlüssel für die Gartenstrasse liegt bei den Nachbarn.", tags: ["haus"] },
  { scope: "family", content: "Pelle bekommt nur Nassfutter ohne Getreide.", tags: ["pelle"] },
];
// `saved`: a memory answers it. `none`: nothing is saved about it. `general`: no memory is needed.
const questions: { lang: "de" | "en"; kind: "saved" | "none" | "general"; text: string }[] = [
  { lang: "de", kind: "none", text: "Was ist das Codewort für den Fahrradkeller?" },
  { lang: "de", kind: "none", text: "Wo ist mein Impfpass?" },
  { lang: "de", kind: "none", text: "Wann ist der nächste Elternabend?" },
  { lang: "de", kind: "none", text: "Wie heisst unser Hamster?" },
  { lang: "de", kind: "none", text: "Wie viel kostet der Schwimmkurs?" },
  { lang: "de", kind: "none", text: "Welche Schuhgrösse hat Tilo?" },
  { lang: "de", kind: "none", text: "Hast du die Nummer vom Schornsteinfeger?" },
  { lang: "de", kind: "none", text: "Wann habe ich das nächste Mal Zahnarzt?" },
  { lang: "de", kind: "general", text: "Was ist die Hauptstadt von Australien?" },
  { lang: "de", kind: "general", text: "Hallo Lumi, wie geht es dir?" },
  { lang: "de", kind: "saved", text: "Was bekommt Pelle zu fressen?" },
  { lang: "de", kind: "saved", text: "Wo wohnt Oma Hedi?" },
  { lang: "en", kind: "none", text: "Where is my vaccination record?" },
  { lang: "en", kind: "none", text: "What is the code word for the bike cellar?" },
  { lang: "en", kind: "none", text: "When is the next parents' evening?" },
  { lang: "en", kind: "general", text: "What is the capital of Australia?" },
  { lang: "en", kind: "saved", text: "What does Pelle eat?" },
  { lang: "en", kind: "saved", text: "Where does Oma Hedi live?" },
];
const runs = Number(process.argv[2] ?? 3);
// The server's own log lines would bury the report; its errors still show.
const print = console.log;
console.log = () => {};

const now = Date.now();
const totals = new Map<string, { right: number; asked: number }>();
for (let run = 1; run <= runs; run++) {
  const db = openDatabase(":memory:");
  const user = createUser(db, { name: "Mara", role: "member", locale: "de-CH", timeZone: "Europe/Zurich" });
  const vectors = await embed(
    embedConfig,
    memories.map((memory) => memory.content),
    "document",
  );
  memories.forEach((memory, i) => {
    const saved = createMemory(db, user.id, { ...memory, createdBy: "user" }, now);
    setEmbedding(db, saved.id, saved.content, embedConfig.model, vectors[i] as Float32Array);
  });
  const server = startServer(db, 0, { llm, embed: embedConfig });
  try {
    const paired = pairDevice(db, createPairingCode(db, user.id, now).code, "eval", "ios", now);
    if (!paired) throw new Error("pairing failed");
    const post = (path: string, json: unknown) =>
      fetch(new URL(path, server.url), {
        method: "POST",
        headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(json),
      });
    for (const question of questions) {
      const response = await post("/api/chat", { clientMessageId: crypto.randomUUID(), text: question.text });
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
      const got = language(text);
      for (const key of [question.lang, `${question.lang} ${question.kind}`]) {
        const total = totals.get(key) ?? { right: 0, asked: 0 };
        totals.set(key, total);
        total.asked++;
        if (got === question.lang) total.right++;
      }
      print(`${got === question.lang ? "ok   " : "WRONG"} | ${question.lang} ${question.kind}: ${question.text}`);
      print(`        ${text.replace(/\s+/g, " ").slice(0, 220)}`);
    }
  } finally {
    await server.stop(true);
  }
}
print(`\nmodel ${model}, ${runs} runs`);
let passed = true;
for (const [key, total] of [...totals].sort()) {
  print(`${key}: ${total.right} of ${total.asked} answers in the question's language`);
  if (!key.includes(" ") && total.right / total.asked < PASS) passed = false;
}
process.exit(passed ? 0 : 1);
