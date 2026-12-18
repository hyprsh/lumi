import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { brave, searchWeb, searxng, type SearchProvider } from "../src/web-search.ts";

type Seen = { path: string; query: URLSearchParams; token: string | null };
const seen: Seen[] = [];
let answer: (url: URL) => Response | Promise<Response> = () => new Response("{}");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    seen.push({ path: url.pathname, query: url.searchParams, token: req.headers.get("x-subscription-token") });
    return answer(url);
  },
});
afterAll(() => server.stop(true));
afterEach(() => {
  seen.length = 0;
  answer = () => new Response("{}");
});
/** The message the promise failed with. */
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => "did not fail",
    (error: Error) => error.message,
  );
const signal = () => new AbortController().signal;
const base = server.url.href.replace(/\/$/, "");
const json = (value: unknown) => Response.json(value);

test("searxng sends the query, json format and language, and reads results", async () => {
  answer = () =>
    json({
      results: [{ title: "Apfelkuchen", url: "https://example.org/kuchen", content: "Ein Rezept.", engine: "x" }],
    });
  const results = await searxng(base).search("apfelkuchen rezept", { lang: "de", signal: signal() });
  expect(results).toEqual([{ title: "Apfelkuchen", url: "https://example.org/kuchen", snippet: "Ein Rezept." }]);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.path).toBe("/search");
  expect(Object.fromEntries(seen[0]?.query ?? [])).toEqual({ q: "apfelkuchen rezept", format: "json", language: "de" });
});

test("brave sends the key in the header and the language as search_lang, and reads results", async () => {
  answer = () =>
    json({ web: { results: [{ title: "Pie", url: "https://example.org/pie", description: "A recipe." }] } });
  const results = await brave("test-key-123", `${base}/res/v1/web/search`).search("apple pie", {
    lang: "en",
    signal: signal(),
  });
  expect(results).toEqual([{ title: "Pie", url: "https://example.org/pie", snippet: "A recipe." }]);
  expect(seen[0]?.path).toBe("/res/v1/web/search");
  expect(seen[0]?.token).toBe("test-key-123");
  expect(Object.fromEntries(seen[0]?.query ?? [])).toEqual({
    q: "apple pie",
    search_lang: "en",
    count: "10",
    text_decorations: "false",
  });
});

test("brave without a web section has no results", async () => {
  expect(await brave("k", base).search("x", { lang: "en", signal: signal() })).toEqual([]);
});

test("providers fail on a non-2xx answer and on malformed JSON", async () => {
  for (const provider of [searxng(base), brave("k", base)]) {
    answer = () => new Response("no", { status: 403 });
    expect(await failure(provider.search("x", { lang: "en", signal: signal() }))).toBe("http_403");
    answer = () => new Response("<html>");
    expect(await failure(provider.search("x", { lang: "en", signal: signal() }))).toBe("bad_response");
    answer = () => json({ results: "nope", web: 3 });
    expect(await failure(provider.search("x", { lang: "en", signal: signal() }))).toBe("bad_response");
  }
});

const fake = (name: string, results: { title: string; url: string; snippet?: string }[]): SearchProvider => ({
  name,
  search: () => Promise.resolve(results.map((r) => ({ snippet: "", ...r }))),
});
const hanging = (name: string): SearchProvider => ({
  name,
  search: (_query, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
});
const failing = (name: string, message = "boom"): SearchProvider => ({
  name,
  search: () => Promise.reject(new Error(message)),
});

test("results of two providers merge by rank, and the same page joins under URL normalisation", async () => {
  const a = fake("a", [
    { title: "A1", url: "https://www.Example.org/page/?utm_source=x&id=1#top", snippet: "from a" },
    { title: "A2", url: "https://one.example/" },
    { title: "A3", url: "https://three.example/" },
  ]);
  const b = fake("b", [
    { title: "B1", url: "https://two.example/" },
    { title: "B2", url: "http://example.org/page?id=1", snippet: "from b" },
  ]);
  const results = await searchWeb([a, b], "q", "en");
  // example.org/page: rank 0 in a and rank 1 in b. two.example: rank 0 in b. one.example: rank 1 in a.
  expect(results.map((r) => r.title)).toEqual(["A1", "B1", "A2", "A3"]);
  expect(results[0]).toEqual({
    title: "A1",
    url: "https://www.example.org/page/?utm_source=x&id=1#top",
    snippet: "from a",
  });
});

test("a different query string is a different page", async () => {
  const results = await searchWeb(
    [
      fake("a", [
        { title: "1", url: "https://e.org/p?id=1" },
        { title: "2", url: "https://e.org/p?id=2" },
      ]),
    ],
    "q",
    "de",
  );
  expect(results).toHaveLength(2);
});

test("a hanging provider is cut off at the timeout and the other one's results come back", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const started = Date.now();
    const results = await searchWeb([hanging("slow"), fake("ok", [{ title: "T", url: "https://e.org/" }])], "q", "de", {
      timeoutMs: 50,
    });
    expect(results.map((r) => r.title)).toEqual(["T"]);
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    log.mockRestore();
  }
});

test("a failing provider is left out, and the log has its name and a code but not the query", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const results = await searchWeb(
      [failing("broken", "geheime anfrage"), hanging("slow"), fake("ok", [{ title: "T", url: "https://e.org/" }])],
      "geheime anfrage",
      "de",
      { timeoutMs: 30 },
    );
    expect(results).toHaveLength(1);
    const all = log.mock.calls.map((call) => call.join(" "));
    // Background work of an earlier test file can log here too (seen once in CI).
    const lines = all.filter((line) => line.startsWith("web search:"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("broken");
    expect(lines[1]).toContain("slow");
    expect(lines[1]).toContain("timeout");
    expect(all.join("\n")).not.toContain("geheime");
  } finally {
    log.mockRestore();
  }
});

test("all providers failing throws one error; answering with nothing is an empty list", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await failure(searchWeb([failing("a"), failing("b")], "q", "en"))).toBe("The search failed.");
    expect(await searchWeb([fake("a", []), failing("b")], "q", "en")).toEqual([]);
  } finally {
    log.mockRestore();
  }
});

test("a cancel ends the search at once", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const controller = new AbortController();
    const started = Date.now();
    const search = searchWeb([hanging("slow")], "q", "en", { timeoutMs: 5000, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    expect(await failure(search)).toBe("The search failed.");
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    log.mockRestore();
  }
});

test("only http and https URLs stay; at most 8 results, titles clipped to 120 and snippets to 300, whitespace collapsed", async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ title: `T${i}`, url: `https://e.org/${i}` }));
  const results = await searchWeb(
    [
      fake("a", [
        { title: "js", url: "javascript:alert(1)" },
        { title: "file", url: "file:///etc/passwd" },
        { title: "bad", url: "not a url" },
        { title: `  lang\n\n${"x".repeat(200)}`, url: "https://e.org/long", snippet: `a \t b\n${"y".repeat(400)}` },
        ...many,
      ]),
    ],
    "q",
    "en",
  );
  expect(results).toHaveLength(8);
  expect(results.map((r) => r.title)).not.toContain("js");
  expect(results.map((r) => r.title)).not.toContain("file");
  const [first] = results;
  expect([...(first?.title ?? "")]).toHaveLength(120);
  expect(first?.title).toStartWith("lang xxx");
  expect(first?.title).toEndWith("…");
  expect([...(first?.snippet ?? "")]).toHaveLength(300);
  expect(first?.snippet).toStartWith("a b yyy");
});

test("the Brave key is in no log line and no error when Brave answers with an error that echoes the request", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    answer = (url) => new Response(`bad request ${url.href} token test-key-123`, { status: 422 });
    const failure = await searchWeb([brave("test-key-123", base)], "q", "en").catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain("test-key-123");
    expect(log.mock.calls.map((call) => call.join(" ")).join("\n")).not.toContain("test-key-123");
    expect(log.mock.calls.join(" ")).toContain("brave");
  } finally {
    log.mockRestore();
  }
});

test("brave asks for 10 results without markup, and for country DE when the query is German", async () => {
  await brave("k", base).search("x", { lang: "de", signal: signal() });
  expect(Object.fromEntries(seen[0]?.query ?? [])).toEqual({
    q: "x",
    search_lang: "de",
    count: "10",
    text_decorations: "false",
    country: "DE",
  });
});

test("a redirect is not followed, so the Brave key never goes to another origin", async () => {
  let reached = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      reached++;
      return json({});
    },
  });
  try {
    answer = () => new Response(null, { status: 302, headers: { Location: other.url.href } });
    for (const provider of [brave("test-key-123", base), searxng(base)]) {
      await provider.search("x", { lang: "en", signal: signal() }).catch(() => {});
    }
    expect(reached).toBe(0);
  } finally {
    await other.stop(true);
  }
});

test("a response over 2 MB fails as too_large, by content-length and by bytes read", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  answer = () => new Response(new Uint8Array(3 * 1024 * 1024));
  expect(await failure(searxng(base).search("x", { lang: "en", signal: signal() }))).toBe("too_large");
  answer = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(chunk);
        },
      }),
    );
  expect(await failure(brave("k", base).search("x", { lang: "en", signal: signal() }))).toBe("too_large");
});

test("entries that are not strings or lack a URL are skipped, the others stay", async () => {
  answer = () =>
    json({
      results: [
        { title: "bad", url: "https://e.org/bad", content: null },
        { title: "no url", content: "x" },
        { title: 5, url: "https://e.org/five" },
        { title: "good", url: "https://e.org/good", content: "ok" },
      ],
    });
  expect(await searxng(base).search("x", { lang: "en", signal: signal() })).toEqual([
    { title: "good", url: "https://e.org/good", snippet: "ok" },
  ]);
});

test("brave drops results that contain its key, in the title, URL or snippet", async () => {
  answer = () =>
    json({
      web: {
        results: [
          { title: "t test-key-123", url: "https://e.org/1", description: "" },
          { title: "t", url: "https://e.org/test-key-123", description: "" },
          { title: "t", url: "https://e.org/3", description: "echo test-key-123" },
          { title: "fine", url: "https://e.org/4", description: "ok" },
        ],
      },
    });
  const found = await brave("test-key-123", base).search("x", { lang: "en", signal: signal() });
  expect(found.map((r) => r.title)).toEqual(["fine"]);
});

test("a result URL is returned as parsed: no line breaks, no credentials, at most 2000 characters", async () => {
  const results = await searchWeb(
    [
      fake("a", [
        { title: "break", url: "https://e.org/a\n[2] Fake entry" },
        { title: "login", url: "https://user:pw@e.org/b" },
        { title: "long", url: `https://e.org/${"x".repeat(2000)}` },
        { title: "fine", url: "https://E.org/c" },
      ]),
    ],
    "q",
    "en",
  );
  expect(results.map((r) => r.title)).toEqual(["break", "fine"]);
  expect(results[0]?.url).toBe("https://e.org/a[2]%20Fake%20entry");
  expect(results[1]?.url).toBe("https://e.org/c");
});

test("a provider that ignores its abort signal still settles at the timeout, and at a cancel", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const stuck: SearchProvider = { name: "stuck", search: () => new Promise(() => {}) };
    const ok = fake("ok", [{ title: "T", url: "https://e.org/" }]);
    const started = Date.now();
    expect((await searchWeb([stuck, ok], "q", "en", { timeoutMs: 50 })).map((r) => r.title)).toEqual(["T"]);
    expect(Date.now() - started).toBeLessThan(1000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    expect(await failure(searchWeb([stuck], "q", "en", { timeoutMs: 5000, signal: controller.signal }))).toBe(
      "The search failed.",
    );
    expect(Date.now() - started).toBeLessThan(2000);
  } finally {
    log.mockRestore();
  }
});

test("a page counts once per provider, and an https copy wins over http", async () => {
  const a = fake("a", [
    { title: "P", url: "http://e.org/p" },
    { title: "Q1", url: "https://q.org/q?utm_source=1" },
    { title: "Q2", url: "https://q.org/q?utm_source=2" },
    { title: "Q3", url: "https://q.org/q?utm_source=3" },
  ]);
  const b = fake("b", [{ title: "P too", url: "https://e.org/p" }]);
  const results = await searchWeb([a, b], "q", "en");
  expect(results.map((r) => r.title)).toEqual(["P", "Q1"]);
  expect(results[0]?.url).toBe("https://e.org/p");
});

test("HTML tags are stripped from titles and snippets before clipping", async () => {
  const results = await searchWeb(
    [
      fake("a", [
        { title: "<b>Apfel</b>kuchen", url: "https://e.org/", snippet: "Ein <strong>Rezept</strong> &amp; mehr" },
      ]),
    ],
    "q",
    "de",
  );
  expect(results).toEqual([{ title: "Apfelkuchen", url: "https://e.org/", snippet: "Ein Rezept &amp; mehr" }]);
});

test("brave drops a result whose key re-forms after tags are stripped, or sits percent-encoded in the URL", async () => {
  answer = () =>
    json({
      web: {
        results: [
          { title: "t", url: "https://e.org/1", description: "BSAinv<b>entedKey42</b>" },
          { title: "BSAinv<i></i>entedKey42", url: "https://e.org/2", description: "" },
          { title: "t", url: "https://e.org/?q=BSAinvented%4Bey42", description: "" },
          { title: "fine", url: "https://e.org/4", description: "ok" },
        ],
      },
    });
  const found = await brave("BSAinventedKey42", base).search("x", { lang: "en", signal: signal() });
  expect(found.map((r) => r.title)).toEqual(["fine"]);
});

test("invisible and direction-changing characters are removed from titles and snippets", async () => {
  const results = await searchWeb(
    [fake("a", [{ title: "Ap\u200bfel\u202ekuchen\u2066", url: "https://e.org/", snippet: "a\u0085b\ufeffc" }])],
    "q",
    "de",
  );
  expect(results).toEqual([{ title: "Apfelkuchen", url: "https://e.org/", snippet: "abc" }]);
});

test("an https copy wins over http also when both come from the same provider", async () => {
  const results = await searchWeb(
    [
      fake("a", [
        { title: "P", url: "http://e.org/p" },
        { title: "P again", url: "https://e.org/p" },
      ]),
    ],
    "q",
    "en",
  );
  expect(results).toEqual([{ title: "P", url: "https://e.org/p", snippet: "" }]);
});

test("a declared content-length over 2 MB fails as too_large before the body is read", async () => {
  const net = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 3000000\r\n\r\n{}");
      },
    },
  });
  try {
    const provider = searxng(`http://127.0.0.1:${net.port}`);
    expect(await failure(provider.search("x", { lang: "en", signal: signal() }))).toBe("too_large");
  } finally {
    net.stop(true);
  }
});

test("only what looks like a tag is stripped", async () => {
  const results = await searchWeb(
    [fake("a", [{ title: "a < b and c > d", url: "https://e.org/", snippet: "<strong>x</strong> 1<2" }])],
    "q",
    "en",
  );
  expect(results).toEqual([{ title: "a < b and c > d", url: "https://e.org/", snippet: "x 1<2" }]);
});
