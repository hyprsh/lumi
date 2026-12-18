import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createPairingCode } from "./auth.ts";
import { openDatabase } from "./db.ts";
import { printPairing } from "./pairing-output.ts";

const name = process.argv[2];
const id = process.argv[3];
if (!name || process.argv.length > 4) throw new Error("Usage: bun run admin:pair <name> [id]");
const serverUrl = process.env.LUMI_URL;
if (!serverUrl) throw new Error("LUMI_URL is not set");

const path = resolve(process.env.LUMI_DB ?? "lumi.sqlite");
// Opening would create an empty database, and the answer would be a misleading "No user named …".
if (!existsSync(path)) throw new Error(`No database at ${path}. Run it in server/ or set LUMI_DB.`);
const db = openDatabase(path);
const users = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE name = ? ORDER BY id").all(name);
if (users.length === 0) throw new Error(`No user named ${name}`);
const ids = users.map((u) => u.id).join(", ");
if (users.length > 1 && !id) {
  throw new Error(`Several users are named ${name} (ids ${ids}). Run: bun run admin:pair ${JSON.stringify(name)} <id>`);
}
const user = id ? users.find((u) => String(u.id) === id) : users[0];
if (!user) throw new Error(`No user named ${name} with id ${id} (ids ${ids})`);
const { code, expiresAt } = createPairingCode(db, user.id, Date.now());
printPairing(
  `New code for ${name}. Pair a device within 15 minutes (until ${new Date(expiresAt).toISOString()}).\nAn earlier unused code for this user no longer works.`,
  serverUrl,
  code,
);
