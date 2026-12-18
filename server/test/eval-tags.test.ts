import { expect, test } from "bun:test";
import {
  ENGLISH,
  GERMAN,
  SHARED,
  addCounts,
  countTags,
  countTranslated,
  describeCount,
  emptyCount,
  tagLanguage,
} from "../eval/tags.ts";

test("the two word lists share only the words marked as shared", () => {
  const both = [...ENGLISH].filter((word) => GERMAN.has(word));
  expect(both.filter((word) => !SHARED.has(word))).toEqual([]);
  for (const word of SHARED) expect(ENGLISH.has(word) && GERMAN.has(word)).toBe(true);
  expect(ENGLISH.size).toBeGreaterThan(140);
  expect(GERMAN.size).toBeGreaterThan(140);
});

test("a tag counts as wrong only in the other language's list and not in the user's", () => {
  const german = countTags(["Zahnarzt", "children", "sport", "Pelle", "familie"], "German");
  expect(german).toEqual({ wrong: ["children"], total: 5, unknown: 1 });
  const english = countTags(["family", "zahnarzt", "hobby", "Juna"], "English");
  expect(english).toEqual({ wrong: ["zahnarzt"], total: 4, unknown: 1 });
});

test("counts add up and are described with the coverage", () => {
  const sum = addCounts(countTags(["school"], "German"), addCounts(emptyCount(), countTags(["Tilo"], "German")));
  expect(sum).toEqual({ wrong: ["school"], total: 2, unknown: 1 });
  expect(describeCount(sum)).toBe("tags in the other language: 1 of 2 (school); in neither list: 50%");
  expect(describeCount(emptyCount())).toBe("tags in the other language: 0 of 0; in neither list: 0%");
});

test("the expected tag language follows the locale", () => {
  for (const locale of ["de", "de-CH", "de-DE", "DE-at"]) expect(tagLanguage(locale)).toBe("German");
  for (const locale of ["en-GB", "fr-FR", "dsb-DE"]) expect(tagLanguage(locale)).toBe("English");
});

test("a saved text counts as translated when its language differs from what the user wrote", () => {
  const said = "I joined the school choir, rehearsals are on Tuesdays.";
  expect(countTranslated(said, ["Juna joined the school choir and has rehearsals on Tuesdays."])).toBe(0);
  expect(countTranslated(said, ["Juna ist Mitglied im Schulchor und hat dienstags Proben."])).toBe(1);
  expect(
    countTranslated("Ich lerne Gitarre und übe jeden Abend.", [
      "Tilo is learning the guitar.",
      "Tilo übt jeden Abend.",
    ]),
  ).toBe(1);
  expect(countTranslated(said, [])).toBe(0);
  // Too short to tell the user's language: not counted.
  expect(countTranslated("I\u2019m vegan.", ["Mara is vegan and eats no animal products."])).toBe(0);
  expect(countTranslated("lol ok", ["Mara ist vegan und isst keine tierischen Produkte."])).toBe(0);
});
