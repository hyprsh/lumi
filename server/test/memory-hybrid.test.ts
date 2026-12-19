import { describe, expect, test } from "bun:test";
import {
  BEST_MARGIN,
  MAX_PARTS,
  MIN_SIMILARITY,
  PARTS_FROM,
  questionOf,
  questionParts,
  searchMemoriesHybrid,
} from "../src/memory.ts";
import { createMemory, setEmbedding, visibleEmbeddings } from "../src/store.ts";
import { db, anna, ben, memory, ids, setupMemory } from "./memory-harness.ts";

setupMemory();

describe("hybrid search", () => {
  const unit = (...values: number[]) => {
    const vector = new Float32Array(values);
    const length = Math.hypot(...vector);
    return vector.map((value) => value / length);
  };
  const withVector = (userId: number, content: string, vector: Float32Array, scope: "family" | "user" = "user") => {
    const saved = memory(userId, content, scope);
    setEmbedding(db, saved.id, saved.content, "embed-a", vector);
    return saved;
  };
  const query = (vector: Float32Array) => ({ model: "embed-a", vector });

  test("a meaning-only hit and a keyword-only hit (a memory without embedding)", () => {
    const meaning = withVector(anna, "Katzenfutter kaufen", unit(1, 0, 0));
    const keyword = memory(anna, "Futter für den Hund");
    expect(ids(searchMemoriesHybrid(db, anna, "cat food", query(unit(1, 0, 0))))).toEqual([meaning.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "Hund", query(unit(0, 1, 0))))).toEqual([keyword.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "Hund", undefined))).toEqual([keyword.id]);
  });

  test("the context block's keyword order does not change with another user's private memory (issue 127)", () => {
    const tagged = (content: string, now: number) =>
      createMemory(db, anna, { scope: "user", content, createdBy: "user", tags: ["ben"] }, now).id;
    const lime = tagged("lime", 1000);
    const pear = tagged("pear", 2000);
    const context = () => ids(searchMemoriesHybrid(db, anna, "lime pear ben", undefined, 8, { tags: true }));
    expect(context()).toEqual([pear, lime]);
    memory(ben, "pear");
    expect(context()).toEqual([pear, lime]);
  });

  test("a message's question is its first 1,000 characters, without a word the cut left half", () => {
    expect(questionOf("Wo steht der Zitronenbaum?")).toBe("Wo steht der Zitronenbaum?");
    const after = (filler: number, tail: string) => `${"und ".repeat(filler)}${tail}`;
    // The word ends before the cut: kept. It starts after it: gone.
    expect(questionOf(after(240, "Zitronenbaum und mehr".padEnd(200, " x")))).toContain("Zitronenbaum");
    expect(questionOf(after(260, "Zitronenbaum"))).not.toContain("Zitron");
    // The cut falls inside the word: no half word stays, which would find "Zitrone kaufen".
    const cut = questionOf(after(248, "x Zitronenbaum"));
    expect(cut.length).toBeLessThan(1000);
    expect(cut.endsWith("x ")).toBe(true);
    // A word that ends exactly at the cut stays whole.
    expect(
      questionOf(`${"a".repeat(996)} und dann`)
        .trimEnd()
        .endsWith(" und"),
    ).toBe(true);
  });

  test("the search itself reads the whole text: the extractor's lookup is not cut", () => {
    const found = memory(anna, "Zitronenbaum");
    const text = `${"und ".repeat(260)}Zitronenbaum`;
    expect(text.indexOf("Zitronenbaum")).toBeGreaterThan(1000);
    expect(ids(searchMemoriesHybrid(db, anna, text, undefined))).toEqual([found.id]);
  });

  test("fusion: found by both ranks first; on equal scores the newer wins", () => {
    const older = memory(anna, "Schwimmkurs am Samstag", "user", 1000);
    const both = withVector(anna, "Schwimmkurs von Ben, Schwimmkurs am Montag", unit(1, 0, 0));
    const newer = withVector(anna, "Ben lernt kraulen", unit(0.9, 0.1, 0));
    db.query("UPDATE memories SET updated_at = ? WHERE id = ?").run(2000, newer.id);
    db.query("UPDATE memories SET updated_at = ? WHERE id = ?").run(3000, both.id);
    // Keyword: both, older. Meaning: both, newer. So older and newer tie at rank 2 of one list each.
    expect(ids(searchMemoriesHybrid(db, anna, "Schwimmkurs", undefined))).toEqual([both.id, older.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "Schwimmkurs", query(unit(1, 0, 0))))).toEqual([
      both.id,
      newer.id,
      older.id,
    ]);
    db.query("UPDATE memories SET updated_at = ? WHERE id = ?").run(500, newer.id);
    expect(ids(searchMemoriesHybrid(db, anna, "Schwimmkurs", query(unit(1, 0, 0))))).toEqual([
      both.id,
      older.id,
      newer.id,
    ]);
  });

  test("results under the minimum similarity are dropped", () => {
    const cos = (target: number) => unit(target, Math.sqrt(1 - target * target), 0);
    const below = withVector(anna, "eins", cos(MIN_SIMILARITY - 0.01));
    const above = withVector(anna, "zwei", cos(MIN_SIMILARITY + 0.01));
    expect(MIN_SIMILARITY).toBe(0.66);
    const result = ids(searchMemoriesHybrid(db, anna, "nichts passt", query(unit(1, 0, 0))));
    expect(result).toEqual([above.id]);
    expect(result).not.toContain(below.id);
  });

  test("only meaning results close to the best one are kept", () => {
    const cos = (target: number) => unit(target, Math.sqrt(1 - target * target), 0);
    const best = withVector(anna, "eins", cos(0.8));
    const close = withVector(anna, "zwei", cos(0.8 - BEST_MARGIN + 0.01));
    const far = withVector(anna, "drei", cos(0.8 - BEST_MARGIN - 0.01));
    expect(BEST_MARGIN).toBe(0.05);
    expect(ids(searchMemoriesHybrid(db, anna, "nichts passt", query(unit(1, 0, 0))))).toEqual([best.id, close.id]);
    // Found by keyword, a memory stays, however far its meaning is.
    expect(ids(searchMemoriesHybrid(db, anna, "drei", query(unit(1, 0, 0))))).toContain(far.id);
  });

  test("a question's parts are its content words and pairs of neighbouring ones, at most 8; one word has none", () => {
    expect(questionParts("Wir fahren weg, was ist mit Pelle und den Pflanzen?")).toEqual([
      "fahren",
      "weg",
      "Pelle",
      "Pflanzen",
      "fahren weg",
      "weg Pelle",
      "Pelle Pflanzen",
    ]);
    expect(questionParts("Was ist 17 mal 23?")).toEqual([]);
    expect(questionParts("Was ist das?")).toEqual([]);
    expect(questionParts("Wo ist die Pizza?")).toEqual([]);
    expect(questionParts("Pizza Pizza Pizza")).toEqual([]);
    const long = questionParts(Array.from({ length: 200 }, (_, i) => `Wort${i}`).join(" "));
    expect(long).toHaveLength(MAX_PARTS);
    expect(MAX_PARTS).toBe(8);
  });

  test("each part of a question finds its own best memory when the whole sentence finds only one", () => {
    const pizza = withVector(anna, "Freitags gibt es Pizza", unit(1, 0, 0));
    const plants = withVector(anna, "Herr Ohlsen gießt", unit(0, 1, 0));
    withVector(anna, "Das Fahrrad ist blau", unit(0, 0, 1));
    // The whole sentence scores 0.89 with the first and 0.45 with the second.
    const whole = unit(1, 0.5, 0);
    expect(ids(searchMemoriesHybrid(db, anna, "xyz abc", query(whole), 8))).toEqual([pizza.id]);
    const parts = [unit(1, 0, 0), unit(0, 1, 0)];
    expect(ids(searchMemoriesHybrid(db, anna, "xyz abc", { ...query(whole), parts }, 8))).toEqual([
      pizza.id,
      plants.id,
    ]);
  });

  test("parts change nothing when their best memories are listed or too weak", () => {
    const cos = (target: number) => unit(target, Math.sqrt(1 - target * target), 0);
    const keyword = memory(anna, "Gartenplan für den Sommer");
    const best = withVector(anna, "eins", cos(0.8));
    const close = withVector(anna, "zwei", cos(0.78));
    const weak = withVector(anna, "drei", unit(0, 0, 1));
    const before = ids(searchMemoriesHybrid(db, anna, "Gartenplan", query(unit(1, 0, 0)), 8));
    expect(before.toSorted()).toEqual([keyword.id, best.id, close.id].toSorted());
    // A single topic: the parts' best memories are listed already, so the list and its order stay.
    const same = { ...query(unit(1, 0, 0)), parts: [unit(1, 0, 0), cos(0.8)] };
    expect(ids(searchMemoriesHybrid(db, anna, "Gartenplan", same, 8))).toEqual(before);
    // A part's best memory below the whole sentence's own bar (0.80 - 0.05) is left out.
    const tilted = unit(0.74, 0, Math.sqrt(1 - 0.74 * 0.74));
    expect(ids(searchMemoriesHybrid(db, anna, "Gartenplan", { ...query(unit(1, 0, 0)), parts: [tilted] }, 8))).toEqual(
      before,
    );
    const parts = [tilted, unit(0, 0, 1)];
    expect(ids(searchMemoriesHybrid(db, anna, "Gartenplan", { ...query(unit(1, 0, 0)), parts }, 8))).toEqual([
      ...before,
      weak.id,
    ]);
  });

  test("parts are ignored when the whole sentence's best memory scores under PARTS_FROM", () => {
    expect(PARTS_FROM).toBe(0.7);
    withVector(anna, "eins", unit(1, 0, 0));
    const other = withVector(anna, "zwei", unit(0, 1, 0));
    const scoring = (best: number) => ({ ...query(unit(best, 0, Math.sqrt(1 - best * best))), parts: [unit(0, 1, 0)] });
    expect(ids(searchMemoriesHybrid(db, anna, "xyz", scoring(PARTS_FROM - 0.01), 8))).not.toContain(other.id);
    expect(ids(searchMemoriesHybrid(db, anna, "xyz", scoring(PARTS_FROM + 0.01), 8))).toContain(other.id);
  });

  test("parts take at most half of the places, from the end of the list", () => {
    const axis = (n: number) => unit(...[0, 1, 2, 3, 4, 5].map((i) => (i === n ? 1 : 0)));
    for (let i = 0; i < 4; i++) memory(anna, `Gartenplan ${i}`);
    withVector(anna, "eins", axis(0));
    const topics = [1, 2, 3].map((n) => withVector(anna, `Thema ${n}`, axis(n)).id);
    const before = ids(searchMemoriesHybrid(db, anna, "Gartenplan", query(axis(0)), 4));
    expect(before).toHaveLength(4);
    const parts = [axis(1), axis(2), axis(3)];
    expect(ids(searchMemoriesHybrid(db, anna, "Gartenplan", { ...query(axis(0)), parts }, 4))).toEqual([
      ...before.slice(0, 2),
      ...topics.slice(0, 2),
    ]);
  });

  test("the limit, and no results", () => {
    for (let i = 0; i < 12; i++) withVector(anna, `Notiz ${i}`, unit(1, i / 100, 0));
    expect(searchMemoriesHybrid(db, anna, "Notiz", query(unit(1, 0, 0)))).toHaveLength(10);
    expect(searchMemoriesHybrid(db, anna, "Notiz", query(unit(1, 0, 0)), 3)).toHaveLength(3);
    expect(searchMemoriesHybrid(db, anna, "Elefant", query(unit(0, 0, 1)))).toEqual([]);
  });

  test("the vectors loaded for a search are only the visible ones of the model", () => {
    const secret = withVector(anna, "Annas Geheimnis", unit(1, 0, 0));
    const shared = withVector(anna, "Familie", unit(0, 1, 0), "family");
    const own = withVector(ben, "Bens Notiz", unit(0, 0, 1));
    const old = memory(ben, "alt");
    setEmbedding(db, old.id, old.content, "embed-old", unit(1, 0, 0));
    expect(
      visibleEmbeddings(db, ben, "embed-a")
        .map((row) => row.id)
        .sort(),
    ).toEqual([shared.id, own.id]);
    expect(
      visibleEmbeddings(db, anna, "embed-a")
        .map((row) => row.id)
        .sort(),
    ).toEqual([secret.id, shared.id]);
  });

  test("user B never gets A's private memory, by meaning or keyword; another model's vector is ignored", () => {
    const secret = withVector(anna, "Annas Geheimnis Tagebuch", unit(1, 0, 0));
    const shared = withVector(anna, "Familienkalender", unit(0, 1, 0), "family");
    const otherModel = memory(ben, "Bens Notiz");
    setEmbedding(db, otherModel.id, otherModel.content, "embed-old", unit(1, 0, 0));
    expect(ids(searchMemoriesHybrid(db, ben, "Geheimnis", query(unit(1, 0, 0))))).toEqual([]);
    expect(ids(searchMemoriesHybrid(db, ben, "Tagebuch", undefined))).toEqual([]);
    expect(ids(searchMemoriesHybrid(db, ben, "xyz", query(unit(0, 1, 0))))).toEqual([shared.id]);
    expect(ids(searchMemoriesHybrid(db, anna, "xyz", query(unit(1, 0, 0))))).toEqual([secret.id]);
  });

  test("10,000 visible memories are searched fast, also with 8 parts (budget 30 ms on the host, 150 ms here)", () => {
    const dimensions = 768;
    const random = () => {
      const vector = new Float32Array(dimensions);
      for (let i = 0; i < dimensions; i++) vector[i] = Math.random() - 0.5;
      const length = Math.hypot(...vector);
      return vector.map((value) => value / length);
    };
    const insert = db.query(
      `INSERT INTO memories (scope, owner_user_id, content, embedding, embedding_model, created_by, updated_at)
       VALUES (?, ?, ?, ?, 'embed-a', 'user', ?)`,
    );
    const words = ["Kuchen", "Schule", "Arzt", "Urlaub", "Garten", "Fahrrad", "Oma", "Katze", "Hund", "Auto"];
    const stored = random();
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const scope = i % 2 === 0 ? "family" : "user";
        const content = `${words[i % 10]} Notiz ${i} ${words[(i * 7) % 10]}`;
        insert.run(scope, anna, content, new Uint8Array((i === 0 ? stored : random()).buffer), i);
      }
    })();
    // With parts the sentence equals a stored memory, so its best clears PARTS_FROM and every part is searched.
    for (const parts of [0, MAX_PARTS]) {
      const times: number[] = [];
      for (let i = 0; i < 7; i++) {
        const vector = parts > 0 ? { ...query(stored), parts: Array.from({ length: parts }, random) } : query(random());
        const started = performance.now();
        searchMemoriesHybrid(db, anna, "Kuchen im Garten", vector);
        times.push(performance.now() - started);
      }
      const median = times.sort((a, b) => a - b)[3] as number;
      console.log(`hybrid search over 10,000 memories, ${parts} parts: median ${median.toFixed(1)} ms`);
      expect(median).toBeLessThan(150);
    }
  });
});
