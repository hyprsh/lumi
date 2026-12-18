// Voice sessions: the device socket of docs/api.md ("Voice socket"), each driving one worker socket. A spoken turn is
// a chat turn (chat.ts) whose text is cut into sentences, spoken by the worker and streamed to the device.
import type { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { RuleError, onRevoke } from "./auth.ts";
import type { createChat, Subscriber } from "./chat.ts";
import type { Usage } from "./llm.ts";
import { createSplitter, prepareForSpeech, sentenceLanguage, yesOrNo } from "./speech-text.ts";
import { spell } from "./swiss.ts";
import {
  NotFoundError,
  createConversation,
  cutAnswer,
  deleteLastAnswer,
  getConversation,
  isNewestUserMessage,
  type User,
} from "./store.ts";

type Chat = ReturnType<typeof createChat>;
type Lang = "de" | "en";
type State = "listening" | "thinking" | "speaking" | "confirming";

export type VoiceOptions = {
  /** The worker socket, `LUMI_VOICE_URL`. */
  url: string;
  /** How long to wait for the device's `playback` after a cancel. */
  playbackMs?: number;
  /** Only for tests: the pause before the waiting sentence, `WAIT_SENTENCE_MS` otherwise. */
  waitSentenceMs?: number;
};
export type VoiceData = {
  user: User;
  conversationId?: number;
  unregister: () => void;
  /** Set once the socket is open; a revocation before that closes it at open. */
  close?: () => void;
  revoked: boolean;
  session?: { audio: (data: Uint8Array) => void; text: (text: string) => void; stop: () => void };
};

// Spoken when `WAIT_SENTENCE_MS` after the turn's first slow tool started nothing was spoken or queued. Not stored.
// A filler helped at 4 s and gave nothing at 1.5 s (arXiv 2507.22352); to be settled by ear.
const WAIT_SENTENCE_MS = 2_500;
const ONE_MOMENT = { de: "Ich schaue kurz nach.", en: "Let me check." };
// For a question that speech would shorten (a link, an emoji): only the screen can show all of it (#128).
const ON_SCREEN = { de: "Bitte bestätige das auf dem Bildschirm.", en: "Please confirm that on the screen." };
const SLOW_TOOLS = new Set(["web_search", "web_fetch"]);
// After this, words that follow a dropped reply are a new message: the user has moved on.
const CONTINUE_MS = 10_000;
// Without the device's final playback report, a turn ends this long after its audio should have finished.
const PLAYBACK_GRACE_MS = 1_000;

/** A sentence sent to the worker. `end` is where it ends in the reply's text; none for text that is not stored. */
type Segment = { end?: number; durationMs?: number; audio?: boolean };
/** One spoken turn: a chat reply, and the response number its audio carries. */
type Turn = {
  number: number;
  responseId?: string;
  userMessageId?: number;
  /** All text the reply streamed. */
  text: string;
  /** Where the last sentence found in `text` ended. */
  cursor: number;
  splitter: ReturnType<typeof createSplitter>;
  /** Segments of the current response number, by segment number. */
  segments: Segment[];
  /** `segment.done` received for the current number; they come in order. */
  segmentsDone: number;
  /** When the first audio frame of the current number reached the device. */
  audioAt?: number;
  /** When the device will have played all audio sent so far, estimated as it plays: in order, without gaps. */
  playEnd: number;
  /** Something reached the user: audio, or a question asked. Speech after that is an interruption. */
  spoken: boolean;
  replyDone: boolean;
  /** The final answer chat stored, null if none. */
  messageId?: number | null;
  /** `response.end` was sent. */
  ended: boolean;
  /** The user said something else to a question: nothing more of this reply is spoken. */
  silent: boolean;
  /**
   * The open question: its segment, and when its first audio reached the device. `screenOnly` if it could not be
   * spoken: it counts as asked when it came, and a spoken yes approves nothing.
   */
  question?: { id: string; segment: number; audioAt?: number; screenOnly?: boolean };
  /** The language of the waiting sentence: that of the words just spoken (the recogniser does not report one). */
  waitLang: Lang;
  /** The one waiting sentence of this turn, set by its first slow tool; reply text, a question and the turn's end clear it. */
  waitTimer?: Timer;
  started: number;
  times: Record<string, number>;
  usage?: Usage;
};

export function createVoice(db: Database, chat: Chat, options: VoiceOptions & { clock: () => number }) {
  const { url, playbackMs = 500, waitSentenceMs = WAIT_SENTENCE_MS, clock } = options;
  const sessions = new Map<number, { conversationId: number; holds: () => boolean; stop: () => void }>();
  const activeTurns = new Set<Turn>();

  function open(ws: ServerWebSocket<VoiceData>) {
    const { user } = ws.data;
    if (ws.data.revoked) return ws.close(1008, "revoked");
    sessions.get(user.id)?.stop(); // one session per user
    const conversationId = ws.data.conversationId ?? createConversation(db, user.id, undefined, clock()).id;
    const lang: Lang = user.locale.startsWith("de") ? "de" : "en";
    let state: State = "listening";
    let ready = false;
    let outputRate = 24_000;
    let muted = false;
    let stopped = false;
    let nextNumber = 1;
    let turn: Turn | undefined;
    /** When the worker last reported the start of an utterance. */
    let speechStartedAt = 0;
    /** The user message to add to after a reply was dropped in `thinking`. */
    let continuation: { userMessageId: number; at: number } | undefined;
    /** A transcript waiting for the declined reply to end. */
    let queued: { text: string; lang?: string } | undefined;
    /** An interrupted turn waiting for the device to say how much it played, and a transcript waiting for that. */
    let pending: { turn: Turn; timer?: Timer; next?: { text: string; lang?: string } } | undefined;

    const send = (message: object) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    const setState = (next: State) => {
      state = next;
      send({ type: "state", state });
    };
    const worker = new WebSocket(url);
    worker.binaryType = "arraybuffer";
    const toWorker = (message: object) => {
      if (worker.readyState === WebSocket.OPEN) worker.send(JSON.stringify(message));
    };

    const fail = () => {
      send({ type: "error", code: "voice_unavailable", message: "The voice worker is not available", fatal: true });
      ws.close(1011, "voice unavailable");
      stop();
    };

    worker.addEventListener("open", () => toWorker({ type: "start", lang, ...(user.voice && { voice: user.voice }) }));
    worker.addEventListener("close", () => {
      if (!stopped) fail();
    });
    worker.addEventListener("message", (event) => {
      if (stopped) return;
      if (typeof event.data !== "string") return workerAudio(event.data as ArrayBuffer);
      const message = JSON.parse(event.data) as { type: string; [key: string]: unknown };
      if (!ready) {
        if (message.type !== "ready") return fail();
        ready = true;
        outputRate = message.outputSampleRate as number;
        send({ type: "ready", conversationId, outputSampleRate: outputRate });
        return setState("listening");
      }
      switch (message.type) {
        case "speech.started":
          speechStartedAt = performance.now();
          return send({ type: "speech.started" });
        case "speech.stopped":
          return send({ type: "speech.stopped" });
        case "speech.sustained":
          return interrupt();
        case "transcript":
          return heard(String(message.text), typeof message.lang === "string" ? message.lang : undefined);
        case "segment.done": {
          const t = current(message.response);
          const segment = t?.segments[message.segment as number];
          if (!t || !segment) return;
          segment.durationMs = message.durationMs as number;
          t.segmentsDone++;
          return;
        }
        case "speak.done":
          return speakDone(message.response);
        case "error":
          // Only a fixed line: an error text could hold what was said.
          return console.error("voice worker reported an error");
      }
    });
    chat.warm(user, conversationId, clock());

    /** The current turn if `response` is its number and it is still being spoken. */
    const current = (response: unknown) =>
      turn && turn.number === response && !turn.silent && !turn.ended ? turn : undefined;

    function workerAudio(data: ArrayBuffer) {
      const t = current(new DataView(data).getUint32(0, true));
      if (!t) return;
      if (state === "thinking") setState("speaking");
      // Only audio the socket took counts as heard: 0 means Bun dropped the message.
      if (ws.sendBinary(new Uint8Array(data)) === 0) return;
      const now = performance.now();
      const ms = ((data.byteLength - 4) / 2 / outputRate) * 1000;
      t.playEnd = Math.max(t.playEnd, now) + ms;
      const segment = t.segments[t.segmentsDone];
      if (segment) segment.audio = true;
      if (t.audioAt === undefined) {
        t.audioAt = now;
        t.spoken = true;
        t.times.firstAudioMs ??= now - t.started;
      }
      // Frames come in segment order: once the segments before the question are done, this is the question.
      if (t.question && t.question.audioAt === undefined && t.segmentsDone >= t.question.segment) {
        t.question.audioAt = now;
      }
    }

    /** Speaks one piece of text. `end` is where it ends in the reply's text, if it belongs to it. Returns its segment. */
    function say(t: Turn, written: string, end?: number) {
      // Reply text already is without ß for a de-CH user; questions and fixed sentences become so here.
      const text = spell(user, written);
      const sentenceLang = sentenceLanguage(text, lang);
      const spoken = prepareForSpeech(text, sentenceLang, user.locale);
      if (!spoken) return undefined;
      const segment = t.segments.push({ end }) - 1;
      toWorker({ type: "speak", response: t.number, segment, text: spoken, lang: sentenceLang });
      send({ type: "response.text", response: t.number, text });
      t.times.firstSentenceMs ??= performance.now() - t.started;
      return segment;
    }

    function sentences(t: Turn, found: string[]) {
      if (t.silent) return;
      for (const sentence of found) {
        t.cursor = t.text.indexOf(sentence, t.cursor) + sentence.length;
        say(t, sentence, t.cursor);
      }
    }

    function startTurn(text: string, transcriptLang: string | undefined) {
      const t: Turn = {
        number: nextNumber++,
        text: "",
        cursor: 0,
        splitter: createSplitter(),
        segments: [],
        segmentsDone: 0,
        playEnd: 0,
        spoken: false,
        replyDone: false,
        ended: false,
        silent: false,
        waitLang: sentenceLanguage(text, lang),
        started: performance.now(),
        times: {},
      };
      const subscriber: Subscriber = {
        send: (event, data) => replyEvent(t, event, data as Record<string, unknown>),
        close: () => {},
        usage: (usage) => (t.usage ??= usage),
      };
      // Add to the earlier message only if nothing else came into the conversation since, and not much later.
      const before = continuation;
      continuation = undefined;
      const extend =
        before !== undefined &&
        clock() - before.at <= CONTINUE_MS &&
        isNewestUserMessage(db, user.id, before.userMessageId);
      try {
        const started = extend
          ? chat.extend(user, conversationId, before.userMessageId, text, subscriber)
          : chat.speak(user, conversationId, text, transcriptLang, subscriber, clock());
        t.responseId = started.responseId;
        t.userMessageId = started.userMessageId;
      } catch (error) {
        if (error instanceof RuleError) {
          return send({ type: "error", code: error.code, message: error.message, fatal: false });
        }
        if (error instanceof NotFoundError) {
          send({ type: "error", code: "not_found", message: "The conversation is gone", fatal: true });
          ws.close(1011, "not found");
          return stop();
        }
        throw error;
      }
      t.times.replyMs = performance.now() - t.started;
      turn = t;
      activeTurns.add(t);
      send({ type: "response.start", response: t.number });
      setState("thinking");
    }

    function replyEvent(t: Turn, event: string, data: Record<string, unknown>) {
      if (event === "done" || event === "error") {
        t.replyDone = true;
        t.messageId = event === "done" ? (data.messageId as number | null) : null;
      }
      if (t !== turn) return; // stopped already
      switch (event) {
        case "delta":
          t.times.firstTokenMs ??= performance.now() - t.started;
          clearTimeout(t.waitTimer); // the answer is being written, also when a short first sentence still waits
          t.text += data.text as string;
          return sentences(t, t.splitter.push(data.text as string));
        case "tool":
          send({ type: "tool", ...data });
          sentences(t, t.splitter.flush());
          if (state === "confirming" && data.status !== "waiting") setState("thinking");
          if (data.status === "running" && SLOW_TOOLS.has(data.name as string) && !t.spoken && !t.segments.length) {
            t.waitTimer ??= setTimeout(() => say(t, ONE_MOMENT[t.waitLang]), waitSentenceMs);
          }
          return;
        case "confirm": {
          const id = data.confirmationId as string;
          // The user already went on to something else: the round's other questions are declined unasked.
          if (t.silent) return void chat.answer(user.id, id, "none");
          send({ type: "confirm", ...data });
          clearTimeout(t.waitTimer);
          t.spoken = true;
          setState("confirming");
          const question = chat.question(user.id, id, lang);
          if (!question) {
            say(t, ON_SCREEN[lang]);
            t.question = { id, segment: t.segments.length, audioAt: performance.now(), screenOnly: true };
            return;
          }
          const segment = say(t, question);
          t.question = { id, segment: segment ?? t.segments.length };
          return;
        }
        case "memory":
        case "sources":
          return send({ type: event, ...data });
        case "error":
          send({ type: "error", code: data.code, message: data.message, fatal: false });
          return replyEnded(t);
        case "done":
          return replyEnded(t);
      }
    }

    function replyEnded(t: Turn) {
      if (t.silent) {
        // The fixed closing sentence of the decline was never spoken, so it is not kept; the tool result stays.
        if (t.messageId) deleteLastAnswer(db, user.id, t.messageId);
        endTurn(t, "declined");
        const next = queued;
        queued = undefined;
        if (next) startTurn(next.text, next.lang);
        return;
      }
      sentences(t, t.splitter.flush());
      if (t.segments.length > 0) return toWorker({ type: "speak.end", response: t.number });
      t.ended = true;
      send({ type: "response.end", response: t.number });
      endTurn(t, "finished");
    }

    function speakDone(response: unknown) {
      const t = current(response);
      if (!t) return;
      t.ended = true;
      send({ type: "response.end", response: t.number });
      if (t.audioAt === undefined) return endTurn(t, "finished");
      const wait = t.playEnd + PLAYBACK_GRACE_MS - performance.now();
      // A turn that ended otherwise meanwhile is ignored by endTurn.
      setTimeout(() => endTurn(t, "finished"), Math.max(0, wait));
    }

    function endTurn(t: Turn, how: string) {
      if (!activeTurns.delete(t)) return;
      clearTimeout(t.waitTimer);
      if (turn === t) {
        turn = undefined;
        if (state !== "listening") setState("listening");
      }
      const ms = (name: string) => (t.times[name] === undefined ? "none" : Math.round(t.times[name]));
      const { promptTokens = "none", cachedTokens = "none" } = t.usage ?? {};
      console.log(
        `voice turn ${t.responseId ?? "none"} ${how} replyMs=${ms("replyMs")} firstTokenMs=${ms("firstTokenMs")} ` +
          `firstSentenceMs=${ms("firstSentenceMs")} firstAudioMs=${ms("firstAudioMs")} ` +
          `endMs=${Math.round(performance.now() - t.started)} promptTokens=${promptTokens} cachedTokens=${cachedTokens}`,
      );
    }

    /** Stops the audio of the turn's current number on the device and in the worker. */
    function stopAudio(t: Turn) {
      send({ type: "speech.cancel", response: t.number });
      toWorker({ type: "cancel", response: t.number });
    }

    /** `speech.sustained`: the user talks. */
    function interrupt() {
      const t = turn;
      if (!t || t.silent) return;
      if (state === "confirming") {
        // The question was asked and the answer counts: only its audio stops, and what follows gets a new number.
        stopAudio(t);
        t.number = nextNumber++;
        t.segments = [];
        t.segmentsDone = 0;
        t.playEnd = 0;
        t.audioAt = undefined;
        send({ type: "response.start", response: t.number });
        return;
      }
      if (state !== "thinking" && state !== "speaking") return;
      stopAudio(t);
      turn = undefined;
      setState("listening");
      if (!t.replyDone && t.responseId) chat.cancel(user.id, t.responseId);
      if (!t.spoken) {
        // The turn ended too early: the reply is dropped and the next words go into the same user message.
        if (t.messageId && deleteLastAnswer(db, user.id, t.messageId) && t.userMessageId) {
          continuation = { userMessageId: t.userMessageId, at: clock() };
        }
        return endTurn(t, "dropped");
      }
      pending = { turn: t, timer: setTimeout(() => storeHeard(), playbackMs) };
      endTurn(t, "cancelled");
    }

    /**
     * Stores the interrupted answer as far as it was heard: the sentences that had started playing by `playedMs`, or
     * without it the sentences whose audio was sent completely. Then a transcript that waited for this is handled.
     */
    function storeHeard(playedMs?: number) {
      if (!pending) return;
      const { turn: t, timer, next } = pending;
      pending = undefined;
      clearTimeout(timer);
      if (t.messageId) {
        let heardTo = 0;
        let start = 0;
        for (const segment of t.segments) {
          // A sentence counts as started only if some of its audio reached the device.
          if (!segment.audio || (playedMs === undefined ? segment.durationMs === undefined : start >= playedMs)) break;
          if (segment.end !== undefined) heardTo = segment.end;
          if (segment.durationMs === undefined) break;
          start += segment.durationMs;
        }
        // Counted on the text as it is stored (NFC), from its end.
        const unheard = t.text.normalize("NFC").length - t.text.slice(0, heardTo).normalize("NFC").length;
        cutAnswer(db, user.id, t.messageId, unheard);
      }
      if (next && !stopped) heard(next.text, next.lang);
    }

    /** A final transcript from the worker. */
    function heard(recognised: string, transcriptLang: string | undefined) {
      // The recogniser writes ß itself: a de-CH user's words are shown, stored and answered with ss.
      const text = spell(user, recognised);
      if (!/\p{L}/u.test(text)) return;
      const t = turn;
      if (state === "confirming" && t?.question) {
        // An answer only from an utterance that began after the question was heard. Once answered, the state is no
        // longer `confirming`, so one answer answers one question.
        const question = t.question;
        const isAnswer = question.audioAt !== undefined && speechStartedAt > question.audioAt;
        const answer = isAnswer ? yesOrNo(text) : "other";
        send({ type: "transcript", text, final: true, ...(transcriptLang && { lang: transcriptLang }) });
        // Only the tap can say yes to what was not spoken: the sentence again, and the question stays.
        if (question.screenOnly && answer === "yes") return void say(t, ON_SCREEN[lang]);
        if (answer === "other") {
          // Something else declines, silently, and becomes the next turn once this reply has ended.
          stopAudio(t);
          t.silent = true;
          queued = { text, lang: transcriptLang };
        }
        setState("thinking");
        chat.answer(user.id, question.id, answer === "other" ? "none" : answer);
        return;
      }
      if (state !== "listening") return;
      if (pending) {
        // Wait for the device's report, or the deadline, so the interrupted answer is stored first.
        // Several transcripts in that time are one turn, in order.
        pending.next = pending.next
          ? { text: `${pending.next.text} ${text}`, lang: pending.next.lang ?? transcriptLang }
          : { text, lang: transcriptLang };
        return;
      }
      send({ type: "transcript", text, final: true, ...(transcriptLang && { lang: transcriptLang }) });
      startTurn(text, transcriptLang);
    }

    function playback(response: number, playedMs: number, finished: boolean) {
      if (pending?.turn.number === response) return storeHeard(playedMs);
      if (finished && turn?.number === response && turn.ended) endTurn(turn, "finished");
    }

    function text(raw: string) {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        message = {};
      }
      const bad = () => send({ type: "error", code: "bad_request", message: "Invalid message", fatal: false });
      if (typeof message !== "object" || message === null) return bad();
      switch (message.type) {
        case "mute":
          if (typeof message.muted !== "boolean") return bad();
          muted = message.muted;
          return;
        case "playback": {
          const { response, playedMs, finished } = message;
          const validMs = typeof playedMs === "number" && Number.isFinite(playedMs) && playedMs >= 0;
          if (!Number.isSafeInteger(response) || !validMs || typeof finished !== "boolean") return bad();
          return playback(response as number, playedMs, finished);
        }
        case "confirm":
          if (typeof message.confirmationId !== "string" || typeof message.approve !== "boolean") return bad();
          if (!chat.answer(user.id, message.confirmationId, message.approve ? "yes" : "no")) {
            send({ type: "error", code: "not_found", message: "No such confirmation", fatal: false });
          }
          return;
        case "end":
          return ws.close(1000);
        default:
          return bad();
      }
    }

    function audio(data: Uint8Array) {
      if (ready && !muted && worker.readyState === WebSocket.OPEN) worker.send(data);
    }

    /** Ends the session: a running reply is cancelled and stored as far as it was heard. Always frees everything. */
    function stop() {
      if (stopped) return;
      stopped = true;
      const t = turn;
      turn = undefined;
      queued = undefined;
      try {
        storeHeard();
        if (t) {
          if (!t.replyDone && t.responseId) chat.cancel(user.id, t.responseId);
          pending = { turn: t };
          storeHeard();
        }
      } finally {
        if (t) endTurn(t, "closed");
        if (sessions.get(user.id) === session) sessions.delete(user.id);
        ws.data.unregister();
        worker.close();
        if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      }
    }

    const session = {
      conversationId,
      /** The conversation is still busy with a voice answer: generating, playing, or waiting for what was heard. */
      holds: () => turn !== undefined || pending !== undefined,
      audio,
      text,
      stop,
    };
    sessions.set(user.id, session);
    ws.data.session = session;
  }

  /** Answers the upgrade of `GET /api/voice` for an authenticated user. */
  function upgrade(req: Request, server: Bun.Server<VoiceData>, user: User, deviceId: number): Response | undefined {
    const param = new URL(req.url).searchParams.get("conversationId");
    let conversationId: number | undefined;
    if (param !== null) {
      conversationId = Number(param);
      if (!/^[1-9]\d*$/.test(param) || !getConversation(db, user.id, conversationId)) throw new NotFoundError();
    }
    // Registered at the upgrade, so a revocation between upgrade and open is not missed.
    const data: VoiceData = { user, conversationId, revoked: false, unregister: () => {} };
    data.unregister = onRevoke(deviceId, () => {
      data.revoked = true;
      data.close?.();
    });
    if (!server.upgrade(req, { data })) {
      data.unregister();
      return Response.json({ error: { code: "bad_request", message: "Expected a WebSocket" } }, { status: 400 });
    }
    return undefined;
  }

  const websocket: Bun.WebSocketHandler<VoiceData> = {
    open(ws) {
      ws.data.close = () => ws.close(1008, "revoked");
      open(ws);
    },
    message(ws, message) {
      if (typeof message === "string") ws.data.session?.text(message);
      else ws.data.session?.audio(message);
    },
    close(ws) {
      if (ws.data.session) ws.data.session.stop();
      else ws.data.unregister();
    },
  };

  /** True while the user's voice session in this conversation is busy with an answer. */
  const holds = (userId: number, conversationId: number) => {
    const session = sessions.get(userId);
    return session !== undefined && session.conversationId === conversationId && session.holds();
  };

  return { upgrade, websocket, holds, busy: () => activeTurns.size > 0 };
}
