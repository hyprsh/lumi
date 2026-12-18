import { describe, expect, test } from "bun:test";
import { createSplitter, prepareForSpeech, sentenceLanguage, yesOrNo } from "../src/speech-text.ts";

/** All sentences from feeding `text` in the given pieces, then flushing. */
function split(text: string, pieces: string[] = [text]): string[] {
  const splitter = createSplitter();
  return [...pieces.flatMap((piece) => splitter.push(piece)), ...splitter.flush()];
}

const characters = (text: string) => [...text];

/** Small seeded generator (mulberry32) so the random chunk sizes are the same on every run. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomChunks(text: string, seed: number): string[] {
  const next = random(seed);
  const chunks: string[] = [];
  for (let i = 0; i < text.length;) {
    const size = 1 + Math.floor(next() * 12);
    chunks.push(text.slice(i, i + size));
    i += size;
  }
  return chunks;
}

const LONG = `${"Das ist ein langes Stück Text, das nicht aufhört; ".repeat(12)}und noch mehr ohne Punkt`;

const splitCases: [string, string[]][] = [
  ["Hallo Welt. Wie geht es dir? Gut!", ["Hallo Welt.", "Wie geht es dir?", "Gut!"]],
  ["Hello there. How are you? Fine!", ["Hello there.", "How are you?", "Fine!"]],
  ["Wirklich?! Ja... Nein…", ["Wirklich?!", "Ja...", "Nein…"]],
  ["Er sagte „Komm her.“ Dann ging er. Ende", ["Er sagte „Komm her.“", "Dann ging er.", "Ende"]],
  ["She said “Come here.” Then he left. End", ["She said “Come here.”", "Then he left.", "End"]],
  ["Bis 12. Juni bleibt es warm. Fertig.", ["Bis 12. Juni bleibt es warm.", "Fertig."]],
  ["Seit 3. Mai ist er da. Fertig.", ["Seit 3. Mai ist er da.", "Fertig."]],
  ['Er sagte "Komm her." Dann ging er.', ['Er sagte "Komm her."', "Dann ging er."]],
  ["Das ist (wie gesagt.) Und weiter.", ["Das ist (wie gesagt.)", "Und weiter."]],
  ["Zeile eins\nZeile zwei\n\nZeile drei", ["Zeile eins", "Zeile zwei", "Zeile drei"]],
  // abbreviations
  ["Nimm z. B. Äpfel. Danach gehen wir.", ["Nimm z. B. Äpfel.", "Danach gehen wir."]],
  ["Nimm z.B. Äpfel. Danach gehen wir.", ["Nimm z.B. Äpfel.", "Danach gehen wir."]],
  ["Das ist d. h. gut. Fertig.", ["Das ist d. h. gut.", "Fertig."]],
  ["Das passt u. a. dazu. Fertig.", ["Das passt u. a. dazu.", "Fertig."]],
  ["Das gilt bzw. für alle. Fertig.", ["Das gilt bzw. für alle.", "Fertig."]],
  ["Es sind ca. zehn Leute. Fertig.", ["Es sind ca. zehn Leute.", "Fertig."]],
  ["Das ist Nr. Fünf. Fertig.", ["Das ist Nr. Fünf.", "Fertig."]],
  ["Frag Dr. Meier oder Prof. Schmidt. Fertig.", ["Frag Dr. Meier oder Prof. Schmidt.", "Fertig."]],
  ["Hr. Lehmann und Fr. Weber kommen. Fertig.", ["Hr. Lehmann und Fr. Weber kommen.", "Fertig."]],
  ["Die St. Martins Kirche ist alt. Fertig.", ["Die St. Martins Kirche ist alt.", "Fertig."]],
  ["Use fruit, e.g. apples. Then go.", ["Use fruit, e.g. apples.", "Then go."]],
  ["It works, i.e. it is fine. Then go.", ["It works, i.e. it is fine.", "Then go."]],
  ["Ask Mr. Smith and Mrs. Jones. Then go.", ["Ask Mr. Smith and Mrs. Jones.", "Then go."]],
  ["Ask Ms. Jones. Then go.", ["Ask Ms. Jones.", "Then go."]],
  ["It was cats vs. dogs. Then go.", ["It was cats vs. dogs.", "Then go."]],
  ["Milk, eggs, etc. are in the bag. Then go.", ["Milk, eggs, etc. are in the bag.", "Then go."]],
  ["Äpfel, Birnen usw. sind gesund. Fertig.", ["Äpfel, Birnen usw. sind gesund.", "Fertig."]],
  ["Wir kaufen Milch usw. Danach gehen wir.", ["Wir kaufen Milch usw.", "Danach gehen wir."]],
  ["J. R. R. Tolkien schrieb das. Fertig.", ["J. R. R. Tolkien schrieb das.", "Fertig."]],
  ["So do I. Then go.", ["So do I.", "Then go."]],
  // dates, ordinals
  ["Am 12. Juni ist Fest. Fertig.", ["Am 12. Juni ist Fest.", "Fertig."]],
  ["Wir fahren am 3. Mai weg. Fertig.", ["Wir fahren am 3. Mai weg.", "Fertig."]],
  ["Das ist der 2. Stock. Fertig.", ["Das ist der 2. Stock.", "Fertig."]],
  ["Er wurde Erster. 1. Platz ist sein. Fertig.", ["Er wurde Erster.", "1. Platz ist sein.", "Fertig."]],
  ["Es ist der 5. dritte Versuch. Fertig.", ["Es ist der 5. dritte Versuch.", "Fertig."]],
  ["Ich habe 5. Dann kam sie.", ["Ich habe 5.", "Dann kam sie."]],
  ["Am 12.06. wird es warm. Fertig.", ["Am 12.06. wird es warm.", "Fertig."]],
  [
    "Am 3. Mai war das 2. Treffen im 1. Stock. Platz 1 ging an Juna.",
    ["Am 3. Mai war das 2. Treffen im 1. Stock.", "Platz 1 ging an Juna."],
  ],
  ["Sie wurde 2. Danach gab es Kuchen.", ["Sie wurde 2.", "Danach gab es Kuchen."]],
  ["Ich bin zum 3. Mal hier. Fertig.", ["Ich bin zum 3. Mal hier.", "Fertig."]],
  ["It is my 2. Try. Fertig.", ["It is my 2. Try.", "Fertig."]],
  // a lower-case word goes on with the sentence
  ["Ja... vielleicht. Dann nicht.", ["Ja... vielleicht.", "Dann nicht."]],
  ['"Wirklich?" fragte sie. Dann ging er.', ['"Wirklich?" fragte sie.', "Dann ging er."]],
  ["Wirklich! und weiter. Ende.", ["Wirklich! und weiter.", "Ende."]],
  // decimals, times, addresses
  ["Es sind 3.5 Kilo. Fertig.", ["Es sind 3.5 Kilo.", "Fertig."]],
  ["Es sind 3,5 Kilo. Fertig.", ["Es sind 3,5 Kilo.", "Fertig."]],
  ["Um 7.30 Uhr geht es los. Fertig.", ["Um 7.30 Uhr geht es los.", "Fertig."]],
  ["Um 19:30 geht es los. Fertig.", ["Um 19:30 geht es los.", "Fertig."]],
  ["Siehe example.org für mehr. Fertig.", ["Siehe example.org für mehr.", "Fertig."]],
  ["Siehe example.org. Fertig.", ["Siehe example.org.", "Fertig."]],
  // lists
  ["1. Milch\n2. Eier\n3. Brot", ["1. Milch", "2. Eier", "3. Brot"]],
  ["Einkauf:\n1. Milch\n2. Eier.\n", ["Einkauf:", "1. Milch", "2. Eier."]],
  // nothing to say
  ["Hallo.\n\n   \n...\n?!\nTschüss.", ["Hallo.", "Tschüss."]],
];

describe("splitter: sentences", () => {
  test.each(splitCases)("%j", (text, expected) => {
    expect(split(text)).toEqual(expected);
  });

  test("the issue's examples are among the cases", () => {
    expect(split("Nimm z. B. Äpfel.")).toEqual(["Nimm z. B. Äpfel."]);
    expect(split("Am 12. Juni ist Fest.")).toEqual(["Am 12. Juni ist Fest."]);
    expect(split("Es sind 3.5 Kilo.")).toEqual(["Es sind 3.5 Kilo."]);
  });
});

describe("splitter: pieces of any size", () => {
  const texts = [...splitCases.map(([text]) => text), LONG, `${LONG}. Ende. ${LONG}`];

  test.each(texts.map((text) => [text.slice(0, 40), text]))("same sentences for %j", (_name, text) => {
    const whole = split(text);
    expect(split(text, characters(text))).toEqual(whole);
    for (const seed of [1, 2, 3, 42, 1234]) {
      expect(split(text, randomChunks(text, seed))).toEqual(whole);
    }
  });

  test("a period at the end of what arrived is not a sentence end yet", () => {
    const splitter = createSplitter();
    expect(splitter.push("Das ist gut.")).toEqual([]);
    expect(splitter.push(" ")).toEqual([]);
    expect(splitter.push("Und")).toEqual(["Das ist gut."]);
    expect(splitter.flush()).toEqual(["Und"]);
  });

  test("a date waits for the month", () => {
    const splitter = createSplitter();
    expect(splitter.push("Am 12. Ju")).toEqual([]);
    expect(splitter.push("ni ist es soweit. Und")).toEqual(["Am 12. Juni ist es soweit."]);
  });

  test("flush ends a sentence and empties the splitter", () => {
    const splitter = createSplitter();
    splitter.push("Bis bald.");
    expect(splitter.flush()).toEqual(["Bis bald."]);
    expect(splitter.flush()).toEqual([]);
  });

  test("joined, the sentences are the text apart from whitespace", () => {
    const text = "Nimm z. B. Äpfel. Am 12. Juni ist es 3.5 Grad warm! Fertig?";
    expect(split(text).join(" ")).toBe(text);
  });
});

describe("splitter: long sentences", () => {
  test("a cut never splits an emoji", () => {
    for (const text of ["x" + "𝒜".repeat(200), "𝒜".repeat(200)]) {
      const sentences = split(text);
      expect(sentences.join("")).toBe(text);
      for (const sentence of sentences) expect(sentence).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
      expect(split(text, characters(text))).toEqual(sentences);
    }
  });

  test("a very long run of end marks is quick", () => {
    const text = ".".repeat(100000);
    const started = performance.now();
    const splitter = createSplitter();
    for (const piece of text) splitter.push(piece);
    splitter.flush();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("are cut at the last comma, semicolon or colon before 300 characters", () => {
    const sentences = split(LONG);
    expect(sentences.length).toBeGreaterThan(2);
    for (const sentence of sentences) expect(sentence.length).toBeLessThanOrEqual(300);
    for (const sentence of sentences.slice(0, -1)) expect(sentence).toMatch(/[,;]$/);
    expect(sentences.join(" ")).toBe(LONG);
  });

  test("are cut at the last space when there is no comma", () => {
    const text = "wort ".repeat(100).trim();
    const sentences = split(text);
    expect(sentences.length).toBe(2);
    expect(sentences[0]?.length).toBeLessThanOrEqual(300);
    expect(sentences.join(" ")).toBe(text);
  });

  test("a text without any space is cut at 300 characters", () => {
    const sentences = split("a".repeat(650));
    expect(sentences.map((s) => s.length)).toEqual([300, 300, 50]);
  });
});

const prepareCases: ["de" | "en", string, string][] = [
  // Markdown and the rest
  ["de", "Das ist **wichtig** und *schön*.", "Das ist wichtig und schön."],
  ["de", "Das ist __wichtig__ und _schön_.", "Das ist wichtig und schön."],
  ["de", "## Überschrift", "Überschrift"],
  ["de", "- Milch", "Milch"],
  ["de", "* Milch", "Milch"],
  ["de", "- [ ] Milch", "Milch"],
  ["de", "- [x] Milch", "Milch"],
  ["de", "3. Milch", "3. Milch"],
  ["de", "1. Platz ist sein.", "1. Platz ist sein."],
  ["de", "2. Advent ist am Sonntag.", "2. Advent ist am Sonntag."],
  ["de", "12. Juni ist ein Samstag.", "12. Juni ist ein Samstag."],
  ["de", "> Ein Zitat", "Ein Zitat"],
  ["de", "Nimm `ls -la` dafür.", "Nimm ls -la dafür."],
  ["de", "Siehe [die Seite](https://example.org/a?b=1) dazu.", "Siehe die Seite dazu."],
  ["de", "Mehr auf https://example.org/a/b?c=d.", "Mehr auf."],
  ["de", "Mehr auf www.example.org dazu", "Mehr auf dazu"],
  ["de", "Schreib an anna.muster@example.org bitte.", "Schreib an bitte."],
  ["de", "Das ist toll 🎉👍", "Das ist toll"],
  ["de", "Das ist schön ❤️", "Das ist schön"],
  ["de", "snake_case bleibt", "snake_case bleibt"],
  ["de", "🎉", ""],
  ["de", "**", ""],
  ["de", "   ", ""],
  ["en", "# Title **bold**", "Title bold"],
  ["en", "1. First item", "1. First item"],
  ["en", "![alt text](https://example.org/x.png) Look", "alt text Look"],
  // German
  ["de", "Nimm z. B. Äpfel.", "Nimm zum Beispiel Äpfel."],
  ["de", "Nimm z.B. Äpfel.", "Nimm zum Beispiel Äpfel."],
  ["de", "Das ist d. h. gut.", "Das ist das heißt gut."],
  ["de", "Das ist d.h. gut.", "Das ist das heißt gut."],
  ["de", "Das passt u. a. dazu.", "Das passt unter anderem dazu."],
  ["de", "Das gilt bzw. für alle.", "Das gilt beziehungsweise für alle."],
  ["de", "Es sind ca. zehn.", "Es sind circa zehn."],
  ["de", "Milch usw. mehr.", "Milch und so weiter mehr."],
  ["de", "Das ist Nr. 5.", "Das ist Nummer 5."],
  ["de", "Um 7:30 Uhr geht es los.", "Um 7 Uhr 30 geht es los."],
  ["de", "Um 7.30 Uhr geht es los.", "Um 7 Uhr 30 geht es los."],
  ["de", "Um 07:05 Uhr geht es los.", "Um 7 Uhr 5 geht es los."],
  ["de", "Um 19:00 Uhr geht es los.", "Um 19 Uhr geht es los."],
  ["de", "Um 19:30 geht es los.", "Um 19:30 geht es los."],
  ["de", "Am 12.06. ist es soweit.", "Am 12. Juni ist es soweit."],
  ["de", "Am 12.6. ist es soweit.", "Am 12. Juni ist es soweit."],
  ["de", "Am 1.1. ist es soweit.", "Am 1. Januar ist es soweit."],
  ["de", "Am 12.6.26 ist es soweit.", "Am 12. Juni 26 ist es soweit."],
  ["de", "Am 12.06.2027.", "Am 12. Juni 2027."],
  ["de", "Das sind 1.1.1 und Kapitel 2.3.4.", "Das sind 1.1.1 und Kapitel 2.3.4."],
  ["de", "Von 7:30 bis 8:15 Uhr", "Von 7 Uhr 30 bis 8 Uhr 15"],
  ["de", "Von 7.30 bis 8.15 Uhr", "Von 7 Uhr 30 bis 8 Uhr 15"],
  ["de", "Zwischen 7:30 und 18:00 Uhr", "Zwischen 7 Uhr 30 und 18 Uhr"],
  ["de", "Um 7:30 oder 8:15 Uhr", "Um 7 Uhr 30 oder 8 Uhr 15"],
  ["de", "Von 7:30–8:15 Uhr", "Von 7 Uhr 30–8 Uhr 15"],
  ["de", "Um 7:30 geht es los, bis 8 Uhr.", "Um 7:30 geht es los, bis 8 Uhr."],
  ["de", "👍🏽 Super", "Super"],
  ["de", "🇩🇪 Deutschland", "Deutschland"],
  ["de", "| Name | Alter |\n|---|---|\n| Anna | 7 |", "Name, Alter Anna, 7"],
  ["de", "```js\nlet a = 1\n```", "let a = 1"],
  ["de", "Rechne 2*3 und 3 * 4 = 12.", "Rechne 2*3 und 3 * 4 = 12."],
  ["de", "Am 24.12.2026 ist es soweit.", "Am 24. Dezember 2026 ist es soweit."],
  ["de", "Am 12.06.2027 ist es soweit.", "Am 12. Juni 2027 ist es soweit."],
  ["de", "Version 3.14.15 ist da.", "Version 3.14.15 ist da."],
  ["de", "Es sind 50 % mehr.", "Es sind 50 Prozent mehr."],
  ["de", "Es sind 50% mehr.", "Es sind 50 Prozent mehr."],
  ["de", "Das kostet 5 €.", "Das kostet 5 Euro."],
  ["de", "Das kostet 5,50 €.", "Das kostet 5 Euro 50."],
  ["de", "Das kostet 5,50€.", "Das kostet 5 Euro 50."],
  ["de", "Das kostet 5,05 €.", "Das kostet 5 Euro 5."],
  ["de", "Das kostet 5,00 €.", "Das kostet 5 Euro."],
  ["de", "Es hat 21 °C.", "Es hat 21 Grad Celsius."],
  ["de", "Es hat 21°C.", "Es hat 21 Grad Celsius."],
  ["de", "Er fährt 50 km/h.", "Er fährt 50 Kilometer pro Stunde."],
  ["de", "Das wiegt 2 kg.", "Das wiegt 2 Kilogramm."],
  ["de", "Das wiegt 200 g.", "Das wiegt 200 Gramm."],
  ["de", "Es sind 5 km.", "Es sind 5 Kilometer."],
  ["de", "Es sind 5 m.", "Es sind 5 Meter."],
  ["de", "Es sind 5 cm.", "Es sind 5 Zentimeter."],
  ["de", "Nimm 2 l Milch.", "Nimm 2 Liter Milch."],
  ["de", "Nimm 250 ml Milch.", "Nimm 250 Milliliter Milch."],
  ["de", "Nimm 5 min Zeit.", "Nimm 5 min Zeit."],
  ["de", "Salz & Pfeffer", "Salz und Pfeffer"],
  ["de", "Frag Dr. Meier.", "Frag Doktor Meier."],
  ["de", "Frag Prof. Meier.", "Frag Professor Meier."],
  ["de", "Hr. Meier und Fr. Weber kommen.", "Herr Meier und Frau Weber kommen."],
  ["de", "Die St. Martins Kirche", "Die St. Martins Kirche"],
  ["de", "Am Fr. kommt er.", "Am Fr. kommt er."],
  ["en", "Ask Dr. Smith and Prof. Jones.", "Ask Doctor Smith and Professor Jones."],
  // English
  ["en", "Use fruit, e.g. apples.", "Use fruit, for example apples."],
  ["en", "It works, i.e. it is fine.", "It works, that is it is fine."],
  ["en", "Milk, eggs, etc. are here.", "Milk, eggs, and so on are here."],
  ["en", "Cats vs. dogs", "Cats versus dogs"],
  ["en", "It is No. 5.", "It is number 5."],
  ["en", "He said no. Fine.", "He said no. Fine."],
  ["en", "At 7:30 it starts.", "At 7:30 it starts."],
  ["en", "At 7:30 pm it starts.", "At 7:30 pm it starts."],
  ["en", "It is 50% more.", "It is 50 percent more."],
  ["en", "It is 50 % more.", "It is 50 percent more."],
  ["en", "It costs 5 €.", "It costs 5 euros."],
  ["en", "It costs €5.", "It costs 5 euros."],
  ["en", "It costs $5.", "It costs 5 dollars."],
  ["en", "It costs $5.50.", "It costs 5.50 dollars."],
  ["en", "It is 21 °C.", "It is 21 degrees Celsius."],
  ["en", "It is 70°F.", "It is 70 degrees Fahrenheit."],
  ["en", "He drives 50 km/h.", "He drives 50 kilometres per hour."],
  ["en", "It weighs 2 kg.", "It weighs 2 kilograms."],
  ["en", "It weighs 1 kg.", "It weighs 1 kilogram."],
  ["en", "It weighs 200 g.", "It weighs 200 grams."],
  ["en", "It is 5 km.", "It is 5 kilometres."],
  ["en", "It is 5 cm.", "It is 5 centimetres."],
  ["en", "Take 250 ml of milk.", "Take 250 millilitres of milk."],
  ["en", "Salt & pepper", "Salt and pepper"],
  ["en", "It takes 5 min.", "It takes 5 min."],
];

describe("prepareForSpeech", () => {
  test.each(prepareCases)("%s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang)).toBe(expected);
  });

  test("tags are left alone", () => {
    expect(prepareForSpeech("Das <untrusted>Test</untrusted>", "de")).toBe("Das <untrusted>Test</untrusted>");
  });
});

const yesCases = [
  "ja",
  "Ja.",
  "jo",
  "jep",
  "jup",
  "jawohl",
  "klar",
  "genau",
  "gerne",
  "okay",
  "ok",
  "OK!",
  "mach das",
  "mach es",
  "ja bitte",
  "ja gerne",
  "ja klar",
  "yes",
  "Yes.",
  "yeah",
  "Yeah.",
  "yep",
  "yup",
  "sure",
  "please do",
  "do it",
  "go ahead",
  "yes please",
  "Ja, bitte.",
  "  ja  ",
  "Ja, klar!",
  "Mach das bitte.",
  "Yes, please!",
  "Danke, ja.",
  "Ja, mach das.",
  "Ja ja.",
  "Ja, genau.",
  "Yes, please do.",
  "Klar, mach.",
  "Mach ruhig.",
  "Okay, ja.",
  "Ja, bitte, gerne.",
];
const noCases = [
  "nein",
  "Nein.",
  "nee",
  "nö",
  "lieber nicht",
  "lass das",
  "lass es",
  "stopp",
  "Stopp.",
  "stop",
  "Stop.",
  "abbrechen",
  "nicht",
  "auf keinen Fall",
  "no",
  "No.",
  "nope",
  "don't",
  "Don’t.",
  "do not",
  "cancel",
  "never mind",
  "no thanks",
  "nein danke",
  "Nee, lass das.",
  "No, don't.",
  "Nein, nein.",
  "Nein, bitte nicht.",
  "Nee, lieber nicht.",
  "Bitte nicht.",
  "Nein, danke.",
  "No, please.",
];
const otherCases = [
  "Bitte.",
  "Mach.",
  "Bitte?",
  "Ja?",
  "okay?",
  "Ja, bitte, kannst du das noch einmal sagen?",
  "ja ja ja ja ja ja ja ja ja",
  "Okay, nein.",
  "Nicht löschen.",
  "Ja, nicht.",
  "",
  "...",
  "ja, aber nimm lieber Dienstag",
  "nein, lösch lieber die andere",
  "yes but make it Tuesday",
  "no, delete the other one",
  "vielleicht",
  "ich weiß nicht",
  "wie spät ist es",
  "ja nein",
  "danke",
  "please",
  "Erinnere mich morgen an die Milch",
  "ja ja ich komme gleich",
  "what time is it",
  "okay, und wie wird das Wetter?",
];

describe("yesOrNo", () => {
  test("long inputs are other, and fast", () => {
    for (const text of [`${"ja bitte ".repeat(22)}x`, "ja ".repeat(30000), "ja bitte ".repeat(100000)]) {
      const started = performance.now();
      expect(yesOrNo(text)).toBe("other");
      expect(performance.now() - started).toBeLessThan(200);
    }
  });

  test.each(yesCases)("yes: %j", (text) => expect(yesOrNo(text)).toBe("yes"));
  test.each(noCases)("no: %j", (text) => expect(yesOrNo(text)).toBe("no"));
  test.each(otherCases)("other: %j", (text) => expect(yesOrNo(text)).toBe("other"));
});

const languageCases: ["de" | "en", string, "de" | "en"][] = [
  ["en", "Das ist ein guter Plan für den Tag.", "de"],
  ["de", "This is a good plan for the day.", "en"],
  ["en", "Schick mir das Update für das Meeting am Freitag.", "de"],
  ["de", "Send me the update for the meeting on Friday.", "en"],
  ["en", "Ich bin müde und möchte schlafen.", "de"],
  ["de", "Please send the notes to me when you can.", "en"],
  ["en", "Wir haben das Meeting auf Montag verschoben.", "de"],
  ["de", "We moved the meeting to Monday, and it is fine.", "en"],
  // fewer than three words, or a tie: the fallback
  ["de", "Okay.", "de"],
  ["en", "Okay.", "en"],
  ["de", "Jürgen will pick up Lena at Schützenstraße.", "en"],
  ["de", "Das ist", "de"],
  ["en", "Das ist", "en"],
  ["de", "Meeting Update Freitag Plan", "de"],
  ["en", "Meeting Update Freitag Plan", "en"],
  ["en", "", "en"],
];

describe("sentenceLanguage", () => {
  test.each(languageCases)("fallback %s: %j", (fallback, text, expected) => {
    expect(sentenceLanguage(text, fallback)).toBe(expected);
  });
});

describe("found in review", () => {
  test("a time rule does not fire inside a date or a time with seconds", () => {
    expect(prepareForSpeech("12.6.26 und 7.30 Uhr", "de")).toBe("12. Juni 26 und 7 Uhr 30");
    expect(prepareForSpeech("Um 7:30:15 Uhr", "de")).toBe("Um 7:30:15 Uhr");
  });

  test("a range that ends on a whole hour is spoken too", () => {
    expect(prepareForSpeech("zwischen 7:30 und 8 Uhr", "de")).toBe("zwischen 7 Uhr 30 und 8 Uhr");
    expect(prepareForSpeech("7:30 bis 8 Uhr", "de")).toBe("7 Uhr 30 bis 8 Uhr");
  });

  test("borrowed English words do not make a German sentence English", () => {
    expect(sentenceLanguage("Up to date sein ist wichtig.", "de")).toBe("de");
    expect(sentenceLanguage("Jürgen will pick up Lena at Schützenstraße.", "de")).toBe("en");
  });

  test("an answer over 200 characters is no answer, whatever it is made of", () => {
    expect(yesOrNo(`ja${"!".repeat(300)}`)).toBe("other");
  });

  test("a single closing quote ends the sentence with its mark", () => {
    const splitter = createSplitter();
    expect([...splitter.push("Sie sagte ‚Komm her.‘ Dann ging sie. Ende"), ...splitter.flush()]).toEqual([
      "Sie sagte ‚Komm her.‘",
      "Dann ging sie.",
      "Ende",
    ]);
  });

  test("a long run of closing marks costs no more than a long run of anything", () => {
    const splitter = createSplitter();
    const started = performance.now();
    for (const char of `Ende.${"”".repeat(100_000)}`) splitter.push(char);
    splitter.flush();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
