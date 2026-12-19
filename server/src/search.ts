const stopWords = new Set(
  (
    "aber alle allem allen aller alles als also auch auf aus bei bin bis bist das dass dein deine dem den der des dich die dir doch dort du durch ein eine einem einen einer eines er es euch euer eure fuer für gegen hab habe haben hat hast hatte hier ich ihr ihre im in ist ja jetzt kann kein keine mal mein meine mich mir mit nach nicht noch nur oder ohne sein seine sich sie sind so über um und uns unser von vor wann was weil wenn wer wie wir wird wo zu zum zur " +
    "about after all also and any are because been before but can could did does for from had has have her him his how into its just not off one our out she should that the their them then there these they this was were what when where which who will with would you your"
  ).split(" "),
);

/** A German or English stop word, which a sentence's keyword search and its parts (`questionParts`) leave out. */
export const isStopWord = (word: string) => stopWords.has(word.toLowerCase());

/** Lower-case with ä→ae, ö→oe, ü→ue, ß→ss. Must match the SQL in the FTS triggers. */
export function normalize(text: string): string {
  return text.toLowerCase().replaceAll("ä", "ae").replaceAll("ö", "oe").replaceAll("ü", "ue").replaceAll("ß", "ss");
}

/** `terms`: the quoted words of `match`, in order. */
export type SearchQuery =
  { kind: "match"; match: string; terms: string[] } | { kind: "like"; pattern: string } | { kind: "none" };

/** Turns user input into a safe FTS5 query (words only, quoted), or a LIKE pattern for input under three characters. */
export function buildSearchQuery(input: string): SearchQuery {
  const text = input.trim().normalize("NFC");
  if (text === "") return { kind: "none" };
  // LIKE folds case for ASCII only.
  const like = (): SearchQuery => ({ kind: "like", pattern: `%${text.replace(/[\\%_]/g, "\\$&")}%` });
  if ([...text].length < 3) return like();
  const tokens = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // A single word is searched as typed; stop words only matter in sentences. Decide before the length filter.
  const sentence = tokens.length > 1;
  let words = tokens.filter((word) => [...word].length >= 3);
  // Without a searchable word, fall back to LIKE for short input only: SQLite rejects very long patterns.
  if (tokens.length > 0 && words.length === 0) return text.length <= 100 ? like() : { kind: "none" };
  if (sentence) words = words.filter((word) => !isStopWord(word));
  if (words.length === 0) return { kind: "none" };
  // Each word is searched as typed (the tokenizer drops diacritics) and in normalized form (fuer → für).
  const terms = new Set(words.flatMap((word) => [word, normalize(word)]));
  return { kind: "match", match: [...terms].map((term) => `"${term}"`).join(" OR "), terms: [...terms] };
}
