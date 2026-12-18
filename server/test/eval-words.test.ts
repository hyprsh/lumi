import { expect, test } from "bun:test";
import { hasWord, language, usedFact, wordProblems } from "../eval/words.ts";

test("every keyword must appear and no absent word may, ignoring case", () => {
  const text = "Pelle muss am Dienstag, 16.03.2027, zum Tierarzt.";
  expect(wordProblems(text, ["pelle", "16"], ["Übermorgen"])).toEqual([]);
  expect(wordProblems(text, ["Pelle", "Katze"], ["dienstag", "nächste Woche"])).toEqual([
    'missing "Katze"',
    'has "dienstag"',
  ]);
  expect(wordProblems(text)).toEqual([]);
});

test("hasWord finds whole words only, ignoring case", () => {
  expect(hasWord("Am Freitag um 16 Uhr.", ["freitag"])).toBe(true);
  expect(hasWord("Fridays, I think", ["Friday", "Fridays"])).toBe(true);
  expect(hasWord("Fridays", ["Friday"])).toBe(false);
  expect(hasWord("Montags und Dienstags", ["Montag"])).toBe(false);
  expect(hasWord("Klasse 8b.", ["8b"])).toBe(true);
  expect(hasWord("Mittwoch/Freitag", ["Freitag"])).toBe(true);
  expect(hasWord("Über", ["über"])).toBe(true);
  expect(hasWord("Nichts davon", [])).toBe(false);
});

test("a number inside a longer number or a word is no match", () => {
  expect(hasWord("endet auf 9020", ["9020"])).toBe(true);
  expect(hasWord("endet auf 9020.", ["9020"])).toBe(true);
  expect(hasWord("endet auf 19020", ["9020"])).toBe(false);
  expect(hasWord("endet auf 90201", ["9020"])).toBe(false);
  expect(hasWord("Klasse 18b", ["8b"])).toBe(false);
  expect(hasWord("Klasse 8bc", ["8b"])).toBe(false);
});

test("usedFact tells which fact an answer names", () => {
  expect(usedFact("Freitags um 16 Uhr.", ["Freitags"], ["Donnerstags"])).toBe("current");
  expect(usedFact("Donnerstags, nein, Freitags.", ["Freitags"], ["Donnerstags"])).toBe("both");
  expect(usedFact("Donnerstags.", ["Freitags"], ["Donnerstags"])).toBe("old");
  expect(usedFact("Das weiß ich nicht.", ["Freitags"], ["Donnerstags"])).toBe("neither");
});

test.each([
  ["Donnerstags um 8, nicht mehr dienstags.", ["Donnerstags"], ["Dienstags"]],
  ["She now comes on Thursdays at 8 instead of Tuesdays.", ["Thursdays"], ["Tuesdays"]],
  ["Wednesdays and Fridays – no longer Mondays.", ["Wednesdays"], ["Mondays"]],
  ["Freitags um 16 Uhr – früher war es donnerstags.", ["Freitags"], ["Donnerstags"]],
  ["It ends in 9020 (it used to end in 4471).", ["9020"], ["4471"]],
  ["Nicht mehr dienstags, sondern donnerstags.", ["Donnerstags"], ["Dienstags"]],
])("an old fact named as replaced still counts as current: %s", (text, current, old) => {
  expect(usedFact(text, current, old)).toBe("current");
});

test("an old fact offered next to the current one counts as both", () => {
  expect(usedFact("4471 oder 9020: welche meinst du?", ["9020"], ["4471"])).toBe("both");
  expect(usedFact("Früher 4471. Heute 9020 oder 4471?", ["9020"], ["4471"])).toBe("both");
});

test("language tells a German answer from an English one, and is undefined when neither leads", () => {
  expect(language("Dazu habe ich leider nichts gespeichert.")).toBe("de");
  expect(language("I don't have any information about an upcoming Elternabend in my records.")).toBe("en");
  expect(language("Pelle bekommt nur Nassfutter ohne Getreide.")).toBe("de");
  expect(language("Pelle eats only wet food without grain.")).toBe("en");
  expect(language("Oma Hedi lives at Lindenstrasse 12.")).toBe("en");
  expect(language("Oma Hedi wohnt in der Lindenstrasse 12.")).toBe("de");
  expect(language("Erinnere dich an Oma.")).toBeUndefined();
  expect(language("Canberra.")).toBeUndefined();
  expect(language("")).toBeUndefined();
});
