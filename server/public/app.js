// The browser test page: pairing, text chat and voice against the API of docs/api.md. A tool for development.
// It stores only the device name in localStorage, and the id of a running reply in sessionStorage to attach again.
import {
  canSendAudio,
  confirmOutcome,
  createPlaybackClock,
  createSseParser,
  median,
  memoryRow,
  newMemoryIds,
  nextMarks,
  outputTime,
  parseAudioFrame,
  safeHref,
  shouldReattach,
  soundKind,
  tonePlan,
  undoRequest,
  voiceName,
  voiceOptions,
} from "./lib.js";

const $ = (id) => document.getElementById(id);
const DEVICE_NAME_KEY = "lumi.deviceName";
const RUNNING_KEY = "lumi.runningReply";
const JITTER_SECONDS = 0.08;
const LATENCY_ROWS = 20;
const MEMORY_POLL_MS = 30_000;
const NEW_MARK_MS = 5000;

class ApiError extends Error {
  constructor(status, code, message) {
    super(`${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

/** A request to the API. The cookie goes along by itself; bodies are JSON. Throws ApiError. */
async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw await apiError(response);
  return response;
}

async function apiError(response) {
  const body = await response.json().catch(() => ({}));
  const { code = "http_" + response.status, message = response.statusText } = body.error ?? {};
  return new ApiError(response.status, code, message);
}

function notice(text) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

/** A new element with a class and text. */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// --- Login ---

async function start() {
  $("login").deviceName.value = localStorage.getItem(DEVICE_NAME_KEY) ?? "";
  $("login").addEventListener("submit", pair);
  $("composer").addEventListener("submit", sendMessage);
  $("composer").text.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) $("composer").requestSubmit();
  });
  $("cancel").addEventListener("click", cancelReply);
  $("new-conversation").addEventListener("click", newConversation);
  $("voice-start").addEventListener("click", startVoice);
  $("voice-end").addEventListener("click", () => stopVoice("Ended."));
  $("voice-mute").addEventListener("click", () => voice?.toggleMute());
  $("memories-refresh").addEventListener("click", () => void refreshMemories());
  $("voice-select").addEventListener("change", chooseVoice);
  // Closed on a narrow screen, so the voice controls stay in view.
  $("memories").open = matchMedia("(min-width: 801px)").matches;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopVoice("Ended because the page was hidden.");
    else if (signedIn) void refreshMemories();
  });
  // The background extractor saves about a minute after a conversation goes quiet and sends no event.
  setInterval(() => {
    if (signedIn && !document.hidden) void refreshMemories();
  }, MEMORY_POLL_MS);
  // The cheapest authenticated route tells whether the cookie is valid.
  let name;
  try {
    name = (await (await api("GET", "/api/me")).json()).name;
  } catch (error) {
    if (error.status !== 401) notice(error.message);
    $("login").hidden = false;
    return;
  }
  await showApp(name);
}

async function pair(event) {
  event.preventDefault();
  const form = event.target;
  const deviceName = form.deviceName.value.trim();
  localStorage.setItem(DEVICE_NAME_KEY, deviceName);
  try {
    const response = await api("POST", "/api/pair", {
      code: form.code.value.trim(),
      deviceName,
      platform: "web",
      cookie: true,
    });
    form.code.value = "";
    form.hidden = true;
    notice("");
    await showApp((await response.json()).user.name);
  } catch (error) {
    notice(error.message);
  }
}

let signedIn = false;

async function showApp(name) {
  $("who").textContent = `Signed in as ${name}`;
  $("app").hidden = false;
  signedIn = true;
  void refreshMemories();
  void loadVoiceMenu();
  // A reply that ran when the page was left. The entry stays until the reply ends, so a second reload attaches too.
  const running = JSON.parse(sessionStorage.getItem(RUNNING_KEY) ?? "null");
  try {
    await loadConversations();
    if (!running) return;
    let messages;
    try {
      messages = await openConversation(running.conversationId);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    // The server ignores `text` for a clientMessageId it has stored, so the text need not be kept anywhere.
    if (!shouldReattach(running, messages)) return sessionStorage.removeItem(RUNNING_KEY);
    await streamChat({
      clientMessageId: running.clientMessageId,
      conversationId: running.conversationId,
      text: "(attach)",
    });
  } catch (error) {
    notice(error.message);
  }
}

// --- Conversations ---

let conversationId;
/** The text reply being streamed: its response id and the clientMessageId that sent it. */
let reply;

async function loadConversations() {
  const conversations = await (await api("GET", "/api/conversations")).json();
  const list = $("conversations");
  list.replaceChildren();
  for (const conversation of conversations) {
    const item = el("li");
    const button = el("button", "", conversation.title ?? "Untitled");
    button.type = "button";
    button.append(el("div", "meta", new Date(conversation.updatedAt).toLocaleString()));
    button.setAttribute("aria-current", String(conversation.id === conversationId));
    button.addEventListener("click", () => openConversation(conversation.id).catch((e) => notice(e.message)));
    item.append(button);
    list.append(item);
  }
  updateLock();
}

/** While a reply streams or a voice session runs, the open conversation stays: its live output belongs to it. */
function updateLock() {
  const locked = reply !== undefined || voice !== undefined || starting !== undefined;
  $("new-conversation").disabled = locked;
  for (const button of $("conversations").querySelectorAll("button")) button.disabled = locked;
  $("lock-hint").hidden = !locked;
}

async function newConversation() {
  try {
    const conversation = await (await api("POST", "/api/conversations", {})).json();
    await openConversation(conversation.id);
  } catch (error) {
    notice(error.message);
  }
}

/** Shows a conversation's messages and returns them. */
async function openConversation(id) {
  conversationId = id;
  $("conversation-title").textContent = `Conversation ${id}`;
  const messages = await (await api("GET", `/api/conversations/${id}/messages?limit=200`)).json();
  $("messages").replaceChildren();
  for (const message of messages) {
    const item = addMessage(message.role, message.content, message);
    for (const memory of message.memories) item.append(memoryChip({ memory, action: memory.action }));
  }
  await loadConversations();
  return messages;
}

/** Appends a message bubble and returns it. */
function addMessage(role, text, details = {}) {
  const item = el("li", `message ${role}`);
  const meta = [role, details.modality, details.interrupted ? "interrupted" : ""].filter(Boolean).join(" · ");
  item.append(el("div", "meta", meta), el("div", "text", text));
  $("messages").append(item);
  item.scrollIntoView({ block: "end" });
  return item;
}

function addLine(className, text) {
  const item = el("li", className, text);
  $("messages").append(item);
  item.scrollIntoView({ block: "end" });
  return item;
}

/** A memory chip. A live event also gets Undo where it has one (`undoRequest`). */
function memoryChip({ memory, action }, live = false) {
  const text =
    action === "deleted" ? `memory deleted · #${memory.id}` : `memory ${action} · ${memory.scope} · ${memory.content}`;
  const chip = el("span", "chip", text);
  const undo = live ? undoRequest({ memory, action }) : undefined;
  if (undo) {
    const button = el("button", "", "Undo");
    button.type = "button";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api(undo.method, undo.path, undo.body);
        button.replaceWith(" · undone");
        void refreshMemories();
      } catch (error) {
        button.disabled = false;
        notice(error.message);
      }
    });
    chip.append(" ", button);
  }
  return chip;
}

function sourcesLine({ query, items }) {
  const item = addLine("meta", query === undefined ? "Read: " : `Searched "${query}": `);
  if (items.length === 0) item.append("nothing found");
  for (const { title, url } of items) {
    const href = safeHref(url);
    const link = el(href ? "a" : "span", "", title || url);
    if (href) {
      link.href = href;
      link.rel = "noopener noreferrer";
      link.target = "_blank";
    }
    item.append(link, " ");
  }
}

/**
 * The open confirmations of one stream or voice session, by tool call id. The buttons go off after a tap, and the
 * outcome shown is the server's: the call's next `tool` status, or the end of the stream or session.
 */
function createConfirmations() {
  const open = new Map(); // call id → { row, buttons }
  let waitingCall;
  const close = (id, text) => {
    const confirmation = open.get(id);
    if (!confirmation) return;
    open.delete(id);
    for (const button of confirmation.buttons) button.disabled = true;
    confirmation.row.append(text);
  };
  return {
    tool({ id, status }) {
      if (status === "waiting") waitingCall = id;
      const outcome = confirmOutcome(status);
      if (outcome) close(id, outcome);
    },
    /** Shows `{ tool, summary }` with Yes and No, or what the no does; `answer(approve)` sends it. */
    add({ tool, summary, decline }, answer) {
      const item = addLine("message confirm", `${tool}: ${summary}`);
      const row = el("div", "row");
      const buttons = [];
      for (const [label, approve] of [
        ["Yes", true],
        [decline === "keep_private" ? "Keep private" : "No", false],
      ]) {
        const button = el("button", "", label);
        button.type = "button";
        button.addEventListener("click", async () => {
          for (const b of buttons) b.disabled = true;
          try {
            await answer(approve);
          } catch (error) {
            addLine("error", error.message);
          }
        });
        buttons.push(button);
        row.append(button);
      }
      item.append(row);
      open.set(waitingCall, { row, buttons });
    },
    closeAll(text) {
      for (const id of [...open.keys()]) close(id, text);
    },
  };
}

/** The events chat and voice share: tool, confirm, memory, sources. */
function sharedEvent(type, data, confirmations, answer) {
  if (type === "tool") {
    addLine("meta", `tool ${data.name}: ${data.status}`);
    confirmations.tool(data);
  } else if (type === "confirm") confirmations.add(data, answer);
  else if (type === "memory") {
    addLine("").append(memoryChip(data, true));
    void refreshMemories();
  } else if (type === "sources") sourcesLine(data);
}

// --- Memories ---

/** The ids of the last list, undefined before the first one. */
let knownMemories;
let memoriesBusy = false;
let memoriesAgain = false;

/** Reloads the memory panel. One request at a time: a call during a request runs once more after it. */
async function refreshMemories() {
  if (memoriesBusy) {
    memoriesAgain = true;
    return;
  }
  memoriesBusy = true;
  try {
    const memories = await (await api("GET", "/api/memories")).json();
    const fresh = newMemoryIds(knownMemories, memories);
    knownMemories = new Set(memories.map((m) => m.id));
    marks = nextMarks(marks, fresh, Date.now(), NEW_MARK_MS);
    renderMemories(memories);
    $("memories-error").textContent = "";
  } catch (error) {
    // A revoked device: stop asking.
    if (error.status === 401) signedIn = false;
    $("memories-error").textContent = error.message;
  } finally {
    memoriesBusy = false;
    if (memoriesAgain) {
      memoriesAgain = false;
      void refreshMemories();
    }
  }
}

/** Memory id → when its "new" mark ends. */
let marks = new Map();
let markTimer;

function renderMemories(memories) {
  clearTimeout(markTimer);
  const now = Date.now();
  marks = nextMarks(marks, new Set(), now, NEW_MARK_MS);
  const list = $("memory-list");
  list.replaceChildren();
  if (memories.length === 0) list.append(el("li", "meta", "No memories yet."));
  for (const memory of memories) {
    const row = memoryRow(memory);
    const item = el("li", marks.has(memory.id) ? "new" : "");
    item.append(el("div", "text", row.text), el("span", "chip", row.scope));
    for (const tag of row.tags) item.append(el("span", "chip", tag));
    if (row.suggestSharing) item.append(el("span", "chip", "sharing suggested"));
    item.append(el("div", "meta", row.date));
    list.append(item);
  }
  // Draw again when the earliest mark ends.
  if (marks.size > 0) markTimer = setTimeout(() => renderMemories(memories), Math.min(...marks.values()) - now + 10);
}

// --- Voice menu ---

function fillVoiceMenu(stored) {
  const { voices, selected } = voiceOptions(stored);
  const select = $("voice-select");
  select.replaceChildren(...voices.map((id) => new Option(voiceName(id), id)));
  select.value = selected;
}

async function loadVoiceMenu() {
  try {
    fillVoiceMenu((await (await api("GET", "/api/me")).json()).voice);
    updateVoiceControls();
  } catch (error) {
    notice(error.message);
  }
}

let savingVoice = false;

async function chooseVoice() {
  const select = $("voice-select");
  savingVoice = true;
  updateVoiceControls();
  $("voice-hint").textContent = "";
  try {
    const me = await (await api("PATCH", "/api/me", { voice: select.value })).json();
    fillVoiceMenu(me.voice);
    $("voice-hint").textContent = "Used from the next voice session.";
  } catch (error) {
    await loadVoiceMenu();
    $("voice-hint").textContent = error.message;
  } finally {
    savingVoice = false;
    updateVoiceControls();
  }
}

// --- Text chat ---

async function sendMessage(event) {
  event.preventDefault();
  const text = $("composer").text.value;
  if (!text.trim() || reply) return;
  $("composer").text.value = "";
  addMessage("user", text, { modality: "text" });
  await streamChat({ clientMessageId: crypto.randomUUID(), conversationId, text });
}

/** POST /api/chat and show its event stream as it arrives. */
async function streamChat(body) {
  reply = { clientMessageId: body.clientMessageId };
  updateLock();
  const confirmations = createConfirmations();
  $("cancel").disabled = false;
  let bubble;
  const text = () => (bubble ??= addMessage("assistant", "")).querySelector(".text");
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await apiError(response);
    const parse = createSseParser((type, raw) => {
      const data = JSON.parse(raw);
      if (type === "start") {
        reply.responseId = data.responseId;
        if (conversationId !== data.conversationId) {
          conversationId = data.conversationId;
          $("conversation-title").textContent = `Conversation ${conversationId}`;
          void loadConversations();
        }
        const running = { clientMessageId: body.clientMessageId, conversationId, userMessageId: data.userMessageId };
        sessionStorage.setItem(RUNNING_KEY, JSON.stringify(running));
      } else if (type === "delta") {
        text().textContent += data.text;
        bubble.scrollIntoView({ block: "end" });
      } else if (type === "done") {
        sessionStorage.removeItem(RUNNING_KEY);
        void refreshMemories();
        if (data.finishReason !== "stop") addLine("meta", `done: ${data.finishReason}`);
      } else if (type === "error") {
        sessionStorage.removeItem(RUNNING_KEY);
        addLine("error", `${data.code}: ${data.message}`);
      } else {
        sharedEvent(type, data, confirmations, (approve) =>
          api("POST", `/api/confirmations/${data.confirmationId}`, { approve }),
        );
      }
    });
    // A reader loop: Safari cannot iterate a ReadableStream with for await.
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) parse(chunk.value);
  } catch (error) {
    // An answer of the server, such as reply_running: there is nothing to attach to.
    if (error instanceof ApiError) sessionStorage.removeItem(RUNNING_KEY);
    addLine("error", error.message);
  } finally {
    confirmations.closeAll("stream ended");
    reply = undefined;
    $("cancel").disabled = true;
    void loadConversations();
  }
}

async function cancelReply() {
  if (!reply?.responseId) return;
  try {
    await api("POST", `/api/responses/${reply.responseId}/cancel`);
  } catch (error) {
    notice(error.message);
  }
}

// --- Voice ---

/** The running voice session, if any. */
let voice;
/** A session being started: `{ aborted, message }`. End or hiding the page during start set `aborted`. */
let starting;
/** Latency rows of the last turns, newest last. */
const latencyRows = [];
let turnCount = 0;

let voiceState = "off";

/** The session keeps the voice it started with, and a save must finish before one starts with it. */
function updateVoiceControls() {
  $("voice-select").disabled = voiceState !== "off" || savingVoice || $("voice-select").options.length === 0;
  $("voice-start").disabled = voiceState !== "off" || savingVoice;
}

function setVoiceButtons(state) {
  $("voice-state").textContent = state;
  $("voice-end").disabled = state === "off";
  voiceState = state;
  updateVoiceControls();
  // Mute only from `ready`: before it, the server would not get the message.
  if (state === "off" || state === "connecting" || state === "starting") {
    $("voice-mute").disabled = true;
    $("voice-mute").textContent = "Mute";
  }
  updateLock();
}

/** Ends the session, or a start that is still running, with a visible message. */
function stopVoice(message) {
  if (voice) voice.end(message);
  else if (starting) {
    starting.aborted = true;
    starting.message = message;
  }
}

async function startVoice() {
  if (voice || starting) return;
  notice("");
  const start = (starting = { aborted: false, message: "" });
  // Safari starts audio only from a tap: create and resume the context before anything is awaited.
  const context = new AudioContext({ latencyHint: "interactive" });
  void context.resume();
  setVoiceButtons("starting");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (start.aborted) throw new Error("aborted");
    await context.audioWorklet.addModule("/audio-worklet.js");
    if (start.aborted) throw new Error("aborted");
    voice = openVoice(context, stream);
  } catch (error) {
    for (const track of stream?.getTracks() ?? []) track.stop();
    void context.close();
    $("voice-message").textContent = start.aborted ? start.message : `Could not start: ${error.message}`;
  } finally {
    starting = undefined;
    setVoiceButtons(voice ? "connecting" : "off");
  }
}

/** Plays a short sound straight to the output, outside the playback clock and the speech sources. */
function playSound(context, kind) {
  const now = context.currentTime;
  for (const { freq, start, duration, gain, fade } of tonePlan(kind)) {
    const oscillator = context.createOscillator();
    const level = context.createGain();
    oscillator.frequency.value = freq;
    level.gain.setValueAtTime(0, now + start);
    level.gain.linearRampToValueAtTime(gain, now + start + fade);
    level.gain.setValueAtTime(gain, now + start + duration - fade);
    level.gain.linearRampToValueAtTime(0, now + start + duration);
    oscillator.connect(level).connect(context.destination);
    oscillator.start(now + start);
    oscillator.stop(now + start + duration);
  }
}

/** Opens the socket and wires microphone and playback. Synchronous, so nothing can end it half-built. */
function openVoice(context, stream) {
  const microphone = new AudioWorkletNode(context, "microphone", { channelCount: 1, channelCountMode: "explicit" });
  context.createMediaStreamSource(stream).connect(microphone);
  // Connected so the browser runs it; it outputs silence.
  microphone.connect(context.destination);

  const url = new URL("/api/voice", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  if (conversationId !== undefined) url.searchParams.set("conversationId", conversationId);
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";

  const clock = createPlaybackClock(JITTER_SECONDS);
  const sources = new Map(); // response → AudioBufferSourceNode[]
  const bubbles = new Map(); // response → message bubble
  const rowByResponse = new Map();
  const confirmations = createConfirmations();
  let outputRate = 24000;
  let ready = false;
  let muted = false;
  let closed = false;
  let speechStartedAt;
  let speechStoppedAt;
  let row;
  /** The response whose `response.start` came but no text yet: it belongs to the next transcript's turn. */
  let fresh;

  const send = (message) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const now = () => outputTime(context);
  /** Calls `fn(at)` once the output clock has reached context time `t`, checking again until it has. */
  const whenHeard = (t, fn) => {
    const check = () => {
      if (closed) return;
      const at = now();
      if (at >= t) fn(at);
      else setTimeout(check, Math.max(10, (t - at) * 1000));
    };
    check();
  };
  const mark = (response, name, at = performance.now()) => {
    const r = rowByResponse.get(response);
    if (r && r[name] === undefined && r.stopped !== undefined) r[name] = at - r.stopped;
    renderLatency();
  };

  microphone.port.onmessage = (event) => {
    if (canSendAudio({ ready, muted, closed, open: ws.readyState === WebSocket.OPEN })) ws.send(event.data);
  };

  function play(data) {
    const { response, samples } = parseAudioFrame(data);
    if (clock.isCancelled(response) || samples.length === 0) return;
    mark(response, "audioIn");
    const buffer = context.createBuffer(1, samples.length, outputRate);
    buffer.copyToChannel(samples, 0);
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    const first = clock.firstStart(response) === undefined;
    const at = clock.schedule(response, context.currentTime, buffer.duration);
    node.start(at);
    if (!sources.has(response)) sources.set(response, []);
    sources.get(response).push(node);
    // Recorded when it is heard, so a cancel during the jitter wait leaves the cell empty.
    if (first) {
      whenHeard(at, (heard) => {
        if (!clock.isCancelled(response)) mark(response, "played", performance.now() - (heard - at) * 1000);
      });
    }
  }

  /** After `response.end`: report `finished` once the output clock has passed the last chunk. */
  function finishWhenPlayed(response) {
    whenHeard(clock.end(response) ?? 0, (at) => {
      const playedMs = clock.finish(response, at);
      if (playedMs !== undefined) send({ type: "playback", response, playedMs: Math.round(playedMs), finished: true });
    });
  }

  function cancelSpeech(response) {
    for (const node of sources.get(response) ?? []) node.stop();
    sources.delete(response);
    const playedMs = clock.cancel(response, now());
    if (playedMs !== undefined) send({ type: "playback", response, playedMs: Math.round(playedMs), finished: false });
    // Silence once what is already in the output buffer has left the speaker.
    const silent = performance.now() + (context.currentTime - now()) * 1000;
    const r = rowByResponse.get(response);
    if (r && speechStartedAt !== undefined) r.bargeIn = silent - speechStartedAt;
    renderLatency();
  }

  ws.onmessage = (event) => {
    if (typeof event.data !== "string") return play(event.data);
    const data = JSON.parse(event.data);
    switch (data.type) {
      case "ready":
        ready = true;
        outputRate = data.outputSampleRate;
        $("voice-mute").disabled = false;
        $("voice-message").textContent = `Session open in conversation ${data.conversationId}.`;
        void openConversation(data.conversationId).catch((error) => notice(error.message));
        return;
      case "state":
        $("voice-state").textContent = data.state;
        return;
      case "speech.started":
        speechStartedAt = performance.now();
        return;
      case "speech.stopped":
        speechStoppedAt = performance.now();
        return;
      case "transcript": {
        addMessage("user", data.text, { modality: `voice${data.lang ? ` (${data.lang})` : ""}` });
        row = { n: ++turnCount, stopped: speechStoppedAt };
        speechStoppedAt = undefined;
        if (row.stopped !== undefined) row.transcript = performance.now() - row.stopped;
        // After a spoken answer to a question, the reply goes on under a number that came before this transcript.
        if (fresh !== undefined) rowByResponse.set(fresh, row);
        latencyRows.push(row);
        if (latencyRows.length > LATENCY_ROWS) latencyRows.shift();
        return renderLatency();
      }
      case "response.start":
        fresh = data.response;
        if (row) rowByResponse.set(data.response, row);
        return;
      case "response.text": {
        if (fresh === data.response) fresh = undefined;
        mark(data.response, "text");
        let bubble = bubbles.get(data.response);
        if (!bubble) {
          bubble = addMessage("assistant", "", { modality: "voice" });
          bubbles.set(data.response, bubble);
        }
        const text = bubble.querySelector(".text");
        text.textContent += (text.textContent ? " " : "") + data.text;
        bubble.scrollIntoView({ block: "end" });
        return;
      }
      case "response.end":
        if (fresh === data.response) fresh = undefined;
        void refreshMemories();
        return finishWhenPlayed(data.response);
      case "speech.cancel":
        if (fresh === data.response) fresh = undefined;
        bubbles.get(data.response)?.querySelector(".meta").append(" · cancelled");
        return cancelSpeech(data.response);
      case "error":
        addLine("error", `${data.code}: ${data.message}${data.fatal ? " (fatal)" : ""}`);
        return;
      default:
        sharedEvent(data.type, data, confirmations, async (approve) => {
          if (ws.readyState !== WebSocket.OPEN) throw new Error("The voice session is closed");
          send({ type: "confirm", confirmationId: data.confirmationId, approve });
        });
        // Proof of a real write, also while muted: the model can say "noted" without saving (#62).
        if (data.type === "memory") playSound(context, soundKind(data));
    }
  };

  // The server ended it (another session, a fatal error) or the connection was lost. Never reconnects by itself.
  ws.onclose = (event) =>
    session.end(event.code === 1000 ? "Ended by the server." : `Connection lost (code ${event.code}).`);

  const session = {
    toggleMute() {
      if (!ready) return;
      muted = !muted;
      send({ type: "mute", muted });
      $("voice-mute").textContent = muted ? "Unmute" : "Mute";
    },
    /** Ends the session cleanly, once, with a visible message. No reconnect. */
    end(message) {
      if (closed) return;
      closed = true;
      send({ type: "end" });
      ws.close();
      for (const nodes of sources.values()) for (const node of nodes) node.stop();
      for (const track of stream.getTracks()) track.stop();
      void context.close();
      confirmations.closeAll("session ended");
      voice = undefined;
      $("voice-message").textContent = message;
      setVoiceButtons("off");
    },
  };
  return session;
}

const LATENCY_COLUMNS = ["transcript", "text", "audioIn", "played", "bargeIn"];

function renderLatency() {
  const cell = (value) => el("td", "", value === undefined ? "" : String(Math.round(value)));
  const body = $("latency").tBodies[0];
  body.replaceChildren();
  for (const r of latencyRows) {
    const tr = el("tr");
    tr.append(cell(r.n), ...LATENCY_COLUMNS.map((column) => cell(r[column])));
    body.append(tr);
  }
  const foot = el("tr");
  foot.append(el("td", "", "median"), ...LATENCY_COLUMNS.map((c) => cell(median(latencyRows.map((r) => r[c])))));
  $("latency").tFoot.replaceChildren(foot);
}

void start();
