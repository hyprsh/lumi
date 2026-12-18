// Adds the date to relative times in a memory's text, such as "morgen" → "morgen (12.03.2027)". A memory
// line shows only the date of its last change, so a bare "next month" could not be read later. See docs/memory.md.
// An own table of German and English expressions, not a parser library: chrono-node missed or misread too many of them.
// The rule throughout: a wrong date is worse than none, so only a certain reading gets one.

const DAY = 86_400_000;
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
const PAST = [
  new RegExp(`${B}(?:hat|hatte|haben|hatten|ist|war|waren|sind|wurde|wurden)${E}.*${B}\\p{Ll}+[^\\p{L}]*$`, "u"),
  new RegExp(
    `${B}(?:was|were|had|did|lost|read|built|made|took|got|ran|went|wrote|came|saw|\\p{L}+(?<!e)ed)${E}`,
    "iu",
  ),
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
  ).sort((a, b) => a.start - b.start || b.end - a.end);
  let at = 0;
  return found.filter((match) => {
    if (match.start < at) return false;
    at = match.end;
    return true;
  });
}

/** Today in `timeZone` at `now`, and how a date is written for `locale`. */
function dating(now: number, timeZone: string, locale: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" })
      .formatToParts(now)
      .map((part) => [part.type, Number(part.value)]),
  );
  const year = parts.year ?? 0;
  const month = (parts.month ?? 1) - 1;
  const today = { day: Date.UTC(year, month, parts.day) / DAY, month: year * 12 + month };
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
