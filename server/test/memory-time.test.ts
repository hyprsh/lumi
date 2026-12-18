import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { searchMemoriesHybrid } from "../src/memory.ts";
import { createMemory, createUser, deleteMemory, setEmbedding, updateMemory } from "../src/store.ts";
import { fakeVector } from "./fake-embed.ts";
import { db, anna, ben, memory, ids, setupMemory, useDatabase } from "./memory-harness.ts";

setupMemory();

describe("search by time", () => {
  // Friday, 8 January 2027, in Berlin: next week is 11 to 17 January, last December is 2026.
  const time = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone: "Europe/Berlin" };
  const at = (date: string) => Date.parse(`${date}T12:00:00+01:00`);
  const search = (userId: number, text: string, limit = 10, exclude?: Set<number>) =>
    ids(searchMemoriesHybrid(db, userId, text, undefined, limit, { time, exclude }));
  const dated = (count: number, from = 11) =>
    Array.from({ length: count }, (_, i) =>
      memory(anna, `Termin ${i + 1} am ${String(from + (i % 7)).padStart(2, "0")}.01.2027`, "family"),
    );

  test("a memory with a date next week, for a question about next week", () => {
    const eye = memory(
      anna,
      "Fiete hat am 12.01.2027 um 15 Uhr einen Termin beim Augenarzt.",
      "family",
      at("2026-12-02"),
    );
    memory(anna, "Fiete hat am 19.01.2027 Schwimmen.", "family", at("2026-12-02"));
    memory(anna, "Pelle bekommt Nassfutter.", "family", at("2027-01-07"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was steht nächste Woche an?", undefined))).toEqual([]);
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([eye.id]);
    expect(search(anna, "What's on next week?")).toEqual([eye.id]);
  });

  test("a memory saved in a month that has ended, for a question about that month", () => {
    const repaired = memory(anna, "Der Techniker hat die Spülmaschine repariert.", "family", at("2026-12-10"));
    memory(anna, "Die Waschmaschine ist neu.", "family", at("2027-01-05"));
    memory(anna, "Der Herd ist kaputt.", "family", at("2026-11-20"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was ist im Dezember passiert?", undefined))).toEqual([]);
    expect(search(anna, "Was ist im Dezember passiert?")).toEqual([repaired.id]);
  });

  test("a bare month finds dates written in its last occurrence too", () => {
    const march = memory(anna, "Am 14.03.2026 war Juna bei Dr. Wendt.", "family", at("2026-02-01"));
    expect(search(anna, "Hatten wir im März nicht einen Termin beim Zahnarzt?")).toEqual([march.id]);
  });

  test("a range that has not ended finds dates in the text, not what was saved in it", () => {
    for (let i = 0; i < 10; i++) memory(anna, `Der Boiler braucht Teil ${i}.`, "family", time.now - i * 3_600_000);
    const juna = memory(anna, "Juna hat heute (08.01.2027) Ballett.", "family", at("2027-01-07"));
    expect(search(anna, "Wie wird das Wetter heute?")).toEqual([juna.id]);
    expect(search(anna, "Was habe ich dieses Jahr gemacht?")).toEqual([juna.id]);
    expect(search(anna, "Was war diese Woche?")).toEqual([juna.id]);
  });

  test("never a memory the user may not see; a sensitive private one only for its owner", () => {
    memory(ben, "Ben hat am 12.01.2027 einen Termin beim Zahnarzt.", "user", at("2026-12-10"));
    const shared = memory(ben, "Ben fährt am 13.01.2027 nach Hamburg.", "family", at("2026-12-10"));
    const gone = memory(anna, "Anna fährt am 14.01.2027 nach Kiel.", "family", at("2026-12-10"));
    deleteMemory(db, anna, gone.id);
    const sensitive = createMemory(
      db,
      anna,
      {
        scope: "user",
        content: "Anna hat am 15.01.2027 einen Termin beim Kardiologen.",
        sensitive: true,
        createdBy: "user",
      },
      at("2026-12-11"),
    );
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([shared.id, sensitive.id]);
    expect(search(ben, "Was steht nächste Woche an?").includes(sensitive.id)).toBe(false);
    expect(search(anna, "Was ist im Dezember passiert?")).toEqual([sensitive.id, shared.id]);
  });

  test("a range to come lists the earliest day first, one that has ended the newest first", () => {
    const first = memory(anna, "Am 11.01.2027 kommt der Klempner.", "family");
    const second = memory(anna, "Am 16.01.2027 kommt Oma.", "family");
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([first.id, second.id]);
    const early = memory(anna, "Am 28.12.2026 lag Schnee.", "family");
    const late = memory(anna, "Am 02.01.2027 kam Glatteis.", "family");
    expect(search(anna, "Was war letzte Woche?")).toEqual([late.id, early.id]);
  });

  test("time-only hits fill the places the other legs leave empty, and take at most half the rest", () => {
    const termine = dated(6);
    expect(search(anna, "Was steht nächste Woche an?", 8)).toHaveLength(6);
    termine.push(...dated(6));
    expect(search(anna, "Was steht nächste Woche an?", 8)).toHaveLength(8);
    expect(search(anna, "Was steht nächste Woche an?", 10)).toHaveLength(10);
    const garden = Array.from({ length: 2 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const found = search(anna, "Gartenplan nächste Woche", 8);
    expect(found.filter((id) => garden.some((m) => m.id === id))).toHaveLength(2);
    expect(found.filter((id) => termine.some((m) => m.id === id))).toHaveLength(6);
    dated(30);
    expect(search(anna, "Was steht nächste Woche an?", 100)).toHaveLength(30);
  });

  test("yesterday: ten saved then, newest first; with eight keyword hits four and four", () => {
    const yesterday = Array.from({ length: 10 }, (_, i) =>
      memory(anna, `Notiz ${i} vom Vortag`, "family", at("2027-01-07") + i * 60_000),
    );
    expect(search(anna, "Was war gestern?", 8)).toEqual(
      yesterday
        .slice(2)
        .reverse()
        .map((m) => m.id),
    );
    const pelle = Array.from({ length: 8 }, (_, i) =>
      memory(anna, `Pelle Beobachtung ${i}`, "family", at("2026-10-01")),
    );
    const found = search(anna, "Was war gestern mit Pelle?", 8);
    expect(found.filter((id) => pelle.some((m) => m.id === id))).toHaveLength(4);
    expect(found.filter((id) => yesterday.some((m) => m.id === id))).toHaveLength(4);
  });

  test("with the best keyword hits left out, time-only hits still take at most half", () => {
    dated(10);
    const garden = Array.from({ length: 16 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const best = ids(searchMemoriesHybrid(db, anna, "Gartenplan", undefined, 8));
    const found = search(anna, "Gartenplan nächste Woche", 8, new Set(best));
    expect(found.filter((id) => garden.some((m) => m.id === id))).toHaveLength(4);
  });

  test("a time without a year: the nearer occurrence first, and no saved day for one still ahead", () => {
    const december = { now: Date.parse("2026-12-18T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    for (let i = 0; i < 8; i++) memory(anna, `Alte Notiz ${i}`, "family", at("2026-01-10") + i);
    const plans = Array.from({ length: 8 }, (_, i) =>
      memory(anna, `Im Januar plant Mara Urlaub Nummer ${i}`, "family", at("2026-11-10") + i),
    );
    expect(
      new Set(ids(searchMemoriesHybrid(db, anna, "Was steht im Januar an?", undefined, 8, { time: december }))),
    ).toEqual(new Set(plans.map((m) => m.id)));
    const april = { now: Date.parse("2027-04-10T10:00:00+02:00"), timeZone: "Europe/Berlin" };
    const wedding = memory(anna, "Hochzeit am 14.03.2028", "family", at("2027-01-06"));
    const dentist = memory(anna, "Zahnarzt am 14.03.2027", "family", at("2027-01-06"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was gab es im März?", undefined, 8, { time: april }))).toEqual([
      dentist.id,
      wedding.id,
    ]);
    const monday = { now: Date.parse("2026-12-21T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const zoo = memory(anna, "Wir sind am 19.12.2026 im Tierpark gewesen", "family", at("2026-12-19"));
    const granny = memory(anna, "Am 26.12.2026 kommt Oma", "family", at("2026-12-01"));
    expect(
      ids(searchMemoriesHybrid(db, anna, "Was haben wir am Wochenende gemacht?", undefined, 8, { time: monday })),
    ).toEqual([zoo.id, granny.id]);
  });

  test("the day of saving counts for the last occurrence of a time without a year when the question is in the past", () => {
    const june = memory(anna, "Juna hat ihre Geigenprüfung bestanden.", "family", at("2026-06-18"));
    const august = memory(anna, "Fiete hatte seinen ersten Schultag.", "family", at("2026-08-24"));
    const december = memory(anna, "Der Techniker hat die Spülmaschine repariert.", "family", at("2026-12-10"));
    const november = memory(anna, "Pelle hat einen neuen Kratzbaum.", "family", at("2026-11-20"));
    const october = memory(anna, "The garage changed the oil.", "family", at("2026-10-05"));
    expect(search(anna, "What happened in June?")).toEqual([june.id]);
    expect(search(anna, "Was war im August?")).toEqual([august.id]);
    expect(search(anna, "Was ist im Dezember passiert?")).toEqual([december.id]);
    expect(search(anna, "Was steht im November an?").includes(november.id)).toBe(false);
    expect(search(anna, "What is coming up in October?").includes(october.id)).toBe(false);
    const asked = { now: Date.parse("2026-12-18T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    memory(anna, "Alte Notiz Nummer eins.", "family", at("2026-01-10"));
    expect(ids(searchMemoriesHybrid(db, anna, "Was steht im Januar an?", undefined, 8, { time: asked }))).toEqual([]);
  });

  test("the weekend asked on a Monday: what was saved or dated then, only for a question in the past", () => {
    const monday = { now: Date.parse("2026-12-21T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const saved = memory(anna, "Wir haben Plätzchen gebacken.", "family", at("2026-12-20"));
    const zoo = memory(anna, "Wir sind am 19.12.2026 im Tierpark gewesen.", "family", at("2026-12-17"));
    const search = (text: string) => ids(searchMemoriesHybrid(db, anna, text, undefined, 8, { time: monday }));
    expect(search("Was haben wir am Wochenende gemacht?")).toEqual([saved.id, zoo.id]);
    expect(search("Was machen wir am Wochenende?")).toEqual([zoo.id]);
  });

  test("left-out ids are removed after scoring, as a filter after a longer search did, with both legs", () => {
    let seed = 1;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let round = 0; round < 60; round++) {
      useDatabase(openDatabase(":memory:"));
      const user = createUser(db, { name: "Anna", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const saved = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => {
        const text = `${random() < 0.6 ? "Garten " : ""}Notiz ${i} ${["Pelle", "Juna", "Oma"][i % 3]}`;
        const created = createMemory(db, user, { scope: "family", content: text, createdBy: "user" }, 1_000 + i);
        if (random() < 0.7) setEmbedding(db, created.id, created.content, "embed-a", fakeVector(text));
        return created.id;
      });
      for (const question of ["Garten", "Garten Pelle Notiz", "Notiz Oma 0"]) {
        const skip = new Set(
          Array.from({ length: Math.floor(random() * 12) }, () => saved[Math.floor(random() * saved.length)] ?? 0),
        );
        const vector = { model: "embed-a", vector: fakeVector(question) };
        const old = ids(searchMemoriesHybrid(db, user, question, vector, 8 + skip.size))
          .filter((id) => !skip.has(id))
          .slice(0, 8);
        expect(ids(searchMemoriesHybrid(db, user, question, vector, 8, { exclude: skip }))).toEqual(old);
      }
    }
  });

  test("parsed dates are remembered, and read again when the text changes", () => {
    const eye = memory(anna, "Fiete hat am 12.01.2027 einen Termin.", "family", at("2026-12-02"));
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([eye.id]);
    updateMemory(db, anna, eye.id, { content: "Fiete hat am 19.01.2027 einen Termin." });
    expect(search(anna, "Was steht nächste Woche an?")).toEqual([]);
  });

  test("found by another leg too: it leads, and the cap leaves the other legs' hits in place", () => {
    dated(10);
    const garden = Array.from({ length: 12 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const both = memory(anna, "Gartenplan: am 16.01.2027 Beet umgraben", "family");
    for (const limit of [8, 10]) {
      const found = search(anna, "Gartenplan nächste Woche", limit);
      expect(found[0]).toBe(both.id);
      expect(found).toHaveLength(limit);
      expect(found.filter((id) => garden.some((m) => m.id === id)).length).toBeGreaterThanOrEqual(limit / 2 - 1);
    }
  });

  test("left-out ids go before the cut, as a filter after a longer search did", () => {
    dated(10);
    const garden = Array.from({ length: 20 }, (_, i) => memory(anna, `Gartenplan Beet ${i + 1}`, "family"));
    const skip = new Set(garden.slice(10, 15).map((m) => m.id));
    const old = ids(searchMemoriesHybrid(db, anna, "Gartenplan", undefined, 8 + skip.size))
      .filter((id) => !skip.has(id))
      .slice(0, 8);
    expect(ids(searchMemoriesHybrid(db, anna, "Gartenplan", undefined, 8, { exclude: skip }))).toEqual(old);
    expect(search(anna, "Gartenplan", 8, skip)).toEqual(old);
    const timed = search(anna, "Gartenplan nächste Woche", 8, skip);
    expect(timed.filter((id) => skip.has(id))).toEqual([]);
    expect(timed.filter((id) => garden.some((m) => m.id === id))).toHaveLength(4);
  });

  test("thousands of dates and a long question do not break it", () => {
    const many = memory(anna, "12.01.2027 ".repeat(2_000), "family");
    expect(search(anna, "next week ".repeat(500))).toEqual([many.id]);
  });

  test("questions without a time give the same list as before, on 30 memories", () => {
    const texts = [
      "Fiete hat am 12.01.2027 einen Termin beim Augenarzt.",
      "Tilo fliegt am 14.01.2027 nach Wien.",
      "Juna's class trip is from 8 to 12 February 2027.",
      "Oma Hedi hat am 14. Mai Geburtstag und mag gelbe Tulpen.",
      "Laternenumzug in der Kita ist am 11. November um 17 Uhr.",
      "The car's inspection is due in October.",
      "Der Heizungsmonteur kommt im September zur Wartung.",
      "Fiete trainiert Fußball montags und donnerstags.",
      "Pelle bekommt nur Nassfutter ohne Getreide.",
      "Die Biotonne wird dienstags geleert.",
      "Fiete ist allergisch gegen Haselnüsse.",
      "Mara isst kein Fleisch, Fisch ist okay.",
      "Der Ersatzschlüssel liegt bei Familie Ohlsen.",
      "Juna has violin lessons every Wednesday.",
      "Tilo trinkt morgens grünen Tee.",
      "Pelle wurde im Mai 2019 geboren.",
      "Pelle wiegt 4,8 Kilo.",
      "Tilos Handynummer endet auf 4471.",
      "Mara ist nächste Woche (Woche ab 11.01.2027) in Rom.",
      "We move next month (February 2027).",
      "Die Kaffeemaschine muss jeden Monat entkalkt werden.",
      "Juna saves up for a new phone, she has 120 euros so far.",
      "Der Techniker hat die Spülmaschine repariert.",
      "Fiete had his first day at school.",
      "Juna hat ihre Geigenprüfung bestanden.",
      "Marmorkuchen: 250 g Butter, 4 Eier, etwas Kakao.",
      "Das Gäste-WLAN heißt Brandt-Gast.",
      "Die Winterreifen lagern in der Garage.",
      "Pelle is afraid of the hoover.",
      "Am 03.11. ist Elternabend.",
    ];
    texts.forEach((text, i) => {
      const saved = memory(
        i % 3 === 0 ? ben : anna,
        text,
        i % 2 === 0 ? "family" : "user",
        at("2026-12-01") + i * 3_600_000,
      );
      setEmbedding(db, saved.id, saved.content, "embed-a", fakeVector(text));
    });
    for (const question of [
      "Wann hat Oma Geburtstag?",
      "What does Pelle eat?",
      "Was ist mit dem Augenarzt?",
      "May I have the recipe?",
      "Wie heisst der Film Morgen?",
      "Was haben die Kinder montags?",
      "Wo ist der Schlüssel?",
      "Was kostet 12.50?",
      "Fiete",
      "Pelle Mai",
    ]) {
      for (const userId of [anna, ben]) {
        const vector = { model: "embed-a", vector: fakeVector(question) };
        expect(searchMemoriesHybrid(db, userId, question, vector, 8, { time })).toEqual(
          searchMemoriesHybrid(db, userId, question, vector, 8),
        );
      }
    }
  });

  test("10,000 visible memories with vectors are searched by time fast enough", () => {
    // As the budget in docs/architecture.md is measured: 768 dimensions, half of the memories dated, limit 8.
    const vector = (seed: number) => {
      const values = new Float32Array(768);
      let x = seed;
      for (let i = 0; i < 768; i++) {
        x = (x * 16_807) % 2_147_483_647;
        values[i] = x / 2_147_483_647 - 0.5;
      }
      const length = Math.hypot(...values);
      return values.map((value) => value / length);
    };
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const content =
          i % 2 ? `Termin ${i} am ${(i % 28) + 1}.${(i % 12) + 1}.2026 beim Arzt` : `Notiz ${i} über den Garten`;
        const saved = memory(anna, content, "family", time.now - (i % 300) * 86_400_000);
        setEmbedding(db, saved.id, saved.content, "embed-a", vector(i + 1));
      }
    })();
    const query = { model: "embed-a", vector: vector(424_242) };
    const median = (text: string) => {
      const times: number[] = [];
      for (let i = 0; i < 9; i++) {
        const started = performance.now();
        searchMemoriesHybrid(db, anna, text, query, 8, { time });
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[4] as number;
    };
    const started = performance.now();
    searchMemoriesHybrid(db, anna, "Was war im November beim Arzt?", query, 8, { time });
    const first = performance.now() - started;
    const later = median("Was war im November beim Arzt?");
    const none = median("Was steht beim Arzt an?");
    console.log(
      `10,000 memories: first time question ${first.toFixed(1)} ms, later ${later.toFixed(1)} ms, none ${none.toFixed(1)} ms`,
    );
    // The budget of 30 ms is for the host (docs/memory.md has the numbers); CI machines are slower, as for the search above.
    expect(later).toBeLessThan(150);
  });
});
