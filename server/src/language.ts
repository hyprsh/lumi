// Which language a text is written in, without a model: by its most common German and English words.
export type Lang = "de" | "en";

const FUNCTION_WORDS: Record<Lang, Set<string>> = {
  de: new Set(
    `der die das und ist nicht ich du er sie es wir ihr ein eine einen einem mit für auf von zu den dem des im am bin
    hat habe haben wird kann auch aber oder wie wo wann mir mich dir dich mein dein noch schon sehr nur dass wenn
    sein sind um aus`.split(/\s+/),
  ),
  en: new Set(
    `the and is are it you he she we they a of to for with that this have has can not but or my your me do does what
    when where how at from by be been very just also if there their them its up about into would could should some any more`.split(
      /\s+/,
    ),
  ),
};

/** How many of a text's words are among the most common German ones, and English ones. */
export function commonWords(text: string): Record<Lang, number> {
  const count = { de: 0, en: 0 };
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    if (FUNCTION_WORDS.de.has(word)) count.de++;
    if (FUNCTION_WORDS.en.has(word)) count.en++;
  }
  return count;
}

/**
 * The language of a message when its common words leave little doubt: one language leads by two. One word is not
 * enough, because the lists overlap ("I am here" has the German "am", "Also gut" the English "also"). No answer either
 * when the user's own words in front of a colon or a line break lean the other way: the rest may be a pasted text.
 */
export function languageOf(text: string): Lang | undefined {
  const { de, en } = commonWords(text);
  const whole = de >= en + 2 ? "de" : en >= de + 2 ? "en" : undefined;
  if (!whole) return undefined;
  const own = commonWords(/^[^:\n]*/.exec(text)?.[0] ?? "");
  return own[whole === "de" ? "en" : "de"] > own[whole] ? undefined : whole;
}
