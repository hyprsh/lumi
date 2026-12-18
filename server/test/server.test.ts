import type { Database } from "bun:sqlite";
import { connect } from "node:net";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createPairingCode, pairDevice } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { createMemory, createUser } from "../src/store.ts";

const profile = { locale: "de-DE", timeZone: "Europe/Berlin" };
let clock = 1_800_000_000_000;
let db: Database;
let server: ReturnType<typeof startServer>;
let annaToken: string;
let benToken: string;
let anna: number;
let ben: number;

process.env.LUMI_URL = "https://lumi.example.test";

beforeEach(async () => {
  await server?.stop(true);
  db = openDatabase(":memory:");
  server = startServer(db, 0, { clock: () => clock, llm: { url: "http://127.0.0.1:9/v1", model: "unused" } });
  anna = createUser(db, { name: "Anna", role: "admin", ...profile }).id;
  ben = createUser(db, { name: "Ben", role: "member", ...profile }).id;
  annaToken = tokenFor(anna);
  benToken = tokenFor(ben);
});
afterAll(() => server.stop(true));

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

test("deleting yourself (the last admin) is refused; users with memories give 409", async () => {
  const self = await call(`/api/users/${anna}`, { method: "DELETE", token: annaToken });
  expect(self.status).toBe(400);
  createMemory(db, ben, { scope: "user", content: "Mag Tee", createdBy: "user" });
  const withMemories = await call(`/api/users/${ben}`, { method: "DELETE", token: annaToken });
  expect(withMemories.status).toBe(409);
  expect(await errorCode(withMemories)).toBe("user_has_memories");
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
