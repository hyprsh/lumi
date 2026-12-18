import { afterAll, beforeEach, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { chatCheck, createHealth, embedCheck, spawnJob, voiceCheck, type Component } from "../src/health.ts";
import { startServer } from "../src/server.ts";
import { startFakeEmbed } from "./fake-embed.ts";

const MINUTE = 60_000;
let time: number;
let restarts: string[];
let restartResult: () => Promise<number>;
let failing: Set<Component>;
let calls: Component[];
let replyRunning: boolean;

beforeEach(() => {
  time = 1_800_000_000_000;
  restarts = [];
  restartResult = () => Promise.resolve(0);
  failing = new Set();
  calls = [];
  replyRunning = false;
});

function watcher(jobs = { llm: "lumi.llm", embed: "lumi.embed" } as Partial<Record<Component, string>>) {
  const check = (component: Component) => () => {
    calls.push(component);
    return failing.has(component) ? Promise.reject(new Error("down")) : Promise.resolve();
  };
  return createHealth({
    checks: { llm: check("llm"), embed: check("embed") },
    jobs,
    busy: () => replyRunning,
    restart: (label) => {
      restarts.push(label);
      return restartResult();
    },
    now: () => time,
    schedule: () => () => {},
  });
}

async function rounds(health: ReturnType<typeof watcher>, count: number) {
  for (let i = 0; i < count; i++) {
    await health.tick();
    time += MINUTE;
  }
}

test("two failed checks in a row make a component down and restart its job once", async () => {
  const health = watcher();
  failing.add("llm");
  await rounds(health, 1);
  expect(health.degraded()).toBe(false);
  expect(restarts).toStrictEqual([]);
  await rounds(health, 1);
  expect(health.degraded()).toBe(true);
  expect(restarts).toStrictEqual(["lumi.llm"]);
});

test("a success in between resets the count", async () => {
  const health = watcher();
  failing.add("embed");
  await rounds(health, 1);
  failing.delete("embed");
  await rounds(health, 1);
  failing.add("embed");
  await rounds(health, 1);
  expect(health.degraded()).toBe(false);
  expect(restarts).toStrictEqual([]);
});

test("the same component is not restarted again within 5 minutes, but after", async () => {
  const health = watcher();
  failing.add("llm");
  await rounds(health, 2);
  expect(restarts).toStrictEqual(["lumi.llm"]);
  await rounds(health, 3); // 1, 2 and 3 minutes later... still inside the pause
  expect(restarts).toStrictEqual(["lumi.llm"]);
  await rounds(health, 3);
  expect(restarts).toStrictEqual(["lumi.llm", "lumi.llm"]);
});

test("a component without a job label is only reported", async () => {
  const health = watcher({});
  failing.add("llm");
  await rounds(health, 3);
  expect(health.degraded()).toBe(true);
  expect(restarts).toStrictEqual([]);
});

test("a failing restart does not throw out of the watcher, and is not retried inside the pause", async () => {
  const health = watcher();
  failing.add("llm");
  restartResult = () => Promise.reject(new Error("no launchctl"));
  await rounds(health, 4);
  expect(restarts).toStrictEqual(["lumi.llm"]);
  restartResult = () => Promise.resolve(113);
  await rounds(health, 4);
  expect(restarts).toStrictEqual(["lumi.llm", "lumi.llm"]);
});

test("the chat check is skipped while a reply is running, and runs again after", async () => {
  const health = watcher();
  replyRunning = true;
  await rounds(health, 2);
  expect(calls).toStrictEqual(["embed", "embed"]);
  replyRunning = false;
  await rounds(health, 1);
  expect(calls).toStrictEqual(["embed", "embed", "llm", "embed"]);
});

test("a chat check against a server that never answers times out and counts as a failure", async () => {
  const sockets: unknown[] = [];
  const hanging = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { open: (s) => void sockets.push(s), data() {} },
  });
  const started = Date.now();
  const check = chatCheck({ url: `http://127.0.0.1:${port(hanging)}/v1`, model: "m" }, 200);
  const error = await check().then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  expect(Date.now() - started).toBeLessThan(1_000);
  hanging.stop(true);
});

const embedder = startFakeEmbed();
afterAll(() => embedder.stop());

test("GET /api/health is 200 until a component is down, then 503, and never checks by itself", async () => {
  let health!: ReturnType<typeof watcher>;
  const server = startServer(openDatabase(":memory:"), 0, {
    llm: { url: "http://127.0.0.1:9/v1", model: "unused" },
    embed: { url: embedder.url, model: "embed-test" },
    health: () => (health = watcher()),
  });
  const ask = () => fetch(new URL("/api/health", server.url));
  const before = embedder.requests.length;
  expect((await ask()).status).toBe(200);
  failing.add("embed");
  await rounds(health, 2);
  const down = await ask();
  expect(down.status).toBe(503);
  expect(await down.json()).toEqual({ status: "degraded" });
  failing.delete("embed");
  await rounds(health, 1);
  expect((await ask()).status).toBe(200);
  expect(embedder.requests.length).toBe(before);
  await server.stop(true);
});

const failure = (check: () => Promise<void>) =>
  check().then(
    () => undefined,
    (caught: unknown) => caught,
  );

function answering(status: number) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{}", { status }) });
}
async function refusedUrl() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const freed = port(server);
  await server.stop(true);
  return freed;
}

test("chatCheck: 503 is a failure, 404 is not, headers without a body time out", async () => {
  const chat = (port: number, ms = 1_000) => chatCheck({ url: `http://127.0.0.1:${port}/v1`, model: "m" }, ms);
  const unavailable = answering(503);
  const missing = answering(404);
  const stuck = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "application/json" } }),
  });
  expect(await failure(chat(port(unavailable)))).toBeInstanceOf(Error);
  expect(await failure(chat(port(missing)))).toBeUndefined();
  expect(await failure(chat(port(stuck), 200))).toBeInstanceOf(Error);
  expect(await failure(chat(await refusedUrl()))).toBeInstanceOf(Error);
  for (const server of [unavailable, missing, stuck]) await server.stop(true);
});

test("embedCheck: 503 and a refused connection are failures, 404 is not", async () => {
  const embedding = (port: number) => embedCheck({ url: `http://127.0.0.1:${port}/v1`, model: "m" }, 1_000);
  const unavailable = answering(503);
  const missing = answering(404);
  expect(await failure(embedding(port(unavailable)))).toBeInstanceOf(Error);
  expect(await failure(embedding(port(missing)))).toBeUndefined();
  expect(await failure(embedding(await refusedUrl()))).toBeInstanceOf(Error);
  for (const server of [unavailable, missing]) await server.stop(true);
});

test("voiceCheck: an accepting socket passes; a stalled handshake and a refused connection fail", async () => {
  const worker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: { message() {} },
  });
  const sockets: unknown[] = [];
  const stalled = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => void sockets.push(socket),
      data() {},
    },
  });
  expect(await failure(voiceCheck(`ws://127.0.0.1:${port(worker)}`, 1_000))).toBeUndefined();
  expect(await failure(voiceCheck(`ws://127.0.0.1:${port(stalled)}`, 200))).toBeInstanceOf(Error);
  expect(await failure(voiceCheck(`ws://127.0.0.1:${await refusedUrl()}`, 1_000))).toBeInstanceOf(Error);
  stalled.stop(true);
  await worker.stop(true);
});

test("a launchctl that never exits is killed after the timeout and counts as failed", async () => {
  const code = await spawnJob(["sleep", "30"], 200);
  expect(code).not.toBe(0);
});

test("stopping the server stops the watcher", async () => {
  let stopped = false;
  const server = startServer(openDatabase(":memory:"), 0, {
    llm: { url: "http://127.0.0.1:9/v1", model: "unused" },
    embed: { url: embedder.url, model: "embed-test" },
    health: (busy) =>
      createHealth({
        checks: {},
        jobs: {},
        busy,
        schedule: () => () => {
          stopped = true;
        },
      }),
  });
  expect(stopped).toBe(false);
  await server.stop(true);
  expect(stopped).toBe(true);
});

function port(server: { port?: number }): number {
  if (server.port === undefined) throw new Error("server has no port");
  return server.port;
}
