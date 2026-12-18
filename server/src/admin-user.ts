// Shared by the admin commands that act on an existing user.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { openDatabase } from "./db.ts";

/** The absolute path of `LUMI_DB`, default `lumi.sqlite` in the working folder. */
export const databasePath = () => resolve(process.env.LUMI_DB ?? "lumi.sqlite");

/** Opens the database, which must exist. */
export function existingDatabase(): { db: Database; path: string } {
  const path = databasePath();
  // Opening would create an empty database, and the answer would be a misleading "No user named …".
  if (!existsSync(path)) throw new Error(`No database at ${path}. Run it in server/ or set LUMI_DB.`);
  return { db: openDatabase(path), path };
}

/** The user called `name`, chosen by `id` when several share it; `retry` is the command to run with an id. */
export function userNamed(db: Database, name: string, id: string | undefined, retry: string) {
  const users = db
    .query<{ id: number; locale: string }, [string]>("SELECT id, locale FROM users WHERE name = ? ORDER BY id")
    .all(name);
  if (users.length === 0) throw new Error(`No user named ${name}`);
  const ids = users.map((u) => u.id).join(", ");
  if (users.length > 1 && !id) throw new Error(`Several users are named ${name} (ids ${ids}). Run: ${retry}`);
  const user = id ? users.find((u) => String(u.id) === id) : users[0];
  if (!user) throw new Error(`No user named ${name} with id ${id} (ids ${ids})`);
  return user;
}
