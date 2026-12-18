// Small helpers that many test files share.
import type { Database } from "bun:sqlite";
import { createPairingCode, pairDevice } from "../src/auth.ts";

/** Pairs a test device for `userId` and returns its token. */
export function pairToken(db: Database, userId: number, now: number): string {
  const paired = pairDevice(db, createPairingCode(db, userId, now).code, "Test", "ios", now);
  if (!paired) throw new Error("pairing failed");
  return paired.token;
}

/** Waits up to 2 s for `condition`. */
export async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error(`${what} not reached`);
}
