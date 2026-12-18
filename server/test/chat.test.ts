import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import type { Options } from "../src/routes.ts";
import { startServer } from "../src/server.ts";
import { createUser } from "../src/store.ts";
import { gate, reply, startFakeLlm, type LlmRequest } from "./fake-llm.ts";

const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };
const MINUTE = 60_000;
const anyNumber = expect.any(Number) as number;
const anyString = expect.any(String) as string;
const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/) as string;
let clock = 1_800_000_000_000; // Friday, 2027-01-15 09:00 in Berlin
let db: Database;
let llm: ReturnType<typeof startFakeLlm>;
let server: ReturnType<typeof startServer>;
let anna: number;
let ben: number;
let annaToken: string;
let benToken: string;

function restart(options: Partial<Options> = {}) {
  void server?.stop(true);
  server = startServer(db, 0, { clock: () => clock, llm: { url: llm.url, model: "test-model" }, ...options });
}

beforeEach(async () => {
  await server?.stop(true);
  await llm?.stop();
  clock = 1_800_000_000_000;
  llm = startFakeLlm();
  db = openDatabase(":memory:");
  restart();
  anna = createUser(db, { name: "Anna", role: "admin", ...profile }).id;
  ben = createUser(db, { name: "Ben", role: "member", ...profile }).id;
  annaToken = tokenFor(anna);
  benToken = tokenFor(ben);
});
afterAll(async () => {
  await server.stop(true);
  await llm.stop();
});

function tokenFor(userId: number): string {
  const { code } = createPairingCode(db, userId, clock);
  const paired = pairDevice(db, code, "Test", "ios", clock);
  if (!paired) throw new Error("pairing failed");
  return paired.token;
}

function call(path: string, init: RequestInit & { token?: string; json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  return fetch(new URL(path, server.url), {
    ...init,
    headers,
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
}

// All fields of all chat events, so tests can read any of them; the tests check which are there.
type Data = {
  conversationId: number;
  userMessageId: number;
  responseId: string | null;
  text: string;
  messageId: number | null;
  finishReason: string;
  code: string;
  message: string;
};
type Event = { event: string; data: Partial<Data> };

/** Reads an SSE response event by event. Comments come as `{ event: "comment" }`. */
function sse(response: Response) {
  if (!response.body) throw new Error("no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const next = async (): Promise<Event | undefined> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (block.startsWith(":")) return { event: "comment", data: { text: block.slice(1).trim() } };
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
        return { event, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") as Data };
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffer += value;
    }
  };
  /** The remaining events without comments, until the stream ends. */
  const rest = async () => {
    const events: Event[] = [];
    for (let event = await next(); event; event = await next()) if (event.event !== "comment") events.push(event);
    return events;
  };
  const until = async (name: string) => {
    for (let event = await next(); event; event = await next()) if (event.event === name) return event;
    throw new Error(`stream ended before ${name}`);
  };
  return { next, rest, until, cancel: () => reader.cancel() };
}

type ChatBody = { conversationId?: number; clientMessageId?: string; text: string; thinking?: boolean };
let messageCounter = 0;
async function chat(token: string, body: ChatBody) {
  const response = await call("/api/chat", {
    method: "POST",
    token,
    json: { clientMessageId: `m${++messageCounter}`, ...body },
  });
  return response;
}

/** One finished turn. Returns its events. */
async function turn(token: string, body: ChatBody) {
  const response = await chat(token, body);
  expect(response.status).toBe(200);
  return sse(response).rest();
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 400 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error("condition not reached");
}

type Row = Record<string, unknown>;
const rows = (sql: string, ...params: (string | number)[]) => db.query<Row, (string | number)[]>(sql).all(...params);

test("a turn streams start, deltas and done, and stores the reply with its response id", async () => {
  llm.script([{ text: "Hallo " }, { text: "Anna!" }, { finish: "stop", usage: { prompt: 30, completion: 3 } }]);
  const response = await chat(annaToken, { text: "Hallo Lumi", clientMessageId: "first" });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("cache-control")).toBe("no-cache");
  const events = await sse(response).rest();
  expect(events.map((e) => e.event)).toEqual(["start", "delta", "delta", "done"]);
  const start = events[0]?.data ?? {};
  expect(start).toEqual({
    conversationId: anyNumber,
    userMessageId: anyNumber,
    responseId: uuid,
  });
  expect(events[1]?.data).toEqual({ text: "Hallo " });
  expect(events[2]?.data).toEqual({ text: "Anna!" });
  expect(events[3]?.data).toEqual({ messageId: anyNumber, finishReason: "stop" });

  const stored = rows("SELECT id, conversation_id, role, content, response_id, interrupted FROM messages ORDER BY id");
  expect(stored).toEqual([
    {
      id: start.userMessageId,
      conversation_id: start.conversationId,
      role: "user",
      content: "Hallo Lumi",
      response_id: null,
      interrupted: 0,
    },
    {
      id: events[3]?.data.messageId,
      conversation_id: start.conversationId,
      role: "assistant",
      content: "Hallo Anna!",
      response_id: start.responseId,
      interrupted: 0,
    },
  ]);
  expect(rows("SELECT context_block FROM messages WHERE role = 'user'")).toEqual([
    { context_block: "Current time: Friday, 2027-01-15 09:00 (Europe/Berlin)" },
  ]);
  expect(rows("SELECT title FROM conversations")).toEqual([{ title: "Hallo Lumi" }]);
});

test("the request carries the model, sampling values, max_tokens and the rendered prompt", async () => {
  await turn(annaToken, { text: "Was gibt es heute?" });
  const request = llm.requests[0] as LlmRequest;
  expect(request).toMatchObject({
    model: "test-model",
    stream: true,
    stream_options: { include_usage: true },
    temperature: 1.0,
    top_p: 0.8,
    top_k: 20,
    enable_thinking: false,
  });
  expect(request.max_tokens).toBeGreaterThan(1);
  expect(request.messages).toHaveLength(2);
  expect(request.messages[0]?.role).toBe("system");
  expect(request.messages[0]?.content).toContain("Anna");
  expect(request.messages[1]).toEqual({
    role: "user",
    content: "<context>\nCurrent time: Friday, 2027-01-15 09:00 (Europe/Berlin)\n</context>\n\nWas gibt es heute?",
  });
});

test("prefix identity: each prompt starts with exactly the previous one", async () => {
  llm.script(reply("Antwort eins"), reply("Antwort zwei"), reply("Antwort drei"));
  const first = await turn(annaToken, { text: "Frage eins" });
  const conversationId = first[0]?.data.conversationId as number;
  clock += 7 * MINUTE;
  await turn(annaToken, { conversationId, text: "Frage zwei" });
  clock += 12 * MINUTE;
  await turn(annaToken, { conversationId, text: "Frage drei" });
  expect(llm.requests).toHaveLength(3);
  const [one, two, three] = llm.requests.map((r) => r.messages);
  expect(two).toEqual([
    ...(one ?? []),
    { role: "assistant", content: "Antwort eins" },
    two?.at(-1) ?? { role: "", content: "" },
  ]);
  expect(three).toEqual([
    ...(two ?? []),
    { role: "assistant", content: "Antwort zwei" },
    three?.at(-1) ?? { role: "", content: "" },
  ]);
  expect(two?.at(-1)?.content).toContain("09:07");
  expect(three?.at(-1)?.content).toEndWith("Frage drei");
});

test("the system prompt holds no time and stays the same hours later", async () => {
  await turn(annaToken, { text: "Guten Morgen" });
  clock += 5 * 60 * MINUTE + 17 * MINUTE;
  await turn(annaToken, { text: "Guten Abend" });
  const [a = "", b] = llm.requests.map((r) => r.messages[0]?.content ?? "");
  expect(a).toBe(b ?? "");
  expect(a).not.toMatch(/\d{1,2}:\d{2}|2027|Friday/);
  expect(a.split(/\s+/).length).toBeLessThan(130);
});

test("a client that disconnects mid-stream does not stop the reply", async () => {
  const wait = gate();
  llm.script([
    { text: "Erster Teil, " },
    { wait: wait.promise },
    { text: "zweiter Teil." },
    { finish: "stop", usage: { prompt: 9, completion: 4 } },
  ]);
  // The stream's keepalive timer must stop when the client goes away.
  const timers: unknown[] = [];
  const setter = spyOn(globalThis, "setInterval");
  const clearer = spyOn(globalThis, "clearInterval");
  const stream = sse(await chat(annaToken, { text: "Erzähl mir etwas" }));
  await stream.until("delta");
  timers.push(...setter.mock.results.map((r) => r.value));
  setter.mockRestore();
  expect(timers).toHaveLength(1);
  await stream.cancel();
  await until(() => clearer.mock.calls.some(([timer]) => timer === timers[0]));
  clearer.mockRestore();
  wait.open();
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'assistant'").length === 1);
  expect(rows("SELECT content, interrupted FROM messages WHERE role = 'assistant'")).toEqual([
    { content: "Erster Teil, zweiter Teil.", interrupted: 0 },
  ]);
});

test("cancel aborts the model request and stores the partial text as interrupted", async () => {
  llm.script([{ text: "Ein langer " }, { wait: new Promise(() => {}) }]);
  const stream = sse(await chat(annaToken, { text: "Erzähl eine lange Geschichte" }));
  const start = await stream.next();
  await stream.until("delta");
  const responseId = start?.data.responseId as string;
  const foreign = await call(`/api/responses/${responseId}/cancel`, { method: "POST", token: benToken });
  expect(foreign.status).toBe(404);
  const cancelled = await call(`/api/responses/${responseId}/cancel`, { method: "POST", token: annaToken });
  expect(cancelled.status).toBe(204);
  const rest = await stream.rest();
  expect(rest).toEqual([{ event: "done", data: { messageId: anyNumber, finishReason: "cancelled" } }]);
  await until(() => llm.aborted.has(0));
  expect(rows("SELECT id, content, interrupted, response_id FROM messages WHERE role = 'assistant'")).toEqual([
    { id: rest[0]?.data.messageId, content: "Ein langer ", interrupted: 1, response_id: responseId },
  ]);
  expect((await call(`/api/responses/${responseId}/cancel`, { method: "POST", token: annaToken })).status).toBe(404);
});

test("cancel before any text stores nothing", async () => {
  llm.script([{ wait: new Promise(() => {}) }]);
  const stream = sse(await chat(annaToken, { text: "Hallo" }));
  const start = await stream.next();
  const cancelled = await call(`/api/responses/${start?.data.responseId}/cancel`, { method: "POST", token: annaToken });
  expect(cancelled.status).toBe(204);
  expect(await stream.rest()).toEqual([{ event: "done", data: { messageId: null, finishReason: "cancelled" } }]);
  expect(rows("SELECT role FROM messages")).toEqual([{ role: "user" }]);
});

test("a retry while the reply runs attaches to it: no second message, no second model request", async () => {
  const wait = gate();
  llm.script([
    { text: "Eins, " },
    { wait: wait.promise },
    { text: "zwei." },
    { finish: "stop", usage: { prompt: 5, completion: 2 } },
  ]);
  const first = sse(await chat(annaToken, { text: "Zähl bis zwei", clientMessageId: "same" }));
  const start = await first.next();
  await first.until("delta");
  // The retry has no conversationId: the first attempt created the conversation.
  const second = sse(await chat(annaToken, { text: "Zähl bis zwei", clientMessageId: "same" }));
  expect(await second.next()).toEqual(start);
  expect(await second.next()).toEqual({ event: "delta", data: { text: "Eins, " } });
  wait.open();
  expect(await second.rest()).toEqual([
    { event: "delta", data: { text: "zwei." } },
    { event: "done", data: { messageId: anyNumber, finishReason: "stop" } },
  ]);
  expect((await first.rest()).at(-1)?.event).toBe("done");
  expect(llm.requests).toHaveLength(1);
  expect(rows("SELECT role FROM messages ORDER BY id")).toEqual([{ role: "user" }, { role: "assistant" }]);
  expect(rows("SELECT count(*) AS n FROM conversations")).toEqual([{ n: 1 }]);
});

test("a retry after the reply was stored replays it without a model request", async () => {
  llm.script([{ text: "Teil A " }, { text: "Teil B" }, { finish: "stop", usage: { prompt: 5, completion: 2 } }]);
  const original = await turn(annaToken, { text: "Sag etwas", clientMessageId: "again" });
  const replay = await turn(annaToken, { text: "Sag etwas", clientMessageId: "again" });
  expect(replay).toEqual([
    original[0] as Event,
    { event: "delta", data: { text: "Teil A Teil B" } },
    { event: "done", data: { messageId: original.at(-1)?.data.messageId, finishReason: "stop" } },
  ]);
  expect(llm.requests).toHaveLength(1);
  expect(rows("SELECT count(*) AS n FROM messages")).toEqual([{ n: 2 }]);
});

test("a retry after a failed attempt generates again without a second user message", async () => {
  llm.script(500, reply("Jetzt klappt es"));
  const failed = await turn(annaToken, { text: "Noch einmal", clientMessageId: "retry" });
  expect(failed.map((e) => e.event)).toEqual(["start", "error"]);
  expect(failed[1]?.data).toEqual({ code: "llm_unavailable", message: anyString });
  const retried = await turn(annaToken, { text: "Noch einmal", clientMessageId: "retry" });
  expect(retried.map((e) => e.event)).toEqual(["start", "delta", "done"]);
  expect(retried[0]?.data.userMessageId).toBe(failed[0]?.data.userMessageId);
  expect(retried[0]?.data.responseId).not.toBe(failed[0]?.data.responseId);
  expect(rows("SELECT role, content FROM messages ORDER BY id")).toEqual([
    { role: "user", content: "Noch einmal" },
    { role: "assistant", content: "Jetzt klappt es" },
  ]);
  expect(llm.requests[1]?.messages.filter((m) => m.role === "user")).toHaveLength(1);
});

test("a retry of an unanswered message that is no longer the newest gets no reply", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  llm.script(500, reply("Antwort zwei"));
  const failed = await turn(annaToken, { text: "Frage eins", clientMessageId: "old" });
  errors.mockRestore();
  const conversationId = failed[0]?.data.conversationId as number;
  await turn(annaToken, { conversationId, text: "Frage zwei" });
  const retried = await turn(annaToken, { conversationId, text: "Frage eins", clientMessageId: "old" });
  expect(retried).toEqual([
    {
      event: "start",
      data: { conversationId, userMessageId: failed[0]?.data.userMessageId, responseId: null },
    },
    { event: "done", data: { messageId: null, finishReason: "none" } },
  ]);
  expect(llm.requests).toHaveLength(2);
  expect(rows("SELECT role, content FROM messages ORDER BY id")).toEqual([
    { role: "user", content: "Frage eins" },
    { role: "user", content: "Frage zwei" },
    { role: "assistant", content: "Antwort zwei" },
  ]);
});

test("a new message while the conversation's reply runs is 409; attaching still works", async () => {
  const wait = gate();
  llm.script([{ text: "Moment " }, { wait: wait.promise }, { finish: "stop", usage: { prompt: 5, completion: 2 } }]);
  const first = sse(await chat(annaToken, { text: "Erste", clientMessageId: "busy" }));
  const start = await first.next();
  const conversationId = start?.data.conversationId as number;
  const refused = await chat(annaToken, { conversationId, text: "Dazwischen" });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("reply_running");
  const attached = sse(await chat(annaToken, { text: "Erste", clientMessageId: "busy" }));
  expect(await attached.next()).toEqual(start);
  wait.open();
  expect((await attached.rest()).at(-1)?.event).toBe("done");
  expect((await first.rest()).at(-1)?.event).toBe("done");
  expect(llm.requests).toHaveLength(1);
  expect(rows("SELECT content FROM messages WHERE role = 'user'")).toEqual([{ content: "Erste" }]);
  // Another conversation is not blocked, and neither is this one once the reply is done.
  expect((await turn(annaToken, { text: "Anderswo" })).at(-1)?.event).toBe("done");
  expect((await turn(annaToken, { conversationId, text: "Danach" })).at(-1)?.event).toBe("done");
});

test("prefix identity holds across a cancelled and a failed turn", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  llm.script(reply("Antwort eins"), [{ text: "Halb" }, { wait: new Promise(() => {}) }], 500, reply("Antwort vier"));
  const first = await turn(annaToken, { text: "Frage eins" });
  const conversationId = first[0]?.data.conversationId as number;
  const stream = sse(await chat(annaToken, { conversationId, text: "Frage zwei" }));
  const start = await stream.next();
  await stream.until("delta");
  await call(`/api/responses/${start?.data.responseId}/cancel`, { method: "POST", token: annaToken });
  await stream.rest();
  await turn(annaToken, { conversationId, text: "Frage drei" });
  await turn(annaToken, { conversationId, text: "Frage vier" });
  errors.mockRestore();
  const [one = [], two = [], three = [], four = []] = llm.requests.map((r) => r.messages);
  const last = (messages: LlmRequest["messages"]) => messages.at(-1) ?? { role: "", content: "" };
  expect(two).toEqual([...one, { role: "assistant", content: "Antwort eins" }, last(two)]);
  expect(three).toEqual([...two, { role: "assistant", content: "Halb" }, last(three)]);
  expect(four).toEqual([...three, last(four)]);
  expect(last(four).content).toEndWith("Frage vier");
});

test("the same clientMessageId of another user is a different message", async () => {
  await turn(annaToken, { text: "Von Anna", clientMessageId: "shared" });
  const ben = await turn(benToken, { text: "Von Ben", clientMessageId: "shared" });
  expect(ben.map((e) => e.event)).toEqual(["start", "delta", "done"]);
  expect(llm.requests).toHaveLength(2);
});

test("thinking is dropped: never in a delta, never stored; enable_thinking follows the request", async () => {
  for (const thinking of [true, false]) {
    for (const field of ["reasoning_content", "reasoning"] as const) {
      llm.script([
        { reasoning: "GEHEIMER GEDANKE", field },
        { text: "Sichtbar" },
        { reasoning: "NOCH EIN GEDANKE", field },
        { finish: "stop", usage: { prompt: 5, completion: 9 } },
      ]);
      const events = await turn(annaToken, { text: "Denk nach", thinking });
      expect(JSON.stringify(events)).not.toContain("GEDANKE");
      expect(events.filter((e) => e.event === "delta").map((e) => e.data.text)).toEqual(["Sichtbar"]);
      expect(llm.requests.at(-1)?.enable_thinking).toBe(thinking);
    }
  }
  expect(rows("SELECT 1 FROM messages WHERE content LIKE '%GEDANKE%'")).toEqual([]);
});

test("someone else's conversation is 404 and makes no model request", async () => {
  const events = await turn(annaToken, { text: "Annas Gespräch" });
  const response = await chat(benToken, { conversationId: events[0]?.data.conversationId, text: "Eingedrungen" });
  expect(response.status).toBe(404);
  expect((await chat(benToken, { conversationId: 9999, text: "Fehlt" })).status).toBe(404);
  expect(llm.requests).toHaveLength(1);
  expect(rows("SELECT 1 FROM messages WHERE content IN ('Eingedrungen', 'Fehlt')")).toEqual([]);
});

test("bad chat bodies are 400", async () => {
  const bodies = [
    { text: "ohne id" },
    { clientMessageId: "x" },
    { clientMessageId: "x", text: "" },
    { clientMessageId: "x", text: "a".repeat(100_001) },
    { clientMessageId: "x", text: "a", conversationId: "1" },
    { clientMessageId: "x", text: "a", conversationId: 1.5 },
    { clientMessageId: "x", text: "a", thinking: "yes" },
    { clientMessageId: "x", text: "a", extra: 1 },
  ];
  for (const json of bodies) {
    expect((await call("/api/chat", { method: "POST", token: annaToken, json })).status).toBe(400);
  }
  expect((await turn(annaToken, { text: "a".repeat(100_000) })).at(-1)?.event).toBe("done");
});

test("after 30 idle minutes a new context starts; the old messages stay listed", async () => {
  llm.script(reply("Erste Antwort"), reply("Zweite Antwort"));
  const first = await turn(annaToken, { text: "Alte Frage" });
  const conversationId = first[0]?.data.conversationId as number;
  clock += 31 * MINUTE;
  const second = await turn(annaToken, { conversationId, text: "Neue Frage" });
  const prompt = llm.requests[1]?.messages ?? [];
  expect(prompt.map((m) => m.role)).toEqual(["system", "user"]);
  expect(prompt[1]?.content).toEndWith("Neue Frage");
  expect(rows("SELECT context_start_message_id AS id FROM conversations")).toEqual([
    { id: second[0]?.data.userMessageId },
  ]);
  const listed = (await (
    await call(`/api/conversations/${conversationId}/messages`, { token: annaToken })
  ).json()) as Row[];
  expect(listed.map((m) => m.content)).toEqual(["Alte Frage", "Erste Antwort", "Neue Frage", "Zweite Antwort"]);
});

test("29 idle minutes keep the context", async () => {
  const first = await turn(annaToken, { text: "Frage" });
  clock += 29 * MINUTE;
  await turn(annaToken, { conversationId: first[0]?.data.conversationId, text: "Weiter" });
  expect(llm.requests[1]?.messages).toHaveLength(4);
});

test("over the limit the context start moves forward once by about half, then the cache is warmed", async () => {
  restart({ contextLimit: 1000 });
  const small = { prompt: 100, completion: 10 };
  llm.script(
    reply("Antwort 1 ".repeat(5), small),
    reply("Antwort 2 ".repeat(5), small),
    reply("Antwort 3 ".repeat(5), small),
    reply("Antwort 4 ".repeat(5), { prompt: 990, completion: 20 }),
  );
  const first = await turn(annaToken, { text: "Frage 1 ".repeat(5) });
  const conversationId = first[0]?.data.conversationId as number;
  for (const n of [2, 3, 4]) await turn(annaToken, { conversationId, text: `Frage ${n} `.repeat(5) });
  await until(() => llm.requests.length === 5);
  const before = llm.requests[3]?.messages ?? [];
  const warm = llm.requests[4] as LlmRequest;
  expect(warm.max_tokens).toBe(1);

  const userIds = rows("SELECT id FROM messages WHERE role = 'user' ORDER BY id").map((r) => r.id);
  expect(rows("SELECT context_start_message_id AS id FROM conversations")).toEqual([{ id: userIds[2] }]);
  // The active context before: 8 messages of similar size. Afterwards the last two turns remain.
  const chars = (messages: { content: string }[]) => messages.slice(1).reduce((n, m) => n + m.content.length, 0);
  const after = [...before, { role: "assistant", content: "Antwort 4 ".repeat(5) }];
  expect(warm.messages[0]).toEqual(before[0] as LlmRequest["messages"][number]);
  expect(warm.messages.slice(1)).toEqual(after.slice(5));
  const share = chars(warm.messages) / chars(after);
  expect(share).toBeGreaterThan(0.35);
  expect(share).toBeLessThanOrEqual(0.5);

  await turn(annaToken, { conversationId, text: "Frage 5" });
  const next = llm.requests[5]?.messages ?? [];
  expect(next[1]?.role).toBe("user");
  expect(next.slice(0, warm.messages.length)).toEqual(warm.messages);
  expect(rows("SELECT context_start_message_id AS id FROM conversations")).toEqual([{ id: userIds[2] }]);
  expect(llm.requests).toHaveLength(6);
});

test("keepalive comments arrive while the model is quiet", async () => {
  restart({ keepaliveMs: 10 });
  const wait = gate();
  llm.script([{ wait: wait.promise }, ...reply("Endlich")]);
  const stream = sse(await chat(annaToken, { text: "Warte" }));
  expect((await stream.next())?.event).toBe("start");
  expect(await stream.next()).toEqual({ event: "comment", data: { text: "keepalive" } });
  expect(await stream.next()).toEqual({ event: "comment", data: { text: "keepalive" } });
  wait.open();
  expect((await stream.rest()).map((e) => e.event)).toEqual(["delta", "done"]);
});

test("a model server that is down gives llm_unavailable; the user message is kept", async () => {
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const url = `http://127.0.0.1:${closed.port}/v1`;
  await closed.stop(true);
  restart({ llm: { url, model: "test-model" } });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const events = await turn(annaToken, { text: "Bist du da?" });
    expect(events.map((e) => e.event)).toEqual(["start", "error"]);
    expect(events[1]?.data.code).toBe("llm_unavailable");
  } finally {
    errors.mockRestore();
  }
  expect(rows("SELECT role FROM messages")).toEqual([{ role: "user" }]);
});

test("a model that does not answer in time gives llm_timeout, before and between chunks", async () => {
  restart({ llm: { url: llm.url, model: "test-model", firstChunkMs: 50, chunkMs: 50 } });
  llm.script([{ wait: new Promise(() => {}) }], [{ text: "Ein Stück" }, { wait: new Promise(() => {}) }]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const first = await turn(annaToken, { text: "Hallo?" });
    expect(first.map((e) => e.event)).toEqual(["start", "error"]);
    expect(first[1]?.data.code).toBe("llm_timeout");
    const second = await turn(annaToken, { text: "Noch da?" });
    expect(second.map((e) => e.event)).toEqual(["start", "delta", "error"]);
    expect(second[2]?.data.code).toBe("llm_timeout");
  } finally {
    errors.mockRestore();
  }
  await until(() => llm.aborted.has(0) && llm.aborted.has(1));
  expect(rows("SELECT role FROM messages")).toEqual([{ role: "user" }, { role: "user" }]);
});

test("revoking the device closes its chat stream; the reply is still stored", async () => {
  const wait = gate();
  llm.script([
    { text: "Bis " },
    { wait: wait.promise },
    { text: "gleich" },
    { finish: "stop", usage: { prompt: 5, completion: 2 } },
  ]);
  const stream = sse(await chat(annaToken, { text: "Bleib dran" }));
  await stream.until("delta");
  const devices = (await (await call("/api/devices", { token: annaToken })).json()) as { id: number }[];
  expect((await call(`/api/devices/${devices[0]?.id}`, { method: "DELETE", token: annaToken })).status).toBe(204);
  expect(await stream.rest()).toEqual([]);
  wait.open();
  await until(() => rows("SELECT 1 FROM messages WHERE role = 'assistant'").length === 1);
  expect(rows("SELECT content FROM messages WHERE role = 'assistant'")).toEqual([{ content: "Bis gleich" }]);
});

test("deleting a conversation aborts its running reply and stores nothing", async () => {
  llm.script([{ text: "Läuft " }, { wait: new Promise(() => {}) }]);
  const stream = sse(await chat(annaToken, { text: "Lösch mich" }));
  const start = await stream.next();
  await stream.until("delta");
  const conversationId = start?.data.conversationId as number;
  expect((await call(`/api/conversations/${conversationId}`, { method: "DELETE", token: benToken })).status).toBe(404);
  expect((await call(`/api/conversations/${conversationId}`, { method: "DELETE", token: annaToken })).status).toBe(204);
  expect(await stream.rest()).toEqual([{ event: "done", data: { messageId: null, finishReason: "cancelled" } }]);
  await until(() => llm.aborted.has(0));
  await Bun.sleep(20);
  expect(rows("SELECT 1 FROM messages")).toEqual([]);
  expect(rows("SELECT 1 FROM conversations")).toEqual([]);
});

test("the log line of a reply has the numbers but no message text", async () => {
  llm.script(reply("Streng geheime Antwort", { prompt: 321, completion: 12, cached: 300 }));
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => lines.push(args.join(" ")));
  try {
    const events = await turn(annaToken, { text: "Streng geheime Frage" });
    const line = lines.find((l) => l.includes(events[0]?.data.responseId ?? "missing"));
    expect(line).toMatch(/firstTokenMs=\d+ promptTokens=321 cachedTokens=300 completionTokens=12 finishReason=stop/);
  } finally {
    log.mockRestore();
  }
  expect(lines.join("\n")).not.toContain("geheim");
});

test("conversations: own list newest first, create, and other users' are invisible", async () => {
  const created = await call("/api/conversations", { method: "POST", token: annaToken, json: { title: "Urlaub" } });
  expect(created.status).toBe(201);
  const urlaub = (await created.json()) as Row;
  expect(urlaub).toEqual({ id: anyNumber, title: "Urlaub", updatedAt: new Date(clock).toISOString() });
  clock += MINUTE;
  const untitled = (await (
    await call("/api/conversations", { method: "POST", token: annaToken, json: {} })
  ).json()) as Row;
  expect(untitled.title).toBeNull();
  clock += MINUTE;
  await turn(benToken, { text: "Bens Frage" });
  const list = (await (await call("/api/conversations", { token: annaToken })).json()) as Row[];
  expect(list.map((c) => c.id)).toEqual([untitled.id, urlaub.id]);
  clock += MINUTE;
  await turn(annaToken, { conversationId: urlaub.id as number, text: "Wohin?" });
  const again = (await (await call("/api/conversations", { token: annaToken })).json()) as Row[];
  expect(again.map((c) => c.id)).toEqual([urlaub.id, untitled.id]);
  expect((await call(`/api/conversations/${urlaub.id as number}/messages`, { token: benToken })).status).toBe(404);
});

test("messages: pagination with before and limit, oldest first, without the context block", async () => {
  const first = await turn(annaToken, { text: "Frage 1" });
  const conversationId = first[0]?.data.conversationId as number;
  for (const n of [2, 3]) await turn(annaToken, { conversationId, text: `Frage ${n}` });
  const path = `/api/conversations/${conversationId}/messages`;
  const all = (await (await call(path, { token: annaToken })).json()) as Row[];
  expect(all).toHaveLength(6);
  expect(all[0]).toEqual({
    id: first[0]?.data.userMessageId,
    role: "user",
    modality: "text",
    content: "Frage 1",
    interrupted: false,
    createdAt: new Date(clock).toISOString(),
  });
  const page = (await (
    await call(`${path}?before=${all[4]?.id as number}&limit=2`, { token: annaToken })
  ).json()) as Row[];
  expect(page.map((m) => m.id)).toEqual([all[2]?.id, all[3]?.id]);
  for (const query of ["?limit=0", "?limit=abc", "?before=x", "?limit=201"]) {
    expect((await call(`${path}${query}`, { token: annaToken })).status).toBe(400);
  }
});
