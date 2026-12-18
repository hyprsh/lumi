import { existingDatabase, userNamed } from "./admin-user.ts";
import { createPairingCode } from "./auth.ts";
import { printPairing } from "./pairing-output.ts";

const name = process.argv[2];
const id = process.argv[3];
if (!name || process.argv.length > 4) throw new Error("Usage: bun run admin:pair <name> [id]");
const serverUrl = process.env.LUMI_URL;
if (!serverUrl) throw new Error("LUMI_URL is not set");

const { db, path } = existingDatabase();
const user = userNamed(db, name, id, `bun run admin:pair ${JSON.stringify(name)} <id>`);
const { code, expiresAt } = createPairingCode(db, user.id, Date.now());
printPairing(
  `New code for ${name}. Pair a device within 15 minutes (until ${new Date(expiresAt).toISOString()}).\nAn earlier unused code for this user no longer works.`,
  serverUrl,
  code,
  { locale: user.locale, database: path },
);
