// Adds the date to relative times in a memory's text, such as "morgen" → "morgen (12.03.2027)". A memory
// line shows only the date of its last change, so a bare "next month" could not be read later. See docs/memory.md.
// An own table of German and English expressions, not a parser library: chrono-node missed or misread too many of them.
// The rule throughout: a wrong date is worse than none, so only a certain reading gets one.

export const DAY = 86_400_000;
const B = String.raw`(?<![\p{L}\p{N}])`;
const E = String.raw`(?![\p{L}\p{N}])`;

const GERMAN_MONTHS = [
  "januar",
  "februar",
  "märz",
  "april",
  "mai",
  "juni",
  "juli",
  "august",
  "september",
  "oktober",
  "november",
  "dezember",
];
const ENGLISH_MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
// Monday first.
const GERMAN_DAYS = ["montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag", "sonntag"];
const ENGLISH_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const GERMAN_NUMBERS: Record<string, number> = {
  // Only the dative: "in einer Woche" is a time, "in eine Woche Urlaub" is not.
  einem: 1,
  einer: 1,
  zwei: 2,
  drei: 3,
  vier: 4,
  fünf: 5,
  sechs: 6,
  sieben: 7,
  acht: 8,
  neun: 9,
  zehn: 10,
  elf: 11,
  zwölf: 12,
};
const ENGLISH_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};
const NUMBERS = { ...GERMAN_NUMBERS, ...ENGLISH_NUMBERS };
const GERMAN_NUMBER = `\\d{1,3}|${Object.keys(GERMAN_NUMBERS).join("|")}`;
const GERMAN_NEXT = "nächste[nmr]?|kommende[nmr]?";
const GERMAN_LAST = "letzte[nmr]?|vergangene[nmr]?";
const ENGLISH_NUMBER = `\\d{1,3}|${Object.keys(ENGLISH_NUMBERS).join("|")}`;

/** A day counted from 1970-01-01, a week by its Monday, or a month counted from year 0. */
type Value = { day: number } | { week: number } | { month: number };
type Today = { day: number; month: number };
type Rule = {
  lang: "de" | "en";
  pattern: RegExp;
  /** A weekday may be followed by a date or "of the month"; "in N days" may be a span in the past. */
  kind?: "weekday" | "span";
  resolve: (match: string, today: Today) => Value | undefined;
};

const lower = (text: string) => text.toLowerCase();
const weekday = (day: number) => (day + 3) % 7; // 1970-01-01 was a Thursday; Monday is 0.
const has = (text: string, word: RegExp) => word.test(lower(text));
const indexIn = (text: string, names: string[]) => names.findIndex((name) => lower(text).includes(name));
const amount = (text: string, number: string) => {
  const word = new RegExp(`${B}(${number})${E}`, "iu").exec(text)?.[1] ?? "";
  return /^\d+$/.test(word) ? Number(word) : (NUMBERS[lower(word)] ?? 0);
};

function rule(lang: Rule["lang"], source: string, resolve: Rule["resolve"], kind?: Rule["kind"]): Rule {
  return { lang, pattern: new RegExp(`${B}(?:${source})${E}`, "giu"), kind, resolve };
}

const monday = (today: Today) => today.day - weekday(today.day);
// "next Friday" said on a Thursday may be tomorrow or in eight days: only a day in the following calendar week is
// certain, and for "last" only one in the previous calendar week.
function nextDay(day: number, today: Today): Value | undefined {
  const date = today.day + ((day - weekday(today.day) + 7) % 7 || 7);
  return date >= monday(today) + 7 ? { day: date } : undefined;
}
function lastDay(day: number, today: Today): Value | undefined {
  const date = today.day - ((weekday(today.day) - day + 7) % 7 || 7);
  return date < monday(today) ? { day: date } : undefined;
}
// The same for a month name: "next May" said in March may be this May or the next, "next February" can't be this one.
function nextMonth(month: number, today: Today): Value | undefined {
  const current = today.month % 12;
  return month <= current ? { month: today.month - current + 12 + month } : undefined;
}
function lastMonth(month: number, today: Today): Value | undefined {
  const current = today.month % 12;
  return month >= current ? { month: today.month - current - 12 + month } : undefined;
}

/** Offset by a number of days, weeks or months; `sign` is -1 for the past. */
function offset(text: string, number: string, sign: number, today: Today): Value {
  const n = sign * amount(text, number);
  if (has(text, /monat|month/)) return { month: today.month + n };
  return { day: today.day + n * (has(text, /woche|week/) ? 7 : 1) };
}

const RULES: Rule[] = [
  rule("de", "übermorgen", (_, t) => ({ day: t.day + 2 })),
  rule("de", String.raw`(?<!(?:heute|gestern)\s+)morgen`, (_, t) => ({
    day: t.day + 1,
  })),
  rule("de", "vorgestern", (_, t) => ({ day: t.day - 2 })),
  rule("de", "gestern", (_, t) => ({ day: t.day - 1 })),
  // "bis heute" means up to now, not one day.
  rule("de", String.raw`(?<!bis\s+)heute`, (_, t) => ({ day: t.day })),
  rule("de", String.raw`(?:nächste|letzte)[nr]?\s+woche`, (m, t) => ({
    week: monday(t) + (has(m, /nächst/) ? 7 : -7),
  })),
  rule("de", String.raw`(?:nächste|letzte)[nmr]?\s+monat`, (m, t) => ({
    month: t.month + (has(m, /nächst/) ? 1 : -1),
  })),
  // A weekday or month name gets a date only with a word for the direction: "am Dienstag" or "im Mai" may be past.
  rule("de", String.raw`(?:${GERMAN_NEXT}|${GERMAN_LAST})\s+(?:${GERMAN_MONTHS.join("|")})(?!\s*\d)`, (m, t) => {
    const month = indexIn(m, GERMAN_MONTHS);
    return has(m, /^(?:letzt|vergangen)/) ? lastMonth(month, t) : nextMonth(month, t);
  }),
  rule("de", String.raw`vor\s+(?:${GERMAN_NUMBER})\s+(?:tag|tagen|woche|wochen|monat|monaten)`, (m, t) =>
    offset(m, GERMAN_NUMBER, -1, t),
  ),
  rule(
    "de",
    String.raw`in\s+(?:${GERMAN_NUMBER})\s+(?:tag|tagen|woche|wochen|monat|monaten)`,
    (m, t) => offset(m, GERMAN_NUMBER, 1, t),
    "span",
  ),
  rule(
    "de",
    // "am nächsten Montag" may be the Monday after a day of a past story.
    String.raw`(?:(?<!am\s+)nächste[nmr]?|kommende[nmr]?|${GERMAN_LAST})\s+(?:${GERMAN_DAYS.join("|")})`,
    (m, t) => {
      const day = indexIn(m, GERMAN_DAYS);
      return has(m, /^(?:letzt|vergangen)/) ? lastDay(day, t) : nextDay(day, t);
    },
    "weekday",
  ),
  rule("en", String.raw`the\s+day\s+after\s+tomorrow`, (_, t) => ({ day: t.day + 2 })),
  rule("en", "tomorrow", (_, t) => ({ day: t.day + 1 })),
  rule("en", String.raw`the\s+day\s+before\s+yesterday`, (_, t) => ({ day: t.day - 2 })),
  rule("en", "yesterday", (_, t) => ({ day: t.day - 1 })),
  rule("en", String.raw`(?<!(?:until|till|to)\s+)today`, (_, t) => ({ day: t.day })),
  rule("en", String.raw`(?:next|last)\s+week`, (m, t) => ({ week: monday(t) + (has(m, /next/) ? 7 : -7) })),
  rule("en", String.raw`(?:next|last)\s+month`, (m, t) => ({ month: t.month + (has(m, /next/) ? 1 : -1) })),
  rule("en", String.raw`(?:next|last)\s+(?:${ENGLISH_MONTHS.join("|")})(?!\s*\d)`, (m, t) => {
    // Only a capitalised month: "next may" is no month.
    if (!/\s\p{Lu}/u.test(m)) return undefined;
    const month = indexIn(m.split(/\s+/).at(-1) ?? "", ENGLISH_MONTHS);
    return has(m, /^last/) ? lastMonth(month, t) : nextMonth(month, t);
  }),
  rule(
    "en",
    String.raw`in\s+(?:${ENGLISH_NUMBER})\s+(?:days?|weeks?|months?)`,
    (m, t) => offset(m, ENGLISH_NUMBER, 1, t),
    "span",
  ),
  rule("en", String.raw`(?:${ENGLISH_NUMBER})\s+(?:days?|weeks?|months?)\s+ago`, (m, t) =>
    offset(m, ENGLISH_NUMBER, -1, t),
  ),
  rule(
    "en",
    String.raw`(?:next|last)\s+(?:${ENGLISH_DAYS.join("|")})`,
    (m, t) => {
      const day = indexIn(m, ENGLISH_DAYS);
      return has(m, /^last/) ? lastDay(day, t) : nextDay(day, t);
    },
    "weekday",
  ),
];

// Text in quotation marks is a quote, not a time.
const QUOTED = /"[^"]*"|„[^“”"]*[“”"]|“[^”]*”|‚[^‘']*[‘']|«[^»]*»|»[^«]*«/gu;
// A sentence with a word for repetition gets no date at all: "jeden Monat am nächsten Montag", "every last Friday".
const REPEATING = new RegExp(
  `${B}(?:jede[nmrs]?(?!\\s+menge)|(?<!noch\\s+)immer(?!\\s+noch)|every|always|regelmässig|regelmäßig|regularly|täglich|wöchentlich|monatlich|jährlich|daily|weekly|monthly|yearly|abstand|abständen|(?:mon|diens|mitt|donners|frei|sams|sonn)(?:tags|wochs)|(?:mon|tues|wednes|thurs|fri|satur|sun)days)${E}`,
  "iu",
);
const SENTENCE_END = /[.!?](?=\s|$)/g;
// A sentence in the past makes "in three days" a span: "Juna hat das Buch in drei Tagen gelesen", "lost five kilos in
// a month". German: an auxiliary and a lower-case last word, the participle. English: a past form.
const IRREGULAR_PAST = "lost|read|built|made|took|got|ran|went|wrote|came|saw";
const PAST = [
  new RegExp(`${B}(?:hat|hatte|haben|hatten|ist|war|waren|sind|wurde|wurden)${E}.*${B}\\p{Ll}+[^\\p{L}]*$`, "u"),
  new RegExp(`${B}(?:was|were|had|did|${IRREGULAR_PAST}|\\p{L}+(?<!e)ed)${E}`, "iu"),
];
// Before a match: a noun or idiom ("die Jugend von heute", "the next Monday", "born yesterday", "two weeks ago today").
const VETO_BEFORE = new RegExp(`${B}(?:von|auf|nach|born|the|der|die|das|den|dem|des|ago)[\\s,]+$`, "iu");
// After a match: a name or possessive ("Gestern-Abend-Show", "Today's"), another amount ("in a week or two",
// "Heute vor einem Jahr") or already parentheses.
const VETO_AFTER = new RegExp(String.raw`^(?:-|['’]|\s+vor\s+(?:\d|${GERMAN_NUMBER})${E})`, "iu");
// After an amount, a connector means another amount follows ("in a week or two", "in 2 Wochen bis 3 Wochen"); after a
// day word it is an ordinary sentence ("morgen bis 18 Uhr"), and two times joined by it are caught as neighbours.
const CONNECTOR = String.raw`[\s,]+(?:und|and|oder|or|bis|to)${E}`;
const DAY_WORD = /^(?:über|vor)?(?:morgen|heute|gestern)$|^(?:tomorrow|today|yesterday)$/u;
// After a weekday: a date ("next Monday, March 15") or a month it belongs to ("am letzten Freitag im Monat").
const VETO_AFTER_WEEKDAY = new RegExp(
  String.raw`^(?:,?\s*(?:den\s+|dem\s+|the\s+)?(?:\d|${[...GERMAN_MONTHS, ...ENGLISH_MONTHS].join("|")})|\s+(?:im|des|of|in)${E})`,
  "iu",
);

const calendar = { calendar: "gregory", numberingSystem: "latn", timeZone: "UTC" } as const;
// A month name is a word, so it follows the language of the expression, like "Woche ab" and "week of".
const monthFormat = {
  de: new Intl.DateTimeFormat("de", { ...calendar, month: "long", year: "numeric" }),
  en: new Intl.DateTimeFormat("en", { ...calendar, month: "long", year: "numeric" }),
};

type Match = { rule: Rule; start: number; end: number; key: string };

// An expression is known by its rule and what it means on a fixed day, so "nächste Woche" is "nächster Woche" and
// "in 2 weeks" is "in two weeks". Two days, since "next Friday" or "last May" is certain only on some days.
const SUNDAY = { day: Date.UTC(2028, 11, 31) / DAY, month: 2028 * 12 + 11 };
const MONDAY = { day: Date.UTC(2029, 0, 1) / DAY, month: 2029 * 12 };
const meaning = (rule: Rule, text: string) =>
  `${RULES.indexOf(rule)} ${JSON.stringify(rule.resolve(text, SUNDAY) ?? rule.resolve(text, MONDAY))}`;

/** Every expression of the table in `text`, the longest first where they overlap. */
function matches(text: string): Match[] {
  const found = RULES.flatMap((rule) =>
    [...text.matchAll(rule.pattern)].map((match) => ({
      rule,
      start: match.index,
      end: match.index + match[0].length,
      key: meaning(rule, match[0]),
    })),
  );
  return longestFirst(found);
}

/** Of overlapping matches the one that starts first, the longest of those. */
function longestFirst<T extends { start: number; end: number }>(found: T[]): T[] {
  let at = 0;
  return found
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((match) => {
      if (match.start < at) return false;
      at = match.end;
      return true;
    });
}

/** Today in `timeZone` at `now`, and how a date is written for `locale`. */
// A search by time asks for the day of every memory it reads, and making a format is slow.
const dayFormats = new Map<string, Intl.DateTimeFormat>();
function localToday(now: number, timeZone: string): Today {
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" });
    dayFormats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(now).map((part) => [part.type, Number(part.value)]));
  const year = parts.year ?? 0;
  const month = (parts.month ?? 1) - 1;
  return { day: Date.UTC(year, month, parts.day) / DAY, month: year * 12 + month };
}

/** The day of `time` in `timeZone`, counted from 1970-01-01. */
export const localDay = (time: number, timeZone: string) => localToday(time, timeZone).day;

function dating(now: number, timeZone: string, locale: string) {
  const today = localToday(now, timeZone);
  const german = locale.toLowerCase().startsWith("de");
  const dayFormat = new Intl.DateTimeFormat(locale, {
    ...calendar,
    ...(german
      ? { day: "2-digit", month: "2-digit", year: "numeric" }
      : { day: "numeric", month: "long", year: "numeric" }),
  });
  const label = (value: Value, lang: Rule["lang"]) => {
    if ("month" in value) return monthFormat[lang].format(Date.UTC(Math.floor(value.month / 12), value.month % 12));
    if ("day" in value) return dayFormat.format(value.day * DAY);
    return `${lang === "de" ? "Woche ab" : "week of"} ${dayFormat.format(value.week * DAY)}`;
  };
  return { today, label };
}

/**
 * The text with the date in parentheses after each relative time whose reading is certain: a day, a week by its
 * Monday, or a month and year. Day dates follow `locale`, the day is taken in `timeZone` at `now`, and words in the
 * parentheses follow the language of the expression. With `before`, the text an update replaces, an expression that
 * was already there keeps what it had: its parentheses, or none. Without `now` nothing new gets a date.
 */
export function resolveDates(
  text: string,
  options: { now?: number; timeZone: string; locale: string; before?: string },
): string {
  const dates = options.now === undefined ? undefined : dating(options.now, options.timeZone, options.locale);

  const before = options.before ?? "";
  const kept = new Map(
    matches(before).map((match) => [match.key, /^\s*\(([^()]*)\)/.exec(before.slice(match.end))?.[1]]),
  );
  const quoted = [...text.matchAll(QUOTED)].map((match) => [match.index, match.index + match[0].length]);
  const ends = [0, ...[...text.matchAll(SENTENCE_END)].map((match) => match.index + 1), text.length];
  const sentence = (at: number) => {
    const end = ends.findIndex((index) => index > at);
    return text.slice(ends[end - 1], ends[end]);
  };
  const found = matches(text);
  const certain = (match: Match, i: number) => {
    const head = text.slice(0, match.start);
    const tail = text.slice(match.end);
    const neighbour = (other: Match | undefined, from: number, to: number) =>
      other !== undefined && new RegExp(`^(?:${CONNECTOR})?[\\s,]*$`, "iu").test(text.slice(from, to));
    const dayWord = DAY_WORD.test(lower(text.slice(match.start, match.end)));
    return !(
      quoted.some(([from = 0, to = 0]) => match.start >= from && match.end <= to) ||
      // Capitalised in mid-sentence it is a noun or a name: "am frühen Morgen", "USA Today".
      (/^\p{Lu}/u.test(text.slice(match.start)) && !/(?:^|[.!?:]\s+)$/.test(head)) ||
      VETO_BEFORE.test(head) ||
      VETO_AFTER.test(tail) ||
      (!dayWord && new RegExp(`^${CONNECTOR}`, "iu").test(tail)) ||
      (match.rule.kind === "weekday" && VETO_AFTER_WEEKDAY.test(tail)) ||
      (match.rule.kind === "span" && PAST[match.rule.lang === "de" ? 0 : 1]?.test(sentence(match.start))) ||
      neighbour(found[i - 1], found[i - 1]?.end ?? 0, match.start) ||
      neighbour(found[i + 1], match.end, found[i + 1]?.start ?? 0) ||
      REPEATING.test(sentence(match.start))
    );
  };

  let result = "";
  let at = 0;
  for (const [i, match] of found.entries()) {
    const old = kept.has(match.key) ? kept.get(match.key) : undefined;
    const value =
      dates === undefined || kept.has(match.key) || !certain(match, i)
        ? undefined
        : match.rule.resolve(text.slice(match.start, match.end), dates.today);
    const written = old ?? (value && dates?.label(value, match.rule.lang));
    if (!written || /^\s*\(/.test(text.slice(match.end))) continue;
    result += `${text.slice(at, match.end)} (${written})`;
    at = match.end;
  }
  return result + text.slice(at);
}

// Searching by time: the ranges of days a question names, and the dates a memory's text names. See docs/memory.md.

/** A span of days counted from 1970-01-01, both ends included. */
export type DayRange = { from: number; to: number };
/** `saved`: the day a memory was saved counts too, not only the dates in its text. */
export type QuestionRange = DayRange & { saved: boolean };
type Found = DayRange & { start: number; end: number; yearless: boolean };

const firstDay = (month: number) => Date.UTC(Math.floor(month / 12), month % 12, 1) / DAY;
const monthRange = (month: number): DayRange => ({ from: firstDay(month), to: firstDay(month + 1) - 1 });
function toRange(value: Value): DayRange {
  if ("day" in value) return { from: value.day, to: value.day };
  if ("week" in value) return { from: value.week, to: value.week + 6 };
  return monthRange(value.month);
}

const ALL_MONTHS = [...new Set([...GERMAN_MONTHS, ...ENGLISH_MONTHS])].join("|");
const MONTH_WORD = new RegExp(ALL_MONTHS, "iu");
// An English month must be capitalised: "may" and "march" are words too.
const monthIndex = (name: string) => {
  const german = GERMAN_MONTHS.indexOf(lower(name));
  return german >= 0 || /^\p{Lu}/u.test(name) ? Math.max(german, ENGLISH_MONTHS.indexOf(lower(name))) : -1;
};
/** The day, if it exists in a year from 1900 to 2100: further away it is a number, not a date. */
function validDay(year: number, month: number, day: number): number | undefined {
  if (year < 1900 || year > 2100 || month < 0) return undefined;
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCMonth() === month && date.getUTCDate() === day ? date.getTime() / DAY : undefined;
}
/** The same day `years` later, if it exists. */
function shiftYears(day: number, years: number): number | undefined {
  const date = new Date(day * DAY);
  return validDay(date.getUTCFullYear() + years, date.getUTCMonth(), date.getUTCDate());
}

// The forms of a date, as dates.ts writes them and people type them. The letters name the groups: w "week of",
// d the first day of a span, D the day, m the month as a number, M its name, y the year. A number pair without a year,
// such as "03.11.", counts only after a word for a date ("am", "vom", "on"), so a code or a price is no date; "12.50"
// never is. A year has four digits or more, so that "am 3. März 14 Uhr" keeps its date and "99999" is no year.
const WEEK = String.raw`(?:(woche\s+ab|week\s+of)\s+)?`;
const ORDINAL = "(?:st|nd|rd|th)?";
const TO_DE = String.raw`\s*(?:-|–|bis(?:\s+zum)?)\s*`;
const TO_EN = String.raw`\s*(?:-|–|to|until|till)\s*`;
const GM = `(${GERMAN_MONTHS.join("|")})`;
const EM = `(${ENGLISH_MONTHS.join("|")})`;
const DATE_FORMS = (
  [
    [String.raw`${WEEK}(?<![.,])(\d{1,2})\.(\d{1,2})\.(\d{4,})(?![.,]?\p{N})`, "wDmy"],
    [
      String.raw`${WEEK}(?<=(?:^|[^\p{L}])(?:am|vom|ab|bis|zum|on|from|until)\s+)(?<![.,])(\d{1,2})\.(\d{1,2})\.(?![.,]?\p{N})`,
      "wDm",
    ],
    [String.raw`${WEEK}(?:(\d{1,2})\.${TO_DE})?(\d{1,2})\.\s*${GM}(?:\s+(\d{4,}))?${E}`, "wdDMy"],
    [
      String.raw`${WEEK}(?:(\d{1,2})${ORDINAL}${TO_EN})?(\d{1,2})${ORDINAL}\s+(?:of\s+)?${EM}(?:,?\s+(\d{4,}))?${E}`,
      "wdDMy",
    ],
    [
      String.raw`${WEEK}${EM}\s+(\d{1,2})${ORDINAL}(?:${TO_EN}(\d{1,2})${ORDINAL})?(?:(?:,\s*|\s+)(\d{4,}))?${E}`,
      "wMdDy",
    ],
    [String.raw`(${ALL_MONTHS})\s+(\d{4,})${E}`, "My"],
  ] as const
).map(([source, groups]) => [new RegExp(`${B}${source}`, "giu"), groups] as const);
// Two dates joined like this are one span ("vom 28. Februar bis 3. März"), if it is at most 31 days.
const SPAN = /^\s*(?:-|–|bis(?:\s+zum)?|to|until|till)\s*$/iu;

/** The range a date form names, or undefined if it is no real date. Without a year, the nearest to `near`. */
function readDate(parts: Partial<Record<string, string>>, near: number): DayRange | undefined {
  const month = parts.m === undefined ? monthIndex(parts.M ?? "") : Number(parts.m) - 1;
  if (parts.D === undefined && parts.d === undefined) {
    const year = Number(parts.y);
    return validDay(year, month, 1) === undefined ? undefined : monthRange(year * 12 + month);
  }
  const first = Number(parts.d ?? parts.D);
  const last = Number(parts.D ?? parts.d);
  const nearYear = new Date(near * DAY).getUTCFullYear();
  // The nearest year and its neighbours; only "29.02." looks further, for a leap year.
  const reach = month === 1 && last === 29 ? 4 : 1;
  const years =
    parts.y === undefined ? Array.from({ length: 2 * reach + 1 }, (_, i) => nearYear - reach + i) : [Number(parts.y)];
  let best: DayRange | undefined;
  for (const year of years) {
    const from = validDay(year, month, first);
    const to = validDay(year, month, last);
    if (from === undefined || to === undefined || to < from) continue;
    if (!best || Math.abs(from - near) < Math.abs(best.from - near)) best = { from, to: parts.w ? to + 6 : to };
  }
  return best;
}

/**
 * The days and spans `text` names, in text order. A date without a year is the nearest such day to `near` (for a
 * memory the day it was saved). A form that is no real date, such as "31. Februar 2027", hides the shorter forms in it.
 */
export function namedDates(text: string, near: number): Found[] {
  const found: (Found & { valid: boolean })[] = [];
  // Most memories name no month, and the forms with one are the slow ones to try.
  const month = MONTH_WORD.test(text);
  for (const [pattern, groups] of DATE_FORMS) {
    if (!month && groups.includes("M")) continue;
    for (const match of text.matchAll(pattern)) {
      const parts = Object.fromEntries([...groups].map((key, i) => [key, match[i + 1]]));
      const range = readDate(parts, near);
      const at = { start: match.index, end: match.index + match[0].length, yearless: parts.y === undefined };
      found.push(range ? { ...range, ...at, valid: true } : { from: 0, to: 0, ...at, valid: false });
    }
  }
  const dates: Found[] = [];
  for (const { valid, ...date } of longestFirst(found)) {
    const before = dates.at(-1);
    if (!valid) continue;
    const join = before && SPAN.test(text.slice(before.end, date.start));
    if (
      join &&
      before.from === before.to &&
      date.from === date.to &&
      date.to > before.from &&
      date.to - before.from <= 31
    )
      dates[dates.length - 1] = { ...before, to: date.to, end: date.end, yearless: before.yearless && date.yearless };
    else dates.push(date);
  }
  return dates;
}

/**
 * A time that names no year: its occurrence running today, or its last and next one. A question in the past tense
 * lists the last first and counts the day of saving in it; otherwise the nearer comes first and only dates written in
 * the text count: "im Januar" asked in December is ahead, "What happened in June?" asked in January is not.
 */
function around(occurrences: DayRange[], today: number, past: boolean): QuestionRange[] {
  const running = occurrences.find((range) => range.from <= today && range.to >= today);
  if (running) return [{ ...running, saved: false }];
  const last = occurrences.filter((range) => range.to < today).at(-1);
  const next = occurrences.find((range) => range.from > today);
  const lastFirst = past || (last && next ? today - last.to <= next.from - today : true);
  return (lastFirst ? [last, next] : [next, last])
    .filter((range) => range !== undefined)
    .map((range) => ({ ...range, saved: past && range === last }));
}
// A question in the past tense, by a plain look at its sentence: a German past form, or an auxiliary and a participle
// at the end ("ist … passiert", "haben … gemacht"; not "Was ist am 20.12.?", as PAST would read it); an English past
// form, where "was" is lower-case since "Was" starts German questions.
const QUESTION_PAST = [
  new RegExp(
    `${B}(?:war|waren|hatte|hatten|gab|wurde|wurden)${E}|${B}(?:hat|haben|ist|sind)${E}.*${B}(?:\\p{Ll}+t|ge\\p{Ll}+en)[^\\p{L}]*$`,
    "iu",
  ),
  new RegExp(`${B}(?:was|[Ww]ere|[Hh]ad|[Dd]id|${IRREGULAR_PAST}|\\p{L}+(?<!e)ed)${E}`, "u"),
];
const pastTense = (sentence: string) => QUESTION_PAST.some((pattern) => pattern.test(sentence));
const plain = (range: DayRange, today: Today): QuestionRange[] => [{ ...range, saved: range.to < today.day }];
const weekend = (monday: number): DayRange => ({ from: monday + 5, to: monday + 6 });
const yearRange = (year: number): DayRange => ({ from: firstDay(year * 12), to: firstDay(year * 12 + 12) - 1 });

type QuestionRule = { pattern: RegExp; resolve: (match: string, today: Today, past: boolean) => QuestionRange[] };
const QUESTION_RULES: QuestionRule[] = [
  ...RULES.map((rule) => ({
    pattern: rule.pattern,
    resolve: (match: string, today: Today) => {
      const value = rule.resolve(match, today);
      return value ? plain(toRange(value), today) : [];
    },
  })),
  ...(
    [
      [String.raw`the\s+day\s+before\s+yesterday`, (_, t) => plain({ from: t.day - 2, to: t.day - 2 }, t)],
      [
        String.raw`(?:kommende|vergangene)[nmr]?\s+(?:woche|monat)`,
        (m, t) => {
          const step = has(m, /^kommend/) ? 1 : -1;
          return plain(toRange(has(m, /monat/) ? { month: t.month + step } : { week: monday(t) + 7 * step }), t);
        },
      ],
      [String.raw`diese[rnms]?\s+woche|this\s+week`, (_, t) => plain(toRange({ week: monday(t) }), t)],
      [
        String.raw`(?:am|diese[snm]?)\s+wochenende|(?:this|at\s+the)\s+weekend`,
        (_, t, past) => around([weekend(monday(t) - 7), weekend(monday(t))], t.day, past),
      ],
      [String.raw`letzte[snm]?\s+wochenende|last\s+weekend`, (_, t) => plain(weekend(monday(t) - 7), t)],
      // The weekend of next week, as "next week" is.
      [String.raw`nächste[snm]?\s+wochenende|next\s+weekend`, (_, t) => plain(weekend(monday(t) + 7), t)],
      [String.raw`diese[nm]?\s+monat|this\s+month`, (_, t) => plain(toRange({ month: t.month }), t)],
      [
        String.raw`(?:dies|nächst|letzt)e[snm]?\s+jahr(?:es)?|(?:this|next|last)\s+year`,
        (m, t) => {
          const step = has(m, /^(?:nächst|next)/) ? 1 : has(m, /^(?:letzt|last)/) ? -1 : 0;
          return plain(yearRange(Math.floor(t.month / 12) + step), t);
        },
      ],
      // A bare month: its last and next occurrence, or the current one.
      [
        String.raw`(?:im|in)\s+(?:${ALL_MONTHS})(?!\s*\d)`,
        (m, t, past) => {
          const month = monthIndex(m.split(/\s+/).at(-1) ?? "");
          const year = t.month - (t.month % 12);
          return month < 0
            ? []
            : around(
                [-12, 0, 12].map((shift) => monthRange(year + month + shift)),
                t.day,
                past,
              );
        },
      ],
    ] as [string, QuestionRule["resolve"]][]
  ).map(([source, resolve]) => ({ pattern: new RegExp(`${B}(?:${source})${E}`, "giu"), resolve })),
];
// Time words come early in a question; the quote pattern is slow on thousands of unclosed quotes.
export const QUESTION_LENGTH = 1_000;
const MAX_RANGES = 8;
// The period after a day number ("ab 3. März") ends no sentence of a question.
const QUESTION_SENTENCE_END = /(?<!\d)[.!?](?=\s|$)/g;

/**
 * The ranges of days the time words of a question name, from `now` in `timeZone`, without repeats and at most 8. A
 * time that names no year (a month, a weekend, a date) gives its nearer and its other occurrence. None in a sentence
 * with a repeating time.
 */
export function questionRanges(question: string, options: { now: number; timeZone: string }): QuestionRange[] {
  const text = question.slice(0, QUESTION_LENGTH);
  const today = localToday(options.now, options.timeZone);
  const quoted = [...text.matchAll(QUOTED)].map((match) => [match.index, match.index + match[0].length]);
  const ends = [0, ...[...text.matchAll(QUESTION_SENTENCE_END)].map((match) => match.index + 1), text.length];
  const sentence = (at: number) => {
    const end = ends.findIndex((index) => index > at);
    return text.slice(ends[end - 1], ends[end]);
  };
  const words = QUESTION_RULES.flatMap((rule) =>
    [...text.matchAll(rule.pattern)]
      // Capitalised in mid-sentence it is a noun or a title: "der Film Morgen".
      .filter((match) => !/^\p{Lu}/u.test(match[0]) || /(?:^|[.!?:]\s+)$/.test(text.slice(0, match.index)))
      .map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        ranges: (past: boolean) => rule.resolve(match[0], today, past),
      })),
  );
  const dates = namedDates(text, today.day).map((date) => ({
    ...date,
    ranges: (past: boolean) => {
      if (!date.yearless) return plain(date, today);
      const shifted = [-1, 0, 1].map((years) => ({
        from: shiftYears(date.from, years),
        to: shiftYears(date.to, years),
      }));
      return around(
        shifted.filter((range): range is DayRange => range.from !== undefined && range.to !== undefined),
        today.day,
        past,
      );
    },
  }));
  const seen = new Set<string>();
  return longestFirst([...words, ...dates])
    .filter(
      (match) =>
        !quoted.some(([from = 0, to = 0]) => match.start >= from && match.end <= to) &&
        !REPEATING.test(sentence(match.start)),
    )
    .flatMap((match) => match.ranges(pastTense(sentence(match.start))))
    .filter((range) => {
      const key = `${range.from} ${range.to}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_RANGES);
}
