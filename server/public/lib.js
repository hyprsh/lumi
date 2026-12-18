// The pure parts of the test page, so a Bun test can check them without a browser.

/**
 * A binary speech frame of the voice socket: 4-byte little-endian response number, then mono 16-bit PCM.
 * @param {ArrayBuffer} buffer
 */
export function parseAudioFrame(buffer) {
  if (buffer.byteLength < 4 || buffer.byteLength % 2 !== 0) throw new Error("Malformed audio frame");
  const view = new DataView(buffer);
  const samples = new Float32Array((buffer.byteLength - 4) / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(4 + i * 2, true) / 0x8000;
  return { response: view.getUint32(0, true), samples };
}

/**
 * The playback clock, in seconds of the AudioContext. Chunks play one after another without gaps; when the queue has
 * run dry, the next chunk starts `lead` seconds from now (the jitter buffer). It knows what the current response has
 * played until the next response starts, and reports each response as finished or cancelled at most once.
 * @param {number} lead
 */
export function createPlaybackClock(lead) {
  let queueEnd = 0;
  const chunks = new Map(); // response → [{ start, duration }]
  const reported = new Set(); // responses already reported finished or cancelled
  const cancelled = new Set();
  const playedMs = (response, at) => {
    let played = 0;
    for (const { start, duration } of chunks.get(response) ?? []) {
      played += Math.min(Math.max(at - start, 0), duration);
    }
    return played * 1000;
  };
  /** When the response's last scheduled chunk ends, or undefined. */
  const end = (response) => {
    const last = chunks.get(response)?.at(-1);
    return last && last.start + last.duration;
  };
  return {
    /** Schedules `duration` seconds of a response at context time `now`. Returns when it starts. */
    schedule(response, now, duration) {
      // A new response replaces the old ones: only one plays at a time.
      for (const other of chunks.keys()) if (other !== response) chunks.delete(other);
      const start = queueEnd > now ? queueEnd : now + lead;
      queueEnd = start + duration;
      if (!chunks.has(response)) chunks.set(response, []);
      chunks.get(response).push({ start, duration });
      return start;
    },
    /** Milliseconds of the response that had played by context time `at`. */
    playedMs,
    end,
    /** When the response's first chunk starts, or undefined. */
    firstStart: (response) => chunks.get(response)?.[0]?.start,
    isCancelled: (response) => cancelled.has(response),
    /**
     * After `response.end`: what the response played, once the output clock `at` passed its last chunk. Undefined if
     * it has not yet, if it was cancelled, or if it was reported already.
     */
    finish(response, at) {
      if (reported.has(response) || at < (end(response) ?? -Infinity)) return undefined;
      reported.add(response);
      return playedMs(response, at);
    },
    /** Drops the queue (the caller stops the sources). Returns what the response had played by `at`, once. */
    cancel(response, at) {
      queueEnd = 0;
      if (cancelled.has(response)) return undefined;
      cancelled.add(response);
      reported.add(response);
      return playedMs(response, at);
    },
  };
}

/**
 * The context time now leaving the speaker. Some Safari versions have no output timestamp or report 0: then the
 * current time minus the output latency.
 */
export function outputTime(context) {
  const contextTime = context.getOutputTimestamp?.().contextTime;
  if (contextTime) return contextTime;
  return context.currentTime - (context.outputLatency ?? context.baseLatency ?? 0);
}

/** Whether a microphone frame may leave the page. Muted means nothing is sent at all. */
export function canSendAudio({ ready, muted, closed, open }) {
  return ready && !muted && !closed && open;
}

/**
 * After a reload: attach to the stored reply only if its user message is in the stored conversation's history. The
 * server then attaches or replays; in every other case the entry is dropped.
 * @param {{ userMessageId: number }} entry
 * @param {{ id: number; role: string }[] | undefined} messages the history, undefined if the conversation is gone
 */
export function shouldReattach(entry, messages) {
  return messages?.some((m) => m.id === entry.userMessageId && m.role === "user") ?? false;
}

/**
 * What a `tool` status says about the confirmation of that call: undefined while it waits.
 * @param {string} status
 */
export function confirmOutcome(status) {
  return { running: "approved", done: "approved", declined: "declined", error: "failed" }[status];
}

/**
 * Parses a `text/event-stream` body pushed in text chunks, calling `onEvent(event, data)` per event.
 * @param {(event: string, data: string) => void} onEvent
 * @returns {(text: string) => void}
 */
export function createSseParser(onEvent) {
  let buffer = "";
  let event = "";
  let data = [];
  return (text) => {
    buffer += text;
    // A trailing CR may be the first half of a CRLF: keep it until the next chunk.
    const held = buffer.endsWith("\r") ? "\r" : "";
    const lines = buffer.slice(0, buffer.length - held.length).split(/\r\n|\r|\n/);
    buffer = (lines.pop() ?? "") + held;
    for (const line of lines) {
      if (line === "") {
        if (data.length > 0) onEvent(event || "message", data.join("\n"));
        event = "";
        data = [];
      } else if (line.startsWith(":")) {
        continue;
      } else {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
    }
  };
}

/**
 * The URL if it may become a link: http and https only.
 * @param {string} url
 * @returns {string | undefined}
 */
export function safeHref(url) {
  if (!URL.canParse(url)) return undefined;
  const { protocol } = new URL(url);
  return protocol === "http:" || protocol === "https:" ? url : undefined;
}

/**
 * The median of the numbers in `values`, ignoring missing ones.
 * @param {(number | undefined)[]} values
 * @returns {number | undefined}
 */
export function median(values) {
  const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// The three Pocket TTS voices the owner chose; the worker knows names only.
export const VOICES = ["eve", "jane", "mary"];
export const DEFAULT_VOICE = "eve";

/** "caro_davy" → "Caro Davy". */
export function voiceName(id) {
  return id
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * The menu: the fixed voices, plus the stored one at the end if it is none of them, so the menu never lies.
 * @param {string | null} stored `voice` of GET /api/me; null means the default
 */
export function voiceOptions(stored) {
  const selected = stored ?? DEFAULT_VOICE;
  return { voices: VOICES.includes(selected) ? VOICES : [...VOICES, selected], selected };
}

/**
 * The ids in `memories` that were not in `known`, the ids of the last list. Without a last list (the first load)
 * nothing is new; an edited memory keeps its id and is not new.
 * @param {Set<number> | undefined} known
 * @param {{ id: number }[]} memories
 */
export function newMemoryIds(known, memories) {
  return new Set(known ? memories.filter((m) => !known.has(m.id)).map((m) => m.id) : []);
}

/**
 * The request that undoes a live `memory` event: a save is deleted, an update gets its earlier text back. Deletes and
 * shares have no Undo. `ifUpdatedAt` makes the server refuse if the memory was changed or shared since the event.
 * @param {{ action: string, memory: { id: number, updatedAt?: string, previousContent?: string | null } }} event
 */
export function undoRequest({ action, memory }) {
  const path = `/api/memories/${memory.id}`;
  const ifUpdatedAt = memory.updatedAt;
  if (action === "saved") return { method: "DELETE", path: `${path}?ifUpdatedAt=${encodeURIComponent(ifUpdatedAt)}` };
  if (action === "updated" && typeof memory.previousContent === "string") {
    return { method: "PATCH", path, body: { content: memory.previousContent, ifUpdatedAt } };
  }
  return undefined;
}

/** What a memory row shows. `scope` "user" is the caller's private memory. */
export function memoryRow(memory) {
  return {
    text: memory.content,
    scope: memory.scope === "family" ? "Family" : "Private",
    tags: memory.tags,
    date: new Date(memory.updatedAt).toLocaleString(),
    suggestSharing: memory.suggestedScope === "family",
  };
}

/**
 * The marks of new memories: id → time the mark ends. Keeps the marks still running at `now` and adds `fresh`.
 * @param {Map<number, number>} marks
 * @param {Set<number>} fresh
 */
export function nextMarks(marks, fresh, now, ttl) {
  const next = new Map([...marks].filter(([, end]) => end > now));
  for (const id of fresh) next.set(id, now + ttl);
  return next;
}

/**
 * Which sound a `memory` event gets: "removed" for a deleted memory, else "saved" (added, changed or shared).
 * @param {{ action: string }} event
 */
export function soundKind(event) {
  if (event.action === "deleted") return "removed";
  // An action this page does not know stays silent: the sound is proof, so it must not guess.
  return ["saved", "updated", "shared"].includes(event.action) ? "saved" : undefined;
}

/**
 * The tones of a sound, in seconds from its start: two short tones, rising for "saved" and falling for "removed".
 * Quiet (peak gain 0.15), with `fade` seconds in and out so it never clicks.
 * @param {"saved" | "removed" | undefined} kind
 * @returns {{ freq: number, start: number, duration: number, gain: number, fade: number }[]}
 */
export function tonePlan(kind) {
  if (!kind) return [];
  const [a, b] = kind === "saved" ? [660, 880] : [880, 660];
  /** @type {(freq: number, start: number) => { freq: number, start: number, duration: number, gain: number, fade: number }} */
  const tone = (freq, start) => ({ freq, start, duration: 0.07, gain: 0.15, fade: 0.01 });
  return [tone(a, 0), tone(b, 0.08)];
}
