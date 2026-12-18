import { describe, expect, test } from "bun:test";
import { createSplitter, prepareForSpeech, sentenceLanguage, yesOrNo } from "../src/speech-text.ts";
import { swiss } from "../src/swiss.ts";

/** All sentences (no sentence waits for the next unless `minWords` says so) from feeding `text` in the given pieces, then flushing. */
function split(text: string, pieces: string[] = [text], minWords = 1): string[] {
  const splitter = createSplitter(minWords);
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
    // The same with short sentences waiting for the next one.
    const joined = split(text, [text], 4);
    expect(split(text, characters(text), 4)).toEqual(joined);
    for (const seed of [1, 2, 3, 42, 1234]) {
      expect(split(text, randomChunks(text, seed), 4)).toEqual(joined);
    }
  });

  test("a period at the end of what arrived is not a sentence end yet", () => {
    const splitter = createSplitter(1);
    expect(splitter.push("Das ist gut.")).toEqual([]);
    expect(splitter.push(" ")).toEqual([]);
    expect(splitter.push("Und")).toEqual(["Das ist gut."]);
    expect(splitter.flush()).toEqual(["Und"]);
  });

  test("a date waits for the month", () => {
    const splitter = createSplitter(1);
    expect(splitter.push("Am 12. Ju")).toEqual([]);
    expect(splitter.push("ni ist es soweit. Und")).toEqual(["Am 12. Juni ist es soweit."]);
  });

  test("flush ends a sentence and empties the splitter", () => {
    const splitter = createSplitter(1);
    splitter.push("Bis bald.");
    expect(splitter.flush()).toEqual(["Bis bald."]);
    expect(splitter.flush()).toEqual([]);
  });

  // A short sentence synthesised alone sounds robotic (measured and heard, #74): it is spoken with the next one.
  test("a short sentence waits for the next one and is spoken with it", () => {
    expect(split("Hallo! Wie kann ich dir helfen?", undefined, 4)).toEqual(["Hallo! Wie kann ich dir helfen?"]);
    expect(split("Hi! How can I help you?", undefined, 4)).toEqual(["Hi! How can I help you?"]);
    expect(split("Guten Morgen, Anna! Heute scheint in Bern die Sonne. Es wird warm.", undefined, 4)).toEqual([
      "Guten Morgen, Anna! Heute scheint in Bern die Sonne.",
      "Es wird warm. ".trim(),
    ]);
    expect(split("Hallo! Klar. Das mache ich gern für dich. Bis gleich!", undefined, 4)).toEqual([
      "Hallo! Klar. Das mache ich gern für dich.",
      "Bis gleich!",
    ]);
  });

  test("a short sentence is not held back once the reply ends", () => {
    expect(split("Klar.", undefined, 4)).toEqual(["Klar."]);
    const splitter = createSplitter(4);
    expect(splitter.push("Hallo! ")).toEqual([]);
    expect(splitter.push("Wie")).toEqual([]);
    expect(splitter.flush()).toEqual(["Hallo! Wie"]);
  });

  test("a sentence of four words or more is spoken as soon as it ends", () => {
    const splitter = createSplitter(4);
    expect(splitter.push("Das mache ich gern. Und")).toEqual(["Das mache ich gern."]);
  });

  test("three words wait, four do not", () => {
    expect(split("Es wird warm. Morgen regnet es den ganzen Tag.", undefined, 4)).toEqual([
      "Es wird warm. Morgen regnet es den ganzen Tag.",
    ]);
    expect(split("Es wird heute warm. Morgen regnet es den ganzen Tag.", undefined, 4)).toHaveLength(2);
  });

  test("only words that are spoken count: emoji, list dashes and rules do not", () => {
    for (const text of [
      "Hi! 😀 👍 🎉\nWie geht es dir heute?",
      "Hallo! 🙂 🙂 🙂\nWie geht es dir?",
      "Hi! --- ***\nWie geht es dir?",
    ]) {
      expect(split(text, undefined, 4)).toEqual([text]);
    }
    expect(split("- Ja.\n- Nein.\n- Vielleicht…", undefined, 4)).toEqual(["- Ja.\n- Nein.\n- Vielleicht…"]);
  });

  test("short sentences are given out as soon as they make four words", () => {
    expect(split("Ja. Nein. Ja. Nein. Ja.", undefined, 4)).toEqual(["Ja. Nein. Ja. Nein.", "Ja."]);
    expect(split("Hi!\t  Wie geht es dir?", undefined, 4)).toEqual(["Hi!\t  Wie geht es dir?"]);
  });

  test("a cut at the length limit is given out even with fewer than four words", () => {
    const splitter = createSplitter(4);
    const streamed = splitter.push("x".repeat(901));
    expect(streamed.map((piece) => piece.length)).toEqual([300, 300, 300]);
    expect(splitter.flush()).toEqual(["x"]);
    const after = createSplitter(4);
    expect(after.push(`Ja. ${"X".repeat(400)}`).map((piece) => piece.length)).toEqual([303]);
  });

  test("many empty lines after a short sentence cost no more than after a long one", () => {
    const splitter = createSplitter(4);
    const start = performance.now();
    for (const char of `Ja.\n${"\n".repeat(100_000)}Gut.`) splitter.push(char);
    expect(splitter.flush().map((piece) => piece.replace(/\s+/g, " "))).toEqual(["Ja. Gut."]);
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("a joined piece has one language: that of the whole piece", () => {
    const [german] = split("Thanks! Ich schaue gleich nach dem Wetter.", undefined, 4);
    expect(sentenceLanguage(german as string, "en")).toBe("de");
    const [english] = split("Hallo Anna! It is a lovely day for a walk.", undefined, 4);
    expect(sentenceLanguage(english as string, "de")).toBe("en");
  });

  test("a joined piece is the reply's own text, also across a line break", () => {
    const text = "Hallo!\n\nHier ist dein Plan für heute. Viel Spass!";
    const [first] = split(text, [text], 4);
    expect(first).toBe("Hallo!\n\nHier ist dein Plan für heute.");
    expect(text.includes(first as string)).toBe(true);
    for (const seed of [1, 2, 3]) expect(split(text, randomChunks(text, seed), 4)).toEqual(split(text, [text], 4));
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
    const splitter = createSplitter(1);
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
  ["de", "3. Milch", "Drei: Milch."],
  ["de", "1. Platz ist sein.", "Eins: Platz ist sein."],
  // One sentence cannot tell an ordinal at its start from a list number: the known limit.
  ["de", "2. Advent ist am Sonntag.", "Zwei: Advent ist am Sonntag."],
  ["de", "12. Juni ist ein Samstag.", "Zwölfter Juni ist ein Samstag."],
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
  ["en", "1. First item", "One: First item."],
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
  ["de", "Das ist Nr. 5.", "Das ist Nummer fünf."],
  ["de", "Um 7:30 Uhr geht es los.", "Um sieben Uhr dreißig geht es los."],
  ["de", "Um 7.30 Uhr geht es los.", "Um sieben Uhr dreißig geht es los."],
  ["de", "Um 07:05 Uhr geht es los.", "Um sieben Uhr fünf geht es los."],
  ["de", "Um 19:00 Uhr geht es los.", "Um neunzehn Uhr geht es los."],
  ["de", "Um 19:30 geht es los.", "Um neunzehn Uhr dreißig geht es los."],
  ["de", "Am 12.06. ist es soweit.", "Am zwölften Juni ist es soweit."],
  ["de", "Am 12.6. ist es soweit.", "Am zwölften Juni ist es soweit."],
  ["de", "Am 1.1. ist es soweit.", "Am ersten Januar ist es soweit."],
  ["de", "Am 12.6.26 ist es soweit.", "Am zwölften Juni sechsundzwanzig ist es soweit."],
  ["de", "Am 12.06.2027.", "Am zwölften Juni zweitausendsiebenundzwanzig."],
  [
    "de",
    "Das sind 1.1.1 und Kapitel 2.3.4.",
    "Das sind eins Punkt eins Punkt eins und Kapitel zwei Punkt drei Punkt vier.",
  ],
  ["de", "Von 7:30 bis 8:15 Uhr", "Von sieben Uhr dreißig bis acht Uhr fünfzehn"],
  ["de", "Von 7.30 bis 8.15 Uhr", "Von sieben Uhr dreißig bis acht Uhr fünfzehn"],
  ["de", "Zwischen 7:30 und 18:00 Uhr", "Zwischen sieben Uhr dreißig und achtzehn Uhr"],
  ["de", "Um 7:30 oder 8:15 Uhr", "Um sieben Uhr dreißig oder acht Uhr fünfzehn"],
  ["de", "Von 7:30–8:15 Uhr", "Von sieben Uhr dreißig bis acht Uhr fünfzehn"],
  ["de", "Um 7:30 geht es los, bis 8 Uhr.", "Um sieben Uhr dreißig geht es los, bis acht Uhr."],
  ["de", "👍🏽 Super", "Super"],
  ["de", "🇩🇪 Deutschland", "Deutschland"],
  ["de", "| Name | Alter |\n|---|---|\n| Anna | 7 |", "Name, Alter. Anna, sieben"],
  ["de", "```js\nlet a = 1\n```", "let a = eins"],
  ["de", "Rechne 2*3 und 3 * 4 = 12.", "Rechne zwei mal drei und drei mal vier = zwölf."],
  ["de", "Am 24.12.2026 ist es soweit.", "Am vierundzwanzigsten Dezember zweitausendsechsundzwanzig ist es soweit."],
  ["de", "Am 12.06.2027 ist es soweit.", "Am zwölften Juni zweitausendsiebenundzwanzig ist es soweit."],
  ["de", "Version 3.14.15 ist da.", "Version drei Punkt vierzehn Punkt fünfzehn ist da."],
  ["de", "Es sind 50 % mehr.", "Es sind fünfzig Prozent mehr."],
  ["de", "Es sind 50% mehr.", "Es sind fünfzig Prozent mehr."],
  ["de", "Das kostet 5 €.", "Das kostet fünf Euro."],
  ["de", "Das kostet 5,50 €.", "Das kostet fünf Euro fünfzig."],
  ["de", "Das kostet 5,50€.", "Das kostet fünf Euro fünfzig."],
  ["de", "Das kostet 5,05 €.", "Das kostet fünf Euro fünf."],
  ["de", "Das kostet 5,00 €.", "Das kostet fünf Euro."],
  ["de", "Es hat 21 °C.", "Es hat einundzwanzig Grad Celsius."],
  ["de", "Es hat 21°C.", "Es hat einundzwanzig Grad Celsius."],
  ["de", "Er fährt 50 km/h.", "Er fährt fünfzig Kilometer pro Stunde."],
  ["de", "Das wiegt 2 kg.", "Das wiegt zwei Kilogramm."],
  ["de", "Das wiegt 200 g.", "Das wiegt zweihundert Gramm."],
  ["de", "Es sind 5 km.", "Es sind fünf Kilometer."],
  ["de", "Es sind 5 m.", "Es sind fünf Meter."],
  ["de", "Es sind 5 cm.", "Es sind fünf Zentimeter."],
  ["de", "Nimm 2 l Milch.", "Nimm zwei Liter Milch."],
  ["de", "Nimm 250 ml Milch.", "Nimm zweihundertfünfzig Milliliter Milch."],
  ["de", "Nimm 5 min Zeit.", "Nimm fünf min Zeit."],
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
  ["en", "It is No. 5.", "It is number five."],
  ["en", "He said no. Fine.", "He said no. Fine."],
  ["en", "At 7:30 it starts.", "At seven thirty it starts."],
  ["en", "At 7:30 pm it starts.", "At seven thirty p.m. it starts."],
  ["en", "It is 50% more.", "It is fifty percent more."],
  ["en", "It is 50 % more.", "It is fifty percent more."],
  ["en", "It costs 5 €.", "It costs five euros."],
  ["en", "It costs €5.", "It costs five euros."],
  ["en", "It costs $5.", "It costs five dollars."],
  ["en", "It costs $5.50.", "It costs five dollars fifty."],
  ["en", "It is 21 °C.", "It is twenty-one degrees Celsius."],
  ["en", "It is 70°F.", "It is seventy degrees Fahrenheit."],
  ["en", "He drives 50 km/h.", "He drives fifty kilometres per hour."],
  ["en", "It weighs 2 kg.", "It weighs two kilograms."],
  ["en", "It weighs 1 kg.", "It weighs one kilogram."],
  ["en", "It weighs 200 g.", "It weighs two hundred grams."],
  ["en", "It is 5 km.", "It is five kilometres."],
  ["en", "It is 5 cm.", "It is five centimetres."],
  ["en", "Take 250 ml of milk.", "Take two hundred fifty millilitres of milk."],
  ["en", "Salt & pepper", "Salt and pepper"],
  ["en", "It takes 5 min.", "It takes five min."],
];

describe("prepareForSpeech", () => {
  test.each(prepareCases)("%s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang)).toBe(expected);
  });

  test("tags are left alone", () => {
    expect(prepareForSpeech("Das <untrusted>Test</untrusted>", "de")).toBe("Das <untrusted>Test</untrusted>");
  });
});

// Numbers as words: the German speech model cannot read digits (issue #68).
const numberCases: ["de" | "en", string, string][] = [
  // cardinals
  ["de", "Es sind 0 Grad.", "Es sind null Grad."],
  ["de", "Das ist Nummer 1", "Das ist Nummer eins"],
  ["de", "Sie ist 47 und er 1.", "Sie ist siebenundvierzig und er eins."],
  ["de", "Das sind 11 Kinder.", "Das sind elf Kinder."],
  ["de", "12 Eier", "zwölf Eier"],
  ["de", "Es waren 16 oder 17.", "Es waren sechzehn oder siebzehn."],
  ["de", "Es sind 21 Tage.", "Es sind einundzwanzig Tage."],
  ["de", "Sie ist 30.", "Sie ist dreißig."],
  ["de", "Er wird 70.", "Er wird siebzig."],
  ["de", "Es sind 100 Gramm.", "Es sind einhundert Gramm."],
  ["de", "Es sind 101 Seiten.", "Es sind einhunderteins Seiten."],
  ["de", "Es kamen 1000 Leute.", "Es kamen eintausend Leute."],
  ["de", "Es sind 1001 Nächte.", "Es sind eintausendeins Nächte."],
  ["de", "Das kostet 2.500 Euro.", "Das kostet zweitausendfünfhundert Euro."],
  ["de", "Es sind 350.000 Menschen.", "Es sind dreihundertfünfzigtausend Menschen."],
  ["de", "Es sind 1.000.000 Sterne.", "Es sind eine Million Sterne."],
  ["de", "Es sind 1 000 000 Sterne.", "Es sind eine Million Sterne."],
  ["de", "Es sind 2.000.000 Sterne.", "Es sind zwei Millionen Sterne."],
  [
    "de",
    "Es sind 999.999.999.999 Euro.",
    "Es sind neunhundertneunundneunzig Milliarden neunhundertneunundneunzig Millionen neunhundertneunundneunzigtausendneunhundertneunundneunzig Euro.",
  ],
  [
    "de",
    "Es sind 1.000.000.000.000 Körner.",
    "Es sind eins, null null null, null null null, null null null, null null null Körner.",
  ],
  // "1" before a noun
  ["de", "Es ist 1 Uhr.", "Es ist ein Uhr."],
  ["de", "Das kostet 1 Euro.", "Das kostet ein Euro."],
  ["de", "Noch 1 Kilometer.", "Noch ein Kilometer."],
  ["de", "Warte 1 Minute.", "Warte eine Minute."],
  ["de", "Das dauert 1 Stunde.", "Das dauert eine Stunde."],
  ["de", "Das sind 1 Million Euro.", "Das sind eine Million Euro."],
  ["de", "Nimm 1 bis 2 Tassen.", "Nimm eine bis zwei Tassen."],
  ["de", "Das dauert 1-2 Tage.", "Das dauert ein bis zwei Tage."],
  ["de", "Er hat 1 Hund.", "Er hat ein Hund."],
  ["de", "Das Zimmer 1A", "Das Zimmer eins A"],
  // decimals
  ["de", "Es sind 3,5 Kilo.", "Es sind drei Komma fünf Kilo."],
  ["de", "Es sind 3,25 Meter.", "Es sind drei Komma fünfundzwanzig Meter."],
  ["de", "Es sind 0,5 Liter.", "Es sind null Komma fünf Liter."],
  ["de", "Es sind 3.5 Kilo.", "Es sind drei Komma fünf Kilo."],
  // years
  ["de", "Das war im Jahr 1100.", "Das war im Jahr elfhundert."],
  ["de", "Das war 1999.", "Das war neunzehnhundertneunundneunzig."],
  ["de", "Im Jahr 1905 war das.", "Im Jahr neunzehnhundertfünf war das."],
  ["de", "Im Jahr 1099 war das.", "Im Jahr eintausendneunundneunzig war das."],
  ["de", "Es sind 1500 Gramm.", "Es sind eintausendfünfhundert Gramm."],
  ["de", "Im Jahr 2000.", "Im Jahr zweitausend."],
  ["de", "Im Jahr 2099.", "Im Jahr zweitausendneunundneunzig."],
  ["de", "Die 90er waren toll.", "Die neunziger waren toll."],
  ["de", "In den 1990ern war das so.", "In den neunzehnhundertneunzigern war das so."],
  // ordinals and dates
  ["de", "Am 1. Mai ist frei.", "Am ersten Mai ist frei."],
  ["de", "Der 3. Mai ist frei.", "Der dritte Mai ist frei."],
  ["de", "Wir fahren vom 3. bis 5. Mai.", "Wir fahren vom dritten bis fünften Mai."],
  ["de", "Am 31. Dezember feiern wir.", "Am einunddreißigsten Dezember feiern wir."],
  ["de", "Am 1.Mai ist frei.", "Am ersten Mai ist frei."],
  ["de", "Das ist der 1.", "Das ist der erste."],
  ["de", "Er wohnt im 7. Stock.", "Er wohnt im siebten Stock."],
  ["de", "Sie ist zum 8. Mal hier.", "Sie ist zum achten Mal hier."],
  ["de", "Es ist ihr 20. Geburtstag.", "Es ist ihr zwanzigster Geburtstag."],
  ["de", "Es ist die 21. Runde.", "Es ist die einundzwanzigste Runde."],
  ["de", "Am 3.5.2026 kommt sie.", "Am dritten Mai zweitausendsechsundzwanzig kommt sie."],
  ["de", "03.05. passt.", "Dritter Mai passt."],
  ["de", "Am 2026-05-03 kommt er.", "Am dritten Mai zweitausendsechsundzwanzig kommt er."],
  // list numbers
  ["de", "1. Milch", "Eins: Milch."],
  ["de", "12. Brot", "Zwölf: Brot."],
  ["de", "13. Butter", "Dreizehn: Butter."],
  ["de", "Einkauf:\n1. Milch\n2. Eier", "Einkauf: Eins: Milch. Zwei: Eier."],
  // times
  ["de", "Der Zug fährt um 07:05 Uhr.", "Der Zug fährt um sieben Uhr fünf."],
  ["de", "Um 19:00 geht es los.", "Um neunzehn Uhr geht es los."],
  ["de", "Um 0:15 Uhr schlafen alle.", "Um null Uhr fünfzehn schlafen alle."],
  ["de", "Es ist 23:59.", "Es ist dreiundzwanzig Uhr neunundfünfzig."],
  ["de", "Um 1:30 Uhr", "Um ein Uhr dreißig"],
  ["de", "Der Zug fährt um 7 Uhr 05.", "Der Zug fährt um sieben Uhr fünf."],
  ["de", "Um 7:30:00 Uhr", "Um sieben Uhr dreißig"],
  ["de", "Das Spiel endete 2:1.", "Das Spiel endete zwei zu eins."],
  // digit strings
  ["de", "Ruf 0171 2345678 an.", "Ruf null eins sieben eins, zwei drei vier fünf sechs sieben acht an."],
  ["de", "Ruf +49 171 2345678 an.", "Ruf plus vier neun, eins sieben eins, zwei drei vier fünf sechs sieben acht an."],
  ["de", "Ruf 030-1234567 an.", "Ruf null drei null, eins zwei drei vier fünf sechs sieben an."],
  ["de", "Ruf die 112 an.", "Ruf die eins eins zwei an."],
  ["de", "Wähle 110.", "Wähle eins eins null."],
  ["de", "Die Nummer 116117 hilft.", "Die Nummer eins eins sechs eins eins sieben hilft."],
  ["de", "Konto 1234 5678 9012", "Konto eins zwei drei vier, fünf sechs sieben acht, neun null eins zwei"],
  ["de", "Die Zahl 1234567890123.", "Die Zahl eins zwei drei vier, fünf sechs sieben acht, neun null eins zwei, drei."],
  ["de", "Agent 007", "Agent null null sieben"],
  ["de", "Ruf (030) 123456 an.", "Ruf null drei null, eins zwei drei vier fünf sechs an."],
  [
    "de",
    "Ruf +49 (0)171 2345678 an.",
    "Ruf plus vier neun, eins sieben eins, zwei drei vier fünf sechs sieben acht an.",
  ],
  ["de", "0. Einleitung", "Null: Einleitung."],
  ["de", "Das ist der 0. Tag.", "Das ist der null. Tag."],
  // signs, ranges, products, fractions
  ["de", "Es hat -5 Grad.", "Es hat minus fünf Grad."],
  ["de", "Es hat +3 Grad.", "Es hat plus drei Grad."],
  ["de", "Es dauert 3-5 Tage.", "Es dauert drei bis fünf Tage."],
  ["de", "Es dauert 3–5 Tage.", "Es dauert drei bis fünf Tage."],
  ["de", "Der Raum ist 2 x 3 Meter groß.", "Der Raum ist zwei mal drei Meter groß."],
  ["de", "Das ist 2×3.", "Das ist zwei mal drei."],
  ["de", "Nimm das 3x täglich.", "Nimm das dreimal täglich."],
  ["de", "Nimm 1/2 Liter.", "Nimm null Komma fünf Liter."],
  ["de", "Nimm 1/4 Kuchen.", "Nimm ein Viertel Kuchen."],
  ["de", "Nimm 3/4 davon.", "Nimm drei Viertel davon."],
  ["de", "Es sind 5/8.", "Es sind fünf Achtel."],
  ["de", "Nimm 1 1/2 Tassen Mehl.", "Nimm eineinhalb Tassen Mehl."],
  ["de", "Nimm 2 1/2 Tassen.", "Nimm zweieinhalb Tassen."],
  // digits inside names
  ["de", "Papier in A4.", "Papier in A vier."],
  ["de", "Nimm Vitamin B12.", "Nimm Vitamin B zwölf."],
  ["de", "Ein 3D Drucker", "Ein drei D Drucker"],
  ["de", "Wasser ist H2O.", "Wasser ist H zwei O."],
  ["de", "Gemma 4 ist schnell.", "Gemma vier ist schnell."],
  ["de", "Das iPhone 15 ist neu.", "Das iPhone fünfzehn ist neu."],
  ["de", "Party Ü30", "Party Ü dreißig"],
  ["de", "Das ist COVID-19.", "Das ist COVID-neunzehn."],
  // units and currency end in words
  ["de", "Das kostet 2,50 €.", "Das kostet zwei Euro fünfzig."],
  ["de", "Das kostet 1,50 €.", "Das kostet ein Euro fünfzig."],
  ["de", "Das kostet 0,99 €.", "Das kostet neunundneunzig Cent."],
  ["de", "Das kostet 3.50 €.", "Das kostet drei Euro fünfzig."],
  ["de", "Nimm 1,5 l Wasser.", "Nimm eins Komma fünf Liter Wasser."],
  ["de", "Es hat 20 °C.", "Es hat zwanzig Grad Celsius."],
  ["de", "Er fährt 100 km/h.", "Er fährt einhundert Kilometer pro Stunde."],
  ["de", "Es sind 1 % mehr.", "Es sind ein Prozent mehr."],
  // English
  ["en", "It is 0 degrees.", "It is zero degrees."],
  ["en", "It is number 1", "It is number one"],
  ["en", "We saw 11, 12, 16 and 17.", "We saw eleven, twelve, sixteen and seventeen."],
  ["en", "It has 21 pages.", "It has twenty-one pages."],
  ["en", "He is 30 and she is 70.", "He is thirty and she is seventy."],
  ["en", "We need 100 cups.", "We need one hundred cups."],
  ["en", "It has 101 pages.", "It has one hundred one pages."],
  ["en", "It is 1000 or 1001.", "It is one thousand or one thousand one."],
  ["en", "It costs 2,500 dollars.", "It costs two thousand five hundred dollars."],
  ["en", "There are 1,000,000 stars.", "There are one million stars."],
  ["en", "There are 2,000,000 stars.", "There are two million stars."],
  ["en", "It is 3.5 kilos.", "It is three point five kilos."],
  ["en", "It is 3.25 metres.", "It is three point two five metres."],
  ["en", "It was in 1998.", "It was in nineteen ninety-eight."],
  ["en", "We live here since 2026.", "We live here since twenty twenty-six."],
  ["en", "It was built in 1900.", "It was built in nineteen hundred."],
  ["en", "It was built in 1905.", "It was built in nineteen oh five."],
  ["en", "It was built in 1100.", "It was built in eleven hundred."],
  ["en", "It is done by 2099.", "It is done by twenty ninety-nine."],
  ["en", "It was in 2005.", "It was in two thousand five."],
  ["en", "We have 1998 apples.", "We have one thousand nine hundred ninety-eight apples."],
  ["en", "It is on May 3, 2026.", "It is on May third, twenty twenty-six."],
  ["en", "It is on May 3rd.", "It is on May third."],
  ["en", "It is on May 3.", "It is on May third."],
  ["en", "It is on 3 May.", "It is on the third of May."],
  ["en", "It is the 21st.", "It is the twenty-first."],
  ["en", "It is the 2nd try.", "It is the second try."],
  ["en", "It was May 2026.", "It was May twenty twenty-six."],
  ["en", "1. Milk", "One: Milk."],
  ["en", "At 7:05 we eat.", "At seven oh five we eat."],
  ["en", "At 7:00 we eat.", "At seven o'clock we eat."],
  ["en", "At 7:00 pm we eat.", "At seven p.m. we eat."],
  ["en", "At 07:30 PM we eat.", "At seven thirty p.m. we eat."],
  ["en", "From 7:30-8:15 we eat.", "From seven thirty to eight fifteen we eat."],
  ["en", "The score was 2:1.", "The score was two to one."],
  ["en", "Call 0171 2345678.", "Call zero one seven one, two three four five six seven eight."],
  ["en", "Call +1 555 0100.", "Call plus one, five five five, zero one zero zero."],
  ["en", "Call 911.", "Call nine one one."],
  ["en", "It is the 0th.", "It is the zero."],
  ["en", "It is May 0.", "It is May zero."],
  ["en", "It is -5 degrees.", "It is minus five degrees."],
  ["en", "It takes 3-5 days.", "It takes three to five days."],
  ["en", "It takes 3–5 days.", "It takes three to five days."],
  ["en", "It is 2 x 3 metres.", "It is two times three metres."],
  ["en", "Take 1/2 cup.", "Take half a cup."],
  ["en", "Take 1/4 cup.", "Take a quarter cup."],
  ["en", "Take 3/4 cup.", "Take three quarters cup."],
  ["en", "Take 5/8 cup.", "Take five eighths cup."],
  ["en", "We need 1 1/2 cups.", "We need one and a half cups."],
  ["en", "Call 555-0100.", "Call five five five, zero one zero zero."],
  ["en", "Use A4 paper.", "Use A four paper."],
  ["en", "It is in 3D.", "It is in three D."],
  ["en", "The iPhone 15 is new.", "The iPhone fifteen is new."],
  ["en", "It costs $1.", "It costs one dollar."],
  ["en", "It costs €1.", "It costs one euro."],
  ["en", "It costs $0.50.", "It costs fifty cents."],
  ["en", "It was the 90s.", "It was the nineties."],
  ["en", "It was the 1990s.", "It was the nineteen nineties."],
  ["en", "It costs 350,000 euros.", "It costs three hundred fifty thousand euros."],
];

// Measured in issue #68: spoken wrongly with digits, right with words.
const issueCases: ["de" | "en", string, string][] = [
  ["de", "Sie ist 47 Jahre alt.", "Sie ist siebenundvierzig Jahre alt."],
  ["de", "Das war im Jahr 1998.", "Das war im Jahr neunzehnhundertachtundneunzig."],
  ["de", "Das kostet 2500 Euro.", "Das kostet zweitausendfünfhundert Euro."],
  ["de", "Der Zug fährt um 7 Uhr 30.", "Der Zug fährt um sieben Uhr dreißig."],
  ["en", "It costs 350000 euros.", "It costs three hundred fifty thousand euros."],
];

// A piece can hold several lines since short ones are joined (#74): the voice needs the pause a line break meant.
describe("prepareForSpeech: line breaks inside a piece", () => {
  const cases: [string, string][] = [
    ["Einkauf:\n- Milch\n- Eier", "Einkauf: Milch. Eier"],
    ["**Morgen**\nUm 8 Uhr Zahnarzt.", "Morgen. Um acht Uhr Zahnarzt."],
    ["Hallo!\n\nHier ist dein Plan.", "Hallo! Hier ist dein Plan."],
    ["Du brauchst:\n1. Milch\n2. Eier", "Du brauchst: Eins: Milch. Zwei: Eier."],
    ["Milch \n  Eier (2 Stück)\nBrot", "Milch. Eier (zwei Stück). Brot"],
    ["Eine Zeile\n", "Eine Zeile"],
    ["„Komm her“\nDann ging er.", "„Komm her“. Dann ging er."],
    ["Siehe Liste [1]\nDanach weiter", "Siehe Liste [eins]. Danach weiter"],
    ["(Ja!)\nWeiter", "(Ja!) Weiter"],
    ["Ja\r\nNein", "Ja. Nein"],
    ["Wirklich?\nJa", "Wirklich? Ja"],
    ["foo\n.bar", "foo.bar"],
  ];
  test.each(cases)("%j", (text, expected) => {
    expect(prepareForSpeech(text, "de")).toBe(expected);
  });
});

describe("prepareForSpeech: numbers as words", () => {
  test.each(numberCases)("%s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang)).toBe(expected);
  });

  test.each(issueCases)("the issue's sentence %s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang)).toBe(expected);
  });

  test("no digit reaches the voice", () => {
    const inputs: ["de" | "en", string][] = [
      ...[...prepareCases, ...numberCases, ...issueCases].map(([lang, text]): ["de" | "en", string] => [lang, text]),
      ...["12.6.26 und 7.30 Uhr", "Um 7:30:15 Uhr", "zwischen 7:30 und 8 Uhr", "7:30 bis 8 Uhr"].map(
        (text): ["de" | "en", string] => ["de", text],
      ),
    ];
    for (const [lang, text] of inputs) {
      for (const other of [lang, lang === "de" ? "en" : "de"] as const) {
        expect(prepareForSpeech(text, other)).not.toMatch(/\p{N}/u);
      }
    }
  });
});

// Fix round 1 of issue #68: review, German wording review and the real voice.
const roundOneCases: ["de" | "en", string, string][] = [
  // 1. a time with a dot and no "Uhr"
  ["de", "Um 7.30 geht es los.", "Um sieben Uhr dreißig geht es los."],
  ["de", "Ab 18.45 ist zu.", "Ab achtzehn Uhr fünfundvierzig ist zu."],
  ["de", "Der Preis stieg um 2.5 Prozent.", "Der Preis stieg um zwei Komma fünf Prozent."],
  // 2. a decimal at the end of a sentence is no date
  ["de", "Der Wert ist 2.5.", "Der Wert ist zwei Komma fünf."],
  ["de", "Nimm Python 3.12.", "Nimm Python drei Komma zwölf."],
  ["de", "Er kommt am 3.12.", "Er kommt am dritten Dezember."],
  ["de", "Bis 24.12.", "Bis vierundzwanzigsten Dezember."],
  // 3. hyphenated phone numbers
  ["en", "Call 123-4567.", "Call one two three, four five six seven."],
  ["en", "Call (555) 123-4567.", "Call five five five, one two three, four five six seven."],
  ["de", "Ruf 1234-5678 an.", "Ruf eins zwei drei vier, fünf sechs sieben acht an."],
  ["de", "Telefon 12-34", "Telefon eins zwei, drei vier"],
  ["de", "Es dauert 10-100 Tage.", "Es dauert zehn bis einhundert Tage."],
  ["de", "Es sind 20-30 Leute.", "Es sind zwanzig bis dreißig Leute."],
  ["de", "Es sind 30-20 Leute.", "Es sind dreißig zu zwanzig Leute."],
  ["en", "Dial 112.", "Dial one one two."],
  // 4. the other language's separators
  ["de", "Es kostet $1,250.50.", "Es kostet eintausendzweihundertfünfzig Dollar fünfzig."],
  ["en", "It costs $1,250.50.", "It costs one thousand two hundred fifty dollars fifty."],
  ["de", "Es kostet 1.250,50 €.", "Es kostet eintausendzweihundertfünfzig Euro fünfzig."],
  ["en", "It costs 1.250,50 €.", "It costs one thousand two hundred fifty euros fifty."],
  ["de", "Es sind 350,000,000 Sterne.", "Es sind dreihundertfünfzig Millionen Sterne."],
  ["en", "There are 10.000.000 stars.", "There are ten million stars."],
  ["de", "Es sind 1,234.5 Meter.", "Es sind eintausendzweihundertvierunddreißig Komma fünf Meter."],
  ["en", "It is 1.234,5 metres.", "It is one thousand two hundred thirty-four point five metres."],
  ["de", "Es sind 1,250 Meter.", "Es sind eins Komma zwei fünf null Meter."],
  ["en", "It is 1.250 metres.", "It is one point two five zero metres."],
  // 5. a leading decimal point
  ["de", "Das sind .5 Liter.", "Das sind null Komma fünf Liter."],
  ["en", "Take .5 litres.", "Take zero point five litres."],
  // 6. an ordinal inside a sentence
  ["de", "Er wurde 3. im Rennen.", "Er wurde dritter im Rennen."],
  ["de", "Sie wurde die 2. im Rennen.", "Sie wurde die zweite im Rennen."],
  // 7. currency ranges
  ["en", "It costs $5-10.", "It costs five to ten dollars."],
  ["en", "It costs 5-10 €.", "It costs five to ten euros."],
  ["en", "It costs €5–10.", "It costs five to ten euros."],
  ["de", "Es kostet 5-10 €.", "Es kostet fünf bis zehn Euro."],
  ["de", "Es kostet €5–10.", "Es kostet fünf bis zehn Euro."],
  ["de", "Es kostet $5-10.", "Es kostet fünf bis zehn Dollar."],
  // 8. above 12 digits the fraction stays
  [
    "de",
    "Es sind 1.000.000.000.000,5 Körner.",
    "Es sind eins, null null null, null null null, null null null, null null null Komma fünf Körner.",
  ],
  // 9. a number with a separator or a fraction is no year
  ["de", "Es sind 1.250,50 Meter.", "Es sind eintausendzweihundertfünfzig Komma fünfzig Meter."],
  ["de", "Es sind 1.500 Leute.", "Es sind eintausendfünfhundert Leute."],
  // 12. smaller ones
  ["de", "Das ist der 2te.", "Das ist der zweite."],
  ["de", "Das ist die 3te Runde.", "Das ist die dritte Runde."],
  ["de", "Das ist sein 5tes Auto.", "Das ist sein fünftes Auto."],
  ["de", "Das ist der 20ste.", "Das ist der zwanzigste."],
  ["de", "Am 1000. Tag feiern wir.", "Am eintausendsten Tag feiern wir."],
  ["de", "Die Nummer 116 117 hilft.", "Die Nummer eins eins sechs, eins eins sieben hilft."],
  ["de", "Ruf die 116 117 an.", "Ruf die eins eins sechs, eins eins sieben an."],
  ["de", "Es kamen die 1 000 Leute.", "Es kamen die eintausend Leute."],
  ["en", "On 12/25 we eat.", "On December twenty-fifth we eat."],
  ["en", "Until 1/2 we wait.", "Until January second we wait."],
  ["de", "Nimm das 1x täglich.", "Nimm das einmal täglich."],
  ["de", "Nimm das 2x täglich.", "Nimm das zweimal täglich."],
  ["en", "Take it 1x a day.", "Take it once a day."],
  ["en", "Take it 2x a day.", "Take it twice a day."],
  ["de", "Das kostet € 3.", "Das kostet drei Euro."],
  ["en", "It costs € 3.", "It costs three euros."],
  ["de", "Siehe § 5.", "Siehe Paragraf fünf."],
  ["en", "See § 5.", "See section five."],
  ["de", "Das ist #3.", "Das ist Nummer drei."],
  ["en", "It is #3.", "It is number three."],
  // 13. list numbers
  ["de", "1. Milch!", "Eins: Milch!"],
  ["de", "3. Mai ist frei.", "Dritter Mai ist frei."],
  ["de", "1. FC Köln", "Eins: FC Köln."],
  // 14. fractions before a unit
  ["de", "Nimm 1/2 Tasse Milch.", "Nimm eine halbe Tasse Milch."],
  ["de", "Nimm 1/2 Kilo Mehl.", "Nimm ein halbes Kilo Mehl."],
  ["de", "Nimm 1/2 Stück.", "Nimm ein halbes Stück."],
  ["de", "Nimm 3/4 Liter.", "Nimm drei Viertel Liter."],
  ["en", "Eat 1/2 of it.", "Eat half of it."],
  ["en", "It is 1/2.", "It is one half."],
  ["en", "It is 1/4.", "It is one quarter."],
  // 15. German decimals with two digits
  ["de", "Er ist 1,80 Meter groß.", "Er ist eins Komma achtzig Meter groß."],
  ["de", "Pi ist 3,14.", "Pi ist drei Komma vierzehn."],
  ["de", "Es sind 0,05 Liter.", "Es sind null Komma null fünf Liter."],
  ["de", "Es sind 3,141 Meter.", "Es sind drei Komma eins vier eins Meter."],
  ["en", "It is 3.14 metres.", "It is three point one four metres."],
  // 16. English ranges after a month, a.m. and p.m.
  ["en", "We go from December 24 to 28.", "We go from December twenty-fourth to twenty-eighth."],
  ["en", "We go December 24-28.", "We go December twenty-fourth to twenty-eighth."],
  ["en", "It starts at 7:05 am.", "It starts at seven oh five a.m."],
  ["en", "It starts at 7 pm.", "It starts at seven p.m."],
  ["en", "It starts at 7:30 P.M. sharp.", "It starts at seven thirty p.m. sharp."],
  // from the review
  ["de", "Um 24:00 ist Schluss.", "Um vierundzwanzig Uhr ist Schluss."],
  ["en", "It costs $1.00.", "It costs one dollar."],
];

// 11. digits of other scripts, fractions and powers.
const otherDigitCases: ["de" | "en", string, string][] = [
  ["de", "Es sind ４７ Äpfel.", "Es sind siebenundvierzig Äpfel."],
  ["de", "Es sind ٤٧ Äpfel.", "Es sind siebenundvierzig Äpfel."],
  ["en", "It is ４７ apples.", "It is forty-seven apples."],
  ["de", "Nimm ½ Tasse.", "Nimm eine halbe Tasse."],
  ["de", "Nimm 3½ Tassen.", "Nimm dreieinhalb Tassen."],
  ["de", "Nimm ¼ Liter.", "Nimm ein Viertel Liter."],
  ["de", "Nimm 1 ¾ Liter.", "Nimm eins und drei Viertel Liter."],
  ["en", "Take ½ cup.", "Take half a cup."],
  ["en", "Take 2¼ cups.", "Take two and a quarter cups."],
  ["de", "Die Wohnung hat 80 m².", "Die Wohnung hat achtzig Quadratmeter."],
  ["de", "Das Land hat 5 km².", "Das Land hat fünf Quadratkilometer."],
  ["de", "Das sind 4 cm².", "Das sind vier Quadratzentimeter."],
  ["de", "Der Tank hat 2 m³.", "Der Tank hat zwei Kubikmeter."],
  ["de", "Das ist x² und 2³.", "Das ist x hoch zwei und zwei hoch drei."],
  ["en", "The flat has 80 m².", "The flat has eighty square metres."],
  ["en", "It is 1 m².", "It is one square metre."],
  ["en", "The tank holds 2 m³.", "The tank holds two cubic metres."],
  ["en", "It is x² and 2³.", "It is x squared and two cubed."],
];

describe("prepareForSpeech: numbers, fix round 1", () => {
  test.each([...roundOneCases, ...otherDigitCases])("%s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang)).toBe(expected);
  });

  test("a number above twelve digits is read digit by digit on every path, and nothing throws", () => {
    // Fails if LARGEST were raised: the ordinal path has no other guard.
    expect(prepareForSpeech("It is the 1234567890123th.", "en")).toBe(
      "It is the one two three four, five six seven eight, nine zero one two, three.",
    );
    const huge = "9".repeat(320);
    for (const lang of ["de", "en"] as const) {
      for (const text of [`${huge}th`, `${huge}0s`, `${huge}er`, `der ${huge}.`, `${huge}te`]) {
        expect(prepareForSpeech(text, lang)).not.toMatch(/\p{N}/u);
      }
    }
  });

  test("no digit of any script reaches the voice", () => {
    for (const [lang, text] of [...roundOneCases, ...otherDigitCases]) {
      for (const other of [lang, lang === "de" ? "en" : "de"] as const) {
        expect(prepareForSpeech(text, other)).not.toMatch(/\p{N}/u);
      }
    }
  });
});

// Fix round 2 of issue #68.
const roundTwoCases: ["de" | "en", string, string][] = [
  // S1. after "um", "ab" … a price, percentage or measure is no time
  ["de", "Es ist um 2.50 € teurer.", "Es ist um zwei Euro fünfzig teurer."],
  ["de", "Es kostet ab 4.50 €.", "Es kostet ab vier Euro fünfzig."],
  ["de", "Der Preis sinkt um 1.20 Euro.", "Der Preis sinkt um ein Euro zwanzig."],
  ["de", "Er ist bis 2.30 m hoch.", "Er ist bis zwei Komma dreißig Meter hoch."],
  ["de", "Es stieg um 2.10 %.", "Es stieg um zwei Komma zehn Prozent."],
  ["de", "Nach 2.50 Metern.", "Nach zwei Komma fünfzig Metern."],
  ["de", "Seit 8.15 warte ich.", "Seit acht Uhr fünfzehn warte ich."],
  // S2. ranges, digit groups, year ranges
  ["de", "Das kostet 50-1000 Euro.", "Das kostet fünfzig bis eintausend Euro."],
  ["de", "Für 20-300 Gäste.", "Für zwanzig bis dreihundert Gäste."],
  ["de", "Es kamen 15-200 Leute.", "Es kamen fünfzehn bis zweihundert Leute."],
  ["de", "Seiten 12-345 lesen.", "Seiten zwölf bis dreihundertfünfundvierzig lesen."],
  ["de", "Offen von 8-17 Uhr.", "Offen von acht bis siebzehn Uhr."],
  ["de", "Zahlen 1-100", "Zahlen eins bis einhundert"],
  ["de", "Der Krieg ging 1914-18.", "Der Krieg ging neunzehnhundertvierzehn bis achtzehn."],
  ["de", "Das war 2020-25.", "Das war zweitausendzwanzig bis fünfundzwanzig."],
  ["de", "Die Jahre 1939-1945.", "Die Jahre neunzehnhundertneununddreißig bis neunzehnhundertfünfundvierzig."],
  ["de", "Das war 2020-2025.", "Das war zweitausendzwanzig bis zweitausendfünfundzwanzig."],
  ["en", "From 1990-95.", "From nineteen ninety to ninety-five."],
  ["en", "It was 1990-1995.", "It was nineteen ninety to nineteen ninety-five."],
  ["en", "In 2020-2025 we built it.", "In twenty twenty to twenty twenty-five we built it."],
  ["en", "World War 1914-18.", "World War nineteen fourteen to eighteen."],
  ["en", "It costs 50-1000 dollars.", "It costs fifty to one thousand dollars."],
  ["de", "Der Code ist 1-2-3.", "Der Code ist eins, zwei, drei."],
  ["de", "Der Code ist 05-10.", "Der Code ist null fünf, eins null."],
  ["de", "Von 7:30-8:15 Uhr", "Von sieben Uhr dreißig bis acht Uhr fünfzehn"],
  // S3. scores
  ["de", "Es steht 10-5.", "Es steht zehn zu fünf."],
  ["de", "Wir spielen 3-0.", "Wir spielen drei zu null."],
  ["de", "Es steht 2-2.", "Es steht zwei zu zwei."],
  ["en", "The score was 10-5.", "The score was ten to five."],
  // S4. English "N." before a lower-case word is no ordinal
  ["en", "I'll call at 5. ok?", "I'll call at five. ok?"],
  ["en", "Chapter 3. then", "Chapter three. then"],
  ["en", "I read 3. and 4.", "I read three. and four."],
  // S5. fractions
  ["de", "Es sind 1 1/3 Tassen.", "Es sind eins und ein Drittel Tassen."],
  ["de", "Nimm 2 3/4 Liter.", "Nimm zwei und drei Viertel Liter."],
  ["de", "Es sind 2/3.", "Es sind zwei Drittel."],
  ["de", "Es sind 1/12.", "Es sind ein Zwölftel."],
  ["de", "Es sind 5/13.", "Es sind fünf durch dreizehn."],
  ["en", "Take 1 1/3 cups.", "Take one and a third cups."],
  ["en", "It is 2/3.", "It is two thirds."],
  ["en", "It is 1/3.", "It is one third."],
  ["en", "It is 5/13.", "It is five over thirteen."],
  // M1. subscript and superscript digits
  ["de", "Wasser ist H₂O.", "Wasser ist H zwei O."],
  ["de", "CO₂ ist schlecht.", "C O zwei ist schlecht."],
  ["de", "Das ist x⁴.", "Das ist x hoch vier."],
  ["de", "Es sind 10⁻³ Meter.", "Es sind zehn hoch minus drei Meter."],
  ["en", "CO₂ levels rise.", "C O two levels rise."],
  ["en", "It is x⁴.", "It is x to the power of four."],
  ["en", "It is 10⁻³.", "It is ten to the power of minus three."],
  // M2. "am" after a number is a time only where it can be one
  ["en", "He is 5 am I right?", "He is five am I right?"],
  ["en", "Yes, I'm 30 am I old?", "Yes, I'm thirty am I old?"],
  ["en", "It starts at 7 am.", "It starts at seven a.m."],
  ["en", "It starts at 7:30 AM.", "It starts at seven thirty a.m."],
  // M3. list markers with a bracket
  ["de", "1.) Milch", "Eins: Milch."],
  ["de", "1) Milch", "Eins: Milch."],
  ["en", "2) Eggs", "Two: Eggs."],
  // M4. US dollars
  ["de", "Das kostet US$ 20.", "Das kostet zwanzig US-Dollar."],
  ["en", "It costs US$ 20.", "It costs twenty US dollars."],
];

describe("prepareForSpeech: numbers, fix round 2", () => {
  test.each(roundTwoCases)("%s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang)).toBe(expected);
  });

  test("no digit of any script reaches the voice", () => {
    for (const [lang, text] of roundTwoCases) {
      for (const other of [lang, lang === "de" ? "en" : "de"] as const) {
        expect(prepareForSpeech(text, other)).not.toMatch(/\p{N}/u);
      }
    }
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
  "no",
  "No.",
  "nope",
  "no thanks",
  "nein danke",
  "Nein, nein.",
  "Nee, lieber nicht.",
  "Nein, danke.",
  "No, please.",
  "nicht für die Familie",
  "not for the family",
  "Nein, nicht für die Familie.",
  "nur für mich",
  "Nein, nur für mich.",
  "just for me",
  "No, just for me.",
  "nei",
  "ne",
  "eher nicht",
  "Besser nicht.",
  "privat",
  "Nur privat.",
  "Lieber privat.",
  "nicht teilen",
  "nah",
  "rather not",
  "Better not.",
  "keep it private",
  "only for me",
  "don't share",
];
// A cancellation means "do nothing", unlike a no to one question.
const cancelCases = [
  "lass es",
  "stopp",
  "Stopp.",
  "stop",
  "Stop.",
  "abbrechen",
  "Abbrechen!",
  "vergiss es",
  "lass gut sein",
  "cancel",
  "Cancel.",
  "never mind",
  "forget it",
  "Nein, stopp.",
  "No, cancel.",
  // An order not to do it is not a no to the family alone.
  "auf keinen Fall",
  "Auf gar keinen Fall!",
  "Nein, auf keinen Fall.",
  "nicht speichern",
  "Bloss nicht.",
  "don't save it",
  "Nevermind.",
  "lass das",
  "nicht",
  "don't",
  "Don’t.",
  "do not",
  "Nee, lass das.",
  "No, don't.",
  "Nein, bitte nicht.",
  "Bitte nicht.",
  "lass es sein",
  "Lass bleiben.",
  "lass es bleiben",
  "gar nicht",
  "nichts speichern",
  "Mach nichts.",
  "mach das nicht",
  "schon gut",
  "don't save",
  "leave it",
  "Skip it.",
  "no need",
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
  test.each(cancelCases)("cancel: %j", (text) => expect(yesOrNo(text)).toBe("cancel"));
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
    expect(prepareForSpeech("12.6.26 und 7.30 Uhr", "de")).toBe("Zwölfter Juni sechsundzwanzig und sieben Uhr dreißig");
    expect(prepareForSpeech("Um 7:30:15 Uhr", "de")).toBe("Um sieben Uhr dreißig und fünfzehn Sekunden");
  });

  test("a range that ends on a whole hour is spoken too", () => {
    expect(prepareForSpeech("zwischen 7:30 und 8 Uhr", "de")).toBe("zwischen sieben Uhr dreißig und acht Uhr");
    expect(prepareForSpeech("7:30 bis 8 Uhr", "de")).toBe("sieben Uhr dreißig bis acht Uhr");
  });

  test("borrowed English words do not make a German sentence English", () => {
    expect(sentenceLanguage("Up to date sein ist wichtig.", "de")).toBe("de");
    expect(sentenceLanguage("Jürgen will pick up Lena at Schützenstraße.", "de")).toBe("en");
  });

  test("an answer over 200 characters is no answer, whatever it is made of", () => {
    expect(yesOrNo(`ja${"!".repeat(300)}`)).toBe("other");
  });

  test("a single closing quote ends the sentence with its mark", () => {
    const splitter = createSplitter(1);
    expect([...splitter.push("Sie sagte ‚Komm her.‘ Dann ging sie. Ende"), ...splitter.flush()]).toEqual([
      "Sie sagte ‚Komm her.‘",
      "Dann ging sie.",
      "Ende",
    ]);
  });

  test("a long run of closing marks costs no more than a long run of anything", () => {
    const splitter = createSplitter(1);
    const started = performance.now();
    for (const char of `Ende.${"”".repeat(100_000)}`) splitter.push(char);
    splitter.flush();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// Swiss Standard German (issue #72): amounts in francs, apostrophe thousands, number words with ss.
const swissCases: ["de" | "en", string, string][] = [
  ["de", "Das kostet CHF 12.90.", "Das kostet zwölf Franken neunzig."],
  ["de", "Das kostet 12.90 CHF.", "Das kostet zwölf Franken neunzig."],
  ["de", "Das kostet CHF12.90.", "Das kostet zwölf Franken neunzig."],
  ["de", "Das kostet Fr. 12.90.", "Das kostet zwölf Franken neunzig."],
  ["de", "Das kostet Fr. 5.–.", "Das kostet fünf Franken."],
  ["de", "Das kostet Fr. 5.-.", "Das kostet fünf Franken."],
  ["de", "Das kostet 5.– Fr.", "Das kostet fünf Franken."],
  ["de", "Es kostet 5.– Fr. pro Stück.", "Es kostet fünf Franken pro Stück."],
  ["de", "Das kostet 12.90 Franken.", "Das kostet zwölf Franken neunzig."],
  ["de", "Das kostet sFr. 3.50.", "Das kostet drei Franken fünfzig."],
  ["de", "Das kostet SFr. 3.50.", "Das kostet drei Franken fünfzig."],
  ["de", "Das kostet 12,90 CHF.", "Das kostet zwölf Franken neunzig."],
  ["de", "Das kostet 50 Rp.", "Das kostet fünfzig Rappen."],
  ["de", "Das kostet 50 Rp. pro Stück.", "Das kostet fünfzig Rappen pro Stück."],
  ["de", "Das kostet 0.50 CHF.", "Das kostet fünfzig Rappen."],
  ["de", "Das kostet CHF 0.05.", "Das kostet fünf Rappen."],
  ["de", "Das kostet CHF 12.05.", "Das kostet zwölf Franken fünf."],
  ["de", "Das kostet CHF 12.00.", "Das kostet zwölf Franken."],
  ["de", "Das kostet CHF 12.", "Das kostet zwölf Franken."],
  ["de", "Das kostet CHF 1.", "Das kostet ein Franken."],
  ["de", "Total CHF 1'250.–", "Total eintausendzweihundertfünfzig Franken"],
  ["de", "Das macht CHF 1’250.50.", "Das macht eintausendzweihundertfünfzig Franken fünfzig."],
  ["de", "Das Haus kostet CHF 1'250'000.", "Das Haus kostet eine Million zweihundertfünfzigtausend Franken."],
  ["de", "Die Stadt hat 1'250 Einwohner.", "Die Stadt hat eintausendzweihundertfünfzig Einwohner."],
  ["de", "Die Stadt hat 1’250 Einwohner.", "Die Stadt hat eintausendzweihundertfünfzig Einwohner."],
  ["de", "Es sind 12'345.50 Liter.", "Es sind zwölftausenddreihundertfünfundvierzig Komma fünfzig Liter."],
  ["de", "Es sind 1’000’000 Sterne.", "Es sind eine Million Sterne."],
  ["de", "Der Weg ist 3.5 km lang.", "Der Weg ist drei Komma fünf Kilometer lang."],
  ["de", "Der Wert ist 2.75.", "Der Wert ist zwei Komma fünfundsiebzig."],
  ["de", "Es sind 30 Grad, d.h. heiß.", "Es sind dreissig Grad, das heisst heiss."],
  ["de", "Am 31. Mai kostet es CHF 35.–.", "Am einunddreissigsten Mai kostet es fünfunddreissig Franken."],
  ["de", "Um 7.30 Uhr kostet der Kaffee Fr. 4.20.", "Um sieben Uhr dreissig kostet der Kaffee vier Franken zwanzig."],
  ["de", "Fr. Müller zahlt Fr. 20.–.", "Frau Müller zahlt zwanzig Franken."],
  ["de", "Das kostet 2.50 €.", "Das kostet zwei Euro fünfzig."],
  ["en", "It costs CHF 12.90.", "It costs twelve francs ninety."],
  ["en", "It costs Fr. 5.–.", "It costs five francs."],
  ["en", "It costs 1 CHF.", "It costs one franc."],
  ["en", "It costs 0.50 CHF.", "It costs fifty rappen."],
  ["en", "It costs CHF 1'250.50.", "It costs one thousand two hundred fifty francs fifty."],
  ["en", "The town has 1'250 people.", "The town has one thousand two hundred fifty people."],
  ["en", "It is 3.5 km and 30 degrees.", "It is three point five kilometres and thirty degrees."],
];

describe("prepareForSpeech: Swiss Standard German", () => {
  test.each(swissCases)("de-CH %s %j", (lang, text, expected) => {
    expect(prepareForSpeech(text, lang, "de-CH")).toBe(expected);
  });

  test("other locales read the same texts exactly as without a locale", () => {
    for (const [lang, text] of swissCases) {
      expect(prepareForSpeech(text, lang, "de-DE")).toBe(prepareForSpeech(text, lang));
      expect(prepareForSpeech(text, lang, "en-GB")).toBe(prepareForSpeech(text, lang));
    }
  });

  test("no ß and no digit reaches the voice", () => {
    for (const [lang, text] of swissCases) expect(prepareForSpeech(text, lang, "de-CH")).not.toMatch(/[ßẞ\d]/);
  });
});

describe("prepareForSpeech: Swiss amounts next to other sentences and dates", () => {
  test.each([
    ["Das kostet 3.50 Fr. Danach gehen wir heim.", "Das kostet drei Franken fünfzig. Danach gehen wir heim."],
    ["Das kostet 12.– Fr. Danach gehen wir heim.", "Das kostet zwölf Franken. Danach gehen wir heim."],
    ["Das sind 50 Rp. Danach gehen wir heim.", "Das sind fünfzig Rappen. Danach gehen wir heim."],
    ["Es kostet 3.50 Fr. pro Stück.", "Es kostet drei Franken fünfzig pro Stück."],
    ["Das kostet Fr. 12.50.", "Das kostet zwölf Franken fünfzig."],
    ["Das kostet Fr. 5.10.", "Das kostet fünf Franken zehn."],
  ])("de-CH %j", (text, expected) => {
    expect(prepareForSpeech(text, "de", "de-CH")).toBe(expected);
  });

  test("Fr. before a date is Friday, not francs", () => {
    for (const text of ["Am Fr. 12.12. geht es los, sagt sie.", "Am Fr. 3.4.2027 geht es los."]) {
      expect(prepareForSpeech(text, "de", "de-CH")).toBe(swiss(prepareForSpeech(text, "de")));
      expect(prepareForSpeech(text, "de", "de-CH")).not.toContain("Franken");
    }
  });
});
