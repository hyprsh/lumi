import { expect, test } from "bun:test";
import { readMemorySet } from "../eval/memory-set.ts";
import { hasWord } from "../eval/words.ts";

test("every changed question names words of its current and of its outdated memory", async () => {
  const set = await readMemorySet();
  const text = (id: string) => set.memories.find((memory) => memory.id === id)?.content ?? "";
  const changed = set.context.filter((question) => question.kind === "changed");
  expect(changed).toHaveLength(10);
  for (const question of changed) {
    const [needs] = question.needs;
    const [absent] = question.absent ?? [];
    expect(question.current?.length).toBeGreaterThan(0);
    expect(question.old?.length).toBeGreaterThan(0);
    expect(hasWord(text(needs ?? ""), question.current ?? [])).toBe(true);
    expect(hasWord(text(absent ?? ""), question.old ?? [])).toBe(true);
  }
});

test("in every changed pair the current memory was saved after the outdated one", async () => {
  const set = await readMemorySet();
  const saved = (id: string) => Date.parse(set.memories.find((memory) => memory.id === id)?.saved ?? "2026-12-18");
  for (const question of set.context.filter((question) => question.kind === "changed")) {
    expect(saved(question.needs[0] ?? "")).toBeGreaterThan(saved(question.absent?.[0] ?? ""));
  }
});
