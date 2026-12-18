import { defaultLocale } from "./auth.ts";
import { openDatabase } from "./db.ts";
import { chatCheck, createHealth, embedCheck, voiceCheck } from "./health.ts";
import { startServer } from "./server.ts";
import { brave, searxng } from "./web-search.ts";

const model = process.env.LUMI_LLM_MODEL;
if (!model) throw new Error("LUMI_LLM_MODEL is not set");
const llm = { url: process.env.LUMI_LLM_URL ?? "http://127.0.0.1:8081/v1", model };
const embedModel = process.env.LUMI_EMBED_MODEL;
if (!embedModel) throw new Error("LUMI_EMBED_MODEL is not set");
const embed = { url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1", model: embedModel };

const db = openDatabase(process.env.LUMI_DB ?? "lumi.sqlite");
const autoFamily = process.env.LUMI_AUTO_FAMILY === "1";
const searxngUrl = process.env.LUMI_SEARXNG_URL;
const braveKey = process.env.LUMI_BRAVE_KEY;
const providers = [searxngUrl ? searxng(searxngUrl) : undefined, braveKey ? brave(braveKey) : undefined].filter(
  (provider) => provider !== undefined,
);
console.log(
  providers.length > 0
    ? `Web search: ${providers.map((provider) => provider.name).join(", ")}`
    : "Web search is off: set LUMI_SEARXNG_URL or LUMI_BRAVE_KEY",
);
const voice = { url: process.env.LUMI_VOICE_URL ?? "ws://127.0.0.1:8090" };
const locale = defaultLocale();
const server = startServer(db, Number(process.env.PORT ?? 3000), {
  llm,
  embed,
  autoFamily,
  search: { providers },
  voice,
  locale,
  health: (busy) =>
    createHealth({
      checks: { llm: chatCheck(llm), embed: embedCheck(embed), voice: voiceCheck(voice.url) },
      jobs: { llm: process.env.LUMI_LLM_JOB, embed: process.env.LUMI_EMBED_JOB, voice: process.env.LUMI_VOICE_JOB },
      busy,
    }),
});
console.log(`Lumi listens on ${server.url}`);
