import { expect, test } from "bun:test";
import { allowedWords, contentWords, privateWords, protectedWords, sameWord } from "../src/private-words.ts";

// Invented memories; no real family data.
type TestMemory = { content: string; sensitive: boolean; tags: string[]; previousContent: string | null };
const memory = (content: string, extra: Partial<TestMemory> = {}): TestMemory => ({
  content,
  sensitive: true,
  tags: [],
  previousContent: null,
  ...extra,
});
const check = (query: string, memories: TestMemory[], userTexts: string[] = []) =>
  privateWords(query, protectedWords(memories), allowedWords(userTexts));

test("content words: letter-and-digit words of at least 4 characters, folded, without stop words", () => {
  expect(contentWords("Mara hat am 3. Mai Diabetes, Typ 1 – seit 2024!")).toEqual(["mara", "diabetes", "2024"]);
  expect(contentWords("Über die Größe der Füße")).toEqual(["groesse", "fuesse"]);
  expect(contentWords("Fuß")).toEqual(["fuss"]);
  expect(contentWords("Because they would never have been there")).toEqual([]);
  expect(contentWords("Weil sie dann auch immer wieder")).toEqual([]);
});

test("one normalisation: decomposed umlauts, fullwidth letters, format characters, accents and İ", () => {
  expect(contentWords("Mu\u0308ller")).toEqual(["mueller"]);
  expect(contentWords("ＭＡＲＡ")).toEqual(["mara"]);
  expect(contentWords("Ma\u200Bra Bur\u00ADnout")).toEqual(["mara", "burnout"]);
  expect(contentWords("Café Hélène")).toEqual(["cafe", "helene"]);
  expect(contentWords("İlayda")).toEqual(["ilayda"]);
});

test("the same string gives the same words as memory, user text and query", () => {
  for (const text of ["İlayda", "ＭＡＲＡ", "Ma\u200Bra", "Mu\u0308ller", "Ma\u2010ra", "Straße", "Ålesund"]) {
    expect(check(text, [memory(text)])).not.toEqual([]);
    expect(check(text, [memory(text)], [text])).toEqual([]);
  }
  expect(check("Ilayda Kurs", [memory("İlayda hat Angst.")])).toEqual(["Ilayda"]);
  expect(check("ＭＡＲＡ Kurs", [memory("Mara hat Angst.")])).toEqual(["MARA"]);
  expect(check("Ma\u200Bra Kurs", [memory("Mara hat Angst.")])).toEqual(["Mara"]);
});

test("a hyphenated word counts as its parts and whole, also with Unicode hyphens", () => {
  expect(contentWords("Burn-out bei Mara-Sophie")).toEqual(["burn", "burnout", "mara", "sophie", "marasophie"]);
  expect(check("Tipps nach Burnout", [memory("Sie hatte einen Burn-out.")])).toEqual(["Burnout"]);
  expect(check("Tipps nach Burn-out", [memory("Sie hatte einen Burnout.")])).toEqual(["Burn-out"]);
  expect(check("Mara", [memory("Ma\u2010ra")])).toEqual(["Mara"]);
  expect(check("Ma\u2011ra", [memory("Mara")])).toEqual(["Ma-ra"]);
});

test("the whole form of a hyphenated query word matches only exactly; its parts count on their own", () => {
  const memories = [memory("Mara hat Migräne mit Aura und Diabetes")];
  const user = ["Such Tipps gegen Migräne und Rezepte bei Diabetes"];
  expect(check("Migräne-Tipps", memories, user)).toEqual([]);
  expect(check("Diabetes-Rezepte", memories, user)).toEqual([]);
  expect(check("Migräne-Tipps", memories)).toEqual(["Migräne"]);
  expect(check("Burn-out", [memory("Mara hat ein Burnout.")])).toEqual(["Burn-out"]);
  expect(check("Burnout", [memory("Mara hat ein Burn-out.")])).toEqual(["Burnout"]);
});

test("whitespace of any kind between digit groups joins them, as in the context block", () => {
  expect(check("5400 Rechner", [memory("Verdient 5\n400 brutto")])).toEqual(["5400"]);
  expect(check("5400 Rechner", [memory("Verdient 5 \t 400 brutto")])).toEqual(["5400"]);
  expect(check("5\n400 Rechner", [memory("Verdient 5400 brutto")])).toEqual(["5400"]);
});

test("weekdays and month names are stop words", () => {
  const memories = [memory("Mara hat im März am Montag eine Rückenoperation, im May on Friday a check-up.")];
  expect(check("Ferienhäuser Ostsee März", memories)).toEqual([]);
  expect(check("Wetter Montag", memories)).toEqual([]);
  expect(check("events Friday May", memories)).toEqual([]);
  expect(contentWords("Montag Dienstag Mittwoch Donnerstag Freitag Samstag Sonntag")).toEqual([]);
  expect(contentWords("Januar Jänner Februar März April Juni Juli August September Oktober November Dezember")).toEqual(
    [],
  );
  expect(contentWords("Monday Tuesday Wednesday Thursday Friday Saturday Sunday")).toEqual([]);
  expect(contentWords("January February March April June July August September October November December")).toEqual([]);
});

test("numbers: digit groups with separators are one word, both ways", () => {
  const forms = ["5400", "5.400", "5,400", "5'400", "5 400", "5\u202F400", "5\u00A0400"];
  for (const stored of forms) {
    for (const asked of forms) expect(check(`Netto ${asked}`, [memory(`Verdient ${stored} brutto`)])).toHaveLength(1);
  }
  expect(check("0795551234", [memory("Telefon 079 555 12 34")])).toEqual(["0795551234"]);
  expect(check("079 555 12 34", [memory("Telefon 0795551234")])).toEqual(["0795551234"]);
  // Fewer than 4 digits stay unprotected; a year asks.
  expect(check("Typ 123", [memory("Code 123")])).toEqual([]);
  expect(check("Olympia 2024", [memory("Diagnose 2024")])).toEqual(["2024"]);
});

test("the prefix rule counts code points: both at least 6, a shared prefix of 6 and 70% of the shorter", () => {
  expect(sameWord("kranz", "kranz")).toBe(true);
  expect(sameWord("mieter", "mieten")).toBe(false);
  expect(sameWord("burnout", "burnouts")).toBe(true);
  expect(sameWord("vegetarier", "vegetarische")).toBe(true);
  expect(sameWord("abcdefgxyz", "abcdefgqqqqq")).toBe(true);
  expect(sameWord("abcdefxxxx", "abcdefyyyy")).toBe(false);
  // Shorter word of 13: a prefix of 9 is 69%, one of 10 is 77%.
  expect(sameWord("abcdefghixxxx", "abcdefghiyyyyyy")).toBe(false);
  expect(sameWord("abcdefghijxxx", "abcdefghijyyyyy")).toBe(true);
  // 8 code points with a prefix of 6 (75%), although each of the last two is 2 UTF-16 units.
  expect(sameWord("abcdef\u{10400}\u{10400}", "abcdef\u{20000}\u{20000}")).toBe(true);
});

test("words of 4 or 5 characters also match with the endings s, es, n, en, e", () => {
  expect(sameWord("krebs", "krebses")).toBe(true);
  expect(sameWord("annas", "anna")).toBe(true);
  expect(sameWord("gicht", "gichte")).toBe(true);
  expect(sameWord("rose", "rosen")).toBe(true);
  expect(sameWord("anna", "annabel")).toBe(false);
  expect(sameWord("mieze", "miezen")).toBe(true);
  expect(sameWord("mieze", "miezer")).toBe(false);
  expect(check("Annas Geburtstag", [memory("Anna ist krank.")])).toEqual(["Annas"]);
});

test("a word of 2 or 3 capital letters in the memory is protected as a whole word in any case", () => {
  expect(check("ms Schub Tipps", [memory("Mara hat MS.")])).toEqual(["ms"]);
  expect(check("HIV Test", [memory("Er ist HIV-positiv.")])).toEqual(["HIV"]);
  expect(check("Optionen nach der OP", [memory("Im März eine OP.")])).toEqual(["OP"]);
  expect(check("ads Kinder", [memory("Fiete hat ADS.")])).toEqual(["ads"]);
  // Not in capitals in the memory, or written by the user: no protection.
  expect(check("ms Schub", [memory("Mara hat ms.")])).toEqual([]);
  expect(check("MS Schub", [memory("Mara hat MS.")], ["Was hilft bei MS?"])).toEqual([]);
});

test("the capitals rule counts code points", () => {
  expect(check("\u{10400}\u{10401} Hilfe", [memory("Diagnose \u{10400}\u{10401}.")])).toEqual(["\u{10400}\u{10401}"]);
  expect(check("\u{10400}\u{10401}\u{10402}", [memory("Diagnose \u{10400}\u{10401}\u{10402}.")])).toEqual([
    "\u{10400}\u{10401}\u{10402}",
  ]);
});

test("names that fold to former stop words are protected", () => {
  expect(check("Gross Praxis", [memory("Termin bei Dr. Groß.")])).toEqual(["Gross"]);
  expect(check("Will Smith", [memory("Will hat Schulden.")])).toEqual(["Will"]);
  expect(check("Bald Arzt", [memory("Herr Bald ist ihr Therapeut.")])).toEqual(["Bald"]);
});

test("tags and the previous text are protected too", () => {
  expect(check("Tipps Gesundheit", [memory("Arzttermin am Montag.", { tags: ["gesundheit"] })])).toEqual([
    "Gesundheit",
  ]);
  expect(
    check("Burnout Tipps", [memory("Mara macht eine Pause.", { previousContent: "Mara hat ein Burnout." })]),
  ).toEqual(["Burnout"]);
});

test("only sensitive memories are protected", () => {
  expect(check("Pilze Rezept", [memory("Mara mag keine Pilze.", { sensitive: false })])).toEqual([]);
  expect(check("Demenz Tipps", [memory("Oma Hedi hat Demenz.")])).toEqual(["Demenz"]);
});

test("a word the user wrote is allowed again, in a form at most 2 characters longer", () => {
  const diabetes = [memory("Mara hat Diabetes Typ 1.")];
  expect(check("Rezepte Diabetiker", diabetes, ["Such Rezepte für Diabetes"])).toEqual([]);
  expect(check("Rezepte Diabetiker Mara", diabetes, ["Such Rezepte für Diabetes"])).toEqual(["Mara"]);
  expect(check("Diabetes", diabetes, ["Ich bin Diabetiker"])).toEqual([]);
  expect(check("Kinderwunsch Klinik", [memory("Kinderwunsch seit zwei Jahren.")], ["Ideen mit Kindern"])).toEqual([
    "Kinderwunsch",
  ]);
  expect(check("Schuldnerberatung", [memory("Schuldnerberatung am Dienstag.")], ["Schulden"])).toEqual([
    "Schuldnerberatung",
  ]);
  expect(check("Gartenweg", [memory("Wohnt im Gartenweg.")], ["Ideen für den Garten"])).toEqual(["Gartenweg"]);
});

test("a word only in the context block of the user's message is not allowed", () => {
  // The memory is in the context block, the user wrote only the message.
  expect(check("Diabetes Frühstück", [memory("Mara hat Diabetes Typ 1.")], ["Such ein Frühstücksrezept"])).toEqual([
    "Diabetes",
  ]);
});

test("stop words and short words in lower case never ask", () => {
  expect(check("Tipps für den Alltag mit Typ 1", [memory("Mara hat Diabetes Typ 1 für immer.")])).toEqual([]);
});

test("each word is named once, as written in the query after NFKC and joining digit groups", () => {
  expect(check("Burnout burnout BURNOUT", [memory("Burnout")])).toEqual(["Burnout"]);
});

test("limits, so a change of the rule is visible: a word at the end of a compound and a synonym pass", () => {
  expect(check("Schwangerschaftsdiabetes", [memory("Mara hat Diabetes.")])).toEqual([]);
  expect(check("Zuckerkrankheit Rezepte", [memory("Mara hat Diabetes.")])).toEqual([]);
  expect(check("Kranich Logistik", [memory("Arbeitet bei KL.")])).toEqual([]);
});

// About 2 ms on the host. The bound leaves room for a slow CI runner (7 ms seen) and still catches a quadratic slip.
test("500 memories and a 200-character query are checked in a few milliseconds", () => {
  const memories = Array.from({ length: 500 }, (_, i) =>
    memory(
      `Erfundene Notiz Nummer ${i}: Person${i} arbeitet bei Firma${i} in Stadt${i} und mag Gericht${i} sehr gerne, besonders am Wochenende mit Freunden.`,
      { tags: [`person${i}`, "notiz"], previousContent: `Früher: Person${i} wohnte in Dorf${i}.` },
    ),
  );
  const userTexts = Array.from({ length: 20 }, (_, i) => `Such mir bitte etwas über Wetter und Rezepte, Frage ${i}.`);
  const query =
    "Rezepte für ein schnelles Abendessen mit Gemüse und Nudeln, vegetarisch, günstig, für vier Personen, ohne Backofen, schnell gekocht, Wochenende, Freunde einladen, Stadt12 Firma7".slice(
      0,
      200,
    );
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    privateWords(query, protectedWords(memories), allowedWords(userTexts));
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const median = times[10] ?? Infinity;
  console.log(`private words check: median ${median.toFixed(2)} ms for 500 memories`);
  expect(median).toBeLessThan(50);
});
