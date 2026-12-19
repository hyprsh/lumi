// Small helpers that many test files share.
import type { Database } from "bun:sqlite";
import { spyOn, type Mock } from "bun:test";
import { createPairingCode, pairDevice } from "../src/auth.ts";
import type { ToolContext } from "../src/tools.ts";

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

/** Runs `run` with `console[method]` silenced, restores it in every path, and hands `run` the spy to assert on. */
export async function silenced<T>(
  method: "error" | "log" | "warn",
  run: (spy: Mock<(...args: unknown[]) => void>) => T | Promise<T>,
): Promise<T> {
  const spy = spyOn(console, method).mockImplementation(() => {});
  try {
    return await run(spy);
  } finally {
    spy.mockRestore();
  }
}

type CallInit = RequestInit & { token?: string; json?: unknown };

/** A request to a test server: `token` becomes a bearer header, `json` the body. */
export function callApi(server: { url: URL }, path: string, init: CallInit = {}) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  return fetch(new URL(path, server.url), {
    ...init,
    headers,
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
}

/** A tool context with inert defaults; a test names what it checks. */
export function buildToolContext(
  fields: Pick<ToolContext, "db" | "user" | "conversationId" | "userMessageId"> & Partial<ToolContext>,
): ToolContext {
  return {
    signal: new AbortController().signal,
    clock: () => 0,
    autoFamily: false,
    memories: {} as ToolContext["memories"],
    publish: () => {},
    roundMemoryIds: () => [],
    ...fields,
  };
}
