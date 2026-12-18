import { expect, test } from "bun:test";
import { namedDates, questionRanges, resolveDates } from "../src/dates.ts";

// Thursday, 11 March 2027, 10:00 in Berlin.
const THURSDAY = Date.parse("2027-03-11T10:00:00+01:00");
const de = (text: string, now = THURSDAY, timeZone = "Europe/Berlin") =>
  resolveDates(text, { now, timeZone, locale: "de-DE" });
const en = (text: string, now = THURSDAY, timeZone = "Europe/London") =>
  resolveDates(text, { now, timeZone, locale: "en-GB" });

test.each([
  ["Morgen kommt Oma.", "Morgen (12.03.2027) kommt Oma."],
  ["Anna sagt: Morgen gehe ich zum Arzt.", "Anna sagt: Morgen (12.03.2027) gehe ich zum Arzt."],
  ["Oma Hedi kommt übermorgen.", "Oma Hedi kommt übermorgen (13.03.2027)."],
  ["Der Schornsteinfeger kommt morgen.", "Der Schornsteinfeger kommt morgen (12.03.2027)."],
  ["Tilo war gestern beim Arzt.", "Tilo war gestern (10.03.2027) beim Arzt."],
  ["Tilo war vorgestern beim Arzt.", "Tilo war vorgestern (09.03.2027) beim Arzt."],
  ["Juna hat heute Geburtstag.", "Juna hat heute (11.03.2027) Geburtstag."],
  ["Heute Morgen war Pelle draußen.", "Heute (11.03.2027) Morgen war Pelle draußen."],
  ["Mara ist nächste Woche in Rom.", "Mara ist nächste Woche (Woche ab 15.03.2027) in Rom."],
  ["Mara war letzte Woche in Rom.", "Mara war letzte Woche (Woche ab 01.03.2027) in Rom."],
  ["Wir ziehen nächsten Monat um.", "Wir ziehen nächsten Monat (April 2027) um."],
  ["Wir sind letzten Monat umgezogen.", "Wir sind letzten Monat (Februar 2027) umgezogen."],
  ["Die Küche wird in zwei Wochen fertig.", "Die Küche wird in zwei Wochen (25.03.2027) fertig."],
  ["Das Paket kommt in 3 Tagen.", "Das Paket kommt in 3 Tagen (14.03.2027)."],
  ["Oma war vor drei Tagen da.", "Oma war vor drei Tagen (08.03.2027) da."],
  ["Wir ziehen in drei Monaten um.", "Wir ziehen in drei Monaten (Juni 2027) um."],
  ["Juna hat nächsten Dienstag frei.", "Juna hat nächsten Dienstag (16.03.2027) frei."],
  ["Am kommenden Montag kommt Oma.", "Am kommenden Montag (15.03.2027) kommt Oma."],
  ["Juna hat in zwei Wochen Geburtstag.", "Juna hat in zwei Wochen (25.03.2027) Geburtstag."],
  ["Mara fliegt in einer Woche nach Rom.", "Mara fliegt in einer Woche (18.03.2027) nach Rom."],
  ["Tilo arbeitet morgen bis 18 Uhr.", "Tilo arbeitet morgen (12.03.2027) bis 18 Uhr."],
  ["Oma kommt morgen und bleibt bis Sonntag.", "Oma kommt morgen (12.03.2027) und bleibt bis Sonntag."],
  [
    "Juna ist immer noch erkältet und geht morgen nicht zur Schule.",
    "Juna ist immer noch erkältet und geht morgen (12.03.2027) nicht zur Schule.",
  ],
  ["Juna hat jede Menge Hausaufgaben für morgen.", "Juna hat jede Menge Hausaufgaben für morgen (12.03.2027)."],
  ["Tilo besucht seinen Bruder morgen.", "Tilo besucht seinen Bruder morgen (12.03.2027)."],
  ["Juna spielt mit Freunden morgen Fußball.", "Juna spielt mit Freunden morgen (12.03.2027) Fußball."],
  [
    "Tilo hat morgen Spätschicht. Er arbeitet immer samstags.",
    "Tilo hat morgen (12.03.2027) Spätschicht. Er arbeitet immer samstags.",
  ],
  ["Nächsten März heiratet Tilo.", "Nächsten März (März 2028) heiratet Tilo."],
])("German: %s", (text, expected) => {
  expect(de(text)).toBe(expected);
});

test.each([
  ["Tomorrow Juna has a match.", "Tomorrow (12 March 2027) Juna has a match."],
  ["Tilo fixed the bike yesterday.", "Tilo fixed the bike yesterday (10 March 2027)."],
  ["Fiete starts school today.", "Fiete starts school today (11 March 2027)."],
  ["Granny comes the day after tomorrow.", "Granny comes the day after tomorrow (13 March 2027)."],
  ["Tilo came back the day before yesterday.", "Tilo came back the day before yesterday (9 March 2027)."],
  ["Mara is in Rome next week.", "Mara is in Rome next week (week of 15 March 2027)."],
  ["Mara was in Rome last week.", "Mara was in Rome last week (week of 1 March 2027)."],
  ["We move next month.", "We move next month (April 2027)."],
  ["We moved last month.", "We moved last month (February 2027)."],
  ["The kitchen is done in two weeks.", "The kitchen is done in two weeks (25 March 2027)."],
  ["Fiete learned to swim two weeks ago.", "Fiete learned to swim two weeks ago (25 February 2027)."],
  ["We move in a month.", "We move in a month (April 2027)."],
  ["Juna is free next Tuesday.", "Juna is free next Tuesday (16 March 2027)."],
  [
    "Granny arrives tomorrow and stays until Sunday.",
    "Granny arrives tomorrow (12 March 2027) and stays until Sunday.",
  ],
  ["Mara has a check-up in a month.", "Mara has a check-up in a month (April 2027)."],
  ["Each child gets a present tomorrow.", "Each child gets a present tomorrow (12 March 2027)."],
  ["The kids marched last March.", "The kids marched last March (March 2026)."],
])("English: %s", (text, expected) => {
  expect(en(text)).toBe(expected);
});

test("next and last weekday only where both readings agree: the following or the previous calendar week", () => {
  const monday = Date.parse("2027-03-15T10:00:00+01:00");
  expect(en("Pelle was ill last Friday.", monday)).toBe("Pelle was ill last Friday (12 March 2027).");
  expect(de("Letzten Freitag war Pelle krank.", monday)).toBe("Letzten Freitag (12.03.2027) war Pelle krank.");
  const tuesday = Date.parse("2027-03-16T10:00:00+01:00");
  expect(de("Nächsten Dienstag kommt Oma.", tuesday)).toBe("Nächsten Dienstag (23.03.2027) kommt Oma.");
  expect(en("Granny comes next Tuesday.", tuesday)).toBe("Granny comes next Tuesday (23 March 2027).");
  // Said on Thursday: Friday is tomorrow or in eight days, Tuesday may be this week's.
  for (const text of [
    "Nächsten Freitag kommt Oma.",
    "Granny comes next Friday.",
    "Letzten Dienstag war Pelle krank.",
    "Pelle was ill last Tuesday.",
    "Nächsten Mai heiratet Tilo.",
    "Tilo marries next May.",
    "Im letzten Januar war Schnee.",
  ]) {
    expect(de(text)).toBe(text);
  }
});

test("next and last week on a Sunday and on a Monday", () => {
  const sunday = Date.parse("2027-03-14T12:00:00+01:00");
  const monday = Date.parse("2027-03-15T12:00:00+01:00");
  expect(de("Nächste Woche kommt Oma.", sunday)).toBe("Nächste Woche (Woche ab 15.03.2027) kommt Oma.");
  expect(en("Granny came last week.", sunday)).toBe("Granny came last week (week of 1 March 2027).");
  expect(de("Nächste Woche kommt Oma.", monday)).toBe("Nächste Woche (Woche ab 22.03.2027) kommt Oma.");
  expect(en("Granny came last week.", monday)).toBe("Granny came last week (week of 8 March 2027).");
});

test.each([
  // Repeating.
  "Juna hat jeden Dienstag Schwimmtraining.",
  "Juna hat dienstags Schwimmtraining.",
  "Mara macht immer am Freitag Yoga.",
  "Tilo zahlt jeden Monat die Miete.",
  "Tilo zahlt jeden nächsten Monat Miete.",
  "Pelle bekommt täglich Tabletten.",
  "Pelle bekommt in zwei Wochen Abständen eine Spritze.",
  "Juna nimmt die Tabletten immer in zwei Tagen Abstand.",
  "Am letzten Freitag im Monat ist Stammtisch.",
  "Tilo war am letzten Mittwoch des Monats krank.",
  "Mara does yoga every Monday.",
  "Mara does yoga on Mondays.",
  "Tilo has Tuesdays off from next week.",
  "The bins go out weekly.",
  "The last Friday of every month is pub night.",
  // A bare weekday or month may be past or future.
  "Am Dienstag war Pelle beim Tierarzt.",
  "Pelle muss am Dienstag zum Impfen.",
  "Wir waren im Mai in Italien.",
  "Ab Januar arbeitet Tilo von zu Hause.",
  "Pelle sees the vet on Tuesday.",
  "Tilo works from home in January.",
  // "this" may be today, earlier or later this week.
  "Diesen Freitag kommt Oma.",
  "Granny comes this Friday.",
  "Granny comes this coming Thursday.",
  // Capitalised in mid-sentence, or part of a word or name: a noun or a title.
  "Anna steht am frühen Morgen auf.",
  "Mara ist am nächsten Morgen abgereist.",
  "Das Heute zählt für Tilo.",
  "Tilo mag die Gestern-Abend-Show.",
  "Tilo reads USA Today.",
  "Tilo watched Edge of Tomorrow.",
  "Today's lunch was pasta.",
  "Last week's meeting was long.",
  "Tilo takes a day off in two weeks' time.",
  // Idioms.
  "Oma ist nicht von gestern.",
  "Die Jugend von heute mag TikTok.",
  "Tilo entschied von heute auf morgen zu kündigen.",
  "Die Welt von morgen interessiert Juna.",
  "Tilo is not born yesterday.",
  "Pelle lebt bis heute bei uns.",
  "Heutzutage kocht Tilo selbst.",
  "Pelle has lived with us until today.",
  "To this day Tilo cooks himself.",
  // Next to another time or amount.
  "Oma kam gestern vor einer Woche.",
  "Heute vor einem Jahr starb Opa.",
  "Two weeks ago today Tilo quit.",
  "In a week or two the kitchen is done.",
  "In zwei Wochen oder so kommt die Küche.",
  "In 2 Wochen bis 3 Wochen ist die Küche fertig.",
  "Vor zwei Wochen und drei Tagen kam die Küche.",
  "Tilo hat nächsten Montag und Dienstag frei.",
  "Juna schreibt heute oder übermorgen die Englischarbeit.",
  "Juna writes the test today or tomorrow.",
  "Die Küche kommt in zwei Wochen oder in drei Wochen.",
  "Mara war vorgestern oder gestern beim Arzt.",
  "A year ago today Tilo quit.",
  "Die Woche nach nächster Woche kommt Oma.",
  // A duration, not a time: "in" a span of the past, or "in ein-" in German.
  "Juna hat das Buch in drei Tagen gelesen.",
  "Mara hat die Küche in einer Woche renoviert.",
  "Tilo lost five kilos in a month.",
  "Juna learned to swim in a week.",
  "Mara fliegt in eine Woche Urlaub.",
  "Tilo fährt in einen Monat Kur.",
  // "am nächsten Montag" may follow a day in a past story.
  "Oma kam am Freitag zu Besuch und fuhr am nächsten Montag wieder heim.",
  "Tilo hat am nächsten Montag einen Termin beim Hausarzt.",
  // Repetition.
  "Tilo sagt immer, er kommt nächste Woche.",
  // "the" or an article: a noun phrase.
  "For the next month Tilo works nights.",
  "In the last month Tilo was ill.",
  "The next Monday Tilo was ill.",
  "In der nächsten Woche nach Ostern fährt Mara.",
  // Already dated, or a day and month that may be a birthday.
  "Juna starts school next Monday, March 15.",
  "Juna starts school next Monday, 15 March.",
  "Juna starts school next Monday the 15th.",
  "Nächsten Montag, den 15. März, kommt Oma.",
  "Oma Hedi hat am 14. Mai Geburtstag.",
  "Pelle muss am Dienstag, 16.03.2027, zum Tierarzt.",
  "The match is on 14 May 2027.",
  // Vague or a time of day.
  "Das Training beginnt um 16 Uhr.",
  "Wir wollen irgendwann im Sommer einen Hund holen.",
  "Bald bekommt Juna eine Zahnspange.",
  "Neulich war Pelle beim Tierarzt.",
  "Juna gets braces soon.",
  "We adopted Pelle last spring.",
  "Juna may come later.",
  // Quoted.
  "Juna hat „morgen“ gesagt.",
  'Das Lied heißt "Morgen kommt der Weihnachtsmann".',
  "Juna said “tomorrow” twice.",
  "Juna sagt ‚morgen‘ statt nachher.",
  "Juna sagt ‚morgen' statt nachher.",
  "",
  "(((",
])("left as said: %s", (text) => {
  expect(de(text)).toBe(text);
  expect(en(text)).toBe(text);
});

test("only a capitalised English month is a month", () => {
  const june = Date.parse("2027-06-10T10:00:00+02:00");
  expect(en("Tilo marries next May.", june)).toBe("Tilo marries next May (May 2028).");
  expect(en("Which one comes next may depend on Juna.", june)).toBe("Which one comes next may depend on Juna.");
});

test("running it twice changes nothing", () => {
  for (const text of ["Pelle muss morgen zum Impfen, und nächste Woche kommt Oma.", "We move next month."]) {
    const once = de(text);
    expect(once).not.toBe(text);
    expect(de(once)).toBe(once);
    expect(en(en(text))).toBe(en(text));
  }
});

test("an update keeps what a time already in the memory had, and dates only new times", () => {
  const saturday = Date.parse("2027-01-16T10:00:00+01:00");
  const update = (before: string, text: string) =>
    resolveDates(text, { now: saturday, timeZone: "Europe/Berlin", locale: "de-DE", before });
  const dated = "Pelle muss morgen (16.01.2027) zum Tierarzt.";
  expect(update(dated, "Pelle muss morgen zum Tierarzt, Juna kommt mit.")).toBe(
    "Pelle muss morgen (16.01.2027) zum Tierarzt, Juna kommt mit.",
  );
  expect(update(dated, "Pelle muss morgen (16.01.2027) zum Tierarzt, übermorgen zur Impfung.")).toBe(
    "Pelle muss morgen (16.01.2027) zum Tierarzt, übermorgen (18.01.2027) zur Impfung.",
  );
  expect(update("Juna fährt morgen Rad.", "Juna fährt morgen Rad, mit Helm.")).toBe("Juna fährt morgen Rad, mit Helm.");
  // An old time is recognised by what it means, not by its letters.
  expect(
    update(
      "Pelle frisst ab nächster Woche (Woche ab 18.01.2027) Trockenfutter.",
      "Pelle frisst nächste Woche Trockenfutter.",
    ),
  ).toBe("Pelle frisst nächste Woche (Woche ab 18.01.2027) Trockenfutter.");
  expect(
    resolveDates("Tilo comes in 2 weeks with Ben.", {
      now: saturday,
      timeZone: "Europe/London",
      locale: "en-GB",
      before: "Tilo comes in two weeks (29 January 2027).",
    }),
  ).toBe("Tilo comes in 2 weeks (29 January 2027) with Ben.");
  // Without a reference time nothing new is dated, but the old dates stay.
  expect(
    resolveDates("Pelle muss morgen zum Tierarzt, übermorgen zur Impfung.", {
      timeZone: "Europe/Berlin",
      locale: "de-DE",
      before: dated,
    }),
  ).toBe("Pelle muss morgen (16.01.2027) zum Tierarzt, übermorgen zur Impfung.");
});

test("the day is taken in the user's time zone", () => {
  // 23:30 UTC on 31 December is already 1 January 2028, a Saturday, in Berlin, but not yet in London.
  const late = Date.parse("2027-12-31T23:30:00Z");
  expect(de("Morgen kommt Oma.", late)).toBe("Morgen (02.01.2028) kommt Oma.");
  expect(en("Granny comes tomorrow.", late)).toBe("Granny comes tomorrow (1 January 2028).");
  expect(de("Nächsten Samstag kommt Oma.", late)).toBe("Nächsten Samstag (08.01.2028) kommt Oma.");
});

test("a day date follows the locale, always Gregorian with Latin digits; words and month names follow the expression", () => {
  const options = { now: THURSDAY, timeZone: "Europe/Zurich" };
  expect(resolveDates("Nächste Woche kommt Oma.", { ...options, locale: "de-CH" })).toBe(
    "Nächste Woche (Woche ab 15.03.2027) kommt Oma.",
  );
  expect(resolveDates("Granny comes next week.", { ...options, locale: "de-CH" })).toBe(
    "Granny comes next week (week of 15.03.2027).",
  );
  expect(resolveDates("Nächste Woche kommt Oma.", { ...options, locale: "en-GB" })).toBe(
    "Nächste Woche (Woche ab 15 March 2027) kommt Oma.",
  );
  expect(resolveDates("Wir ziehen in drei Monaten um.", { ...options, locale: "en-GB" })).toBe(
    "Wir ziehen in drei Monaten (Juni 2027) um.",
  );
  expect(resolveDates("We move next month, Oma kommt morgen.", { ...options, locale: "de-DE" })).toBe(
    "We move next month (April 2027), Oma kommt morgen (12.03.2027).",
  );
  expect(resolveDates("Oma kommt morgen.", { ...options, locale: "th-TH-u-nu-thai" })).toBe(
    "Oma kommt morgen (12 มีนาคม 2027).",
  );
  expect(resolveDates("Oma kommt morgen.", { ...options, locale: "de-DE-u-ca-buddhist-nu-arab" })).toBe(
    "Oma kommt morgen (12.03.2027).",
  );
});

test("month and year ends and a leap day", () => {
  const january31 = Date.parse("2028-01-31T10:00:00+01:00");
  expect(de("Nächsten Monat kommt Oma.", january31)).toBe("Nächsten Monat (Februar 2028) kommt Oma.");
  expect(de("In einem Monat kommt Oma.", january31)).toBe("In einem Monat (Februar 2028) kommt Oma.");
  const december = Date.parse("2027-12-20T10:00:00+01:00");
  expect(de("Nächsten Monat kommt Oma.", december)).toBe("Nächsten Monat (Januar 2028) kommt Oma.");
  expect(en("We move in two weeks.", december)).toBe("We move in two weeks (3 January 2028).");
  const january = Date.parse("2027-01-15T10:00:00+01:00");
  expect(de("Letzten Dezember war Schnee.", january)).toBe("Letzten Dezember (Dezember 2026) war Schnee.");
  const february28 = Date.parse("2028-02-28T10:00:00+01:00");
  expect(de("Morgen kommt Oma.", february28)).toBe("Morgen (29.02.2028) kommt Oma.");
  expect(de("In 2 Tagen kommt Oma.", february28)).toBe("In 2 Tagen (01.03.2028) kommt Oma.");
});

test("never throws", () => {
  for (const text of ["\u0000", "am", "in", "vor Tagen", "in zehntausend Wochen", "in 999 Monaten", "🙂 morgen 🙂"]) {
    expect(() => de(text)).not.toThrow();
  }
});

// Question ranges and the dates a memory names. Days are counted from 1970-01-01, as in the code.
const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
const span = (from: string, to = from) => ({ from: day(from), to: day(to) });
// Friday, 8 January 2027, 10:00 in Berlin: the day the evaluation set asks its time questions.
const FRIDAY = Date.parse("2027-01-08T10:00:00+01:00");
const ranges = (text: string, now = FRIDAY, timeZone = "Europe/Berlin") =>
  questionRanges(text, { now, timeZone }).map(({ from, to }) => ({ from, to }));
const saved = (text: string, now = FRIDAY) =>
  questionRanges(text, { now, timeZone: "Europe/Berlin" }).map((r) => r.saved);

test.each([
  ["Was ist heute?", [span("2027-01-08")]],
  ["What's on today?", [span("2027-01-08")]],
  ["Was ist morgen?", [span("2027-01-09")]],
  ["What is on tomorrow?", [span("2027-01-09")]],
  ["Was war gestern?", [span("2027-01-07")]],
  ["What happened yesterday?", [span("2027-01-07")]],
  ["Was ist übermorgen?", [span("2027-01-10")]],
  ["What is on the day after tomorrow?", [span("2027-01-10")]],
  ["Was war vorgestern?", [span("2027-01-06")]],
  ["What happened the day before yesterday?", [span("2027-01-06")]],
  ["Was steht diese Woche an?", [span("2027-01-04", "2027-01-10")]],
  ["What's on this week?", [span("2027-01-04", "2027-01-10")]],
  ["Was steht nächste Woche an?", [span("2027-01-11", "2027-01-17")]],
  ["Was steht kommende Woche an?", [span("2027-01-11", "2027-01-17")]],
  ["Was ist in der kommenden Woche?", [span("2027-01-11", "2027-01-17")]],
  ["What's on next week?", [span("2027-01-11", "2027-01-17")]],
  ["Was war letzte Woche?", [span("2026-12-28", "2027-01-03")]],
  ["Was war vergangene Woche?", [span("2026-12-28", "2027-01-03")]],
  ["Was war in der vergangenen Woche?", [span("2026-12-28", "2027-01-03")]],
  ["What happened last week?", [span("2026-12-28", "2027-01-03")]],
  // A weekend, a month or a day without a year: the nearer occurrence first, then the other.
  ["Was ist am Wochenende?", [span("2027-01-09", "2027-01-10"), span("2027-01-02", "2027-01-03")]],
  ["Was ist dieses Wochenende?", [span("2027-01-09", "2027-01-10"), span("2027-01-02", "2027-01-03")]],
  ["What's on this weekend?", [span("2027-01-09", "2027-01-10"), span("2027-01-02", "2027-01-03")]],
  ["What's on at the weekend?", [span("2027-01-09", "2027-01-10"), span("2027-01-02", "2027-01-03")]],
  ["Was war letztes Wochenende?", [span("2027-01-02", "2027-01-03")]],
  ["What happened last weekend?", [span("2027-01-02", "2027-01-03")]],
  ["Was ist nächstes Wochenende?", [span("2027-01-16", "2027-01-17")]],
  ["What's on next weekend?", [span("2027-01-16", "2027-01-17")]],
  ["Was ist diesen Monat?", [span("2027-01-01", "2027-01-31")]],
  ["What is on this month?", [span("2027-01-01", "2027-01-31")]],
  ["Was ist nächsten Monat?", [span("2027-02-01", "2027-02-28")]],
  ["Was ist kommenden Monat?", [span("2027-02-01", "2027-02-28")]],
  ["What is on next month?", [span("2027-02-01", "2027-02-28")]],
  ["Was war letzten Monat?", [span("2026-12-01", "2026-12-31")]],
  ["Was war vergangenen Monat?", [span("2026-12-01", "2026-12-31")]],
  ["What happened last month?", [span("2026-12-01", "2026-12-31")]],
  ["Was steht dieses Jahr an?", [span("2027-01-01", "2027-12-31")]],
  ["What is planned this year?", [span("2027-01-01", "2027-12-31")]],
  ["Was ist nächstes Jahr?", [span("2028-01-01", "2028-12-31")]],
  ["What is on next year?", [span("2028-01-01", "2028-12-31")]],
  ["Was war letztes Jahr?", [span("2026-01-01", "2026-12-31")]],
  ["What happened last year?", [span("2026-01-01", "2026-12-31")]],
  ["Was steht im November an?", [span("2026-11-01", "2026-11-30"), span("2027-11-01", "2027-11-30")]],
  ["What happened in June?", [span("2026-06-01", "2026-06-30"), span("2027-06-01", "2027-06-30")]],
  ["Was war im Mai 2026?", [span("2026-05-01", "2026-05-31")]],
  ["What is on in March 2027?", [span("2027-03-01", "2027-03-31")]],
  ["Was ist am 12.01.2027?", [span("2027-01-12")]],
  ["Was ist am 14. Januar?", [span("2027-01-14"), span("2026-01-14")]],
  ["What is on 14 January?", [span("2027-01-14"), span("2026-01-14")]],
  ["What is on January 14?", [span("2027-01-14"), span("2026-01-14")]],
  ["Was ist am 20.12.?", [span("2026-12-20"), span("2027-12-20")]],
  ["Was ist am 8. Januar?", [span("2027-01-08")]],
  ["Was ist vom 11. bis 13. Januar?", [span("2027-01-11", "2027-01-13"), span("2026-01-11", "2026-01-13")]],
  ["What is on from January 11 to 13?", [span("2027-01-11", "2027-01-13"), span("2026-01-11", "2026-01-13")]],
  ["What is on March 3 2030?", [span("2030-03-03")]],
  ["Was ist heute oder morgen?", [span("2027-01-08"), span("2027-01-09")]],
  ["Was mache ich in der nächsten Woche?", [span("2027-01-11", "2027-01-17")]],
  // A repeating word vetoes its own sentence only.
  ["What is on next week? I always forget.", [span("2027-01-11", "2027-01-17")]],
  ["Ich gehe jeden Montag schwimmen. Was ist morgen?", [span("2027-01-09")]],
  ["Was ist am 3. März? Ich vergesse es immer.", [span("2027-03-03"), span("2026-03-03")]],
])("question range: %s", (text, expected) => {
  expect(ranges(text)).toEqual(expected);
});

test("a bare month in the same month is one range; the month before and after have two, the nearer first", () => {
  expect(ranges("Was ist im Januar?")).toEqual([span("2027-01-01", "2027-01-31")]);
  expect(ranges("Was ist im Dezember passiert?")).toEqual([
    span("2026-12-01", "2026-12-31"),
    span("2027-12-01", "2027-12-31"),
  ]);
  const april = Date.parse("2027-04-10T10:00:00+02:00");
  expect(ranges("Was war im März?", april)).toEqual([
    span("2027-03-01", "2027-03-31"),
    span("2028-03-01", "2028-03-31"),
  ]);
  expect(ranges("What is on in February?")).toEqual([
    span("2027-02-01", "2027-02-28"),
    span("2026-02-01", "2026-02-28"),
  ]);
});

test("the day of saving counts for a range that has ended, and for the last occurrence of a time without a year only in a question in the past tense", () => {
  expect(saved("Was war gestern?")).toEqual([true]);
  expect(saved("Was war heute?")).toEqual([false]);
  expect(saved("Was habe ich dieses Jahr gemacht?")).toEqual([false]);
  expect(saved("Was steht nächste Woche an?")).toEqual([false]);
  expect(saved("Was war letzte Woche?")).toEqual([true]);
  expect(saved("What happened last month?")).toEqual([true]);
  expect(saved("Was steht im November an?")).toEqual([false, false]);
  expect(saved("What is coming up in October?")).toEqual([false, false]);
  expect(saved("Was ist am 20.12.?")).toEqual([false, false]);
  expect(saved("Was ist am Wochenende?")).toEqual([false, false]);
  const december = Date.parse("2026-12-18T10:00:00+01:00");
  expect(saved("Was steht im Januar an?", december)).toEqual([false, false]);
  const monday = Date.parse("2026-12-21T10:00:00+01:00");
  expect(saved("Was machen wir am Wochenende?", monday)).toEqual([false, false]);
  // Past tense: the last occurrence first, with the day of saving.
  expect(ranges("What happened in June?")).toEqual([
    span("2026-06-01", "2026-06-30"),
    span("2027-06-01", "2027-06-30"),
  ]);
  expect(ranges("Was ist im Dezember passiert?")).toEqual([
    span("2026-12-01", "2026-12-31"),
    span("2027-12-01", "2027-12-31"),
  ]);
  expect(ranges("Was ist am 14. Januar gewesen?")).toEqual([span("2026-01-14"), span("2027-01-14")]);
  expect(ranges("Was haben wir am Wochenende gemacht?", monday)).toEqual([
    span("2026-12-19", "2026-12-20"),
    span("2026-12-26", "2026-12-27"),
  ]);
});

test.each([
  // German: a past form, or a perfect (an auxiliary and a participle at the end).
  ["Was war im August?", true],
  ["Was waren die Termine im Mai?", true],
  ["Was hatten wir im März?", true],
  ["Was gab es im Juli?", true],
  ["Was wurde im Mai repariert?", true],
  ["Was ist im Dezember passiert?", true],
  ["Was haben wir am Wochenende gemacht?", true],
  ["Wo sind wir im Juni gewesen?", true],
  ["Was steht im November an?", false],
  ["Was ist im Mai?", false],
  ["Was machen wir am Wochenende?", false],
  ["Was haben die Kinder im März vor?", false],
  ["Was ist im Mai zu erledigen?", false],
  ["Was ist am 20. Mai?", false],
  // English: was, were, had, did, a word in -ed (not -eed), or a common irregular past.
  ["What happened in June?", true],
  ["What was on in May?", true],
  ["What did we do at the weekend?", true],
  ["Where were we in August?", true],
  ["What had we planned in May?", true],
  ["Who visited us in March?", true],
  ["Where went Tilo in July?", true],
  ["What is coming up in October?", false],
  ["What do we need in May?", false],
  ["What is on at the weekend?", false],
])("past tense of a question: %s", (text, past) => {
  // Asked on a Wednesday in September: each time has a last and a next occurrence.
  expect(saved(text, Date.parse("2027-09-15T10:00:00+02:00")).includes(true)).toBe(past);
});

test("week, weekend, month and year borders", () => {
  const sunday = Date.parse("2027-01-10T20:00:00+01:00");
  expect(ranges("Was ist diese Woche?", sunday)).toEqual([span("2027-01-04", "2027-01-10")]);
  expect(ranges("Was ist am Wochenende?", sunday)).toEqual([span("2027-01-09", "2027-01-10")]);
  expect(ranges("Was war letztes Wochenende?", sunday)).toEqual([span("2027-01-02", "2027-01-03")]);
  const monday21 = Date.parse("2026-12-21T10:00:00+01:00");
  expect(ranges("Was haben wir am Wochenende gemacht?", monday21)).toEqual([
    span("2026-12-19", "2026-12-20"),
    span("2026-12-26", "2026-12-27"),
  ]);
  expect(ranges("What's on next week?", sunday)).toEqual([span("2027-01-11", "2027-01-17")]);
  const monday = Date.parse("2027-01-11T07:00:00+01:00");
  expect(ranges("Was ist diese Woche?", monday)).toEqual([span("2027-01-11", "2027-01-17")]);
  expect(ranges("What happened last week?", monday)).toEqual([span("2027-01-04", "2027-01-10")]);
  const silvester = Date.parse("2027-12-31T12:00:00+01:00");
  expect(ranges("Was ist morgen?", silvester)).toEqual([span("2028-01-01")]);
  expect(ranges("What is on next month?", silvester)).toEqual([span("2028-01-01", "2028-01-31")]);
  expect(ranges("Was ist nächstes Jahr?", silvester)).toEqual([span("2028-01-01", "2028-12-31")]);
  expect(ranges("Was ist nächste Woche?", silvester)).toEqual([span("2028-01-03", "2028-01-09")]);
  const newYear = Date.parse("2028-01-01T12:00:00+01:00");
  expect(ranges("Was war gestern?", newYear)).toEqual([span("2027-12-31")]);
  expect(ranges("What happened last month?", newYear)).toEqual([span("2027-12-01", "2027-12-31")]);
  expect(ranges("Was war letztes Jahr?", newYear)).toEqual([span("2027-01-01", "2027-12-31")]);
  expect(ranges("Was ist diese Woche?", newYear)).toEqual([span("2027-12-27", "2028-01-02")]);
});

test("the day of the question is taken in the user's time zone", () => {
  // 23:30 on Friday in Los Angeles is already Saturday in Berlin.
  const late = Date.parse("2027-01-08T23:30:00-08:00");
  expect(ranges("What is on tomorrow?", late, "America/Los_Angeles")).toEqual([span("2027-01-09")]);
  expect(ranges("What is on today?", late, "America/Los_Angeles")).toEqual([span("2027-01-08")]);
  expect(ranges("What is on today?", late)).toEqual([span("2027-01-09")]);
});

test.each([
  "May I have the recipe?",
  "Wie heisst der Film Morgen?",
  "Was isst Mai am liebsten?",
  "Was haben die Kinder montags?",
  "What does Juna do every Monday?",
  "Was ist jeden Montag?",
  "Was steht jedes Jahr im März an?",
  "Wo ist der Ersatzschlüssel?",
  "What should I cook tonight?",
  "Kostet das 12.50 Euro?",
  "Ist die Nummer 03.11. richtig?",
  "Hat Juna „morgen“ gesagt?",
  "Was ist ab 3. März montags geplant?",
  "Which one comes next may depend on Juna.",
  "",
])("no question range: %s", (text) => {
  expect(ranges(text)).toEqual([]);
});

test("long questions: the same range once, at most 8, only the first 1,000 characters, and no slow quotes", () => {
  expect(ranges("next week ".repeat(500))).toEqual([span("2027-01-11", "2027-01-17")]);
  const many = Array.from({ length: 20 }, (_, i) => `am ${i + 1}.02.2027`).join(", ");
  expect(ranges(`Was ist ${many}?`)).toHaveLength(8);
  expect(ranges(`${"x".repeat(1_000)} morgen`)).toEqual([]);
  const started = performance.now();
  expect(ranges(`${"„".repeat(50_000)} morgen`)).toEqual([]);
  expect(performance.now() - started).toBeLessThan(50);
});

// Saved on Saturday, 5 December 2026.
const SAVED = day("2026-12-05");
const dates = (text: string, saved = SAVED) => namedDates(text, saved).map(({ from, to }) => ({ from, to }));

test.each([
  ["Fiete hat morgen (16.03.2027) Schwimmen.", [span("2027-03-16")]],
  ["Fiete swims tomorrow (16 March 2027).", [span("2027-03-16")]],
  ["Fiete swims tomorrow (March 16, 2027).", [span("2027-03-16")]],
  ["Mara ist nächste Woche (Woche ab 15.03.2027) in Rom.", [span("2027-03-15", "2027-03-21")]],
  ["Mara is in Rome next week (week of 15 March 2027).", [span("2027-03-15", "2027-03-21")]],
  ["Mara is in Rome next week (week of 15.03.2027).", [span("2027-03-15", "2027-03-21")]],
  ["Wir ziehen nächsten Monat (Juni 2027) um.", [span("2027-06-01", "2027-06-30")]],
  ["We move next month (June 2027).", [span("2027-06-01", "2027-06-30")]],
  ["Fiete hat am 14.01.2027 einen Termin.", [span("2027-01-14")]],
  ["Fiete hat am 4.1.2027 einen Termin.", [span("2027-01-04")]],
  ["Oma kommt am 14. Januar 2027.", [span("2027-01-14")]],
  ["Granny comes on 14 January 2027.", [span("2027-01-14")]],
  ["Granny comes on the 14th January 2027.", [span("2027-01-14")]],
  ["The ferry is booked for January 14.", [span("2027-01-14")]],
  ["Oma kommt am 14. Januar.", [span("2027-01-14")]],
  ["Oma kommt am 14.01.", [span("2027-01-14")]],
  ["Pelle wurde im Mai 2019 geboren.", [span("2019-05-01", "2019-05-31")]],
  ["Pelle was born in May 2019.", [span("2019-05-01", "2019-05-31")]],
  ["Vom 12.01.2027 bis 14.01.2027 ist Tilo in Wien.", [span("2027-01-12", "2027-01-14")]],
  ["Am 12.01.2027 und am 14.01.2027 ist Tilo in Wien.", [span("2027-01-12"), span("2027-01-14")]],
  // A span covers its days.
  ["Juna's class trip is from 8 to 12 February 2027.", [span("2027-02-08", "2027-02-12")]],
  ["Mara ist vom 3. bis 7. März in Rom.", [span("2027-03-03", "2027-03-07")]],
  ["Mara ist 3.–7. März 2027 in Rom.", [span("2027-03-03", "2027-03-07")]],
  ["Mara is in Rome from March 3 to 7.", [span("2027-03-03", "2027-03-07")]],
  ["Mara is in Rome 3-7 March 2027.", [span("2027-03-03", "2027-03-07")]],
  ["Mara is in Rome on March 3 2030.", [span("2030-03-03")]],
  ["Mara is in Rome from March 3 to 7 2029.", [span("2029-03-03", "2029-03-07")]],
  // Across a month or year border, at most 31 days; longer or reversed it is two days.
  ["Mara ist vom 28. Februar bis 3. März in Rom.", [span("2027-02-28", "2027-03-03")]],
  ["Mara ist vom 30.12.2026 bis 2.1.2027 in Rom.", [span("2026-12-30", "2027-01-02")]],
  ["Mara is in Rome from March 30 to April 2.", [span("2027-03-30", "2027-04-02")]],
  ["Mara ist vom 1.1.2027 bis 15.3.2027 in Rom.", [span("2027-01-01"), span("2027-03-15")]],
  ["Mara ist vom 3.3.2027 bis 1.3.2027 in Rom.", [span("2027-03-03"), span("2027-03-01")]],
])("named dates: %s", (text, expected) => {
  expect(dates(text)).toEqual(expected);
});

test("a date without a year is the nearest such day to the day of saving", () => {
  expect(dates("Oma hat am 14. Mai Geburtstag.", day("2027-01-08"))).toEqual([span("2027-05-14")]);
  expect(dates("Oma hat am 14. Mai Geburtstag.", day("2026-10-01"))).toEqual([span("2026-05-14")]);
  expect(dates("The ferry is booked for July 20.", day("2026-12-18"))).toEqual([span("2026-07-20")]);
  expect(dates("Laternenumzug ist am 11. November.", day("2027-01-08"))).toEqual([span("2026-11-11")]);
  // The nearest leap year.
  expect(dates("Geburtstag am 29. Februar.", day("2027-01-08"))).toEqual([span("2028-02-29")]);
  expect(dates("Geburtstag am 29.02.", day("2026-06-01"))).toEqual([span("2028-02-29")]);
  expect(dates("Geburtstag am 29.02.", day("2025-06-01"))).toEqual([span("2024-02-29")]);
});

test.each([
  "Das Eis kostet 12.50 Euro.",
  "Der Code ist 03.11. und dann die Raute.",
  "Version 2.31.2027 ist installiert.",
  "Am 29.02.2027 war nichts.",
  "Am 32. Januar war nichts.",
  "Am 31. Februar 2027 war nichts.",
  "Am 01.01.0001 war nichts.",
  "Am 01.01.0000 war nichts.",
  "Am 01.01.99999 war nichts.",
  "On 14 January 99999 nothing happened.",
  "On January 14, 99999 nothing happened.",
  "In May 1850 nothing happened.",
  "Vom 7. bis 3. März war nichts.",
  "Pelle wiegt 4,8 Kilo.",
  "Training von 17 bis 18:30 Uhr.",
  "Tilos Handynummer endet auf 4471.",
  "Pelle ist 12. im Wettbewerb.",
  "Mara arbeitet im Mai.",
  "Mara may 14 times a day.",
  "On January 14 0001 nothing happened.",
  "On January 14 99999 nothing happened.",
])("no named date: %s", (text) => {
  expect(dates(text)).toEqual([]);
});

test("many dates in one memory are read in linear time", () => {
  const text = "Termin am 12.01.2027 und ".repeat(2_000);
  expect(dates(text)).toHaveLength(2_000);
  const started = performance.now();
  for (let i = 0; i < 100; i++) dates(`${"Wort ".repeat(200)}am 12.01. und am 14.01. und am 3. März`);
  expect(performance.now() - started).toBeLessThan(100);
});
