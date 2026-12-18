// Finds words from sensitive memories in a web search query. See docs/tools.md#web-search.
import type { Memory } from "./store.ts";
import { normalize } from "./search.ts";

const MIN_LENGTH = 4;
/** Two different words of at least this length match if they share a prefix this long... */
const MIN_PREFIX = 6;
/** ...that is also at least this share of the shorter word, in tenths. */
const PREFIX_TENTHS = 7;
/** A word of MIN_LENGTH up to MIN_PREFIX - 1 characters also matches itself with one of these endings. */
const ENDINGS = ["s", "es", "n", "en", "e"];
/** A word the user wrote allows a query word at most this many characters longer. */
const ALLOW_LONGER = 2;
/** A memory word of 2 or 3 capitals ("MS", "OP", "HIV") is protected as a whole word. */
const CAPITALS = /^\p{Lu}{2,3}$/u;

// Folded (ä→ae, ß→ss) function words and words so common that they carry nothing. Only words of MIN_LENGTH or more
// count, so shorter ones are left out. Names that fold to a common word ("Will", "Groß", "Bald", "Best") are not here.
const STOP_WORDS = new Set(
  (
    "aber alle allem allen aller alles also andere anderen auch beim bisschen bist bitte damit danach dann darf " +
    "darum dass davon dein deine deinem deinen deiner denn dich diese diesem diesen dieser dieses doch dort durch eine " +
    "einem einen einer eines einfach etwa etwas euch euer eure fuer ganz gegen gern gerne gibt gute guten habe " +
    "haben hast hatte hatten heute hier ihnen ihre ihrem ihren ihrer immer jede jedem jeden jeder jetzt kann kannst " +
    "kein keine koennen koennte machen mache macht mehr mein meine meinem meinen meiner mich mochte moechte morgen nach " +
    "naechste nicht noch oder ohne schon sehr sein seine seit sich sind soll sollte sondern such suche suchen ueber " +
    "unser unsere unter viel viele vielleicht wann warum weil welche welcher wenig wenn werden wieder wird " +
    "wirklich woche wollen wurde wuerde zeit zwischen " +
    "montag dienstag mittwoch donnerstag freitag samstag sonntag januar jaenner februar maerz april juni juli august " +
    "september oktober november dezember " +
    "about above after again against also always another anything back because been before being below between " +
    "both come could does doing done down during each even every find first from further give going good have having " +
    "help here into itself just know last like look made make many more most much must need never next once only " +
    "other over please really said same search should since some something still such take tell than that their " +
    "them then there these they thing things this those through time today tomorrow under until very want week well " +
    "were what when where which while with would year your yours " +
    "monday tuesday wednesday thursday friday saturday sunday january february march april june july august " +
    "september october november december"
  ).split(" "),
);

const SURROGATE = /[\uD800-\uDFFF]/;
/** In code points. */
const length = (word: string) => (SURROGATE.test(word) ? [...word].length : word.length);
/** The first MIN_PREFIX code points. */
const prefixKey = (word: string) =>
  SURROGATE.test(word) ? [...word].slice(0, MIN_PREFIX).join("") : word.slice(0, MIN_PREFIX);

/**
 * The text all three inputs (memory, user text, query) go through first: compatibility forms (fullwidth letters),
 * without format characters (zero-width space, soft hyphen), Unicode hyphens as "-", and digit groups joined, so
 * "5.400", "5 400" and "5400" are one word.
 */
const prepare = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\u2010\u2011]/g, "-")
    .replace(/(?<=\p{N})(?:[.,'’]|\s+)(?=\p{N})/gu, "");

/** A word as compared: lower case, ä→ae, ß→ss like the keyword search, then without accents and hyphens. */
const fold = (word: string) =>
  /^[a-zA-Z0-9-]*$/.test(word)
    ? word.toLowerCase().replaceAll("-", "")
    : normalize(word)
        .normalize("NFD")
        .replace(/[\p{M}-]/gu, "");

/** `whole` marks the whole form of a hyphenated word, which matches only exactly. */
type Word = { written: string; folded: string; whole: boolean };

/** The words of a text, as written after `prepare` and folded. A hyphenated word also counts whole ("Burn-out"). */
function words(text: string): Word[] {
  return [...prepare(text).matchAll(/[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*/gu)].flatMap(([word]) => {
    const parts = word.split("-");
    const found = parts.map((written) => ({ written, folded: fold(written), whole: false }));
    return parts.length > 1 ? [...found, { written: word, folded: fold(word), whole: true }] : found;
  });
}

const isContent = (folded: string) => length(folded) >= MIN_LENGTH && !STOP_WORDS.has(folded);
const isShort = (folded: string) => length(folded) >= 2 && length(folded) < MIN_LENGTH;

/** The folded content words of a text, in order, with repeats. */
export function contentWords(text: string): string[] {
  return words(text)
    .map((word) => word.folded)
    .filter(isContent);
}

/**
 * Equal; or one of 4 or 5 characters and the other the same with an ending from ENDINGS ("krebs", "krebses"); or both
 * at least MIN_PREFIX characters with a shared prefix of at least MIN_PREFIX characters and 70% of the shorter word
 * ("vegetarier", "vegetarische", but not "mieter", "mieten"). Characters are code points.
 */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = length(a) <= length(b) ? [[...a], [...b]] : [[...b], [...a]];
  if (short.length < MIN_PREFIX) {
    const base = short.join("");
    return short.length >= MIN_LENGTH && ENDINGS.some((ending) => long.join("") === base + ending);
  }
  let prefix = 0;
  while (prefix < short.length && short[prefix] === long[prefix]) prefix++;
  return prefix >= MIN_PREFIX && prefix * 10 >= short.length * PREFIX_TENTHS;
}

/** `whole` looks up the whole form of a hyphenated word, which matches only exactly. */
export type WordSet = { has: (word: string, whole: boolean) => boolean };

/**
 * Words found by sameWord, looked up by equality, by an ending, or among those sharing the first MIN_PREFIX characters.
 * With `longer`, a found word may be at most that many characters shorter than the one looked up.
 */
function wordSet(list: Word[], longer = Infinity): WordSet {
  const exact = new Set(list.filter((word) => !word.whole).map((word) => word.folded));
  const wholes = new Set(list.filter((word) => word.whole).map((word) => word.folded));
  const byPrefix = new Map<string, string[]>();
  for (const word of exact) {
    if (length(word) < MIN_PREFIX) continue;
    const key = prefixKey(word);
    const bucket = byPrefix.get(key);
    if (bucket) bucket.push(word);
    else byPrefix.set(key, [word]);
  }
  const short = (word: string) => length(word) >= MIN_LENGTH && length(word) < MIN_PREFIX;
  return {
    has: (word, whole) => {
      if (exact.has(word) || wholes.has(word)) return true;
      if (whole) return false;
      const size = length(word);
      if (size < MIN_LENGTH) return false;
      // An ending is at most 2 characters, within ALLOW_LONGER.
      for (const ending of ENDINGS) {
        const base = word.slice(0, -ending.length);
        if (word.endsWith(ending) && short(base) && exact.has(base)) return true;
        if (short(word) && exact.has(word + ending)) return true;
      }
      if (size < MIN_PREFIX) return false;
      const bucket = byPrefix.get(prefixKey(word)) ?? [];
      return bucket.some((other) => size <= length(other) + longer && sameWord(word, other));
    },
  };
}

/**
 * The words of the sensitive memories among `memories`, from their text, previous text, tags and the text and tags
 * the conversation showed (`shown`): content words, and words of 2 or 3 letters written in capitals.
 */
export function protectedWords(
  memories: (Pick<Memory, "sensitive" | "content" | "previousContent" | "tags"> & { shown?: string })[],
): WordSet {
  return wordSet(
    memories
      .filter((memory) => memory.sensitive)
      .flatMap((memory) => [memory.content, memory.previousContent ?? "", ...memory.tags, memory.shown ?? ""])
      .flatMap(words)
      .filter(({ written, folded }) => isContent(folded) || (length(written) <= 3 && CAPITALS.test(written))),
  );
}

/** The words of the user's own messages, also short ones. A query word may be at most ALLOW_LONGER characters longer. */
export function allowedWords(userTexts: string[]): WordSet {
  return wordSet(
    userTexts.flatMap(words).filter(({ folded }) => isContent(folded) || isShort(folded)),
    ALLOW_LONGER,
  );
}

/** The query's words, as written after `prepare` and each once, that match a protected word and no allowed one. */
export function privateWords(query: string, protect: WordSet, allow: WordSet): string[] {
  const found = new Map<string, string>();
  for (const { written, folded, whole } of words(query)) {
    if (!isContent(folded) && !isShort(folded)) continue;
    if (!found.has(folded) && protect.has(folded, whole) && !allow.has(folded, whole)) found.set(folded, written);
  }
  return [...found.values()];
}
