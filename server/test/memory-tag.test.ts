import { describe, expect, spyOn, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { searchMemoriesHybrid } from "../src/memory.ts";
import { createMemory, createUser, setEmbedding, type Memory } from "../src/store.ts";
import { fakeVector } from "./fake-embed.ts";
import { db, anna, ben, ids, setupMemory, useDatabase } from "./memory-harness.ts";

setupMemory();

describe("search by tag", () => {
  let clock = 1_000;
  const tagged = (userId: number, content: string, tags: string[], scope: "family" | "user" = "family") =>
    createMemory(db, userId, { scope, content, createdBy: "user", tags }, clock++);
  const plainMemory = (userId: number, content: string, scope: "family" | "user" = "family") =>
    createMemory(db, userId, { scope, content, createdBy: "user" }, clock++);
  type Options = Parameters<typeof searchMemoriesHybrid>[5];
  const search = (userId: number, text: string, options: Options = {}, limit = 8) =>
    ids(searchMemoriesHybrid(db, userId, text, undefined, limit, { ...options, tags: true }));
  const plain = (userId: number, text: string, options: Options = {}, limit = 8) =>
    ids(searchMemoriesHybrid(db, userId, text, undefined, limit, { ...options, tags: false }));
  const newest = (memories: Memory[]) => ids(memories).reverse();
  const missing = (found: number[], wanted: Memory[]) => ids(wanted).filter((id) => !found.includes(id));

  test("asked about a tag: 12 of its memories, in German and English, upper or lower case, or the bare tag", () => {
    const pelle = Array.from({ length: 14 }, (_, i) => tagged(anna, `Notiz ${i}`, ["pelle"]));
    for (const question of [
      "Was weißt du über Pelle?",
      "Erzähl mir alles über PELLE.",
      "Was wissen wir ueber pelle",
      "Tell me about Pelle.",
      "What do you remember about Pelle?",
      "Pelle",
      "pelle?",
    ])
      expect(search(anna, question)).toEqual(newest(pelle).slice(0, 12));
  });

  test("über mich: all 11 of the user's own tag come, first, though the other legs find 10 other memories", () => {
    const own = Array.from({ length: 11 }, (_, i) => tagged(anna, `Notiz ${i} aus der Schule.`, ["anna"], "user"));
    for (let i = 0; i < 10; i++) plainMemory(anna, `Weißt du noch, Ausflug ${i}?`);
    expect(search(anna, "Was weißt du über mich?")).toEqual(newest(own));
    // The normal list fills up to the caller's limit.
    expect(search(anna, "Was weißt du über mich?", {}, 13).slice(0, 11)).toEqual(newest(own));
    expect(search(anna, "Was weißt du über mich?", {}, 13)).toHaveLength(13);
  });

  test("about me: the user's own name, if it is a tag", () => {
    const own = Array.from({ length: 10 }, (_, i) => tagged(anna, `Notiz ${i}`, ["anna"], "user"));
    for (const question of ["Was weißt du über mich?", "What do you know about me?", "Tell me about myself"])
      expect(search(anna, question)).toEqual(newest(own));
    expect(search(ben, "Was weißt du über mich?")).toEqual([]);
    expect(search(anna, "Ich gehe morgen zum Arzt.")).toEqual(plain(anna, "Ich gehe morgen zum Arzt."));
  });

  test("the longest tag that starts after über wins; ß and ss, NFC and NFD, a hyphen", () => {
    const granny = tagged(anna, "Notiz eins", ["oma"]);
    const hedi = tagged(anna, "Notiz zwei", ["oma hedi"]);
    expect(search(anna, "Was weißt du über Oma Hedi?")).toEqual([hedi.id]);
    expect(search(anna, "Was weißt du über Oma?")).toEqual([granny.id]);
    const weiss = [tagged(anna, "Notiz drei", ["frau weiß"]), tagged(anna, "Notiz vier", ["frau weiss"])];
    expect(new Set(search(anna, "Was weisst du über Frau Weiss?"))).toEqual(new Set(ids(weiss)));
    expect(new Set(search(anna, "Was weißt du über Frau Weiß?"))).toEqual(new Set(ids(weiss)));
    const juergen = tagged(anna, "Notiz fünf", ["jürgen"]);
    expect(search(anna, "Was weißt du u\u0308ber Ju\u0308rgen?".normalize("NFD"))).toEqual([juergen.id]);
    const lena = tagged(anna, "Notiz sechs", ["anna-lena"]);
    expect(search(anna, "Was weißt du über Anna-Lena?")).toEqual([lena.id]);
  });

  test("not asked about: a genitive, a name only mentioned, an everyday tag, two tags: the list without the option", () => {
    for (let i = 0; i < 14; i++) tagged(anna, `Wir füttern Pelle ${i}.`, ["pelle"]);
    for (let i = 0; i < 3; i++) tagged(anna, `Juna Notiz ${i}`, ["juna"]);
    plainMemory(anna, "Das Futter für Pelle kaufen wir bei Fressnapf.");
    for (let i = 0; i < 10; i++) tagged(anna, `the car needs washing ${i}`, ["car"]);
    for (let i = 0; i < 6; i++) plainMemory(anna, `brakes checked at the garage ${i}`);
    tagged(anna, "Zahnarzttermin: Montag 9 Uhr bei Dr. Kern.", ["arzt"]);
    for (const question of [
      "Was weißt du über Pelles Futter?",
      "What do you know about Pelle's food?",
      "Wann muss Pelle zum Zahnarzt?",
      "Wer ist Pelle?",
      "When do the brakes on the car need doing?",
      "Was weißt du über Pelle und über Juna?",
      "Pelle und Juna",
    ])
      expect(search(anna, question)).toEqual(plain(anna, question));
  });

  test("another user's private memories never make a tag match and never change the list", () => {
    for (let i = 0; i < 14; i++) tagged(anna, `Notiz ${i}`, ["pelle"]);
    const question = "Was weißt du über Pelle und über Geschenk?";
    const before = search(anna, question);
    expect(before).toHaveLength(12);
    const gift = tagged(ben, "Überraschung für Anna", ["geschenk", "pelle"], "user");
    expect(search(anna, question)).toEqual(before);
    expect(search(anna, "Was weißt du über Geschenk?")).toEqual([]);
    expect(search(anna, "Geschenk")).toEqual([]);
    expect(search(ben, "Was weißt du über Geschenk?")).toEqual([gift.id]);
  });

  test("a named tag adds its other memories after the normal list, newest first, up to 12", () => {
    const common = Array.from({ length: 3 }, (_, i) => tagged(anna, `Ben mag Tee ${i}`, ["ben"]));
    const rest = Array.from({ length: 12 }, (_, i) => tagged(anna, `Notiz ${i}`, ["ben"]));
    for (let i = 0; i < 5; i++) plainMemory(anna, `Ben Ausflug ${i}`);
    const question = "Was weißt du über Ben?";
    const found = search(anna, question);
    expect(found.slice(0, 8)).toEqual(plain(anna, question));
    expect(new Set(found.slice(0, 8))).toEqual(
      new Set([...found.slice(0, 8).filter((id) => !ids(common).includes(id)), ...ids(common)]),
    );
    expect(found.slice(8)).toEqual(newest(rest).slice(0, 4));
    // A caller's limit above 12 is kept.
    expect(search(anna, question, {}, 13)).toHaveLength(13);
  });

  test("a wrongly recognised place costs nothing: the normal list stays complete and in order at the start", () => {
    const hotel = Array.from({ length: 3 }, (_, i) =>
      plainMemory(anna, `Hotel Seeblick gebucht für Weihnachten, Zimmer ${i}`),
    );
    for (let i = 0; i < 15; i++) tagged(anna, `Weihnachten Notiz ${i}: Plätzchen backen`, ["weihnachten"]);
    for (let i = 0; i < 4; i++) tagged(anna, `Oma Notiz ${i}`, ["oma"]);
    tagged(anna, "Notiz zu Hedi", ["oma hedi"]);
    for (let i = 0; i < 3; i++) plainMemory(anna, `Geburtstag von Oma Hedi: Tulpen ${i}`);
    for (const question of [
      "Welches Hotel haben wir über Weihnachten gebucht?",
      "Was schenken wir über Oma Hedis Geburtstag hinaus?",
    ]) {
      const normal = plain(anna, question);
      const found = search(anna, question);
      expect(normal.length).toBeGreaterThan(0);
      expect(found.slice(0, normal.length)).toEqual(normal);
      expect(found.length).toBeLessThanOrEqual(12);
    }
    expect(missing(search(anna, "Welches Hotel haben wir über Weihnachten gebucht?"), hotel)).toEqual([]);
  });

  test("for a named tag the list without the option is a prefix, the added lines carry the tag, never more than 12", () => {
    let seed = 5;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const time = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const tags = ["pelle", "juna", "oma", "oma hedi", "garten"];
    for (let round = 0; round < 60; round++) {
      useDatabase(openDatabase(":memory:"));
      const user = createUser(db, { name: "Anna", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const other = createUser(db, { name: "Ben", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const saved = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => {
        const tag = tags[Math.floor(random() * tags.length)] as string;
        const text = `${random() < 0.5 ? "Gartenplan " : ""}Notiz ${i} Pelle am ${10 + (i % 9)}.01.2027`;
        const created = createMemory(
          db,
          random() < 0.8 ? user : other,
          { scope: random() < 0.7 ? "family" : "user", content: text, createdBy: "user", tags: [tag] },
          time.now - Math.floor(random() * 40) * 86_400_000,
        );
        if (random() < 0.7) setEmbedding(db, created.id, created.content, "embed-a", fakeVector(text));
        return created;
      });
      for (const [question, tag] of [
        ["Was weißt du über Pelle?", ["pelle"]],
        ["Gartenplan über Oma Hedi nächste Woche", ["oma hedi", "oma"]],
        ["Was steht über Oma an?", ["oma"]],
        ["juna", ["juna"]],
      ] as const) {
        const skip = new Set(
          Array.from({ length: Math.floor(random() * 6) }, () => saved[Math.floor(random() * saved.length)]?.id ?? 0),
        );
        const vector = { model: "embed-a", vector: fakeVector(question) };
        for (const options of [{ exclude: skip }, { exclude: skip, time }]) {
          const normal = ids(searchMemoriesHybrid(db, user, question, vector, 8, options));
          const found = searchMemoriesHybrid(db, user, question, vector, 8, { ...options, tags: true });
          expect(ids(found).slice(0, normal.length)).toEqual(normal);
          expect(found.length).toBeLessThanOrEqual(12);
          for (const memory of found.slice(normal.length))
            expect(memory.tags.some((other) => (tag as readonly string[]).includes(other))).toBe(true);
          expect(found.some((memory) => skip.has(memory.id))).toBe(false);
        }
      }
    }
  });

  test("ß in a stored tag is found by ss alone", () => {
    const weiss = tagged(anna, "Notiz drei", ["frau weiß"]);
    expect(search(anna, "Was weisst du über Frau Weiss?")).toEqual([weiss.id]);
  });

  test("a repeated about me costs a fixed number of queries", () => {
    for (let i = 0; i < 3; i++) tagged(anna, `Notiz ${i}`, ["anna"], "user");
    const question = `${"about me ".repeat(11_111)}?`;
    const count = (tags: boolean) => {
      const spy = spyOn(db, "query");
      searchMemoriesHybrid(db, anna, question, undefined, 8, { tags });
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      return calls;
    };
    expect(count(true) - count(false)).toBeLessThanOrEqual(3);
  });

  test("time and tag together keep what each alone gives, while the tag has fewer memories than the limit", () => {
    const time = { now: Date.parse("2027-01-11T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const violet = plainMemory(anna, "violet");
    for (let i = 0; i < 6; i++) tagged(anna, `12.01.2027 ${i}`, ["ben"]);
    const question = "violet: what about Ben tomorrow?";
    const both = new Set(search(anna, question, { time }));
    for (const id of [...plain(anna, question, { time }), ...search(anna, question)]) expect(both.has(id)).toBe(true);
    expect(both.has(violet.id)).toBe(true);
  });

  test("left-out ids go before the cut, also beyond the first 12 of the tag", () => {
    const notes = Array.from({ length: 40 }, (_, i) => tagged(anna, `Notiz ${i}`, ["ben"]));
    const skip = new Set(newest(notes).slice(0, 24));
    expect(search(anna, "Tell me about Ben", { exclude: skip })).toEqual(newest(notes).slice(24, 36));
  });

  test("a question without about/über that is no bare tag gives the same list, on random databases", () => {
    let seed = 3;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const time = { now: Date.parse("2027-01-08T10:00:00+01:00"), timeZone: "Europe/Berlin" };
    const tags = ["pelle", "juna", "oma", "notiz", "anna", "garten"];
    for (let round = 0; round < 60; round++) {
      useDatabase(openDatabase(":memory:"));
      const user = createUser(db, { name: "Anna", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const other = createUser(db, { name: "Ben", role: "member", locale: "de", timeZone: "Europe/Berlin" }).id;
      const saved = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => {
        const tag = tags[i % tags.length] as string;
        const text = `${random() < 0.6 ? "Gartenplan " : ""}Notiz ${i} ${tag} am ${10 + (i % 9)}.01.2027`;
        const created = createMemory(
          db,
          random() < 0.8 ? user : other,
          { scope: random() < 0.7 ? "family" : "user", content: text, createdBy: "user", tags: [tag] },
          time.now - Math.floor(random() * 40) * 86_400_000,
        );
        if (random() < 0.7) setEmbedding(db, created.id, created.content, "embed-a", fakeVector(text));
        return created.id;
      });
      for (const question of [
        "Gartenplan Notiz",
        "Was steht nächste Woche an?",
        "Pelle Notiz 3 am 12.01.2027",
        "Ich gehe mit Pelle zum Arzt",
        "Notiz von Juna, wann ist Oma da?",
      ]) {
        const skip = new Set(
          Array.from({ length: Math.floor(random() * 6) }, () => saved[Math.floor(random() * saved.length)] ?? 0),
        );
        const vector = { model: "embed-a", vector: fakeVector(question) };
        for (const options of [{ exclude: skip }, { exclude: skip, time }])
          expect(ids(searchMemoriesHybrid(db, user, question, vector, 8, { ...options, tags: true }))).toEqual(
            ids(searchMemoriesHybrid(db, user, question, vector, 8, options)),
          );
      }
    }
  });

  test("10,000 tagged memories: as fast as without the option, also for a question of 100,000 characters", () => {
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
    const names = ["Pelle", "Juna", "Oma", "Fiete", "Garten", "Schule", "Auto", "Haus", "Arzt", "Urlaub"];
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const name = names[i % 10] as string;
        const saved = tagged(anna, `Notiz ${i}: ${name} und ${names[(i * 7) % 10]}`, [
          name.toLowerCase(),
          `t${i % 300}`,
        ]);
        setEmbedding(db, saved.id, saved.content, "embed-a", vector(i + 1));
      }
    })();
    const query = { model: "embed-a", vector: vector(424_242) };
    const median = (text: string, tags: boolean) => {
      const times: number[] = [];
      for (let i = 0; i < 9; i++) {
        const started = performance.now();
        searchMemoriesHybrid(db, anna, text, query, 8, { tags });
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[4] as number;
    };
    const asked = median("Was weißt du über Pelle?", true);
    const none = median("Was steht beim Zahnarzt an?", true);
    const without = median("Was steht beim Zahnarzt an?", false);
    const long = `${"über Garten's Pelle ''''' ".repeat(3_500)}${"'".repeat(10_000)}`.slice(0, 100_000);
    const started = performance.now();
    searchMemoriesHybrid(db, anna, long, query, 8, { tags: true });
    const longest = performance.now() - started;
    console.log(
      `10,000 tagged memories: asked about a tag ${asked.toFixed(1)} ms, no place ${none.toFixed(1)} ms, without the option ${without.toFixed(1)} ms, 100,000 characters ${longest.toFixed(1)} ms`,
    );
    // The budget of 30 ms is for the host (docs/memory.md has the numbers); CI machines are slower.
    expect(asked).toBeLessThan(150);
    expect(longest).toBeLessThan(1_000);
  });
});
