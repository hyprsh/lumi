// The pure parts of the browser test page in public/, without a browser.
import { expect, test } from "bun:test";
import {
  canSendAudio,
  confirmOutcome,
  createPlaybackClock,
  createSseParser,
  median,
  memoryRow,
  nextMarks,
  newMemoryIds,
  outputTime,
  parseAudioFrame,
  safeHref,
  soundKind,
  shouldReattach,
  tonePlan,
  undoRequest,
  VOICES,
  voiceName,
  voiceOptions,
} from "../public/lib.js";

// The worklet module registers its processor on load; outside a browser these two globals stand in.
Object.assign(globalThis, { AudioWorkletProcessor: class {}, registerProcessor: () => {} });
const { createDownsampler, createFramer, floatToPcm16 } = await import("../public/audio-worklet.js");

test("float samples become 16-bit PCM, clamped", () => {
  expect([...floatToPcm16(new Float32Array([0, 1, -1, 0.5, -0.5, 2, -2]))]).toEqual([
    0, 32767, -32768, 16384, -16384, 32767, -32768,
  ]);
});

test("downsampling by an integer ratio averages each group of input samples", () => {
  const down = createDownsampler(48000, 16000);
  expect([...down(new Float32Array([0.3, 0.6, 0.9, -0.3, -0.3, -0.3]))].map((x) => +x.toFixed(6))).toEqual([0.6, -0.3]);
});

test("downsampling keeps its position across blocks and gives the exact rate over time", () => {
  const down = createDownsampler(44100, 16000);
  let out = 0;
  for (let i = 0; i < 345; i++) out += down(new Float32Array(128).fill(0.25)).length;
  // 345 blocks of 128 = 44160 input samples → 16021.7 output samples.
  expect(out).toBe(Math.floor((345 * 128 * 16000) / 44100));
  const block = createDownsampler(44100, 16000)(new Float32Array(441).fill(0.25));
  expect(block.length).toBe(160);
  expect(block.every((x) => Math.abs(x - 0.25) < 1e-6)).toBe(true);
});

test("the same rate passes samples through; upsampling the microphone is refused", () => {
  const same = createDownsampler(16000, 16000);
  expect([...same(new Float32Array([0.5, -0.5]))]).toEqual([0.5, -0.5]);
  expect(() => createDownsampler(8000, 16000)).toThrow();
});

test("the framer cuts PCM into frames of a fixed size and keeps the rest", () => {
  const frames: Int16Array[] = [];
  const push = createFramer(4, (frame: Int16Array) => frames.push(frame));
  push(new Int16Array([1, 2, 3]));
  expect(frames).toEqual([]);
  push(new Int16Array([4, 5, 6, 7, 8, 9]));
  expect(frames.map((f) => [...f])).toEqual([
    [1, 2, 3, 4],
    [5, 6, 7, 8],
  ]);
  push(new Int16Array([10, 11, 12]));
  expect(frames.map((f) => [...f])).toEqual([
    [1, 2, 3, 4],
    [5, 6, 7, 8],
    [9, 10, 11, 12],
  ]);
});

test("an audio frame from the server: 4-byte little-endian response number, then 16-bit PCM", () => {
  const buffer = new ArrayBuffer(4 + 6);
  const view = new DataView(buffer);
  view.setUint32(0, 4_000_000_000, true);
  view.setInt16(4, 32767, true);
  view.setInt16(6, -32768, true);
  view.setInt16(8, 0, true);
  const frame = parseAudioFrame(buffer);
  expect(frame.response).toBe(4_000_000_000);
  expect([...frame.samples]).toEqual([32767 / 32768, -1, 0]);
  expect(() => parseAudioFrame(new ArrayBuffer(3))).toThrow();
  expect(() => parseAudioFrame(new ArrayBuffer(7))).toThrow();
});

test("playback is scheduled without gaps, after a short lead when the queue ran dry", () => {
  const clock = createPlaybackClock(0.1);
  expect(clock.schedule(1, 10, 0.5)).toBe(10.1);
  expect(clock.schedule(1, 10.05, 0.5)).toBe(10.6); // queued behind the first
  expect(clock.end(1)).toBeCloseTo(11.1);
  // The queue ran dry at 11.1: the next chunk waits for the lead again.
  expect(clock.schedule(1, 12, 0.5)).toBe(12.1);
});

test("playedMs counts only audio that really played, also across a gap", () => {
  const clock = createPlaybackClock(0.1);
  clock.schedule(1, 0, 1); // 0.1 – 1.1
  clock.schedule(1, 0, 1); // 1.1 – 2.1
  clock.schedule(1, 3, 1); // 3.1 – 4.1
  expect(clock.playedMs(1, 0.05)).toBe(0);
  expect(clock.playedMs(1, 0.6)).toBeCloseTo(500);
  expect(clock.playedMs(1, 2.5)).toBeCloseTo(2000);
  expect(clock.playedMs(1, 3.6)).toBeCloseTo(2500);
  expect(clock.playedMs(1, 9)).toBeCloseTo(3000);
  expect(clock.playedMs(2, 9)).toBe(0);
});

test("a cancel drops the queue: the next response starts after the lead and replaces the old one", () => {
  const clock = createPlaybackClock(0.1);
  clock.schedule(1, 0, 5);
  expect(clock.cancel(1, 1.1)).toBeCloseTo(1000);
  expect(clock.cancel(1, 2)).toBeUndefined(); // once
  expect(clock.schedule(2, 1.2, 0.5)).toBeCloseTo(1.3);
  expect(clock.playedMs(1, 9)).toBe(0);
});

test("finished comes once, only after the output clock passed the last chunk, never for a cancelled response", () => {
  const clock = createPlaybackClock(0.1);
  clock.schedule(1, 0, 1); // 0.1 – 1.1
  expect(clock.finish(1, 1.0)).toBeUndefined(); // a stalled or slow clock: not yet heard
  expect(clock.finish(1, 1.1)).toBeCloseTo(1000);
  expect(clock.finish(1, 2)).toBeUndefined(); // response.end twice
  clock.schedule(2, 3, 1);
  expect(clock.cancel(2, 3.5)).toBeCloseTo(400);
  expect(clock.finish(2, 9)).toBeUndefined();
  // A response without audio finishes at once.
  expect(clock.finish(3, 0)).toBe(0);
});

test("a cancel that crosses the finished report still gets what was played", () => {
  const clock = createPlaybackClock(0.1);
  clock.schedule(1, 0, 1);
  expect(clock.finish(1, 1.2)).toBeCloseTo(1000);
  expect(clock.cancel(1, 1.3)).toBeCloseTo(1000);
});

test("the first chunk's start is known; a cancel during the jitter wait marks it cancelled", () => {
  const clock = createPlaybackClock(0.08);
  expect(clock.firstStart(1)).toBeUndefined();
  clock.schedule(1, 1, 0.5);
  clock.schedule(1, 1.01, 0.5);
  expect(clock.firstStart(1)).toBeCloseTo(1.08);
  expect(clock.isCancelled(1)).toBe(false);
  expect(clock.cancel(1, 1.05)).toBe(0);
  expect(clock.isCancelled(1)).toBe(true);
});

test("the output clock: the timestamp when it has one, else currentTime minus the output latency", () => {
  const ts = (contextTime: number) => () => ({ contextTime, performanceTime: 1 });
  expect(outputTime({ currentTime: 5, outputLatency: 0.05, getOutputTimestamp: ts(4.9) })).toBe(4.9);
  expect(outputTime({ currentTime: 5, outputLatency: 0.05, getOutputTimestamp: ts(0) })).toBeCloseTo(4.95);
  expect(outputTime({ currentTime: 5, baseLatency: 0.01 })).toBeCloseTo(4.99);
  expect(outputTime({ currentTime: 5 })).toBe(5);
});

test("audio leaves the page only when the session is ready, open and not muted", () => {
  const base = { ready: true, muted: false, closed: false, open: true };
  expect(canSendAudio(base)).toBe(true);
  expect(canSendAudio({ ...base, ready: false })).toBe(false);
  expect(canSendAudio({ ...base, muted: true })).toBe(false);
  expect(canSendAudio({ ...base, closed: true })).toBe(false);
  expect(canSendAudio({ ...base, open: false })).toBe(false);
});

test("reattach after a reload only if the stored user message is in the stored conversation", () => {
  const entry = { clientMessageId: "c1", conversationId: 4, userMessageId: 10 };
  const user = { id: 10, role: "user" };
  // Running (no answer yet), only a tool-round text, or finished (the POST replays): all attach.
  expect(shouldReattach(entry, [{ id: 9, role: "assistant" }, user])).toBe(true);
  expect(shouldReattach(entry, [user, { id: 11, role: "assistant" }])).toBe(true);
  expect(shouldReattach(entry, [user, { id: 12, role: "assistant" }, { id: 13, role: "user" }])).toBe(true);
  // The user message is not there, or the conversation is gone: drop the entry.
  expect(shouldReattach(entry, [{ id: 10, role: "assistant" }])).toBe(false);
  expect(shouldReattach(entry, [])).toBe(false);
  expect(shouldReattach(entry, undefined)).toBe(false);
});

test("a confirmation's outcome comes from the tool status", () => {
  expect(confirmOutcome("waiting")).toBeUndefined();
  expect(confirmOutcome("running")).toBe("approved");
  expect(confirmOutcome("done")).toBe("approved");
  expect(confirmOutcome("declined")).toBe("declined");
  expect(confirmOutcome("error")).toBe("failed");
});

test("the event-stream parser handles split chunks, CRLF, comments and several data lines", () => {
  const events: [string, string][] = [];
  const push = createSseParser((event: string, data: string) => events.push([event, data]));
  push('event: start\ndata: {"a":');
  push("1}\n\n: keepalive\n\nevent: delta\r\ndata: x\r\ndata: y\r\n\r\n");
  push("data: plain\n\n");
  // A CRLF split between two chunks is one line end, not an empty line.
  push("event: delta\r");
  push("\ndata: {}\r\n\r\n");
  expect(events).toEqual([
    ["start", '{"a":1}'],
    ["delta", "x\ny"],
    ["message", "plain"],
    ["delta", "{}"],
  ]);
});

test("only http and https URLs become links", () => {
  expect(safeHref("https://example.org/a?b=1")).toBe("https://example.org/a?b=1");
  expect(safeHref("http://example.org/")).toBe("http://example.org/");
  for (const url of ["javascript:alert(1)", "data:text/html,x", "JAVASCRIPT:x", "/relative", "nope", "ftp://x.org/"]) {
    expect(safeHref(url)).toBeUndefined();
  }
});

test("the median of a column ignores missing values", () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, undefined, 1, 2, 3])).toBe(2.5);
  expect(median([undefined])).toBeUndefined();
});

const memory = (id: number, extra = {}) => ({
  id,
  scope: "family",
  mine: true,
  content: `Fact ${id}`,
  tags: [],
  suggestedScope: null,
  updatedAt: "2026-12-18T10:00:00.000Z",
  ...extra,
});

test("a memory is new if its id was not in the last list; the first list marks nothing", () => {
  expect(newMemoryIds(undefined, [memory(1), memory(2)])).toEqual(new Set());
  const known = new Set([1, 2]);
  expect(newMemoryIds(known, [memory(3), memory(2), memory(1)])).toEqual(new Set([3]));
  // Edited (same id, other text and date) or deleted memories are not new.
  expect(newMemoryIds(known, [memory(2, { content: "changed", updatedAt: "2026-12-19T10:00:00.000Z" })])).toEqual(
    new Set(),
  );
});

test("a memory row has its text, scope label, tags, local date and the sharing hint", () => {
  const row = memoryRow(memory(7, { scope: "user", tags: ["pets", "home"], suggestedScope: "family" }));
  expect(row).toEqual({
    text: "Fact 7",
    scope: "Private",
    tags: ["pets", "home"],
    date: new Date("2026-12-18T10:00:00.000Z").toLocaleString(),
    suggestSharing: true,
  });
  expect(memoryRow(memory(8))).toMatchObject({ scope: "Family", suggestSharing: false });
});

test("voices show as capitalised words", () => {
  expect(voiceName("eve")).toBe("Eve");
  expect(voiceName("caro_davy")).toBe("Caro Davy");
});

test("the voice menu has the three chosen voices and shows an unknown stored voice as an extra option", () => {
  expect(VOICES).toEqual(["eve", "jane", "mary"]);
  expect(voiceOptions(null)).toEqual({ voices: VOICES, selected: "eve" });
  expect(voiceOptions("mary")).toEqual({ voices: VOICES, selected: "mary" });
  expect(voiceOptions("marius")).toEqual({ voices: [...VOICES, "marius"], selected: "marius" });
});

test("a new memory stays marked through later refreshes until its time is up", () => {
  let marks = nextMarks(new Map(), new Set([5]), 1000, 5000);
  expect([...marks.keys()]).toEqual([5]);
  // A second refresh a second later finds nothing new: the mark stays.
  marks = nextMarks(marks, new Set(), 2000, 5000);
  expect([...marks.keys()]).toEqual([5]);
  // Another memory arrives; the first keeps its own expiry.
  marks = nextMarks(marks, new Set([6]), 3000, 5000);
  expect(marks).toEqual(
    new Map([
      [5, 6000],
      [6, 8000],
    ]),
  );
  marks = nextMarks(marks, new Set(), 6000, 5000);
  expect([...marks.keys()]).toEqual([6]);
  expect(nextMarks(marks, new Set(), 8000, 5000).size).toBe(0);
});

test("a memory event is a save sound unless it deleted, for every action the event can carry", () => {
  for (const action of ["saved", "updated", "shared"]) expect(soundKind({ action })).toBe("saved");
  expect(soundKind({ action: "deleted" })).toBe("removed");
  expect(soundKind({ action: "something-new" })).toBeUndefined();
  expect(tonePlan(undefined)).toEqual([]);
});

test("the tone plan: two short tones, rising to save and falling to remove, quiet and faded", () => {
  for (const [kind, rising] of [
    ["saved", true],
    ["removed", false],
  ] as const) {
    const plan = tonePlan(kind);
    expect(plan).toHaveLength(2);
    const [first, second] = plan as [(typeof plan)[number], (typeof plan)[number]];
    expect(second.freq > first.freq).toBe(rising);
    expect(second.start).toBeGreaterThanOrEqual(first.start + first.duration);
    expect(second.start + second.duration).toBeLessThan(0.2);
    for (const tone of plan) {
      expect(tone.gain).toBeGreaterThan(0);
      expect(tone.gain).toBeLessThanOrEqual(0.15);
      expect(tone.fade).toBeGreaterThan(0);
      expect(tone.fade * 2).toBeLessThanOrEqual(tone.duration);
    }
  }
});

test("Undo of a memory event: a save is deleted, an update gets its earlier text back, nothing else has an Undo", () => {
  const updatedAt = "2027-01-15T08:00:00.000Z";
  const memory = { id: 7, content: "Neu", previousContent: "Alt", updatedAt };
  expect(undoRequest({ action: "saved", memory })).toEqual({
    method: "DELETE",
    path: "/api/memories/7?ifUpdatedAt=2027-01-15T08%3A00%3A00.000Z",
  });
  expect(undoRequest({ action: "updated", memory })).toEqual({
    method: "PATCH",
    path: "/api/memories/7",
    body: { content: "Alt", ifUpdatedAt: updatedAt },
  });
  expect(undoRequest({ action: "updated", memory: { ...memory, previousContent: null } })).toBeUndefined();
  expect(undoRequest({ action: "shared", memory })).toBeUndefined();
  expect(undoRequest({ action: "deleted", memory: { id: 7 } })).toBeUndefined();
});
