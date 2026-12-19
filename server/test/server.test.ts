import type { Database } from "bun:sqlite";
import { connect } from "node:net";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createPairingCode } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { createMemory, createUser } from "../src/store.ts";
import { startFakeEmbed } from "./fake-embed.ts";
import { pairToken } from "./helpers.ts";

const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };
let clock = 1_800_000_000_000;
let db: Database;
let server: ReturnType<typeof startServer>;
const embedder = startFakeEmbed();
let annaToken: string;
let benToken: string;
let anna: number;
let ben: number;

process.env.LUMI_URL = "https://lumi.example.test";

beforeEach(async () => {
  await server?.stop(true);
  db = openDatabase(":memory:");
  server = startServer(db, 0, {
    clock: () => clock,
    llm: { url: "http://127.0.0.1:9/v1", model: "unused" },
    embed: { url: embedder.url, model: "embed-test" },
  });
  anna = createUser(db, { name: "Anna", role: "admin", ...profile }).id;
  ben = createUser(db, { name: "Ben", role: "member", ...profile }).id;
  annaToken = tokenFor(anna);
  benToken = tokenFor(ben);
});
afterAll(async () => {
  await server.stop(true);
  await embedder.stop();
});

const tokenFor = (userId: number) => pairToken(db, userId, clock);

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

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

test("health answers without a token", async () => {
  const response = await call("/api/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

test("unknown paths return the error format", async () => {
  const response = await call("/nope");
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
});

test("pairing returns a working token; the platform defaults to unknown", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const response = await call("/api/pair", { method: "POST", json: { code, deviceName: "Bens Phone" } });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { token: string; user: { name: string } };
  expect(body.user.name).toBe("Ben");
  const devices = (await (await call("/api/devices", { token: body.token })).json()) as { platform: string }[];
  expect(devices.map((d) => d.platform)).toEqual(["ios", "unknown"]); // the first is the device from setup
});

test("wrong, expired and reused codes fail identically", async () => {
  const used = createPairingCode(db, ben, clock).code;
  expect((await call("/api/pair", { method: "POST", json: { code: used, deviceName: "A" } })).status).toBe(200);
  const expired = createPairingCode(db, ben, clock).code;
  clock += 16 * 60_000;
  const bodies = [];
  for (const code of ["WRONGWRONG", used, expired]) {
    const response = await call("/api/pair", { method: "POST", json: { code, deviceName: "B" } });
    expect(response.status).toBe(401);
    bodies.push(await response.text());
  }
  expect(new Set(bodies).size).toBe(1);
});

test("pairing is limited to 10 failures a minute and recovers", async () => {
  const attempt = (code: string) => call("/api/pair", { method: "POST", json: { code, deviceName: "A" } });
  for (let i = 0; i < 10; i++) expect((await attempt("WRONGWRONG")).status).toBe(401);
  const limited = await attempt("WRONGWRONG");
  expect(limited.status).toBe(429);
  expect(await errorCode(limited)).toBe("too_many_attempts");
  // A correct code is not even checked while limited.
  const { code } = createPairingCode(db, ben, clock);
  expect((await attempt(code)).status).toBe(429);
  clock += 60_000;
  expect((await attempt(code)).status).toBe(200);
});

test("bad pairing bodies are 400", async () => {
  for (const json of [{}, { code: "X" }, { code: "X", deviceName: 1 }, { code: "X", deviceName: "A", extra: true }]) {
    expect((await call("/api/pair", { method: "POST", json })).status).toBe(400);
  }
  expect((await call("/api/pair", { method: "POST", body: "nope" })).status).toBe(400);
});

test("requests without a valid token are 401, even with forged proxy headers", async () => {
  const forged = { "Tailscale-User-Login": "anna@example.test", "X-Forwarded-For": "100.64.0.1" };
  const response = await call("/api/me", { headers: forged });
  expect(response.status).toBe(401);
  expect(await errorCode(response)).toBe("unauthorized");
  expect((await call("/api/me", { headers: forged, token: "wrong" })).status).toBe(401);
});

test("cookie login needs a matching Origin; bearer needs none", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const login = await call("/api/pair", {
    method: "POST",
    json: { code, deviceName: "Browser", platform: "web", cookie: true },
    headers: { Origin: "https://lumi.example.test", Host: "lumi.example.test" },
  });
  const setCookie = login.headers.get("set-cookie") ?? "";
  expect(setCookie).toMatch(/^lumi_token=[\w-]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=31536000; Secure$/);
  expect(((await login.json()) as { user: { name: string } }).user.name).toBe("Ben");
  const cookie = setCookie.split(";")[0] ?? "";
  const host = new URL(server.url).host;

  expect((await call("/api/me", { headers: { Cookie: cookie, Origin: `http://${host}` } })).status).toBe(200);
  expect((await call("/api/me", { headers: { Cookie: cookie } })).status).toBe(403);
  expect((await call("/api/me", { headers: { Cookie: cookie, Origin: "http://evil.example.test" } })).status).toBe(403);
  // Every method is checked.
  const del = await call("/api/devices/1", { method: "DELETE", headers: { Cookie: cookie } });
  expect(del.status).toBe(403);
  expect((await call("/api/me", { token: benToken })).status).toBe(200);
});

test("a cookie over plain http gets no Secure flag", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const login = await call("/api/pair", {
    method: "POST",
    json: { code, deviceName: "Browser", cookie: true },
    headers: { Origin: `http://${new URL(server.url).host}` },
  });
  expect(login.headers.get("set-cookie")).not.toContain("Secure");
});

test("a cookie gets the Secure flag unless the request shows plain http", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const login = await call("/api/pair", {
    method: "POST",
    json: { code, deviceName: "Browser", cookie: true },
    headers: { "Sec-Fetch-Site": "same-origin" },
  });
  expect(login.headers.get("set-cookie")).toContain("; Secure");
});

test("GET and PATCH /api/me; the role cannot be changed", async () => {
  const patched = await call("/api/me", { method: "PATCH", token: benToken, json: { name: "Benno", voice: "v1" } });
  expect(await patched.json()).toEqual({
    id: ben,
    name: "Benno",
    role: "member",
    locale: "de-DE",
    timeZone: "Europe/Berlin",
    voice: "v1",
  });
  expect((await call("/api/me", { method: "PATCH", token: benToken, json: { role: "admin" } })).status).toBe(400);
  expect(((await (await call("/api/me", { token: benToken })).json()) as { role: string }).role).toBe("member");
});

test("devices: own list, own revoke, someone else's id is 404", async () => {
  const list = (await (await call("/api/devices", { token: annaToken })).json()) as { id: number }[];
  const annasDevice = list[0]?.id;
  const bensList = (await (await call("/api/devices", { token: benToken })).json()) as { id: number }[];
  expect(bensList).toHaveLength(1);
  expect((await call(`/api/devices/${annasDevice}`, { method: "DELETE", token: benToken })).status).toBe(404);
  expect((await call("/api/me", { token: annaToken })).status).toBe(200);
  expect((await call(`/api/devices/${bensList[0]?.id}`, { method: "DELETE", token: benToken })).status).toBe(204);
  expect((await call("/api/me", { token: benToken })).status).toBe(401);
});

test("device lists mark the device that asks", async () => {
  type Listed = { id: number; current: boolean };
  const issued = await call(`/api/users/${anna}/pairing-codes`, { method: "POST", token: annaToken });
  const { code } = (await issued.json()) as { code: string };
  const second = (await (
    await call("/api/pair", { method: "POST", json: { code, deviceName: "Annas iPad" } })
  ).json()) as {
    token: string;
  };
  const fromPhone = (await (await call("/api/devices", { token: annaToken })).json()) as Listed[];
  const fromTablet = (await (await call("/api/devices", { token: second.token })).json()) as Listed[];
  expect(fromPhone.map((d) => d.current)).toEqual([true, false]);
  expect(fromTablet.map((d) => d.current)).toEqual([false, true]);
  const asAdmin = (await (await call(`/api/users/${anna}/devices`, { token: annaToken })).json()) as Listed[];
  expect(asAdmin.map((d) => d.current)).toEqual([true, false]);
  const fromTabletAsAdmin = (await (
    await call(`/api/users/${anna}/devices`, { token: second.token })
  ).json()) as Listed[];
  expect(fromTabletAsAdmin.map((d) => d.current)).toEqual([false, true]);
});

test("an admin listing another user's devices sees none marked current", async () => {
  const issued = await call(`/api/users/${ben}/pairing-codes`, { method: "POST", token: annaToken });
  const { code } = (await issued.json()) as { code: string };
  expect((await call("/api/pair", { method: "POST", json: { code, deviceName: "Bens Tablet" } })).status).toBe(200);
  const listed = (await (await call(`/api/users/${ben}/devices`, { token: annaToken })).json()) as {
    current: boolean;
  }[];
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.map((d) => d.current)).toEqual(listed.map(() => false));
});

test("a member gets 403 on every admin route", async () => {
  const routes: [string, string][] = [
    ["GET", "/api/users"],
    ["POST", "/api/users"],
    ["DELETE", `/api/users/${anna}`],
    ["POST", `/api/users/${anna}/pairing-codes`],
    ["GET", `/api/users/${anna}/devices`],
    ["DELETE", `/api/users/${anna}/devices/1`],
  ];
  for (const [method, path] of routes) {
    const response = await call(path, { method, token: benToken, json: method === "POST" ? { name: "X" } : undefined });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("forbidden");
  }
});

test("an admin creates a user, issues a pairing code and revokes the user's device", async () => {
  const created = await call("/api/users", { method: "POST", token: annaToken, json: { name: "Cleo" } });
  expect(created.status).toBe(201);
  const cleo = (await created.json()) as { id: number; role: string; locale: string };
  expect(cleo).toMatchObject({ role: "member", locale: "de-DE" });
  const issued = await call(`/api/users/${cleo.id}/pairing-codes`, { method: "POST", token: annaToken });
  const { code, expiresAt, url } = (await issued.json()) as { code: string; expiresAt: string; url: string };
  expect(expiresAt).toBe(new Date(clock + 15 * 60_000).toISOString());
  expect(url).toBe(`lumi://pair?server=${encodeURIComponent("https://lumi.example.test")}&code=${code}`);
  const paired = (await (
    await call("/api/pair", { method: "POST", json: { code, deviceName: "Cleos Phone" } })
  ).json()) as {
    token: string;
  };
  const devices = (await (await call(`/api/users/${cleo.id}/devices`, { token: annaToken })).json()) as {
    id: number;
  }[];
  expect(devices).toHaveLength(1);
  const revoked = await call(`/api/users/${cleo.id}/devices/${devices[0]?.id}`, { method: "DELETE", token: annaToken });
  expect(revoked.status).toBe(204);
  expect((await call("/api/me", { token: paired.token })).status).toBe(401);
  expect((await call(`/api/users/9999/pairing-codes`, { method: "POST", token: annaToken })).status).toBe(404);
});

test("the pairing-code route fails loudly without LUMI_URL", async () => {
  const saved = process.env.LUMI_URL;
  delete process.env.LUMI_URL;
  try {
    const response = await call(`/api/users/${ben}/pairing-codes`, { method: "POST", token: annaToken });
    expect(response.status).toBe(500);
    expect(await errorCode(response)).toBe("server_misconfigured");
  } finally {
    process.env.LUMI_URL = saved;
  }
});

test("deleting yourself (the last admin) is refused; a user with memories is deleted", async () => {
  const self = await call(`/api/users/${anna}`, { method: "DELETE", token: annaToken });
  expect(self.status).toBe(400);
  createMemory(db, ben, { scope: "user", content: "Mag Tee", createdBy: "user" });
  const withMemories = await call(`/api/users/${ben}`, { method: "DELETE", token: annaToken });
  expect(withMemories.status).toBe(204);
  expect(db.query("SELECT count(*) AS n FROM memories").get()).toEqual({ n: 0 });
  expect((await call("/api/users/9999", { method: "DELETE", token: annaToken })).status).toBe(404);
});

// Sends the headers, runs `between`, then sends the body: the request is slow, the server state moves on.
function slowRequest(
  method: string,
  path: string,
  json: unknown,
  options: { headers?: Record<string, string>; between?: () => void } = {},
): Promise<{ status: number; body: string }> {
  const body = JSON.stringify(json);
  const extra = Object.entries({ "Content-Type": "application/json", ...options.headers })
    .map(([key, value]) => `${key}: ${value}\r\n`)
    .join("");
  return new Promise((resolve) => {
    const socket = connect(server.port as number, "127.0.0.1", () => {
      const head = `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n${extra}`;
      socket.write(`${head}Content-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
      setTimeout(() => {
        options.between?.();
        socket.write(body);
      }, 100);
    });
    let out = "";
    socket.on("data", (chunk) => (out += String(chunk)));
    socket.on("close", () => resolve({ status: Number(out.split(" ")[1]), body: out.split("\r\n\r\n")[1] ?? "" }));
  });
}

test("concurrent slow wrong attempts still stop at the limit", async () => {
  const results = await Promise.all(
    Array.from({ length: 11 }, () => slowRequest("POST", "/api/pair", { code: "WRONGWRONG", deviceName: "A" })),
  );
  const counts = results.map((r) => r.status).sort();
  expect(counts.filter((s) => s === 401)).toHaveLength(10);
  expect(counts.filter((s) => s === 429)).toHaveLength(1);
});

test("a code that expires while the body arrives is refused", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const result = await slowRequest(
    "POST",
    "/api/pair",
    { code, deviceName: "A" },
    { between: () => (clock += 16 * 60_000) },
  );
  expect(result.status).toBe(401);
});

test("a user deleted while the body arrives gets 401 and nothing changes", async () => {
  const cleo = createUser(db, { name: "Cleo", role: "member", ...profile });
  const token = tokenFor(cleo.id);
  const result = await slowRequest(
    "PATCH",
    "/api/me",
    { name: "Neu" },
    {
      headers: { Authorization: `Bearer ${token}` },
      between: () => db.query("DELETE FROM users WHERE id = ?").run(cleo.id),
    },
  );
  expect(result.status).toBe(401);
  expect(db.query("SELECT count(*) AS n FROM users WHERE name = 'Neu'").get()).toEqual({ n: 0 });
});

test("ids of deleted users are not reused", () => {
  const cleo = createUser(db, { name: "Cleo", role: "member", ...profile });
  db.query("DELETE FROM users WHERE id = ?").run(cleo.id);
  expect(createUser(db, { name: "Dora", role: "member", ...profile }).id).toBeGreaterThan(cleo.id);
  const device = db.query<{ id: number }, []>("SELECT max(id) AS id FROM devices").get()?.id ?? 0;
  db.query("DELETE FROM devices WHERE id = ?").run(device);
  tokenFor(anna);
  expect(db.query<{ id: number }, []>("SELECT max(id) AS id FROM devices").get()?.id).toBeGreaterThan(device);
});

test("a body that is not application/json is 400 and not a failed attempt", async () => {
  for (let i = 0; i < 12; i++) {
    const response = await call("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ code: "WRONGWRONG", deviceName: "A" }),
    });
    expect(response.status).toBe(400);
  }
  const jsonp = await call("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/jsonp" },
    body: JSON.stringify({ code: "WRONGWRONG", deviceName: "A" }),
  });
  expect(jsonp.status).toBe(400);
  const { code } = createPairingCode(db, ben, clock);
  const ok = await call("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ code, deviceName: "A" }),
  });
  expect(ok.status).toBe(200);
});

test("prototype keys in a body are 400", async () => {
  for (const key of ["__proto__", "constructor", "toString"]) {
    const body = `{"${key}":"x"}`;
    const headers = { "Content-Type": "application/json" };
    expect((await call("/api/pair", { method: "POST", headers, body })).status).toBe(400);
    expect((await call("/api/me", { method: "PATCH", headers, body, token: benToken })).status).toBe(400);
  }
});

test("cookie requests need Origin, or Sec-Fetch-Site same-origin; websockets always Origin", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const login = await call("/api/pair", {
    method: "POST",
    json: { code, deviceName: "Browser", cookie: true },
    headers: { Origin: `http://${new URL(server.url).host}` },
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const status = async (headers: Record<string, string>) =>
    (await call("/api/me", { headers: { Cookie: cookie, ...headers } })).status;
  expect(await status({ "Sec-Fetch-Site": "same-origin" })).toBe(200);
  expect(await status({})).toBe(403);
  expect(await status({ "Sec-Fetch-Site": "cross-site" })).toBe(403);
  expect(await status({ Upgrade: "websocket", "Sec-Fetch-Site": "same-origin" })).toBe(403);
  const evil = { Origin: "http://evil.example.test", Cookie: cookie };
  expect((await call("/api/me", { headers: evil, token: benToken })).status).toBe(200);
});

test("cookie pairing needs a matching Origin, checked before the code", async () => {
  const { code } = createPairingCode(db, ben, clock);
  const attempt = (headers: Record<string, string>, c = code) =>
    call("/api/pair", { method: "POST", json: { code: c, deviceName: "B", cookie: true }, headers });
  expect((await attempt({})).status).toBe(403);
  expect((await attempt({ Origin: "http://evil.example.test" })).status).toBe(403);
  for (let i = 0; i < 12; i++)
    expect((await attempt({ Origin: "http://evil.example.test" }, "WRONGWRONG")).status).toBe(403);
  const ok = await attempt({ Origin: `http://${new URL(server.url).host}` });
  expect(ok.status).toBe(200);
  expect(Object.keys((await ok.json()) as object)).toEqual(["user"]);
});

test("ids must be plain positive integers", async () => {
  for (const id of ["0x2", "2e0", "0", "01", "-1"]) {
    expect((await call(`/api/users/${id}/devices`, { token: annaToken })).status).toBe(404);
  }
});

test("invalid locale or time zone is 400", async () => {
  for (const json of [{ timeZone: "Not/AZone" }, { locale: "xx_!!" }, { locale: "xx" }, { timeZone: "+01:00" }]) {
    expect((await call("/api/me", { method: "PATCH", token: benToken, json })).status).toBe(400);
    expect((await call("/api/users", { method: "POST", token: annaToken, json: { name: "X", ...json } })).status).toBe(
      400,
    );
  }
  expect(
    (await call("/api/me", { method: "PATCH", token: benToken, json: { locale: "en-US", timeZone: "UTC" } })).status,
  ).toBe(200);
  // The time zone is stored in its canonical spelling.
  const patched = await call("/api/me", { method: "PATCH", token: benToken, json: { timeZone: "europe/berlin" } });
  expect(((await patched.json()) as { timeZone: string }).timeZone).toBe("Europe/Berlin");
});

test("the token of a user deleted over HTTP stops working", async () => {
  const cleo = createUser(db, { name: "Cleo", role: "member", ...profile });
  const token = tokenFor(cleo.id);
  expect((await call(`/api/users/${cleo.id}`, { method: "DELETE", token: annaToken })).status).toBe(204);
  expect((await call("/api/me", { token })).status).toBe(401);
});

type Json = Record<string, unknown>;
const memories = async (query: string, token = annaToken) =>
  (await (await call(`/api/memories${query}`, { token })).json()) as Json[];
const post = (json: unknown, token = annaToken) => call("/api/memories", { method: "POST", token, json });

test("POST /api/memories creates for the caller and returns the memory JSON; the embedding follows", async () => {
  const response = await post({ content: "Oma Gerda mag Lilien", scope: "family", tags: [" Oma ", "Blumen"] });
  expect(response.status).toBe(201);
  const created = (await response.json()) as Json;
  expect(created).toEqual({
    id: expect.any(Number) as number,
    scope: "family",
    mine: true,
    content: "Oma Gerda mag Lilien",
    previousContent: null,
    sensitive: false,
    suggestedScope: null,
    tags: ["blumen", "oma"],
    createdBy: "user",
    updatedAt: new Date(clock).toISOString(),
  });
  for (let i = 0; i < 200 && embedder.requests.length === 0; i++) await Bun.sleep(5);
  expect(embedder.requests[0]?.input).toEqual(["title: none | text: Oma Gerda mag Lilien"]);
  const bad = [
    {},
    { content: "x" },
    { content: "x", scope: "everyone" },
    { content: "x", scope: "user", tags: "oma" },
    { content: "x", scope: "user", tags: ["a", "b", "c", "d", "e", "f"] },
    { content: "x", scope: "user", tags: [""] },
    { content: "x", scope: "user", ownerUserId: ben },
  ];
  for (const json of bad) expect((await post(json)).status).toBe(400);
});

test("GET /api/memories: visible only, newest first, scope, every tag, and keyword q; mine marks the caller's", async () => {
  const at = (minutes: number) => clock + minutes * 60_000;
  const make = (userId: number, content: string, scope: "family" | "user", tags: string[], minutes: number) =>
    createMemory(db, userId, { scope, content, createdBy: "user", tags }, at(minutes)).id;
  const garten = make(anna, "Gartenfest im Juni", "family", ["garten", "fest"], 1);
  const beet = make(ben, "Ben gießt das Beet", "family", ["garten"], 2);
  const tee = make(anna, "Anna trinkt Tee", "user", ["tee"], 3);
  make(ben, "Bens Garten-Geheimnis", "user", ["garten", "fest"], 4);
  expect((await memories("")).map((m) => m.id)).toEqual([tee, beet, garten]);
  expect((await memories("")).map((m) => m.mine)).toEqual([true, false, true]);
  expect((await memories("?scope=family")).map((m) => m.id)).toEqual([beet, garten]);
  expect((await memories("?scope=user")).map((m) => m.id)).toEqual([tee]);
  expect((await memories("?tag=garten")).map((m) => m.id)).toEqual([beet, garten]);
  expect((await memories("?tag=garten&tag=fest")).map((m) => m.id)).toEqual([garten]);
  expect((await memories("?q=Geheimnis")).map((m) => m.id)).toEqual([]);
  expect((await memories("?q=Beet&scope=family")).map((m) => m.id)).toEqual([beet]);
  expect((await memories("?q=Garten&scope=user")).map((m) => m.id)).toEqual([]);
  expect(Object.keys((await memories(""))[0] ?? {})).not.toContain("ownerUserId");
  expect((await call("/api/memories?scope=all", { token: annaToken })).status).toBe(400);
  const tags = (await (await call("/api/memories/tags", { token: annaToken })).json()) as Json[];
  expect(tags).toEqual([
    { tag: "garten", count: 2 },
    { tag: "fest", count: 1 },
    { tag: "tee", count: 1 },
  ]);
  const own = (await (await call("/api/memories/tags?scope=user", { token: annaToken })).json()) as Json[];
  expect(own).toEqual([{ tag: "tee", count: 1 }]);
});

test("PATCH and DELETE /api/memories/:id with ifUpdatedAt leave a memory alone that changed since", async () => {
  const id = createMemory(db, anna, { scope: "user", content: "Annas Geheimnis", createdBy: "user" }, clock).id;
  const path = `/api/memories/${id}`;
  const patch = (json: unknown) => call(path, { method: "PATCH", token: annaToken, json });
  clock += 1000;
  const updated = (await (await patch({ content: "Anna mag Tee" })).json()) as Json;
  expect(updated.previousContent).toBe("Annas Geheimnis");
  clock += 1000;
  const shared = (await (await patch({ scope: "family" })).json()) as Json;
  // The Undo of the update: its earlier wording must not land in what is now a family memory.
  const undo = await patch({ content: updated.previousContent, ifUpdatedAt: updated.updatedAt });
  expect(undo.status).toBe(409);
  expect(((await undo.json()) as Json).error).toMatchObject({ code: "changed" });
  const stale = encodeURIComponent(updated.updatedAt as string);
  expect((await call(`${path}?ifUpdatedAt=${stale}`, { method: "DELETE", token: annaToken })).status).toBe(409);
  expect(db.query("SELECT content, scope FROM memories WHERE id = ?").get(id)).toEqual({
    content: "Anna mag Tee",
    scope: "family",
  });
  const retagged = await patch({ tags: ["tee"], ifUpdatedAt: shared.updatedAt });
  expect(retagged.status).toBe(200);
  // The retag is a change too, even in the same millisecond: a delete needs its version.
  const current = encodeURIComponent(((await retagged.json()) as Json).updatedAt as string);
  expect((await call(`${path}?ifUpdatedAt=${current}`, { method: "DELETE", token: annaToken })).status).toBe(204);
});

test("PATCH and DELETE /api/memories/:id: family by anyone, someone else's private is 404", async () => {
  const secret = createMemory(db, anna, { scope: "user", content: "Annas Geheimnis", createdBy: "user" }).id;
  const shared = createMemory(db, anna, { scope: "family", content: "Müll am Dienstag", createdBy: "user" }).id;
  const patch = (id: number, json: unknown, token = benToken) =>
    call(`/api/memories/${id}`, { method: "PATCH", token, json });
  const remove = (id: number, token = benToken) => call(`/api/memories/${id}`, { method: "DELETE", token });
  expect((await patch(secret, { content: "Überschrieben" })).status).toBe(404);
  expect((await remove(secret)).status).toBe(404);
  expect((await patch(999, { content: "x" })).status).toBe(404);
  const edited = await patch(shared, { content: "Müll am Mittwoch", tags: ["haus"] });
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({
    content: "Müll am Mittwoch",
    previousContent: "Müll am Dienstag",
    mine: false,
    tags: ["haus"],
  });
  expect((await patch(shared, { scope: "user" })).status).toBe(403);
  expect((await patch(shared, { scope: "user" }, annaToken)).status).toBe(200);
  expect((await patch(shared, { scope: "family" }, annaToken)).status).toBe(200);
  expect((await patch(shared, { content: "" })).status).toBe(400);
  expect((await remove(shared)).status).toBe(204);
  expect((await remove(shared)).status).toBe(404);
  expect((await memories("", annaToken)).map((m) => m.content)).toEqual(["Annas Geheimnis"]);
});

test("PATCH and DELETE of someone else's private memory answer exactly like a missing id", async () => {
  const secret = createMemory(db, anna, { scope: "user", content: "Annas Geheimnis", createdBy: "user" }).id;
  const answer = async (response: Response) => ({ status: response.status, body: await response.text() });
  for (const init of [
    { method: "PATCH", json: { content: "x" } },
    { method: "PATCH", json: { scope: "family" } },
    { method: "DELETE" },
  ]) {
    const foreign = await answer(await call(`/api/memories/${secret}`, { ...init, token: benToken }));
    const missing = await answer(await call(`/api/memories/${secret + 100}`, { ...init, token: benToken }));
    expect(foreign).toEqual(missing);
    expect(foreign.status).toBe(404);
  }
});

test("the suggestion to share: shown to the owner, cleared by sharing, a content edit or the PATCH", async () => {
  const suggested = (content: string) =>
    createMemory(db, anna, { scope: "user", content, createdBy: "extractor", suggestedScope: "family" }).id;
  const patch = (id: number, json: unknown, token = annaToken) =>
    call(`/api/memories/${id}`, { method: "PATCH", token, json });
  const vet = suggested("Pelle muss am Dienstag zum Tierarzt");
  const bin = suggested("Der Müll kommt dienstags");
  const milk = suggested("Die Milch ist alle");
  const bread = suggested("Das Brot ist im Kasten");
  expect((await memories("")).map((m) => m.suggestedScope)).toEqual(["family", "family", "family", "family"]);
  // Tags alone keep it.
  expect(await (await patch(vet, { tags: ["pelle"] })).json()).toMatchObject({ suggestedScope: "family" });
  expect(await (await patch(vet, { scope: "family" })).json()).toMatchObject({ scope: "family", suggestedScope: null });
  expect(await (await patch(bin, { content: "Der Müll kommt mittwochs" })).json()).toMatchObject({
    suggestedScope: null,
  });
  for (const value of ["family", "user", false, 0]) {
    expect((await patch(milk, { suggestedScope: value })).status).toBe(400);
  }
  expect(await (await patch(milk, { suggestedScope: null })).json()).toMatchObject({ suggestedScope: null });
  // Someone else's private memory answers like a missing one.
  const foreign = await patch(bread, { suggestedScope: null }, benToken);
  const missing = await patch(bread + 100, { suggestedScope: null }, benToken);
  expect(foreign.status).toBe(404);
  expect(await foreign.text()).toBe(await missing.text());
  // Newest change first: each write moves the version forward, also with the clock standing still.
  expect((await memories("")).map((m) => [m.content, m.suggestedScope])).toEqual([
    ["Pelle muss am Dienstag zum Tierarzt", null],
    ["Die Milch ist alle", null],
    ["Der Müll kommt mittwochs", null],
    ["Das Brot ist im Kasten", "family"],
  ]);
});

test("only the owner sees a suggestion", async () => {
  // Only a private memory gets one, and only its owner sees those; this row exists to test the rule itself.
  const id = createMemory(db, anna, {
    scope: "family",
    content: "Der Müll kommt dienstags",
    createdBy: "extractor",
    suggestedScope: "family",
  }).id;
  expect((await memories("", annaToken)).find((m) => m.id === id)?.suggestedScope).toBe("family");
  expect((await memories("", benToken)).find((m) => m.id === id)?.suggestedScope).toBeNull();
});

test("every answer is no-store: JSON, errors, 204, a refused upgrade and the page", async () => {
  const memory = createMemory(db, anna, { scope: "user", content: "Anna likes tea", createdBy: "user" }, clock);
  const conversation = (await (
    await call("/api/conversations", { method: "POST", token: annaToken, json: {} })
  ).json()) as {
    id: number;
  };
  const answers: [string, number, () => Promise<Response>][] = [
    ["health", 200, () => call("/api/health")],
    ["me", 200, () => call("/api/me", { token: annaToken })],
    ["devices", 200, () => call("/api/devices", { token: annaToken })],
    ["users", 200, () => call("/api/users", { token: annaToken })],
    ["conversations", 200, () => call("/api/conversations", { token: annaToken })],
    ["messages", 200, () => call(`/api/conversations/${conversation.id}/messages`, { token: annaToken })],
    ["search", 200, () => call("/api/search?q=tea", { token: annaToken })],
    ["memories", 200, () => call("/api/memories", { token: annaToken })],
    [
      "memory 201",
      201,
      () => call("/api/memories", { method: "POST", token: annaToken, json: { content: "x", scope: "user" } }),
    ],
    ["204", 204, () => call(`/api/memories/${memory.id}`, { method: "DELETE", token: annaToken })],
    ["400", 400, () => call("/api/search", { token: annaToken })],
    ["401", 401, () => call("/api/me")],
    ["403", 403, () => call("/api/users", { token: benToken })],
    ["404 route", 404, () => call("/api/nothing", { token: annaToken })],
    ["404 id", 404, () => call("/api/memories/999999", { method: "DELETE", token: annaToken })],
    ["upgrade refused", 400, () => call("/api/voice", { token: annaToken })],
    ["page", 200, () => call("/")],
    ["404 outside /api", 404, () => call("/nothing")],
  ];
  for (const [what, status, answer] of answers) {
    const response = await answer();
    expect([what, response.status]).toEqual([what, status]);
    expect([what, response.headers.get("cache-control")]).toEqual([what, "no-store"]);
  }
});

test("an unexpected error is a 500 that is no-store too", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    db.close();
    const response = await call("/api/me", { token: annaToken });
    expect(response.status).toBe(500);
    expect(await errorCode(response)).toBe("internal");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(errors).toHaveBeenCalledTimes(1);
  } finally {
    errors.mockRestore();
  }
});
