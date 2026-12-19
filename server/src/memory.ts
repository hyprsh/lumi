// Memory search by keyword, meaning and time, and the queue that embeds memories. See docs/memory.md#retrieval.
import type { Database } from "bun:sqlite";
import { DAY, QUESTION_LENGTH, localDay, namedDates, questionRanges, type DayRange } from "./dates.ts";
import { EmbedError, embed, type EmbedConfig } from "./embed.ts";
import {
  datedMemories,
  getMemories,
  getUser,
  nextUnembedded,
  searchMemories,
  setEmbedding,
  taggedMemories,
  visibleEmbeddings,
  visibleTags,
  withoutMemoryLines,
  type Memory,
  type User,
} from "./store.ts";
import { isStopWord, normalize } from "./search.ts";
import { isSwiss, spell, swiss } from "./swiss.ts";

/** Meaning hits below this cosine similarity are dropped: fusion only sees ranks, so it can't tell relevance. */
// Measured with `bun run eval:memory`: this model's similarities sit in a narrow band (right matches 0.67 to 0.9,
// unrelated memories up to 0.69), so a floor alone cannot tell them apart. The margin to the best match can.
export const MIN_SIMILARITY = 0.66;
export const BEST_MARGIN = 0.05;
/**
 * The chat turn also searches with each part of its question (see `questionParts`), so a second topic is judged against
 * its own best match. Only when the whole sentence's best scores at least this: under it the question is mostly about
 * nothing saved, and single words find unrelated memories at 0.70 to 0.75 (measured with `bun run eval:memory`).
 */
export const PARTS_FROM = 0.7;
/** At most this many parts are embedded per question: with 6 the indirect questions lost a memory. */
export const MAX_PARTS = 8;
const CANDIDATES = 30;
const RRF_K = 60;
/** A question about one person or pet gets this many memories, because one often has more than 8. */
export const ABOUT_LIMIT = 12;

/** `parts`: the vectors of the question's parts, for the chat turn's search. */
export type QueryVector = { model: string; vector: Float32Array; parts?: Float32Array[] };
/** When the question was asked, for a search by the time it names. */
export type SearchTime = { now: number; timeZone: string };

/** Cosine similarity of two normalized vectors. Its own function: written inline it was ten times slower. */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number);
  return sum;
}

// The dates of a memory's text, kept per database while its text, its day of saving and the time zone stay. Only
// numbers, no text; bounded, so the entry of a deleted memory leaves with the oldest.
type Parsed = { key: string; saved: number; dates: DayRange[] };
const parsed = new WeakMap<Database, Map<number, Parsed>>();
const PARSED_MAX = 20_000;
function datesOf(db: Database, memory: Memory, timeZone: string): Parsed {
  let cache = parsed.get(db);
  if (!cache) parsed.set(db, (cache = new Map<number, Parsed>()));
  const key = `${Bun.hash(memory.content)} ${memory.updatedAt} ${timeZone}`;
  const known = cache.get(memory.id);
  if (known?.key === key) return known;
  const saved = localDay(memory.updatedAt, timeZone);
  const entry = { key, saved, dates: namedDates(memory.content, saved) };
  cache.delete(memory.id);
  cache.set(memory.id, entry);
  if (cache.size > PARSED_MAX) cache.delete(cache.keys().next().value as number);
  return entry;
}

/**
 * Visible memories whose text names a date in a range of the question, or saved in one whose `saved` is set (see
 * `questionRanges`). By the first range they fall in; a range to come or running lists the earliest day first, one
 * that has ended the newest first. Empty if the question names no time.
 */
function inTime(db: Database, userId: number, query: string, time: SearchTime): Memory[] {
  const ranges = questionRanges(query, time);
  if (ranges.length === 0) return [];
  const today = localDay(time.now, time.timeZone);
  // A day wider on both sides, for the time zone; the exact day is checked below.
  let from = Infinity;
  let to = -Infinity;
  for (const range of ranges.filter((range) => range.saved)) {
    from = Math.min(from, (range.from - 1) * DAY);
    to = Math.max(to, (range.to + 2) * DAY);
  }
  const hits: { memory: Memory; range: number; day: number }[] = [];
  for (const memory of datedMemories(db, userId, from, to)) {
    const { saved, dates } = datesOf(db, memory, time.timeZone);
    for (const [index, range] of ranges.entries()) {
      const past = range.to < today;
      let day: number | undefined;
      const take = (at: number) => {
        if (day === undefined || (past ? at > day : at < day)) day = at;
      };
      for (const date of dates)
        if (date.from <= range.to && date.to >= range.from)
          take(past ? Math.min(date.to, range.to) : Math.max(date.from, range.from));
      if (range.saved && saved >= range.from && saved <= range.to) take(saved);
      if (day !== undefined) {
        hits.push({ memory, range: index, day: past ? -day : day });
        break;
      }
    }
  }
  return hits
    .sort(
      (a, b) =>
        a.range - b.range || a.day - b.day || b.memory.updatedAt - a.memory.updatedAt || b.memory.id - a.memory.id,
    )
    .map((hit) => hit.memory);
}

const ABOUT = new Set(["about", "über", "ueber"]);
const ME = new Set(["me", "myself", "mich"]);
/** The longest tag of several words that is looked for after "about" or "über". */
const TAG_WORDS = 4;

/**
 * The one tag the question asks about, or undefined: "about", "über" or "ueber" directly followed by the words of a
 * visible tag (the longest one starting there, up to 4 words), by "me", "myself" or "mich" if the user's name is a
 * visible tag (`me`), or a query of at most 4 words that is nothing but a visible tag. Compared in lower case, NFC, with
 * ß as ss; words are split at anything but letters, digits and apostrophes, and joined with spaces or hyphens, so a
 * genitive ("Pelles", "Pelle's") is a different word. Two different tags asked about: none.
 */
function askedTag(db: Database, userId: number, query: string): { tag: string; me: boolean } | undefined {
  const words = swiss(query.normalize("NFC").toLowerCase())
    .split(/[^\p{L}\p{N}'’]+/u)
    .filter(Boolean);
  // Each place lists its candidates, longest first.
  const places: { candidates: string[]; me: boolean }[] = [];
  const phrases = (from: number) => {
    const found: string[] = [];
    for (let end = from; end < Math.min(words.length, from + TAG_WORDS); end++)
      found.unshift(...new Set([words.slice(from, end + 1).join(" "), words.slice(from, end + 1).join("-")]));
    return found;
  };
  let name: string | undefined;
  for (let at = 1; at < words.length; at++) {
    if (!ABOUT.has(words[at - 1] as string)) continue;
    if (ME.has(words[at] as string)) {
      if (name === undefined) {
        const user = getUser(db, userId);
        if (!user) throw new Error("Unknown user");
        name = swiss(user.name.normalize("NFC").toLowerCase()).trim().replace(/\s+/g, " ");
      }
      places.push({ candidates: [name], me: true });
    } else places.push({ candidates: phrases(at), me: false });
  }
  if (words.length <= TAG_WORDS) places.push({ candidates: [words.join(" "), words.join("-")], me: false });
  if (places.length === 0) return undefined;
  const visible = new Set(visibleTags(db, userId, [...new Set(places.flatMap((place) => place.candidates))]));
  const asked = new Map<string, boolean>();
  for (const place of places) {
    const tag = place.candidates.find((candidate) => visible.has(candidate));
    if (tag !== undefined) asked.set(tag, (asked.get(tag) ?? true) && place.me);
  }
  const [only] = asked;
  return asked.size === 1 && only ? { tag: only[0], me: only[1] } : undefined;
}

/**
 * The part of a chat message its memories are searched with: the first 1,000 characters hold the question (a pasted
 * text may follow), and ranking the keyword hits costs a pass over every match per word. A word the cut left half is
 * dropped, since half a word finds other memories.
 */
export const questionOf = (text: string) =>
  text.length > QUESTION_LENGTH ? text.slice(0, QUESTION_LENGTH + 1).replace(/[\p{L}\p{N}]+$/u, "") : text;

/**
 * The parts of a question that are searched with besides the whole sentence: its content words (three letters or more,
 * no stop words, each once) and the pairs of neighbouring ones, at most MAX_PARTS. None for fewer than two words.
 */
export function questionParts(question: string): string[] {
  const words = [
    ...new Set(question.split(/[^\p{L}\p{N}]+/u).filter((word) => [...word].length >= 3 && !isStopWord(word))),
  ];
  if (words.length < 2) return [];
  return [...words, ...words.slice(1).map((word, i) => `${words[i]} ${word}`)].slice(0, MAX_PARTS);
}

// Greetings, thanks and goodbyes in German, Swiss German and English, as `normalize` writes them (ü as ue, ß as ss),
// without apostrophes. A word that can carry a question ("morgen", "dann", "wie") counts only inside its phrase.
const SMALL_TALK = [
  ...["hallo", "hi", "hey", "hoi", "sali", "grueezi", "grueessech", "moin", "servus", "gruess gott", "hoi zaeme"],
  ...["sali zaeme", "hallo zusammen", "grueezi mitenand", "guten morgen", "guten tag", "guten abend", "gute nacht"],
  ...["wie gehts", "wie gehts dir", "wie geht es dir", "wie geht es", "alles klar", "danke", "danke dir", "danke sehr"],
  ...["dankeschoen", "danke schoen", "vielen dank", "vielen lieben dank", "herzlichen dank", "danke vielmals", "merci"],
  ...["merci vilmal", "merci vielmals", "das wars", "das waers", "tschuess", "tschues", "tschau", "ciao", "ade"],
  ...["adieu", "uf wiederluege", "auf wiedersehen", "bis morgen", "bis dann", "bis spaeter", "bis bald", "bis morn"],
  ...["ok", "okay", "hello", "thanks", "thanks a lot", "thank you", "thank you so much", "thx", "cheers", "bye"],
  ...["goodbye", "good morning", "good evening", "good afternoon", "good night", "how are you", "see you"],
  ...["see you later"],
];
// The whole message, phrase after phrase; the longest first, so "wie geht es dir" is not cut after "wie geht es".
const SMALL_TALK_PATTERN = new RegExp(`^(?:(?:${SMALL_TALK.toSorted((a, b) => b.length - a.length).join("|")}) )+$`);

/**
 * True for a message that is nothing but greetings, thanks or goodbyes ("Hallo Lumi, wie geht's?", "Danke, bis dann."):
 * it gets no memories, because nothing in it can be searched for and memories found by meaning would only cost tokens.
 * "Lumi" is left out first; a message with nothing else searches as before, and so does any other word ("Morgen?").
 */
export function isSmallTalk(text: string): boolean {
  const words = normalize(text.normalize("NFC"))
    .replace(/['’‘´`]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && word !== "lumi");
  return words.length > 0 && SMALL_TALK_PATTERN.test(`${words.join(" ")} `);
}

/**
 * The best visible memories for `query`: keyword hits and meaning hits combined with reciprocal rank fusion, newer
 * first on equal scores. Without a query vector, no meaning hits. With `time`, a third list: the memories of the
 * time the query names (see `inTime`), those of the other two first; those it alone found fill the places the other two
 * leave empty and take at most half of the rest.
 * With `tags`, a question that asks about one tag (see `askedTag`) gets that tag's other memories after the normal list,
 * newest first, up to `max(limit, ABOUT_LIMIT)`; a question about the user ("über mich") gets the user's own first.
 * `exclude` leaves memories out before the list is cut. May be empty.
 */
export function searchMemoriesHybrid(
  db: Database,
  userId: number,
  query: string,
  queryVector: QueryVector | undefined,
  limit = 10,
  options: { time?: SearchTime; tags?: boolean; exclude?: ReadonlySet<number> } = {},
): Memory[] {
  const keyword = searchMemories(db, userId, query, CANDIDATES);
  const meaning: { id: number; similarity: number }[] = [];
  // The best memory of each part of the question, if it clears the whole sentence's own bar.
  const partBest: number[] = [];
  if (queryVector) {
    const vectors: { id: number; vector: Float32Array; similarity: number }[] = [];
    for (const row of visibleEmbeddings(db, userId, queryVector.model)) {
      const vector = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
      if (vector.length !== queryVector.vector.length) continue;
      const similarity = dot(queryVector.vector, vector);
      vectors.push({ id: row.id, vector, similarity });
      if (similarity >= MIN_SIMILARITY) meaning.push({ id: row.id, similarity });
    }
    meaning.sort((a, b) => b.similarity - a.similarity);
    const best = meaning[0]?.similarity ?? 0;
    const close = best - BEST_MARGIN;
    meaning.length = Math.min(meaning.findLastIndex((hit) => hit.similarity >= close) + 1, CANDIDATES);
    // Each part looks among the whole sentence's 30 nearest memories only: over all of 10,000, eight parts tripled the
    // time of a search, and on the evaluation set this pool changed no result.
    const parts = best >= PARTS_FROM ? (queryVector.parts ?? []) : [];
    const nearest = parts.length > 0 ? vectors.sort((a, b) => b.similarity - a.similarity).slice(0, CANDIDATES) : [];
    for (const part of parts) {
      let top: { id: number; similarity: number } | undefined;
      for (const { id, vector } of nearest) {
        const similarity = dot(part, vector);
        if (!top || similarity > top.similarity) top = { id, similarity };
      }
      if (top && top.similarity >= close && !partBest.includes(top.id)) partBest.push(top.id);
    }
  }
  const scores = new Map<number, number>();
  const add = (id: number, rank: number) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
  keyword.forEach((memory, rank) => add(memory.id, rank));
  meaning.forEach((hit, rank) => add(hit.id, rank));
  const byId = new Map(keyword.map((memory) => [memory.id, memory]));
  const missing = meaning.map((hit) => hit.id).filter((id) => !byId.has(id));
  for (const memory of getMemories(db, userId, missing)) byId.set(memory.id, memory);
  const others = new Map(scores);
  if (options.time) {
    const hits = inTime(db, userId, query, options.time);
    const found = hits
      .filter((memory) => others.has(memory.id))
      .sort((a, b) => (others.get(b.id) ?? 0) - (others.get(a.id) ?? 0));
    const alone = hits.filter((memory) => !others.has(memory.id));
    [...found, ...alone].slice(0, CANDIDATES).forEach((memory, rank) => {
      add(memory.id, rank);
      byId.set(memory.id, memory);
    });
  }
  const kept = [...byId.values()].filter((memory) => !options.exclude?.has(memory.id));
  // A week or a month may hold many memories: those found by time alone fill the places the other legs leave empty,
  // and take at most half of the rest, so the other legs' best hits stay.
  let timeOnly = Math.max(Math.ceil(limit / 2), limit - kept.filter((memory) => others.has(memory.id)).length);
  kept.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || b.updatedAt - a.updatedAt || b.id - a.id);
  let best = kept.filter((memory) => others.has(memory.id) || timeOnly-- > 0).slice(0, limit);
  // A part's best memory that the list misses takes one of the last places, at most half of them, so each topic of a
  // question gets its memory and the best hits of the whole sentence stay.
  const listedIds = new Set(best.map((memory) => memory.id));
  const extra = partBest
    .filter((id) => !listedIds.has(id) && !options.exclude?.has(id))
    .slice(0, Math.floor(limit / 2));
  if (extra.length > 0) {
    const extraMemories = getMemories(db, userId, extra).sort((a, b) => extra.indexOf(a.id) - extra.indexOf(b.id));
    best = [...best.slice(0, Math.min(best.length, limit - extraMemories.length)), ...extraMemories];
  }
  const asked = options.tags ? askedTag(db, userId, query) : undefined;
  if (!asked) return best;
  const listed = new Set(best.map((memory) => memory.id));
  if (!asked.me) {
    // A named tag only adds: after the normal list, its other memories, newest first. A place recognised by mistake
    // ("über Weihnachten gebucht") so never pushes out a hit of the other legs.
    const room = Math.max(limit, ABOUT_LIMIT) - best.length;
    if (room <= 0) return best;
    return [...best, ...taggedMemories(db, userId, asked.tag, [...(options.exclude ?? []), ...listed], room)];
  }
  // About me: the question has no word to search for, so the user's own memories come first (those the legs found, in
  // their order, then the newest), at most ABOUT_LIMIT, then the normal list.
  const found = kept.filter((memory) => memory.tags.some((other) => swiss(other) === asked.tag)).slice(0, ABOUT_LIMIT);
  const room = ABOUT_LIMIT - found.length;
  const skip = [...(options.exclude ?? []), ...found.map((memory) => memory.id)];
  const first = room > 0 ? [...found, ...taggedMemories(db, userId, asked.tag, skip, room)] : found;
  const shown = new Set(first.map((memory) => memory.id));
  return [...first, ...best.filter((memory) => !shown.has(memory.id))].slice(0, Math.max(limit, first.length));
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
  /** After the query embedding failed, searches use keywords and time only for this long. */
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

  /**
   * The query's vector and those of its `parts`, or undefined if the embedding server failed lately: the search then
   * uses keywords and time only. The parts go in a second request, sent at the same time: in one batch with them the
   * sentence's own vector came out slightly different, which changed results of the whole-sentence search.
   */
  async function embedQuery(query: string, parts: string[] = []): Promise<QueryVector | undefined> {
    if (performance.now() < queryPausedUntil) return undefined;
    try {
      const short = { ...config, timeoutMs: queryTimeoutMs };
      const [[vector], partVectors] = await Promise.all([
        embed(short, [query], "query"),
        parts.length > 0 ? embed(short, parts, "query") : [],
      ]);
      if (!vector) return undefined;
      return partVectors.length > 0
        ? { model: config.model, vector, parts: partVectors }
        : { model: config.model, vector };
    } catch (error) {
      if (!(error instanceof EmbedError)) throw error;
      queryPausedUntil = performance.now() + queryPauseMs;
      console.error(`memory search by keyword only for ${queryPauseMs} ms: ${error.message}`);
      return undefined;
    }
  }

  /** Hybrid search with the query embedded, as `search_memory` uses it: by time, and by a tag the query asks about. */
  async function search(userId: number, query: string, limit: number, time?: SearchTime): Promise<Memory[]> {
    return searchMemoriesHybrid(db, userId, query, await embedQuery(query), limit, { time, tags: true });
  }

  return { wake, embedQuery, search, stop: () => clearTimeout(retry) };
}

export type Memories = ReturnType<typeof createMemories>;

/**
 * Tags are short and lower-case, so the same tag is reused. A comma or semicolon becomes a space, so a list of tags
 * reads the same way it is stored.
 */
export function normalizeTags(tags: string[]): string[] {
  return [
    ...new Set(
      tags
        .map((tag) => tag.normalize("NFC").replace(/[,;]/g, " ").replace(/\s+/g, " ").trim().toLowerCase())
        .filter(Boolean),
    ),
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
