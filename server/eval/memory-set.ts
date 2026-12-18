// The invented family of eval/memories.json and how the evaluations load it into an in-memory database.
import type { Database } from "bun:sqlite";
import { embed, type EmbedConfig } from "../src/embed.ts";
import { createMemory, createUser, setEmbedding } from "../src/store.ts";

export type MemorySet = {
  users: string[];
  memories: { id: string; user: string; scope: "family" | "user"; content: string; tags: string[]; saved?: string }[];
  queries: { user: string; kind: string; query: string; expected: string | null }[];
  context: {
    user: string;
    kind: string;
    query: string;
    needs: string[];
    absent?: string[];
    /** Only `changed`: words that show an answer used the current or the outdated fact. */
    current?: string[];
    old?: string[];
  }[];
};

export const TIME_ZONE = "Europe/Berlin";
/** Every question is asked at 10:00 on the day the set states, so "next week" has the same meaning in every run. */
export const ASKED_AT = Date.parse("2027-01-08T10:00:00+01:00");

export async function readMemorySet(): Promise<MemorySet> {
  return (await Bun.file(new URL("memories.json", import.meta.url)).json()) as MemorySet;
}

/** Creates the users and the embedded memories. Returns the user ids and the set's name for each memory id. */
export async function loadMemorySet(db: Database, set: MemorySet, config: EmbedConfig) {
  const users = new Map(
    set.users.map((name) => [name, createUser(db, { name, role: "member", locale: "de-DE", timeZone: TIME_ZONE }).id]),
  );
  const userId = (name: string) => {
    const id = users.get(name);
    if (id === undefined) throw new Error(`Unknown user ${name}`);
    return id;
  };
  const names = new Map<number, string>();
  const vectors = await embed(
    config,
    set.memories.map((memory) => memory.content),
    "document",
  );
  for (const [i, memory] of set.memories.entries()) {
    const saved = createMemory(
      db,
      userId(memory.user),
      { ...memory, createdBy: "user" },
      // Without a day of its own a memory was saved when the set was written, so a run gives the same result on any day.
      Date.parse(memory.saved ?? "2026-12-18"),
    );
    setEmbedding(db, saved.id, saved.content, config.model, vectors[i] as Float32Array);
    names.set(saved.id, memory.id);
  }
  return { userId, names };
}
