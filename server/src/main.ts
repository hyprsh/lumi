import { openDatabase } from "./db.ts";
import { startServer } from "./server.ts";

const model = process.env.LUMI_LLM_MODEL;
if (!model) throw new Error("LUMI_LLM_MODEL is not set");
const llm = { url: process.env.LUMI_LLM_URL ?? "http://127.0.0.1:8081/v1", model };

const db = openDatabase(process.env.LUMI_DB ?? "lumi.sqlite");
const server = startServer(db, Number(process.env.PORT ?? 3000), { llm });
console.log(`Lumi listens on ${server.url}`);
