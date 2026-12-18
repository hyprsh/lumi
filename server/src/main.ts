import { openDatabase } from "./db.ts";
import { startServer } from "./server.ts";

const db = openDatabase(process.env.LUMI_DB ?? "lumi.sqlite");
const server = startServer(db, Number(process.env.PORT ?? 3000));
console.log(`Lumi listens on ${server.url}`);
