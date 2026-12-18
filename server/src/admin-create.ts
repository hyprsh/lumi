import { renderUnicodeCompact } from "uqr";
import { createPairingCode, pairingUrl } from "./auth.ts";
import { openDatabase } from "./db.ts";
import { createUser } from "./store.ts";

const name = process.argv[2];
if (!name) throw new Error("Usage: bun run admin:create <name>");
const serverUrl = process.env.LUMI_URL;
if (!serverUrl) throw new Error("LUMI_URL is not set");

const db = openDatabase(process.env.LUMI_DB ?? "lumi.sqlite");
const user = createUser(db, {
  name,
  role: "admin",
  locale: "de-DE",
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});
const { code, expiresAt } = createPairingCode(db, user.id, Date.now());
const url = pairingUrl(serverUrl, code);
console.log(
  `Admin ${user.name} created. Pair a device within 15 minutes (until ${new Date(expiresAt).toISOString()}).`,
);
console.log(`Code: ${code}\nURL:  ${url}\n`);
console.log(renderUnicodeCompact(url));
