import { existingDatabase, userNamed } from "./admin-user.ts";
import { updateProfile, validLocale } from "./auth.ts";

const [name, locale, id] = process.argv.slice(2);
if (!name || !locale || process.argv.length > 5) throw new Error("Usage: bun run admin:locale <name> <locale> [id]");
if (!validLocale(locale)) throw new Error(`Invalid locale: ${locale}`);

const { db, path } = existingDatabase();
const user = userNamed(db, name, id, `bun run admin:locale ${JSON.stringify(name)} <locale> <id>`);
updateProfile(db, user.id, { locale });
console.log(`${name} (id ${user.id}) now has the locale ${locale}, before ${user.locale}.\nDatabase: ${path}`);
