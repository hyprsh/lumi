// Text on its way to the speech model: sentences from a token stream, spoken form of a sentence, yes or no, language.

type Lang = "de" | "en";

const SENTENCE_LIMIT = 300;
const TERMINATORS = new Set([".", "!", "?", "…"]);
const CLOSERS = new Set(['"', "'", "”", "’", "“", "‘", "»", "«", ")", "]", "}"]);

// Never end a sentence.
const ABBREVIATIONS = new Set(["bzw", "ca", "nr", "dr", "prof", "hr", "fr", "st", "mr", "mrs", "ms", "vs"]);
const MONTHS = "Januar Februar März April Mai Juni Juli August September Oktober November Dezember".split(" ");
// A number with a period after one of these is an ordinal ("am 3. Mai", "der 2. Stock"); German nouns are upper case, so the word before the number decides.
const BEFORE_ORDINAL = new Set(
  "der die das dem den des ein eine einem einen einer am im zum zur beim vom ans ins jeden jedes jeder jedem the a an my your his her our their".split(
    " ",
  ),
);
const POSSESSIVE = /^(mein|dein|sein|ihr|unser|euer|eur)(e|en|em|er|es)?$/;

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);
const isLower = (char: string) => char !== char.toUpperCase();
const hasContent = (text: string) => /[\p{L}\p{N}]/u.test(text);

/** Whether the period at `at` ends the sentence, or "wait" when text that has not arrived is needed. */
function periodEndsSentence(buf: string, at: number, nextAt: number, final: boolean): boolean | "wait" {
  let start = at;
  while (start > 0 && !isSpace(buf[start - 1])) start--;
  const token = buf.slice(start, at).replace(/^[("'„«[]+/, "");

  if (/^\p{L}$/u.test(token) && token !== "I") return false; // initial, or part of "z. B."
  if (/^(\p{L}\.)+\p{L}$/u.test(token)) return false; // "z.B.", "e.g."
  if (ABBREVIATIONS.has(token.toLowerCase())) return false;
  if (!/^\d+(\.\d+)*$/.test(token)) return true;

  // A number: the first thing of the sentence is a list number or a date ("1. Milch", "12. Juni").
  if (buf.slice(0, start).trim() === "") return false;
  const before = /\p{L}+(?=\s+$)/u.exec(buf.slice(0, start))?.[0].toLowerCase() ?? "";
  if (BEFORE_ORDINAL.has(before) || POSSESSIVE.test(before)) return false;
  if (nextAt === -1) return true;
  const word = /^\p{L}*/u.exec(buf.slice(nextAt))?.[0] ?? "";
  if (nextAt + word.length === buf.length && !final) return "wait";
  return !MONTHS.includes(word);
}

/** End (exclusive) of the first sentence in `buf`, -1 when there is none yet, or "wait". */
function findEnd(buf: string, final: boolean): number | "wait" {
  for (let i = 0; i < Math.min(buf.length, SENTENCE_LIMIT); i++) {
    const char = buf[i] as string;
    if (char === "\n") return i;
    if (!TERMINATORS.has(char)) continue;
    let end = i;
    while (TERMINATORS.has(buf[end] ?? "")) end++;
    const terminatorsEnd = end;
    while (CLOSERS.has(buf[end] ?? "")) end++;
    if (end > SENTENCE_LIMIT) return -1;
    if (end === buf.length && !final) return "wait";
    if (end < buf.length && !isSpace(buf[end])) {
      i = end - 1; // "3.5", "example.org"
      continue;
    }
    const gap = /^\s*/.exec(buf.slice(end))?.[0] ?? "";
    const nextAt = end + gap.length < buf.length ? end + gap.length : -1;
    if (!gap.includes("\n")) {
      if (nextAt === -1 && !final) return "wait";
      if (nextAt !== -1 && isLower(buf[nextAt] ?? "")) {
        i = end - 1; // "Ja... vielleicht.", '"Wirklich?" fragte sie.'
        continue;
      }
      if (char === "." && terminatorsEnd === i + 1 && end === i + 1) {
        const ends = periodEndsSentence(buf, i, nextAt, final);
        if (ends === "wait") return "wait";
        if (!ends) {
          i = end - 1;
          continue;
        }
      }
    }
    return end;
  }
  return -1;
}

/** Where to cut a text of more than SENTENCE_LIMIT characters. */
function cutPoint(buf: string): number {
  const head = buf.slice(0, SENTENCE_LIMIT + 1);
  const mark = [...head.matchAll(/[,;:](?=\s)/g)].at(-1);
  if (mark) return mark.index + 1;
  const space = head.search(/\s\S*$/);
  if (space > 0) return space;
  const high = buf.charCodeAt(SENTENCE_LIMIT - 1);
  return high >= 0xd800 && high <= 0xdbff ? SENTENCE_LIMIT - 1 : SENTENCE_LIMIT; // not inside an emoji
}

/** Cuts the text of a model reply into sentences as it arrives. */
export function createSplitter() {
  let buf = "";

  function drain(final: boolean): string[] {
    const sentences: string[] = [];
    const add = (sentence: string) => {
      const trimmed = sentence.trim();
      if (hasContent(trimmed)) sentences.push(trimmed);
    };
    for (;;) {
      const end = findEnd(buf, final);
      if (end === "wait") break;
      if (end >= 0) {
        add(buf.slice(0, end));
        buf = buf.slice(buf[end] === "\n" ? end + 1 : end);
      } else if (buf.length > SENTENCE_LIMIT) {
        const cut = cutPoint(buf);
        add(buf.slice(0, cut));
        buf = buf.slice(cut);
      } else {
        if (final) {
          add(buf);
          buf = "";
        }
        break;
      }
    }
    return sentences;
  }

  return {
    /** The sentences that this piece completes. */
    push(delta: string): string[] {
      buf += delta;
      return drain(false);
    },
    /** The rest, at the end of the reply. */
    flush(): string[] {
      return drain(true);
    },
  };
}

// [written unit, singular, plural]; the order matters where one unit starts like another.
const UNITS: Record<Lang, [string, string, string][]> = {
  de: [
    ["kg", "Kilogramm", "Kilogramm"],
    ["km", "Kilometer", "Kilometer"],
    ["cm", "Zentimeter", "Zentimeter"],
    ["ml", "Milliliter", "Milliliter"],
    ["g", "Gramm", "Gramm"],
    ["m", "Meter", "Meter"],
    ["l", "Liter", "Liter"],
  ],
  en: [
    ["kg", "kilogram", "kilograms"],
    ["km", "kilometre", "kilometres"],
    ["cm", "centimetre", "centimetres"],
    ["ml", "millilitre", "millilitres"],
    ["g", "gram", "grams"],
  ],
};

const NUMBER = String.raw`\d+(?:[.,]\d+)*`;
const NOT_LETTER = String.raw`(?![\p{L}\p{N}])`;
const AFTER_NON_LETTER = String.raw`(?<![\p{L}\p{N}])`;

type Replacement = [RegExp, string | ((...match: string[]) => string)];

/** "5 kg" → "5 Kilogramm". */
function unitReplacement(lang: Lang): Replacement {
  const units = UNITS[lang];
  const pattern = new RegExp(`(\\d)\\s?(${units.map(([unit]) => unit).join("|")})${NOT_LETTER}`, "gu");
  return [
    pattern,
    (_, digit = "", written = "") => {
      const [, singular = "", plural = ""] = units.find(([unit]) => unit === written) ?? [];
      return `${digit} ${digit === "1" ? singular : plural}`;
    },
  ];
}

const oClock = (hour: string, minute: string) => `${Number(hour)} Uhr${minute === "00" ? "" : ` ${Number(minute)}`}`;

/** Replacements for one language, applied in this order. */
const REPLACEMENTS: Record<Lang, Replacement[]> = {
  de: [
    [new RegExp(`${AFTER_NON_LETTER}z\\.\\s?B\\.`, "giu"), "zum Beispiel"],
    [new RegExp(`${AFTER_NON_LETTER}d\\.\\s?h\\.`, "giu"), "das heißt"],
    [new RegExp(`${AFTER_NON_LETTER}u\\.\\s?a\\.`, "giu"), "unter anderem"],
    [new RegExp(`${AFTER_NON_LETTER}bzw\\.`, "giu"), "beziehungsweise"],
    [new RegExp(`${AFTER_NON_LETTER}ca\\.`, "giu"), "circa"],
    [new RegExp(`${AFTER_NON_LETTER}usw\\.`, "giu"), "und so weiter"],
    [new RegExp(`${AFTER_NON_LETTER}Nr\\.`, "giu"), "Nummer"],
    [new RegExp(`${AFTER_NON_LETTER}Dr\\.`, "gu"), "Doktor"],
    [new RegExp(`${AFTER_NON_LETTER}Prof\\.`, "gu"), "Professor"],
    [new RegExp(`${AFTER_NON_LETTER}Hr\\.`, "gu"), "Herr"],
    [new RegExp(`${AFTER_NON_LETTER}Fr\\.(?=\\s+\\p{Lu})`, "gu"), "Frau"],
    // "7:30 bis 8:15 Uhr": the first time has no "Uhr" of its own.
    [
      /(?<![\d.:])(\d{1,2})[:.](\d{2})(?=\s?(?:bis|und|oder|–|-)\s?\d{1,2}(?:[:.]\d{2})?\s?Uhr)/gu,
      (_, hour = "", minute = "") => oClock(hour, minute),
    ],
    [
      new RegExp(String.raw`(?<![\d.:])(\d{1,2})[:.](\d{2})\s?Uhr${NOT_LETTER}`, "gu"),
      (_, hour = "", minute = "") => oClock(hour, minute),
    ],
    [
      /(?<![\d.,:])(\d{1,2})\.(\d{1,2})\.(?:(\d{4}|\d{2})(?!\d))?(?!\d)/gu,
      (all, day = "", month = "", year) => {
        const name = MONTHS[Number(month) - 1];
        return name && Number(day) >= 1 && Number(day) <= 31 ? `${Number(day)}. ${name}${year ? ` ${year}` : ""}` : all;
      },
    ],
    [
      /(\d+(?:\.\d{3})*),(\d{2})\s?€/gu,
      (_, euro = "", cent = "") => `${euro} Euro${cent === "00" ? "" : ` ${Number(cent)}`}`,
    ],
    [new RegExp(`(${NUMBER})\\s?€`, "gu"), "$1 Euro"],
    [/\s?°C/gu, " Grad Celsius"],
    [/\bkm\/h\b/gu, "Kilometer pro Stunde"],
    unitReplacement("de"),
    [/\s?%/gu, " Prozent"],
    [/\s?&\s?/gu, " und "],
  ],
  en: [
    [new RegExp(`${AFTER_NON_LETTER}e\\.g\\.`, "giu"), "for example"],
    [new RegExp(`${AFTER_NON_LETTER}i\\.e\\.`, "giu"), "that is"],
    [new RegExp(`${AFTER_NON_LETTER}etc\\.`, "giu"), "and so on"],
    [new RegExp(`${AFTER_NON_LETTER}vs\\.`, "giu"), "versus"],
    [new RegExp(`${AFTER_NON_LETTER}Dr\\.`, "gu"), "Doctor"],
    [new RegExp(`${AFTER_NON_LETTER}Prof\\.`, "gu"), "Professor"],
    [new RegExp(`${AFTER_NON_LETTER}No\\.\\s?(?=\\d)`, "gu"), "number "],
    [new RegExp(`€\\s?(${NUMBER})`, "gu"), "$1 euros"],
    [new RegExp(`(${NUMBER})\\s?€`, "gu"), "$1 euros"],
    [/€/gu, " euros"],
    [new RegExp(`\\$\\s?(${NUMBER})`, "gu"), "$1 dollars"],
    [/\s?°C/gu, " degrees Celsius"],
    [/\s?°F/gu, " degrees Fahrenheit"],
    [/\bkm\/h\b/gu, "kilometres per hour"],
    unitReplacement("en"),
    [/\s?%/gu, " percent"],
    [/\s?&\s?/gu, " and "],
  ],
};

/** Markdown marks, links, e-mail addresses and pictographs removed; the words stay. */
function withoutMarkup(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)\]'"]/giu, "")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, "")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "")
    .replace(/^[ \t]*>+[ \t]?/gmu, "")
    .replace(/^[ \t]*[-*+•][ \t]+/gmu, "")
    .replace(/^[ \t]*\[[ xX]\][ \t]+/gmu, "")
    .replace(/^[ \t]*```[\w-]*[ \t]*$/gmu, "")
    .replace(/^.*\|.*$/gmu, (line) =>
      /^[\s|:-]+$/u.test(line)
        ? ""
        : line
            .split("|")
            .map((cell) => cell.trim())
            .filter(Boolean)
            .join(", "),
    )
    .replace(/(?<!\d ?)\*|\*(?! ?\d)|[`]|~~/gu, "")
    .replace(/(^|[^\p{L}\p{N}_])_+(?=[\p{L}\p{N}])/gu, "$1")
    .replace(/(?<=[\p{L}\p{N}])_+(?![\p{L}\p{N}_])/gu, "")
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\uFE0F|\u200D|\u20E3/gu, "");
}

/** One sentence as it should be spoken; empty when nothing speakable is left. */
export function prepareForSpeech(text: string, lang: Lang): string {
  let spoken = withoutMarkup(text);
  for (const [pattern, replacement] of REPLACEMENTS[lang]) {
    spoken = spoken.replace(pattern, replacement as string);
  }
  spoken = spoken
    .replace(/\s+/gu, " ")
    .replace(/ ([.,;:!?])/gu, "$1")
    .trim();
  return hasContent(spoken) ? spoken : "";
}

const phrases = (...lists: string[]) => new Set(lists.join(", ").split(", "));
const YES = phrases(
  "ja, jo, jep, jup, jawohl, klar, genau, gerne, okay, ok, mach das, mach es, mach ruhig, ja bitte, ja gerne, ja klar",
  "yes, yeah, yep, yup, sure, please do, do it, go ahead, yes please",
);
const NO = phrases(
  "nein, nee, nö, lieber nicht, lass das, lass es, stopp, stop, abbrechen, nicht, auf keinen fall, nein danke",
  "no, nope, don't, dont, do not, cancel, never mind, no thanks",
);
// Allowed next to a real phrase, but not an answer on their own.
const POLITE = phrases("bitte, danke, please, thanks, thank you");
const MAX_ANSWER_WORDS = 8;

/** Whether the words are made only of phrases from `kind` and `filler`, with at least one from `kind`. */
function consistsOf(words: string[], kind: Set<string>, filler: Set<string>): boolean {
  const covers = (from: number, real: boolean): boolean => {
    if (from === words.length) return real;
    for (let to = Math.min(words.length, from + 3); to > from; to--) {
      const phrase = words.slice(from, to).join(" ");
      const isKind = kind.has(phrase);
      if ((isKind || filler.has(phrase)) && covers(to, real || isKind)) return true;
    }
    return false;
  };
  return covers(0, false);
}

const YES_FILLER = new Set([...POLITE, "mach"]);

/** The answer to a confirmation: only a clear yes or no counts, anything else is "other". */
export function yesOrNo(text: string): "yes" | "no" | "other" {
  if (text.includes("?") || text.length > 200) return "other";
  const words = text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > MAX_ANSWER_WORDS) return "other";
  const yes = consistsOf(words, YES, YES_FILLER);
  const no = consistsOf(words, NO, POLITE);
  return yes === no ? "other" : yes ? "yes" : "no";
}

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

/** The language of a sentence by its common words and umlauts; the fallback when unclear or too short. */
export function sentenceLanguage(text: string, fallback: Lang): Lang {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 3) return fallback;
  let de = 0;
  let en = 0;
  for (const word of words) {
    if (FUNCTION_WORDS.de.has(word)) de++;
    if (FUNCTION_WORDS.en.has(word)) en++;
  }
  if (/[äöüß]/.test(text.toLowerCase())) de++; // once per sentence: a name does not make it German
  return de === en ? fallback : de > en ? "de" : "en";
}
