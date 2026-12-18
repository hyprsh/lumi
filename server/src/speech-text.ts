// Text on its way to the speech model: sentences from a token stream, spoken form of a sentence, yes or no, language.

import { toCardinal as deCardinal, toOrdinal as deOrdinal } from "n2words/de";
import { toCardinal as enCardinal, toOrdinal as enOrdinal } from "n2words/en";
import { commonWords, type Lang } from "./language.ts";
import { isSwiss, swiss } from "./swiss.ts";

const SENTENCE_LIMIT = 300;
const TERMINATORS = new Set([".", "!", "?", "…"]);
const CLOSERS = new Set(['"', "'", "”", "’", "“", "‘", "»", "«", ")", "]", "}"]);

// Never end a sentence.
const ABBREVIATIONS = new Set(["bzw", "ca", "nr", "dr", "prof", "hr", "fr", "st", "mr", "mrs", "ms", "vs"]);
const MONTHS = "Januar Februar März April Mai Juni Juli August September Oktober November Dezember".split(" ");
const MONTHS_EN = "January February March April May June July August September October November December".split(" ");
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

/** A sentence with fewer words is spoken together with the next one. */
const MIN_WORDS = 4;

/**
 * Cuts the text of a model reply into pieces to speak as it arrives: sentences, except that a short one waits for
 * the next. The voice says a short sentence on its own almost an octave higher and louder than the rest, which the
 * owner heard as robotic (#74). `minWords` is for tests. Each piece is the reply's own text, so its place in the reply can be found again.
 */
export function createSplitter(minWords = MIN_WORDS) {
  let buf = "";
  /** Short sentences that wait, with the gap after them as the model wrote it. */
  let held = "";
  /** The words of `held` that are spoken: an emoji or a list dash is none. */
  let words = 0;

  function drain(final: boolean): string[] {
    const pieces: string[] = [];
    const give = () => {
      if (held) pieces.push(held.trim());
      held = "";
      words = 0;
    };
    /** `cut`: a piece from the length limit, given out however few words it has. */
    const add = (sentence: string, cut = false) => {
      const content = hasContent(sentence);
      if (!held && !content) return;
      held += sentence;
      if (content) words += sentence.trim().split(/\s+/).filter(hasContent).length;
      if (words >= minWords || (cut && content)) give();
    };
    for (;;) {
      const end = findEnd(buf, final);
      if (end === "wait") break;
      if (end >= 0) {
        const next = buf[end] === "\n" ? end + 1 : end;
        add(buf.slice(0, next));
        buf = buf.slice(next);
      } else if (buf.length > SENTENCE_LIMIT) {
        const cut = cutPoint(buf);
        add(buf.slice(0, cut), true);
        buf = buf.slice(cut);
      } else {
        if (final) {
          add(buf);
          buf = "";
          give();
        }
        break;
      }
    }
    return pieces;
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
      // Without a year at the end of a sentence it is a date only after a date word: "Der Wert ist 2.5." is a number.
      /(?<![\d.,:])(\d{1,2})\.(\d{1,2})\.(?:(\d{4}|\d{2})(?!\d)|(?!\d)(?!\s*$)|(?<=(?<!\p{L})(?:am|vom|bis|zum|ab|den|der|dem|seit)\s+\d{1,2}\.\d{1,2}\.)(?!\d)(?=(\s*)$))/giu,
      (all, day = "", month = "", year, atEnd) => {
        const name = MONTHS[Number(month) - 1];
        const date = `${Number(day)}. ${name}${year ? ` ${year}` : ""}${atEnd === undefined ? "" : "."}`;
        return name && Number(day) >= 1 && Number(day) <= 31 ? date : all;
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

// German nouns that take "eine" after a 1 ("eine Minute", "eine halbe Tasse"); any other noun takes "ein".
const FEMININE = new Set(
  "Minute Stunde Sekunde Woche Nacht Million Milliarde Tonne Tasse Flasche Packung Dose Prise Zehe Scheibe Portion Person Tablette Kugel Seite Runde".split(
    " ",
  ),
);
// German neuter units: "ein halbes Kilo".
const NEUTER = new Set("Kilo Kilogramm Gramm Pfund Glas Stück Päckchen Prozent".split(" "));
const DIGIT_WORDS: Record<Lang, string[]> = {
  de: "null eins zwei drei vier fünf sechs sieben acht neun".split(" "),
  en: "zero one two three four five six seven eight nine".split(" "),
};
const CARDINAL = { de: deCardinal, en: enCardinal };
const LARGEST = 999_999_999_999; // larger numbers are read digit by digit
// Emergency and service numbers, read digit by digit after these words.
const SHORT_NUMBERS = new Set(["110", "112", "115", "911", "116116", "116117"]);
const SHORT_BEFORE = /(?<!\p{L})(?:die|nummer|number|wähle?|unter|call|dial)\s+$/iu;
// After these words digit groups are a phone number, never a range or thousands.
const PHONE_BEFORE = /(?<!\p{L})(?:call|dial|phone|rufe?|wähle?|nummer|number|tel\.?|telefon)[:\s]+$/iu;
const VULGAR: Record<string, string> = { "½": "1/2", "¼": "1/4", "¾": "3/4" };
const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const SUBSCRIPT = "₀₁₂₃₄₅₆₇₈₉";
// Names of the parts for fractions: "zwei Drittel", "two thirds".
const PARTS: Record<Lang, string[]> = {
  de: ",,,Drittel,Viertel,Fünftel,Sechstel,Siebtel,Achtel,Neuntel,Zehntel,Elftel,Zwölftel".split(","),
  en: ",,,third,quarter,fifth,sixth,seventh,eighth,ninth,tenth,eleventh,twelfth".split(","),
};
// After "um 2.50" one of these makes it an amount or a measure, not a time.
const NOT_TIME = new RegExp(
  String.raw`^\s?(?:€|\$|%|°|Euro|Dollar|Cent|Prozent|Grad|${[...new Set(Object.values(UNITS).flat(2))].join("|")})(?:n|e|s)?(?!\p{L})`,
  "u",
);
const UNIT_NAMES = {
  de: { km: "kilometer", cm: "zentimeter", m: "meter" },
  en: { km: "kilometre", cm: "centimetre", m: "metre" },
};

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const digitByDigit = (digits: string, lang: Lang) =>
  [...digits].map((digit) => DIGIT_WORDS[lang][Number(digit)]).join(" ");
/** Digit groups read digit by digit, a comma between groups so the voice pauses; long groups in fours. */
const digitGroups = (groups: string[], lang: Lang) =>
  groups
    .flatMap((group) => (group.length > 8 ? (group.match(/\d{1,4}/g) ?? []) : [group]))
    .map((group) => digitByDigit(group, lang))
    .join(", ");
const tooLarge = (digits: string) => Number(digits) > LARGEST;
const fromScript = (chars: string, digits: string) => [...chars].map((char) => String(digits.indexOf(char))).join("");

/** "2/3" in words, or undefined for a fraction without a name; `beforeNoun` gives English "a third" for "one third". */
function fractionWords(a: string, b: string, lang: Lang, beforeNoun: boolean): string | undefined {
  const part = PARTS[lang][Number(b)];
  if (!part || tooLarge(a)) return undefined;
  const n = Number(a);
  if (lang === "de") return `${n === 1 ? "ein" : deCardinal(n)} ${part}`;
  return n === 1 ? `${beforeNoun ? "a" : "one"} ${part}` : `${enCardinal(n)} ${part}s`;
}

/** Digits of any script as ASCII digits; Unicode keeps each script's 0 to 9 in one run, so the run gives the value. */
function asciiDigits(text: string): string {
  return text.replace(/(?![0-9])\p{Nd}/gu, (digit) => {
    let code = digit.codePointAt(0) ?? 0;
    let value = 0;
    while (/\p{Nd}/u.test(String.fromCodePoint(code - 1))) {
      code--;
      value++;
    }
    return String(value % 10);
  });
}

/** Digits of other scripts, "½" and powers written with plain digits and words, before anything else. */
function plainNumbers(text: string, lang: Lang): string {
  const de = lang === "de";
  return (
    asciiDigits(text)
      .replace(/US\$\s?(\d+(?:[.,]\d+)*)/gu, de ? "$1 US-Dollar" : "$1 US dollars")
      .replace(/(?:(\d)\s?)?([½¼¾])/gu, (_: string, whole: string | undefined, fraction: string) =>
        whole ? `${whole} ${VULGAR[fraction]}` : (VULGAR[fraction] ?? ""),
      )
      .replace(
        /(\d+(?:[.,]\d+)*)\s?(km|cm|m)([²³])(?![\p{L}\p{N}])/gu,
        (_: string, n: string, unit: "km" | "cm" | "m", power: string) =>
          de
            ? `${n} ${power === "²" ? "Quadrat" : "Kubik"}${UNIT_NAMES.de[unit]}`
            : `${n} ${power === "²" ? "square" : "cubic"} ${UNIT_NAMES.en[unit]}${n === "1" ? "" : "s"}`,
      )
      // "H₂O" → "H 2 O", "CO₂" → "C O 2": the capitals of a formula are letters.
      .replace(/[\p{L}₀-₉]*[₀-₉][\p{L}₀-₉]*/gu, (formula) =>
        formula
          .replace(/[₀-₉]+/gu, (digits) => ` ${fromScript(digits, SUBSCRIPT)} `)
          .replace(/(?<=\p{Lu})(?=\p{Lu})/gu, " ")
          .replace(/\s+/gu, " ")
          .trim(),
      )
      .replace(/(⁻?)([⁰¹²³⁴-⁹]+)/gu, (_: string, minus: string, power: string) => {
        const n = fromScript(power, SUPERSCRIPT);
        if (de) return ` hoch ${minus ? "minus " : ""}${n}`;
        if (!minus && (n === "2" || n === "3")) return n === "2" ? " squared" : " cubed";
        return ` to the power of ${minus ? "minus " : ""}${n}`;
      })
  );
}

function year(n: number, lang: Lang): string {
  const [high, low] = [Math.floor(n / 100), n % 100];
  if (lang === "de") return `${deCardinal(high)}hundert${low ? deCardinal(low) : ""}`;
  return `${enCardinal(high)} ${low === 0 ? "hundred" : low < 10 ? `oh ${enCardinal(low)}` : enCardinal(low)}`;
}

const isEnglishYear = (n: number) => (n >= 1100 && n <= 1999) || (n >= 2010 && n <= 2099);
const englishOrdinal = (digits: string) =>
  tooLarge(digits) ? digitGroups([digits], "en") : Number(digits) ? enOrdinal(Number(digits)) : "zero";

/**
 * A whole number in words. `before` and `after` are the text around it; `plain` is false when the number had
 * separators or a fraction, which is never a year.
 */
function integerWords(digits: string, lang: Lang, before: string, after: string, plain = true): string {
  if ((digits.length > 1 && digits.startsWith("0")) || tooLarge(digits)) return digitGroups([digits], lang);
  const n = Number(digits);
  if (plain && digits.length === 4) {
    // de: a year unless a noun follows ("1500 Gramm"); en: only where a year is expected ("in 1998", "May 2026").
    if (lang === "de" && n >= 1100 && n <= 1999 && !/^\s+\p{Lu}/u.test(after)) return year(n, lang);
    const yearBefore = new RegExp(
      String.raw`(?:(?<!\p{L})(?:in|since|from|until|by|of|year)|${MONTHS_EN.join("|")}|\d{4}\s+(?:to|through))\s+$`,
      "iu",
    );
    const yearAfter = /^\s+(?:to|through)\s+\d{4}(?!\d)/u.test(after); // "1990 to 1995"
    if (lang === "en" && isEnglishYear(n) && (yearBefore.test(before) || yearAfter)) return year(n, lang);
  }
  if (lang === "de" && n === 1) {
    // "ein Uhr", "eine Minute", "ein bis zwei Tage"; on its own "eins".
    const noun = /^\s+(?:(?:bis|oder|und)\s+[\d.,]+\s+)?(\p{Lu}\p{L}+)/u.exec(after)?.[1];
    if (noun) return [noun, noun.slice(0, -1), noun.slice(0, -2)].some((stem) => FEMININE.has(stem)) ? "eine" : "ein";
  }
  return CARDINAL[lang](n);
}

/**
 * A number as written ("2.500", "3,5", "1.250,50", "3.14.15") in words. Both marks: the last is the decimal mark.
 * One mark used twice or more between groups of three: thousands. One mark once before three digits: by language.
 */
function numberWords(token: string, lang: Lang, before: string, after: string): string {
  const marks = token.match(/[.,]/g) ?? [];
  let groups = [token];
  let fraction: string | undefined;
  if (new Set(marks).size === 2) {
    const at = Math.max(token.lastIndexOf("."), token.lastIndexOf(","));
    groups = token.slice(0, at).split(/[.,]/);
    fraction = token.slice(at + 1);
  } else if (marks.length >= 2 && /^\d{1,3}(?:[.,]\d{3})+$/.test(token)) {
    groups = token.split(/[.,]/);
  } else if (marks.length >= 2) {
    // "3.14.15", "1,2,3": the parts one after the other.
    return token
      .split(/([.,])/)
      .map((part) =>
        part === "," ? ", " : part === "." ? (lang === "de" ? " Punkt " : " point ") : integerWords(part, lang, "", ""),
      )
      .join("");
  } else if (marks.length === 1) {
    const [whole = "", rest = ""] = token.split(/[.,]/);
    if (rest.length === 3 && marks[0] === (lang === "de" ? "." : ",")) groups = [whole, rest];
    else [groups, fraction] = [[whole], rest];
  }
  const whole = groups.join("");
  const words = tooLarge(whole)
    ? digitGroups(groups, lang)
    : integerWords(whole, lang, before, fraction === undefined ? after : "", marks.length === 0);
  if (fraction === undefined) return words;
  // German reads two decimals as a number ("eins Komma achtzig"), English digit by digit.
  const decimals =
    lang === "de" && fraction.length === 2 && !fraction.startsWith("0")
      ? deCardinal(Number(fraction))
      : digitByDigit(fraction, lang);
  return `${words} ${lang === "de" ? "Komma" : "point"} ${decimals}`;
}

/** `text` with each match of `pattern` replaced by `replace(match, before, after, lineStart)`. */
function replaceAround(
  text: string,
  pattern: RegExp,
  replace: (match: RegExpExecArray, before: string, after: string, lineStart: boolean) => string,
): string {
  let result = "";
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const end = match.index + match[0].length;
    const lineStart = /^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", match.index - 1) + 1, match.index));
    result += text.slice(last, match.index) + replace(match, text.slice(0, match.index), text.slice(end), lineStart);
    last = end;
  }
  return result + text.slice(last);
}

/** "N." as an ordinal, or the number before the end of the sentence. */
function ordinal(match: RegExpExecArray, before: string, after: string, lineStart: boolean, lang: Lang): string {
  const digits = match[1] ?? "";
  const n = Number(digits);
  if (n === 0 || tooLarge(digits)) return match[0];
  const next = /^\s*(\p{L}+)/u.exec(after)?.[1] ?? "";
  const word = /\p{L}+(?=\s+$)/u.exec(before)?.[0].toLowerCase() ?? "";
  const month = (lang === "de" ? MONTHS : MONTHS_EN).includes(next);
  const decides = BEFORE_ORDINAL.has(word) || POSSESSIVE.test(word);
  // "Er wurde 3. im Rennen": a lower-case word goes on with the sentence.
  if (!month && !decides && !(lang === "de" && /^[ \t]+\p{Ll}/u.test(after))) return match[0];
  // The period stays where it ends the sentence; "1.Mai" gets a space.
  const end = /^\p{L}/u.test(after) ? " " : /^[ \t]+\S/.test(after) ? "" : ".";
  if (lang === "en") return enOrdinal(n) + end;
  // The word before gives the ending: "der dritte", "am dritten", "ihr dritter"; without one "Dritter Mai",
  // "bis fünften Mai", "wurde dritter".
  const ending = !decides
    ? month && !lineStart
      ? "n"
      : "r"
    : word === "ein" || /^(mein|dein|sein|ihr|unser|euer)$/.test(word)
      ? "r"
      : /^(der|die|das|ins|ans|jeder|jedes|dieser|dieses)$/.test(word) || word.endsWith("e")
        ? ""
        : "n";
  const spoken = deOrdinal(n) + ending;
  return (lineStart ? capitalized(spoken) : spoken) + end;
}

/** Every number in words, in the language's own way: the German speech model cannot read digits. */
function numbersAsWords(text: string, lang: Lang): string {
  const de = lang === "de";
  const to = de ? "bis" : "to";
  const times = de ? "mal" : "times";
  let spoken = text
    // ".5" → "0.5"
    .replace(/(?<![\p{L}\p{N}.,])([.,])(?=\d)/gu, "0$1")
    // ISO dates become the dates of the language, spoken by the date rules below.
    .replace(/(?<![\p{N}.-])(\d{4})-(\d{2})-(\d{2})(?![\p{N}-])/gu, (all: string, y = "", m = "", d = "") => {
      const month = (de ? MONTHS : MONTHS_EN)[Number(m) - 1];
      if (!month || Number(d) < 1 || Number(d) > 31) return all;
      return de ? `${Number(d)}. ${month} ${y}` : `${month} ${Number(d)}, ${y}`;
    });
  if (de) {
    spoken = spoken
      .replace(/€\s?(\d+(?:[.,]\d+)*)/gu, "$1 Euro")
      .replace(/\$\s?(\d+(?:[.,]\d+)*)/gu, "$1 Dollar")
      // "um 7.30" is a time.
      .replace(
        /(?<=(?<!\p{L})(?:um|ab|bis|gegen|vor|nach|seit)\s+)(\d{1,2})\.(\d{2})(?![\p{N}]|[.,]\d)/giu,
        (all: string, h: string, m: string, offset: number, whole: string) =>
          Number(h) > 24 || Number(m) > 59 || NOT_TIME.test(whole.slice(offset + all.length)) ? all : `${h}:${m}`,
      );
  } else {
    spoken = spoken
      // "On 12/25" is a date.
      .replace(
        /(?<=(?<!\p{L})(?:on|by|from|until)\s+)(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\p{N}/])/giu,
        (all: string, m: string, d: string, y?: string) => {
          const month = MONTHS_EN[Number(m) - 1];
          return month && Number(d) >= 1 && Number(d) <= 31 ? `${month} ${Number(d)}${y ? `, ${y}` : ""}` : all;
        },
      )
      // "a.m." after a time or an hour; "5 am I right?" keeps its verb.
      .replace(
        /(?<=(?<![\d.,:])(?:\d{1,2}:\d{2}|1[0-2]|0?\d))\s?([ap])(\.?)m\.?(?!\p{L})/giu,
        (all: string, half: string, dot: string, offset: number, whole: string) =>
          !dot && all.trim() === "am" && /^\s+I(?!\p{L})/u.test(whole.slice(offset + all.length))
            ? all
            : ` ${half.toLowerCase()}.m.`,
      );
  }
  spoken = spoken
    // Amounts: "$5-10" → "5–10 dollars", "1,250.50 dollars" → "1250 dollars 50", "0 Euro 50" → "50 Cent".
    .replace(/(\d+(?:[.,]\d+)?) (Euro|Dollar|euros|dollars)\s?[-–]\s?(\d+(?:[.,]\d+)?)(?!\p{N})/gu, "$1–$3 $2")
    .replace(
      /(?<![\p{N}.,])(\d{1,3}(?:[.,]\d{3})+|\d+)[.,](\d{2}) (Euro|Dollar|euros|dollars)\b/gu,
      (_: string, whole: string, cents: string, unit: string) =>
        `${whole.replace(/[.,]/g, "")} ${unit}${cents === "00" ? "" : ` ${Number(cents)}`}`,
    )
    .replace(/(?<![\p{N}.,])0 (?:Euro|Dollar|euros|dollars) (\d+)/gu, de ? "$1 Cent" : "$1 cents")
    .replace(/(?<![\p{N}.,])1 (dollar|euro|cent)s\b/gu, "1 $1")
    .replace(/(?<=Uhr )0(?=\d(?!\p{N}))/gu, "")
    // Phone numbers with an area code in brackets: "(030) 123456", "(555) 123-4567", "+49 (0)171 2345678".
    .replace(/(?<=\+\d{1,3}) \(0\)\s?/gu, " ")
    .replace(/\((\d{2,5})\)\s?(?=\d)/gu, "$1 ")
    // "1 1/2" → "eineinhalb", "1 1/3" → "eins und ein Drittel", "2 1/4" → "two and a quarter"
    .replace(
      /(?<![\p{N}.,/])(\d{1,3}) (\d{1,2})\/(\d{1,2})(?![\p{N}/])/gu,
      (all: string, n: string, a: string, b: string) => {
        if (Number(a) >= Number(b)) return all;
        if (a === "1" && b === "2") {
          return de ? `${n === "1" ? "ein" : deCardinal(Number(n))}einhalb` : `${enCardinal(Number(n))} and a half`;
        }
        const part = fractionWords(a, b, lang, true);
        return part ? `${n} ${de ? "und" : "and"} ${part}` : all;
      },
    );

  // Digit groups: phone numbers, account numbers, service numbers, "1 000 000", ranges.
  spoken = replaceAround(
    spoken,
    /(?<![\p{L}\p{N}.,:/+–-])(\+?)(\d+(?:[ /-]\d+)*)(?![\p{L}\p{N}]|[.,:/–-]\d)/gu,
    ([all, plus = "", body = ""], before) => {
      const groups = body.split(/[ /-]/);
      const digits = groups.join("");
      const sign = plus ? "plus " : "";
      if (SHORT_NUMBERS.has(digits) && SHORT_BEFORE.test(before)) return digitGroups(groups, lang);
      if (((plus || body.startsWith("0")) && digits.length > 3) || digits.length >= 13) {
        return sign + digitGroups(groups, lang);
      }
      if (groups.length === 1 || body.includes("/")) return all;
      if (PHONE_BEFORE.test(before)) return sign + digitGroups(groups, lang);
      if (/^\d{1,3}(?: \d{3})+$/.test(body)) return plus + digits;
      const [a = "", b = ""] = groups;
      const leadingZero = groups.some((group) => group.length > 1 && group.startsWith("0"));
      const years = /^(?:1\d|20)\d\d$/.test(a) && /^(?:1\d|20)\d\d$/.test(b) && Number(b) > Number(a); // "1990-1995"
      if (
        plus ||
        groups.length > 2 ||
        body.includes(" ") ||
        leadingZero ||
        (a.length >= 3 && b.length >= 4 && !years)
      ) {
        return sign + digitGroups(groups, lang); // "123-4567", "05-10", "1-2-3"
      }
      if (a.length === 4 && b.length === 2 && Number(b) > Number(a) % 100) {
        // "1914-18": a year range, the second number plain.
        const first = de || !isEnglishYear(Number(a)) ? integerWords(a, lang, "", "") : year(Number(a), lang);
        return `${first} ${to} ${b}`;
      }
      // "10-5" is a score, except after "Uhr" ("7 Uhr 30-8 Uhr 15"); "3-5", "50-1000" are ranges.
      if (Number(b) <= Number(a) && a.length <= 3 && !/Uhr\s+$/.test(before)) return `${a} ${de ? "zu" : "to"} ${b}`;
      return all;
    },
  );

  spoken = spoken.replace(
    /(?<![\p{L}\p{N}.,:\-–])(\d+(?:[.,:]\d+)?)(?:-|\s?–\s?)(?=\d+(?:[.,:]\d+)?(?![\p{N}\-–]|[.,:]\d))/gu,
    `$1 ${to} `,
  );
  // "1/2 Tasse" → "eine halbe Tasse", "1/2 cup" → "half a cup"; other fractions "a durch b", "a over b".
  spoken = replaceAround(
    spoken,
    /(?<![\p{N}/.,])(\d+)\/(\d+)(?![\p{N}/]|[.,]\d)/gu,
    ([, a = "", b = ""], _before, after) => {
      const fraction = `${a}/${b}`;
      const next = /^\s+(\p{L}+)/u.exec(after)?.[1];
      if (fraction === "1/2") {
        if (de) return next && FEMININE.has(next) ? "eine halbe" : next && NEUTER.has(next) ? "ein halbes" : "0,5";
        return next ? (next === "of" ? "half" : "half a") : "one half";
      }
      return fractionWords(a, b, lang, next !== undefined) ?? `${a} ${de ? "durch" : "over"} ${b}`;
    },
  );
  spoken = spoken
    .replace(/(\d)\s?[x×*]\s?(?=\d)/gu, `$1 ${times} `)
    // "1x täglich" → "einmal täglich", "2x a day" → "twice a day"
    .replace(/(?<![\p{L}\p{N}.,])(\d+)\s?[x×](?![\p{L}\p{N}])/gu, (_: string, n: string) => {
      if (de) return `${n === "1" ? "ein" : integerWords(n, lang, "", "")}mal`;
      return n === "1" ? "once" : n === "2" ? "twice" : `${n} times`;
    })
    .replace(/(?<![\p{L}\p{N}.,:])[-−](?=\d)/gu, "minus ")
    .replace(/(?<![\p{L}\p{N}])\+(?=\d)/gu, "plus ")
    .replace(/§\s?(?=\d)/gu, de ? "Paragraf " : "section ")
    .replace(/(?<![\p{L}\p{N}&])#\s?(?=\d)/gu, de ? "Nummer " : "number ");

  // Times the earlier rules left as "7:30"; anything else with a colon is a score or a ratio.
  if (de) {
    spoken = spoken.replace(
      /(?<![\p{N}.:])(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s?Uhr(?!\p{L}))?(?!\p{N}|:\d)/gu,
      (all, h = "", m = "", s) =>
        Number(h) > 24 || Number(m) > 59
          ? all
          : `${Number(h)} Uhr${m === "00" ? "" : ` ${Number(m)}`}${s && s !== "00" ? ` und ${Number(s)} Sekunden` : ""}`,
    );
  } else {
    spoken = spoken.replace(
      /(?<![\p{N}.:])(\d{1,2}):(\d{2})(?::(\d{2}))?( [ap]\.m\.)?(?!\p{N}|:\d)/gu,
      (all, h = "", m = "", s, half = "") => {
        if (Number(h) > 24 || Number(m) > 59) return all;
        const minutes =
          m === "00" ? (half ? "" : " o'clock") : ` ${Number(m) < 10 ? "oh " : ""}${enCardinal(Number(m))}`;
        return `${enCardinal(Number(h))}${minutes}${s && s !== "00" ? ` and ${enCardinal(Number(s))} seconds` : ""}${half}`;
      },
    );
  }
  spoken = spoken.replace(/(\d):(?=\d)/gu, `$1 ${de ? "zu" : "to"} `);

  // List numbers at the start of a line: "1. Milch" → "Eins: Milch."; before a month it is a date.
  const months = (de ? MONTHS : MONTHS_EN).join("|");
  spoken = spoken.replace(
    new RegExp(
      String.raw`^([ \t]*)(\d{1,3})(?:\.\)?|\))[ \t]*(?![\d.])(?!(?:${months})(?!\p{L}))(\S[^\n]*?)[ \t]*$`,
      "gmu",
    ),
    (_: string, indent: string, n: string, item: string) =>
      `${indent}${capitalized(CARDINAL[lang](Number(n)))}: ${item}${/[.!?…:;]$/.test(item) ? "" : "."}`,
  );
  spoken = replaceAround(spoken, /(?<![\p{L}\p{N}.,:])(\d+)\.(?!\p{N})/gu, (match, before, after, lineStart) =>
    ordinal(match, before, after, lineStart, lang),
  );
  if (de) {
    spoken = spoken
      // "2te", "5tes", "20ste"
      .replace(/(?<![\p{L}\p{N}])(\d+)s?t(e[nrsm]?)(?!\p{L})/gu, (all: string, n: string, ending: string) =>
        Number(n) === 0 || tooLarge(n) ? all : deOrdinal(Number(n)).slice(0, -1) + ending,
      )
      // "90er", "1990ern"
      .replace(
        /(?<![\p{L}\p{N}])(\d+)(er\p{L}*)/gu,
        (_: string, n: string, rest: string) => integerWords(n, lang, "", "") + rest,
      );
  } else {
    spoken = spoken
      // "May 3, 2026", "December 24 to 28"
      .replace(
        new RegExp(
          String.raw`\b(${months}) (\d{1,2})(?:st|nd|rd|th)?(?:( to | and | or | through )(\d{1,2})(?:st|nd|rd|th)?)?(?![\p{N}:]|[.,]\d)(?:(,? )(\d{4})(?!\p{N}))?`,
          "gu",
        ),
        (_: string, month: string, day: string, link?: string, last?: string, gap = "", y?: string) =>
          `${month} ${englishOrdinal(day)}${last ? `${link}${englishOrdinal(last)}` : ""}${y ? gap + (isEnglishYear(Number(y)) ? year(Number(y), lang) : enCardinal(Number(y))) : ""}`,
      )
      .replace(
        new RegExp(String.raw`(?<![\p{L}\p{N}.,:])(the )?(\d{1,2})(?:st|nd|rd|th)?(?: of)? (${months})\b`, "giu"),
        (_: string, the: string | undefined, day: string, month: string) =>
          `${the || "the "}${englishOrdinal(day)} of ${month}`,
      )
      .replace(/(?<![\p{L}\p{N}])(\d+)(?:st|nd|rd|th)(?![\p{L}\p{N}])/giu, (_: string, n: string) => englishOrdinal(n))
      // "90s", "1990s"
      .replace(/(?<![\p{L}\p{N}])(\d+0)s(?![\p{L}\p{N}])/gu, (_: string, n: string) => {
        if (tooLarge(n)) return digitGroups([n], lang);
        const words = n.length === 4 && isEnglishYear(Number(n)) ? year(Number(n), lang) : enCardinal(Number(n));
        return words.endsWith("y") ? `${words.slice(0, -1)}ies` : `${words}s`;
      });
  }

  // Letters and digits in one word are spoken apart: "A4" → "A vier", "3D" → "drei D".
  spoken = spoken.replace(/(?<=\p{L})(?=\d)|(?<=\d)(?=\p{L})/gu, " ");
  return replaceAround(spoken, /\d+(?:[.,]\d+)*/gu, ([token = ""], before, after) =>
    numberWords(token, lang, before, after),
  );
}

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

/** Letters, digits and emoji (flags too), in order: what a removal must not take away. */
const contentOf = (text: string) =>
  (text.match(/[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/gu) ?? []).join("");

// A Swiss amount: whole francs (thousands with an apostrophe or a right single quote) and two decimals or a dash.
const FRANCS = String.raw`(\d{1,3}(?:['’]\d{3})+|\d+)(?:[.,](\d{2}|[-–—]{1,2}))?`;
// "Am Fr. 12.12." is Friday: no francs before a date, unless it ends the text ("Das kostet Fr. 5.10.").
const DATE_AHEAD = String.raw`(?!\s?\d{1,2}\.\d{1,2}\.(?!\s*$))`;
const FRANCS_BEFORE = String.raw`(?<![\p{L}\p{N}])(?:CHF|[sS]?Fr\.${DATE_AHEAD})\s?${FRANCS}(?![\p{N}]|[.,]\d)`;
const FRANCS_AFTER = String.raw`(?<![\p{N}.,'’])${FRANCS}\s?(?:CHF(?!\p{L})|[sS]?Fr\.|Franken(?!\p{L}))`;

/**
 * Swiss ways of writing numbers, turned into forms the rules below read: amounts in francs ("CHF 12.90", "5.– Fr.",
 * "50 Rp.") become "12 Franken 90", and "1'250" the German "1.250" ("1,250" in English). With a franc sign the point
 * is the decimal mark; every other number keeps the German rules.
 */
function swissNumbers(text: string, lang: Lang): string {
  const de = lang === "de";
  const amount = (whole: string, cents = "", end: string) => {
    const francs = whole.replace(/['’]/g, "");
    const rappen = /^\d\d$/.test(cents) ? Number(cents) : 0;
    const franc = de ? "Franken" : francs === "1" ? "franc" : "francs";
    if (francs === "0" && rappen > 0) return `${rappen} ${de ? "Rappen" : "rappen"}${end}`;
    return `${francs} ${franc}${rappen > 0 ? ` ${rappen}` : ""}${end}`;
  };
  // The period of "Fr." or "Rp." also ends the sentence when nothing or a capital follows: the splitter keeps "Fr."
  // inside a sentence, so the next one comes in the same piece and needs the pause.
  const endOf = (match: string, rest: string) => (match.endsWith(".") && /^\s*$|^\s+\p{Lu}/u.test(rest) ? "." : "");
  return text
    .replace(new RegExp(FRANCS_BEFORE, "gu"), (_: string, whole: string, cents?: string) => amount(whole, cents, ""))
    .replace(
      new RegExp(FRANCS_AFTER, "gu"),
      (all: string, whole: string, cents: string | undefined, offset: number, full: string) =>
        amount(whole, cents, endOf(all, full.slice(offset + all.length))),
    )
    .replace(
      /(?<![\p{N}.,'’])(\d+)\s?Rp\.?(?!\p{L})/gu,
      (all: string, n: string, offset: number, full: string) =>
        `${n} ${de ? "Rappen" : "rappen"}${endOf(all, full.slice(offset + all.length))}`,
    )
    .replace(
      /(?<![\p{N}.,'’])(\d{1,3}(?:['’]\d{3})+)(?:\.(\d+))?(?![\p{N}]|['’.,]\d)/gu,
      (_: string, whole: string, decimals?: string) =>
        whole.replace(/['’]/g, de ? "." : ",") + (decimals ? (de ? "," : ".") + decimals : ""),
    );
}

/**
 * One sentence as it should be spoken; empty when nothing speakable is left. `locale` is the user's: de-CH reads
 * Swiss amounts and numbers, and gets its words with ss (measured: both voices say them like the ß forms).
 */
export function prepareForSpeech(text: string, lang: Lang, locale = ""): string {
  return speech(text, lang, locale).spoken;
}

/**
 * Whether `prepareForSpeech` leaves out a letter, a digit or an emoji of `text`: its removal step takes away links,
 * e-mail addresses and emoji, not only marks. The later steps rewrite (numbers as words, ß as ss), which is heard.
 */
export function speechDrops(text: string, lang: Lang, locale = ""): boolean {
  return speech(text, lang, locale).dropped;
}

function speech(text: string, lang: Lang, locale: string): { spoken: string; dropped: boolean } {
  const ch = isSwiss({ locale });
  const marked = plainNumbers(text, lang);
  let spoken = withoutMarkup(marked);
  const dropped = contentOf(spoken) !== contentOf(marked);
  if (ch) spoken = swissNumbers(spoken, lang);
  for (const [pattern, replacement] of REPLACEMENTS[lang]) {
    spoken = spoken.replace(pattern, replacement as string);
  }
  spoken = numbersAsWords(spoken, lang)
    // A line that ends without a mark, inside a piece of several lines: the line break was the pause.
    .replace(/(?<=[\p{L}\p{N}][)\]"“”»]*)[ \t]*\r?\n\s*(?=[^\s.,;:!?…])/gu, ". ")
    .replace(/\s+/gu, " ")
    .replace(/ ([.,;:!?])/gu, "$1")
    .trim();
  if (ch) spoken = swiss(spoken);
  return { spoken: hasContent(spoken) ? spoken : "", dropped };
}

const phrases = (...lists: string[]) => new Set(lists.join(", ").split(", "));
const YES = phrases(
  "ja, jo, jep, jup, jawohl, klar, genau, gerne, okay, ok, mach das, mach es, mach ruhig, ja bitte, ja gerne, ja klar",
  "yes, yeah, yep, yup, sure, please do, do it, go ahead, yes please",
);
const NO = phrases(
  "nein, nei, nee, ne, nö, lieber nicht, eher nicht, besser nicht, nein danke, nicht für die familie, nur für mich",
  "privat, nur privat, lieber privat, nicht teilen",
  "no, nope, nah, no thanks, rather not, better not, not for the family, just for me, only for me",
  "keep it private, don't share, dont share",
);
// "Do nothing", not a no to this one question: a family save is then not kept privately either.
const CANCEL = phrases(
  "lass es, lass das, nicht, nicht speichern, bloss nicht, bloß nicht, auf keinen fall, auf gar keinen fall",
  "lass es sein, lass bleiben, lass es bleiben, gar nicht, nichts speichern, mach nichts, mach das nicht, schon gut",
  "stopp, stop, abbrechen, vergiss es, lass gut sein",
  "don't, dont, do not, don't save, dont save, don't save it, dont save it, cancel, never mind, nevermind, forget it",
  "leave it, skip it, no need",
);
// Allowed next to a real phrase, but not an answer on their own.
const POLITE = phrases("bitte, danke, please, thanks, thank you");
const MAX_ANSWER_WORDS = 8;

/** Whether the words are made only of phrases from `kind` and `filler`, with at least one from `kind`. */
function consistsOf(words: string[], kind: Set<string>, filler: Set<string>): boolean {
  const covers = (from: number, real: boolean): boolean => {
    if (from === words.length) return real;
    for (let to = Math.min(words.length, from + 4); to > from; to--) {
      const phrase = words.slice(from, to).join(" ");
      const isKind = kind.has(phrase);
      if ((isKind || filler.has(phrase)) && covers(to, real || isKind)) return true;
    }
    return false;
  };
  return covers(0, false);
}

const YES_FILLER = new Set([...POLITE, "mach"]);

/** The answer to a confirmation: only a clear yes, no or cancel counts, anything else is "other". */
export function yesOrNo(text: string): "yes" | "no" | "cancel" | "other" {
  if (text.includes("?") || text.length > 200) return "other";
  const words = text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > MAX_ANSWER_WORDS) return "other";
  const yes = consistsOf(words, YES, YES_FILLER);
  const cancel = consistsOf(words, CANCEL, new Set([...POLITE, ...NO]));
  if (yes && cancel) return "other";
  if (cancel) return "cancel";
  const no = consistsOf(words, NO, POLITE);
  return yes === no ? "other" : yes ? "yes" : "no";
}

/** The language of a sentence by its common words and umlauts; the fallback when unclear or too short. */
export function sentenceLanguage(text: string, fallback: Lang): Lang {
  if ((text.toLowerCase().match(/\p{L}+/gu) ?? []).length < 3) return fallback;
  const count = commonWords(text);
  if (/[äöüß]/.test(text.toLowerCase())) count.de++; // once per sentence: a name does not make it German
  return count.de === count.en ? fallback : count.de > count.en ? "de" : "en";
}
