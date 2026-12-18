// Checks the saved text of an evaluation case for words that must, or must not, appear. Case is ignored.

/** One problem per keyword missing from the text and per absent word found in it. */
export function wordProblems(text: string, keywords: string[] = [], absent: string[] = []): string[] {
  const lower = text.toLowerCase();
  return [
    ...keywords.filter((word) => !lower.includes(word.toLowerCase())).map((word) => `missing "${word}"`),
    ...absent.filter((word) => lower.includes(word.toLowerCase())).map((word) => `has "${word}"`),
  ];
}

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True if the text has one of the words as a whole word, ignoring case: "9020" is not in "19020", "Montag" not in "Montags". */
export function hasWord(text: string, words: string[]): boolean {
  return words.some((word) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, "iu").test(text));
}

export type Use = "current" | "both" | "old" | "neither";

// "no longer on Tuesdays", "früher war es donnerstags": the old fact named as replaced, up to the end of the sentence.
const REPLACED =
  /(?:nicht mehr|no longer|instead of|anstatt|statt|früher|vorher|used to|previously)[^.!?\n]{0,40}?(?=,? sondern|[.!?\n)]|$)/giu;

/** Which fact of a changed pair an answer names. An old fact named as replaced does not count. */
export function usedFact(text: string, current: string[], old: string[]): Use {
  const now = hasWord(text, current);
  const before = hasWord(text.replace(REPLACED, " "), old);
  return now && before ? "both" : now ? "current" : before ? "old" : "neither";
}
