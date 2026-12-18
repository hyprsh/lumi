import { openDatabase } from "./db.ts";
import { startServer } from "./server.ts";

const model = process.env.LUMI_LLM_MODEL;
if (!model) throw new Error("LUMI_LLM_MODEL is not set");
const llm = { url: process.env.LUMI_LLM_URL ?? "http://127.0.0.1:8081/v1", model };
const embedModel = process.env.LUMI_EMBED_MODEL;
if (!embedModel) throw new Error("LUMI_EMBED_MODEL is not set");
const embed = { url: process.env.LUMI_EMBED_URL ?? "http://127.0.0.1:8082/v1", model: embedModel };

const db = openDatabase(process.env.LUMI_DB ?? "lumi.sqlite");
const autoFamily = process.env.LUMI_AUTO_FAMILY === "1";
const server = startServer(db, Number(process.env.PORT ?? 3000), { llm, embed, autoFamily });
console.log(`Lumi listens on ${server.url}`);
