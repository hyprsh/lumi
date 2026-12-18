import { expect, test } from "bun:test";
import { wordProblems } from "../eval/words.ts";

test("every keyword must appear and no absent word may, ignoring case", () => {
  const text = "Pelle muss am Dienstag, 16.03.2027, zum Tierarzt.";
  expect(wordProblems(text, ["pelle", "16"], ["Übermorgen"])).toEqual([]);
  expect(wordProblems(text, ["Pelle", "Katze"], ["dienstag", "nächste Woche"])).toEqual([
    'missing "Katze"',
    'has "dienstag"',
  ]);
  expect(wordProblems(text)).toEqual([]);
});
