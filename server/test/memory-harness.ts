// The database, fake embedder and helpers that every memory test file shares. Call `setupMemory()` once per file.
import { type Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { createMemories } from "../src/memory.ts";
import { createMemory, createUser, type Memory } from "../src/store.ts";
import { startFakeEmbed } from "./fake-embed.ts";

export let db: Database;
export let anna: number;
export let ben: number;
export let fake: ReturnType<typeof startFakeEmbed>;
export const config = () => ({ url: fake.url, model: "embed-a", timeoutMs: 100 });
export let services: ReturnType<typeof createMemories>[] = [];

export const memory = (userId: number, content: string, scope: "family" | "user" = "user", now?: number) =>
  createMemory(db, userId, { scope, content, createdBy: "user" }, now);
export const stored = (id: number) =>
  db
    .query<{ embedding: Uint8Array | null; model: string | null }, [number]>(
      "SELECT embedding, embedding_model AS model FROM memories WHERE id = ?",
    )
    .get(id);
export const vectorOf = (id: number) => {
  const bytes = stored(id)?.embedding;
  return bytes ? new Float32Array(bytes.slice().buffer) : undefined;
};
export const ids = (memories: Memory[]) => memories.map((m) => m.id);
export const getMemoryRow = (id: number) => db.query("SELECT content, scope FROM memories WHERE id = ?").get(id);

export { until } from "./helpers.ts";

/** A small deterministic generator of numbers in [0, 1), so a "random" database is the same in every run. */
export function seededRandom(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
}

export function service(
  options: {
    model?: string;
    timeoutMs?: number;
    retryMs?: number;
    queryTimeoutMs?: number;
    queryPauseMs?: number;
  } = {},
) {
  const { model = "embed-a", timeoutMs = 100, ...timings } = options;
  const created = createMemories(db, { ...config(), model, timeoutMs }, { retryMs: 60_000, ...timings });
  services.push(created);
  return created;
}

/** Points the shared helpers at another database. */
export function useDatabase(next: Database) {
  db = next;
}

export function setupMemory() {
  beforeAll(() => {
    fake = startFakeEmbed();
  });
  beforeEach(() => {
    for (const service of services) service.stop();
    services = [];
    fake.state.mode = "ok";
    fake.state.reject = undefined;
    fake.requests.length = 0;
    db = openDatabase(":memory:");
    const base = { role: "member", locale: "de", timeZone: "Europe/Berlin" } as const;
    anna = createUser(db, { ...base, name: "Anna" }).id;
    ben = createUser(db, { ...base, name: "Ben" }).id;
  });
  afterAll(() => fake.stop());
}
