// The browser test page: static files from server/public/, and logging in from its origin.
import { connect } from "node:net";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createPairingCode } from "../src/auth.ts";
import { openDatabase } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { createUser } from "../src/store.ts";
import { startFakeEmbed } from "./fake-embed.ts";

const embedder = startFakeEmbed();
let server: ReturnType<typeof startServer>;
let db: ReturnType<typeof openDatabase>;

beforeEach(async () => {
  await server?.stop(true);
  db = openDatabase(":memory:");
  server = startServer(db, 0, {
    llm: { url: "http://127.0.0.1:9/v1", model: "unused" },
    embed: { url: embedder.url, model: "embed-test" },
  });
});
afterAll(async () => {
  await server.stop(true);
  await embedder.stop();
});

const get = (path: string) => fetch(new URL(path, server.url));

/** Sends a raw request line, so the path reaches the server exactly as written. Returns the status code. */
async function rawStatus(path: string): Promise<number> {
  const { hostname, port } = new URL(server.url);
  const text = await new Promise<string>((resolve, reject) => {
    let data = "";
    const socket = connect(Number(port), hostname, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => (data += chunk.toString()));
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
  return Number(text.split(" ")[1]);
}

test("GET / serves the page with a strict CSP and no caching", async () => {
  const response = await get("/");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const csp = response.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("default-src 'self'");
  expect(csp).not.toContain("unsafe");
  expect(await response.text()).toContain("<title>Lumi test page</title>");
});

test("the page's other files are served by name with their content type", async () => {
  const types: Record<string, string> = {
    "/app.js": "text/javascript; charset=utf-8",
    "/lib.js": "text/javascript; charset=utf-8",
    "/audio-worklet.js": "text/javascript; charset=utf-8",
    "/style.css": "text/css; charset=utf-8",
    "/index.html": "text/html; charset=utf-8",
  };
  for (const [path, type] of Object.entries(types)) {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});

test("only files in public/ are served: path tricks are 404", async () => {
  for (const path of [
    "/../src/main.ts",
    "/..%2Fsrc%2Fmain.ts",
    "/%2e%2e/package.json",
    "/%2Fetc%2Fpasswd",
    "//etc/passwd",
    "/public/app.js",
    "/app.js/",
    "/app.js%00",
    "/APP.JS",
    "/package.json",
    "/src/main.ts",
    "/nope.js",
  ]) {
    expect({ path, status: await rawStatus(path) }).toEqual({ path, status: 404 });
  }
  expect(await rawStatus("/app.js")).toBe(200);
});

test("only GET serves files", async () => {
  for (const method of ["POST", "PUT", "HEAD", "OPTIONS", "DELETE"]) {
    const response = await fetch(new URL("/app.js", server.url), { method });
    expect({ method, status: response.status }).toEqual({ method, status: 404 });
  }
});

test("a query string still serves the file", async () => {
  const response = await get("/app.js?v=1");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
});

test("every file has nosniff and the CSP; the HTML also by name, with no referrer", async () => {
  for (const path of ["/", "/index.html", "/app.js", "/lib.js", "/audio-worklet.js", "/style.css", "/favicon.svg"]) {
    const response = await get(path);
    expect({ path, status: response.status }).toEqual({ path, status: 200 });
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
  }
  for (const path of ["/", "/index.html"]) {
    expect((await get(path)).headers.get("referrer-policy")).toBe("no-referrer");
  }
});

test("the favicon is a same-origin SVG linked from the page", async () => {
  const response = await get("/favicon.svg");
  expect(response.headers.get("content-type")).toBe("image/svg+xml");
  expect(await response.text()).not.toMatch(/<script|\son[a-z]+\s*=|href/i);
  expect(await (await get("/")).text()).toContain('<link rel="icon" href="/favicon.svg"');
});

test("the API is unchanged: health, and the error format for unknown paths", async () => {
  const health = await get("/api/health");
  expect(await health.json()).toEqual({ status: "ok" });
  for (const path of ["/api/x", "/api/", "/api"]) {
    const response = await get(path);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
  }
});

test("the page has no inline script or style, so the CSP holds", async () => {
  const html = await (await get("/")).text();
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  expect(scripts.length).toBeGreaterThan(0);
  for (const [, attributes, body] of scripts) {
    expect(attributes).toMatch(/\bsrc="[^":]+"/);
    expect(body?.trim()).toBe("");
  }
  expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  expect(html).not.toMatch(/\sstyle\s*=/i);
  expect(html).not.toMatch(/<style\b/i);
  expect(html).not.toMatch(/https?:\/\//i);
});

test("pairing with a cookie from the page's origin logs the browser in", async () => {
  const anna = createUser(db, { name: "Anna", role: "admin", locale: "de-DE", timeZone: "Europe/Berlin" }).id;
  const { code } = createPairingCode(db, anna, Date.now());
  const origin = new URL(server.url).origin;
  const page = await get("/");
  expect(page.headers.get("set-cookie")).toBeNull();
  const login = await fetch(new URL("/api/pair", server.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ code, deviceName: "Test browser", platform: "web", cookie: true }),
  });
  expect(login.status).toBe(200);
  expect(Object.keys((await login.json()) as object)).toEqual(["user"]);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  expect(cookie).toMatch(/^lumi_token=/);
  // What the page does after a reload: a same-origin GET carries no Origin, only Sec-Fetch-Site.
  const me = await fetch(new URL("/api/me", server.url), {
    headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
  });
  expect(me.status).toBe(200);
  expect(((await me.json()) as { name: string }).name).toBe("Anna");
});
