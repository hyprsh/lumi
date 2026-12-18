// Memory search by keyword and meaning, and the queue that embeds memories. See docs/memory.md#retrieval.
import type { Database } from "bun:sqlite";
import { EmbedError, embed, type EmbedConfig } from "./embed.ts";
import {
  getMemories,
  getUser,
  nextUnembedded,
  searchMemories,
  setEmbedding,
  visibleEmbeddings,
  withoutMemoryLines,
  type Memory,
  type User,
} from "./store.ts";
import { isSwiss, spell } from "./swiss.ts";

/** Meaning hits below this cosine similarity are dropped: fusion only sees ranks, so it can't tell relevance. */
// Measured with `bun run eval:memory`: this model's similarities sit in a narrow band (right matches 0.67 to 0.9,
// unrelated memories up to 0.69), so a floor alone cannot tell them apart. The margin to the best match can.
export const MIN_SIMILARITY = 0.66;
export const BEST_MARGIN = 0.05;
const CANDIDATES = 30;
const RRF_K = 60;

export type QueryVector = { model: string; vector: Float32Array };

/** Cosine similarity of two normalized vectors. Its own function: written inline it was ten times slower. */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number);
  return sum;
}

/**
 * The best visible memories for `query`: keyword hits and meaning hits combined with reciprocal rank fusion, newer
 * first on equal scores. Without a query vector, keyword hits only. May be empty.
 */
export function searchMemoriesHybrid(
  db: Database,
  userId: number,
  query: string,
  queryVector: QueryVector | undefined,
  limit = 10,
): Memory[] {
  const keyword = searchMemories(db, userId, query, CANDIDATES);
  const meaning: { id: number; similarity: number }[] = [];
  if (queryVector) {
    for (const row of visibleEmbeddings(db, userId, queryVector.model)) {
      const vector = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
      if (vector.length !== queryVector.vector.length) continue;
      const similarity = dot(queryVector.vector, vector);
      if (similarity >= MIN_SIMILARITY) meaning.push({ id: row.id, similarity });
    }
    meaning.sort((a, b) => b.similarity - a.similarity);
    const close = (meaning[0]?.similarity ?? 0) - BEST_MARGIN;
    meaning.length = Math.min(meaning.findLastIndex((hit) => hit.similarity >= close) + 1, CANDIDATES);
  }
  const scores = new Map<number, number>();
  const add = (id: number, rank: number) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
  keyword.forEach((memory, rank) => add(memory.id, rank));
  meaning.forEach((hit, rank) => add(hit.id, rank));
  const byId = new Map(keyword.map((memory) => [memory.id, memory]));
  const missing = meaning.map((hit) => hit.id).filter((id) => !byId.has(id));
  for (const memory of getMemories(db, userId, missing)) byId.set(memory.id, memory);
  return [...byId.values()]
    .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || b.updatedAt - a.updatedAt || b.id - a.id)
    .slice(0, limit);
}

/** One line of a context block or of a search result. Scrubbing finds it by its start, `- #<id> `. */
export function memoryLine(memory: Memory, timeZone: string): string {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone }).format(memory.updatedAt);
  const tags = memory.tags.length > 0 ? `tags: ${memory.tags.join(", ")}; ` : "";
  const scope = memory.scope === "family" ? "family" : "private";
  return `- #${memory.id} [${scope}] ${memory.content.replace(/\s+/g, " ").trim()} (${tags}${date})`;
}

/**
 * `content` keeps a memory's line only if the memory is still visible to the user and its line is unchanged. Returns the
 * ids whose lines remain.
 */
export function currentMemoryLines(
  db: Database,
  userId: number,
  content: string,
  memoryIds: number[],
): { content: string; memoryIds: number[] } {
  if (memoryIds.length === 0) return { content, memoryIds };
  const user = getUser(db, userId);
  if (!user) throw new Error("Unknown user");
  const current = new Map(getMemories(db, userId, memoryIds).map((memory) => [memory.id, memory]));
  const lines = content.split("\n");
  const stale = memoryIds.filter((id) => {
    const memory = current.get(id);
    return !memory || !lines.includes(memoryLine(memory, user.timeZone));
  });
  return { content: withoutMemoryLines(content, stale), memoryIds: memoryIds.filter((id) => !stale.includes(id)) };
}

export type MemoryOptions = {
  /** After a sweep in which an embedding failed, the failed memories are tried again this much later. */
  retryMs?: number;
  /** The query embedding sits in front of every chat turn, so it may take only this long. */
  queryTimeoutMs?: number;
  /** After the query embedding failed, searches use keywords only for this long. */
  queryPauseMs?: number;
};

/**
 * Embeds memories in the background, one at a time, and searches with the query embedded. Writes never wait for it:
 * a memory without an embedding of the configured model is picked up by `wake`, which runs at start and after writes.
 * A memory that failed is skipped until the retry, `retryMs` after the sweep in which it failed.
 */
export function createMemories(db: Database, config: EmbedConfig, options: MemoryOptions = {}) {
  const { retryMs = 60_000, queryTimeoutMs = 1_000, queryPauseMs = 60_000 } = options;
  let running = false;
  let retry: Timer | undefined;
  const failed = new Set<number>();
  let queryPausedUntil = 0;

  async function pump() {
    if (running) return;
    running = true;
    try {
      for (let next = nextUnembedded(db, config.model, failed); next; next = nextUnembedded(db, config.model, failed)) {
        try {
          const [vector] = await embed(config, [next.content], "document");
          if (vector) setEmbedding(db, next.id, next.content, config.model, vector);
        } catch (error) {
          if (!(error instanceof EmbedError)) throw error;
          console.error(`memory ${next.id} embedding failed: ${error.message}`);
          failed.add(next.id);
          // A 4xx rejects this text only; anything else means the server is down, so the sweep ends here.
          const rejected = error.status !== undefined && error.status >= 400 && error.status < 500;
          if (!rejected) break;
        }
      }
    } finally {
      running = false;
      if (failed.size > 0 && !retry) {
        retry = setTimeout(() => {
          retry = undefined;
          failed.clear();
          wake();
        }, retryMs);
        retry.unref();
      }
    }
  }

  function wake() {
    pump().catch((error: unknown) => console.error(error));
  }

  /** The query's vector, or undefined if the embedding server failed lately: the search then uses keywords only. */
  async function embedQuery(query: string): Promise<QueryVector | undefined> {
    if (performance.now() < queryPausedUntil) return undefined;
    try {
      const [vector] = await embed({ ...config, timeoutMs: queryTimeoutMs }, [query], "query");
      return vector && { model: config.model, vector };
    } catch (error) {
      if (!(error instanceof EmbedError)) throw error;
      queryPausedUntil = performance.now() + queryPauseMs;
      console.error(`memory search by keyword only for ${queryPauseMs} ms: ${error.message}`);
      return undefined;
    }
  }

  /** Hybrid search with the query embedded. */
  async function search(userId: number, query: string, limit: number): Promise<Memory[]> {
    return searchMemoriesHybrid(db, userId, query, await embedQuery(query), limit);
  }

  return { wake, embedQuery, search, stop: () => clearTimeout(retry) };
}

export type Memories = ReturnType<typeof createMemories>;

/** Tags are short and lower-case, so the same tag is reused. */
export function normalizeTags(tags: string[]): string[] {
  return [
    ...new Set(tags.map((tag) => tag.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean)),
  ];
}

/**
 * A memory for the app: no embedding, no owner id. `mine` tells if the user owns it; only the owner sees a suggestion.
 * `createdBy` is null once its author was deleted (the app shows "former member"). Text and tags are shown as the user
 * spells them, also when a relative wrote them.
 */
export function memoryJson(memory: Memory, user: User) {
  return {
    id: memory.id,
    scope: memory.scope,
    mine: memory.ownerUserId === user.id,
    content: spell(user, memory.content),
    previousContent: memory.previousContent === null ? null : spell(user, memory.previousContent),
    sensitive: memory.sensitive,
    suggestedScope: memory.ownerUserId === user.id ? memory.suggestedScope : null,
    tags: [...new Set(memory.tags.map((tag) => spell(user, tag)))].sort(),
    createdBy: memory.ownerUserId === null ? null : memory.createdBy,
    updatedAt: new Date(memory.updatedAt).toISOString(),
  };
}

/** Tag counts as the user spells them: for de-CH "straße" and "strasse" are one tag. */
export function tagsJson(counts: { tag: string; count: number }[], user: User) {
  if (!isSwiss(user)) return counts;
  const merged = new Map<string, number>();
  for (const { tag, count } of counts) merged.set(spell(user, tag), (merged.get(spell(user, tag)) ?? 0) + count);
  return [...merged]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
}
