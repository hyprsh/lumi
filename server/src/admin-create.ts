import { databasePath } from "./admin-user.ts";
import { createPairingCode, defaultLocale, validLocale } from "./auth.ts";
import { openDatabase } from "./db.ts";
import { printPairing } from "./pairing-output.ts";
import { createUser } from "./store.ts";

const name = process.argv[2];
if (!name || process.argv.length > 4) throw new Error("Usage: bun run admin:create <name> [locale]");
const serverUrl = process.env.LUMI_URL;
if (!serverUrl) throw new Error("LUMI_URL is not set");
const locale = process.argv[3] ?? defaultLocale();
if (!validLocale(locale)) throw new Error(`Invalid locale: ${locale}`);

// Creates the database if it is missing; the path in the output shows which one it used.
const path = databasePath();
const db = openDatabase(path);
const user = createUser(db, {
  name,
  role: "admin",
  locale,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});
const { code, expiresAt } = createPairingCode(db, user.id, Date.now());
printPairing(
  `Admin ${user.name} created. Pair a device within 15 minutes (until ${new Date(expiresAt).toISOString()}).`,
  serverUrl,
  code,
  { locale, database: path },
);
