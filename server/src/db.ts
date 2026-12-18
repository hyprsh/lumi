import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";

const migrationsDir = new URL("../migrations/", import.meta.url);

/** Opens the database, turns on WAL and foreign keys, and applies migrations that have not run yet. */
export function openDatabase(path: string, dir = migrationsDir): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  // Off while migrating: rebuilding a table drops it, and with foreign keys on that would cascade into its children.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    migrate(db, dir);
  } catch (error) {
    db.close();
    throw error;
  }
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

// `NNN_name.sql` files run in order, each in a transaction that fails if it leaves a broken foreign key; PRAGMA
// user_version records the last one applied.
function migrate(db: Database, dir: URL) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  let applied = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  let seen = 0;
  for (const file of files) {
    if (!/^\d{3}_.+\.sql$/.test(file)) throw new Error(`Bad migration file name: ${file}`);
    const version = Number(file.slice(0, 3));
    if (version === seen) throw new Error(`Duplicate migration version ${version}: ${file}`);
    seen = version;
    if (version <= applied) continue;
    if (version !== applied + 1) throw new Error(`Migration ${file} does not follow version ${applied}`);
    const sql = readFileSync(new URL(file, dir), "utf8");
    db.transaction(() => {
      db.exec(sql);
      if (db.query("PRAGMA foreign_key_check").get()) throw new Error(`Migration ${file} breaks a foreign key`);
      db.exec(`PRAGMA user_version = ${version}`);
    })();
    applied = version;
  }
}
