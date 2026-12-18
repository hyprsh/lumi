import { expect, test } from "bun:test";
import { resolveDates } from "../src/dates.ts";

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
