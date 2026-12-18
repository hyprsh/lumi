import { expect, test } from "bun:test";
import { languageOf } from "../src/language.ts";
import { contextBlock } from "../src/prompt.ts";

test("languageOf names the language only when one leads by two common words", () => {
  expect(languageOf("Was ist das Codewort für den Fahrradkeller?")).toBe("de");
  expect(languageOf("Wann ist der nächste Elternabend?")).toBe("de");
  expect(languageOf("What is the code word for the bike cellar?")).toBe("en");
  expect(languageOf("Where is my vaccination record?")).toBe("en");
  expect(languageOf("Is it here?")).toBe("en");
  // One word is not enough: the lists overlap.
  expect(languageOf("I am tired")).toBeUndefined();
  expect(languageOf("Empty bin today")).toBeUndefined();
  expect(languageOf("Also gut")).toBeUndefined();
  expect(languageOf("Wo wohnt Oma Hedi?")).toBeUndefined();
  expect(languageOf("Did the plant die?")).toBeUndefined();
  expect(languageOf("Canberra")).toBeUndefined();
  expect(languageOf("")).toBeUndefined();
});

test("languageOf gives no language when the user's own words in front of a pasted text lean the other way", () => {
  const pasted = "The meeting is at the office and we have to be there by nine.";
  expect(languageOf(`Fass mir das bitte zusammen: ${pasted}`)).toBeUndefined();
  expect(languageOf(`Fass mir das bitte zusammen\n${pasted}`)).toBeUndefined();
  expect(languageOf(`Was bedeutet das: ${pasted}`)).toBeUndefined();
  expect(languageOf("What is this: Wir sind um neun im Büro und haben den Schlüssel.")).toBeUndefined();
  // "To-do" counts as two English words: no language rather than the wrong one.
  expect(languageOf("To do: Ich muss noch das Auto waschen und die Wäsche machen.")).toBeUndefined();
  // Own words that do not lean the other way leave it to the whole text.
  expect(languageOf("Merk dir: Anna hat am Montag um acht Uhr Schwimmkurs.")).toBe("de");
  expect(languageOf("Um 8:30 ist der Termin beim Zahnarzt.")).toBe("de");
  expect(languageOf("\nWas ist das für ein Vogel?")).toBe("de");
  expect(languageOf("Einkauf:\n- Milch\n- Brot und Butter für die Kinder")).toBe("de");
  expect(languageOf("Also ich finde: wir sollten das Auto nehmen und den Bus lassen.")).toBe("de");
  expect(languageOf("Für dich?")).toBe("de");
});

test("a context block names the language of the message when it is known", () => {
  const now = Date.parse("2027-01-15T09:00:00+01:00");
  expect(contextBlock(now, "Europe/Berlin", false, "de")).toBe(
    "Current time: Friday, 2027-01-15 09:00 (Europe/Berlin)\nThis message is in German: answer in German unless it asks for another language.",
  );
  expect(contextBlock(now, "Europe/Berlin", true, "en")).toBe(
    "Current time: Friday, 2027-01-15 09:00 (Europe/Berlin)\nSpoken through speech recognition\nThis message is in English: answer in English unless it asks for another language.",
  );
  expect(contextBlock(now, "Europe/Berlin")).toBe("Current time: Friday, 2027-01-15 09:00 (Europe/Berlin)");
});
