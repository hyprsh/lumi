import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readable } from "../src/readable.ts";
import { FetchError, fetchPage, isPublicAddress, type FetchOptions } from "../src/web-fetch.ts";

// A certificate for `lumi.test`, made for this run only, so no private key sits in the repository.
const certDir = mkdtempSync(join(tmpdir(), "lumi-test-cert-"));
const made = Bun.spawnSync([
  "openssl",
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=lumi.test",
  "-addext",
  "subjectAltName=DNS:lumi.test",
  "-keyout",
  join(certDir, "key.pem"),
  "-out",
  join(certDir, "cert.pem"),
]);
if (made.exitCode !== 0) throw new Error(`openssl made no test certificate: ${made.stderr.toString()}`);
const CERT = readFileSync(join(certDir, "cert.pem"), "utf8");
const KEY = readFileSync(join(certDir, "key.pem"), "utf8");
rmSync(certDir, { recursive: true });

const NOT_PUBLIC = [
  // IPv4
  "0.0.0.0",
  "0.1.2.3",
  "10.0.0.1",
  "10.255.255.255",
  "100.64.0.1",
  "100.100.100.100",
  "100.127.255.255",
  "127.0.0.1",
  "127.255.255.254",
  "169.254.169.254",
  "172.16.0.1",
  "172.31.255.255",
  "192.0.0.1",
  "192.0.2.5",
  "192.88.99.1",
  "192.168.1.1",
  "198.18.0.1",
  "198.19.255.255",
  "198.51.100.7",
  "203.0.113.9",
  "224.0.0.1",
  "239.255.255.250",
  "240.0.0.1",
  "255.255.255.255",
  // IPv6
  "::",
  "::1",
  "0:0:0:0:0:0:0:1",
  "0000:0000:0000:0000:0000:0000:0000:0001",
  "fe80::1",
  "FE80::1",
  "fe80::1%en0",
  "fe80::1%1",
  "febf::1",
  "fec0::1",
  "fc00::1",
  "fd00::1",
  "fd7a:115c:a1e0::1",
  "FD7A:115C:A1E0:AB12:4843:CD96:6258:B240",
  "ff02::1",
  "ff0e::1",
  "100::1",
  "2001:db8::1",
  "3fff::1",
  "2001:2::1",
  "::127.0.0.1",
  // IPv4 inside IPv6
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "::FFFF:7F00:1",
  "0:0:0:0:0:ffff:7f00:1",
  "0:0:0:0:0:ffff:127.0.0.1",
  "::ffff:10.0.0.1",
  "::ffff:192.168.0.1",
  "::ffff:100.64.0.1",
  "::ffff:169.254.169.254",
  "64:ff9b::7f00:1",
  "64:ff9b::192.168.1.1",
  "2002:7f00:1::",
  "2002:c0a8:101::1",
  "2002:6440:1::1",
  "2001:0:a00:1::", // Teredo, private server
  "2001:0:5ef5:79fd::80ff:fffe", // Teredo, client 127.0.0.1
  // junk
  "",
  "localhost",
  "example.org",
  "1.2.3",
  "1.2.3.4.5",
  "256.1.1.1",
  "0177.0.0.1",
  "0x7f.0.0.1",
  "2130706433",
  " 8.8.8.8",
  "8.8.8.8 ",
  "[::1]",
  "::ffff:999.0.0.1",
  "gggg::1",
  "1::2::3",
  "2001:db8::1::",
];
const PUBLIC = [
  "1.1.1.1",
  "8.8.8.8",
  "11.0.0.1",
  "93.184.215.14",
  "100.63.255.255",
  "100.128.0.0",
  "172.15.255.255",
  "172.32.0.1",
  "192.169.0.1",
  "223.255.255.254",
  "2606:4700::1111",
  "2a00:1450:4001::1",
  "2A00:1450:4001:0:0:0:0:1",
  "2a00:1450:4001:0000:0000:0000:0000:0001",
  "::ffff:8.8.8.8",
  "::ffff:808:808",
  "64:ff9b::808:808",
  "2002:808:808::1",
  "2001:0:5ef5:79fd::f7f7:f7f7", // Teredo, client 8.8.8.8
];

describe("isPublicAddress", () => {
  test.each(NOT_PUBLIC)("%p is not public", (ip) => expect(isPublicAddress(ip)).toBe(false));
  test.each(PUBLIC)("%p is public", (ip) => expect(isPublicAddress(ip)).toBe(true));
});

type Hit = { host: string | null; path: string; headers: Record<string, string> };
let hits: Hit[] = [];
let lookups: string[] = [];
const servers: { stop(force?: boolean): Promise<void> }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
  hits = [];
  lookups = [];
});

/** A fake web server on 127.0.0.1 that records every request. */
function serve(handler: (req: Request, url: URL) => Response | Promise<Response>, tls?: { cert: string; key: string }) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    tls,
    fetch: (req) => {
      const url = new URL(req.url);
      hits.push({
        host: req.headers.get("host"),
        path: url.pathname + url.search,
        headers: Object.fromEntries(req.headers),
      });
      return handler(req, url);
    },
  });
  servers.push(server);
  return server;
}

/** Name resolution from a table, recording every call. */
const names =
  (table: Record<string, string[]>) =>
  (hostname: string): Promise<string[]> => {
    lookups.push(hostname);
    const found = table[hostname];
    return found ? Promise.resolve(found) : Promise.reject(new Error("ENOTFOUND"));
  };
const NAMES = {
  "lumi.test": ["127.0.0.1"],
  "other.test": ["127.0.0.1"],
  "private.test": ["10.0.0.5"],
  "mixed.test": ["127.0.0.1", "192.168.1.20"],
  "public.test": ["93.184.215.14"],
  "public-mixed.test": ["93.184.215.14", "192.168.1.20"],
};
/** Lets the tests reach their fake server on 127.0.0.1; everything else is judged by the real check. */
const local = (ip: string) => ip === "127.0.0.1" || isPublicAddress(ip);
const at = (server: { port?: number }, extra: FetchOptions = {}): FetchOptions => ({
  lookup: names(NAMES),
  isPublic: local,
  ports: { "http:": Number(server.port), "https:": Number(server.port) },
  ...extra,
});
const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { Location: location } });

async function failure(promise: Promise<unknown>): Promise<FetchError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FetchError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

describe("URLs refused before any connection", () => {
  test.each([
    ["http://2130706433/", "address"],
    ["http://0x7f.1/", "address"],
    ["http://0x7f000001/", "address"],
    ["http://127.1/", "address"],
    ["http://0177.0.0.1/", "address"],
    ["http://0/", "address"],
    ["http://[::1]/", "address"],
    ["http://[::ffff:127.0.0.1]/", "address"],
    ["http://[0:0:0:0:0:ffff:7f00:1]/", "address"],
    ["http://[fe80::1%25en0]/", "bad_url"],
    ["http://[fd7a:115c:a1e0::1]/", "address"],
    ["http://100.100.100.100/", "address"],
    ["http://169.254.169.254/latest/meta-data/", "address"],
    ["http://192.168.1.1/", "address"],
    ["https://10.0.0.1/", "address"],
    ["http://localhost/", "address"],
    ["http://LOCALHOST./", "address"],
    ["http://private.test/", "address"],
    ["http://public-mixed.test/", "address"],
    ["http://public.test:8080/", "port"],
    ["https://public.test:80/", "port"],
    ["http://user:secret@public.test/", "credentials"],
    ["http://user@public.test/", "credentials"],
    ["file:///etc/passwd", "scheme"],
    ["ftp://public.test/", "scheme"],
    ["data:text/html,<p>hi</p>", "scheme"],
    ["javascript:alert(1)", "scheme"],
    ["not a url", "bad_url"],
  ])("%p", async (url, code) => {
    const table = { ...NAMES, localhost: ["127.0.0.1", "::1"], "localhost.": ["127.0.0.1", "::1"] };
    const error = await failure(fetchPage(url, { lookup: names(table) }));
    expect(error.code).toBe(code);
    expect(error.message).toBe("That address is not allowed.");
    const named = ["localhost", "private.test", "public-mixed.test"].some((name) => url.toLowerCase().includes(name));
    expect(lookups).toHaveLength(named ? 1 : 0);
  });

  test("the system resolver's localhost is refused too", async () => {
    expect((await failure(fetchPage("http://localhost/"))).code).toBe("address");
  });
});

describe("the connection goes to the checked address", () => {
  test("a DNS answer that changes: the request reaches the first address with the original Host, resolved once", async () => {
    const server = serve(() => html("<title>A</title><p>Seite A</p>"));
    let calls = 0;
    const lookup = (hostname: string) => {
      lookups.push(hostname);
      return Promise.resolve(calls++ === 0 ? ["127.0.0.1"] : ["192.0.2.1"]);
    };
    const page = await fetchPage("http://lumi.test/seite?x=1", at(server, { lookup }));
    expect(page.url).toBe("http://lumi.test/seite?x=1");
    expect(page.text).toContain("Seite A");
    expect(lookups).toEqual(["lumi.test"]);
    expect(hits).toEqual([expect.objectContaining({ host: "lumi.test", path: "/seite?x=1" }) as Hit]);
  });

  test("an address that cannot be reached is skipped: IPv4 is tried first, then the name's other checked addresses", async () => {
    // Seen live: a name with IPv6 addresses first, on a network without an IPv6 route, failed for every page.
    const loopback = (ip: string) => ip === "::1" || ip === "127.0.0.1";
    const from = (server: { port?: number }, ...addresses: string[]) =>
      at(server, { lookup: () => Promise.resolve(addresses), isPublic: loopback });
    const v4 = serve(() => html("<p>Über IPv4</p>"));
    // A second server on the same port, on the IPv6 loopback only.
    const v6 = Bun.serve({ hostname: "::1", port: v4.port, fetch: () => html("<p>Über IPv6</p>") });
    servers.push(v6);
    // Both answer: IPv4 wins, whatever the order of the DNS answer.
    expect((await fetchPage("http://lumi.test/a", from(v4, "::1", "127.0.0.1"))).text).toBe("Über IPv4");
    // IPv4 is gone: the IPv6 address is tried next.
    await v4.stop(true);
    expect((await fetchPage("http://lumi.test/b", from(v6, "::1", "127.0.0.1"))).text).toBe("Über IPv6");
    // Nothing answers: one fixed error.
    await v6.stop(true);
    expect((await failure(fetchPage("http://lumi.test/c", from(v6, "::1", "127.0.0.1")))).code).toBe("network");
  });

  test("HTTPS keeps the TLS name and verifies the certificate against the original name", async () => {
    const server = serve(() => html("<p>Sicher</p>"), { cert: CERT, key: KEY });
    const page = await fetchPage("https://lumi.test/s", at(server, { ca: CERT }));
    expect(page.text).toContain("Sicher");
    expect(hits).toEqual([expect.objectContaining({ host: "lumi.test", path: "/s" }) as Hit]);
    // other.test resolves to the same server, whose certificate is for lumi.test only.
    expect((await failure(fetchPage("https://other.test/s", at(server, { ca: CERT })))).code).toBe("network");
    expect(hits).toHaveLength(1);
  });

  test("a name with only refused addresses or an unknown name makes no request", async () => {
    const server = serve(() => html("<p>nie</p>"));
    expect((await failure(fetchPage("http://mixed.test/", at(server)))).code).toBe("address");
    expect((await failure(fetchPage("http://unknown.test/", at(server)))).code).toBe("dns");
    expect(hits).toEqual([]);
  });

  test("requests carry only Host, User-Agent and Accept: no cookies, credentials or referrer", async () => {
    const server = serve((_req, url) =>
      url.pathname === "/start"
        ? new Response(null, {
            status: 302,
            headers: { Location: "/next", "Set-Cookie": "session=abc", "WWW-Authenticate": "Basic" },
          })
        : html("<p>ok</p>"),
    );
    await fetchPage("http://lumi.test/start", at(server));
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      expect(Object.keys(hit.headers).sort()).toEqual(["accept", "accept-encoding", "host", "user-agent"]);
      expect(hit.headers["user-agent"]).toBe("Mozilla/5.0 (compatible; Lumi)");
    }
  });
});

describe("redirects", () => {
  const chain = () =>
    serve((req, url) => {
      const host = req.headers.get("host");
      if (url.pathname === "/to-private") return redirect("http://10.0.0.1/");
      if (url.pathname === "/to-mapped") return redirect("http://[::ffff:7f00:1]/");
      if (url.pathname === "/to-ftp") return redirect("ftp://lumi.test/");
      if (url.pathname === "/to-file") return redirect("file:///etc/passwd");
      if (url.pathname === "/to-private-name") return redirect("http://private.test/", 301);
      if (url.pathname === "/to-port") return redirect("http://lumi.test:8080/");
      if (url.pathname === "/loop") return redirect("/loop", 307);
      const hop = /^\/hop\/(\d+)$/.exec(url.pathname);
      if (hop) {
        const n = Number(hop[1]);
        if (n > 0) return redirect(`http://${n % 2 ? "other.test" : "lumi.test"}/hop/${n - 1}`, 308);
      }
      return html(`<title>Ziel</title><p>Angekommen bei ${host}${url.pathname}</p>`);
    });

  test.each([
    ["/to-private", "address"],
    ["/to-mapped", "address"],
    ["/to-ftp", "scheme"],
    ["/to-file", "scheme"],
    ["/to-private-name", "address"],
    ["/to-port", "port"],
    ["/loop", "redirects"],
    ["/hop/6", "redirects"],
  ])("%p ends with %p", async (path, code) => {
    const server = chain();
    const error = await failure(fetchPage(`http://lumi.test${path}`, at(server)));
    expect(error.code).toBe(code);
    expect(hits.every((hit) => hit.host === "lumi.test" || hit.host === "other.test")).toBe(true);
  });

  test("a redirect to a name that resolves privately resolves it and stops there", async () => {
    const server = chain();
    await failure(fetchPage("http://lumi.test/to-private-name", at(server)));
    expect(lookups).toEqual(["lumi.test", "private.test"]);
    expect(hits).toHaveLength(1);
  });

  test("a chain of 5 redirects works; every hop is resolved and checked", async () => {
    const server = chain();
    const page = await fetchPage("http://lumi.test/hop/5", at(server));
    expect(page.url).toBe("http://other.test/hop/0");
    expect(page.title).toBe("Ziel");
    expect(page.text).toContain("Angekommen bei other.test/hop/0");
    expect(lookups).toEqual(["lumi.test", "other.test", "lumi.test", "other.test", "lumi.test", "other.test"]);
    expect(hits.map((hit) => hit.host)).toEqual(lookups);
  });
});

describe("limits", () => {
  test("a server that never answers ends at the timeout", async () => {
    const server = serve(() => new Promise<Response>(() => {}));
    const started = Date.now();
    const error = await failure(fetchPage("http://lumi.test/", at(server, { timeoutMs: 200 })));
    expect(error.code).toBe("timeout");
    expect(error.message).toBe("The page took too long.");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("a slow drip body ends at the timeout", async () => {
    const server = serve(
      () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              await Bun.sleep(20);
              controller.enqueue(new TextEncoder().encode("<p>x</p>"));
            },
          }),
          { headers: { "Content-Type": "text/html" } },
        ),
    );
    const started = Date.now();
    expect((await failure(fetchPage("http://lumi.test/", at(server, { timeoutMs: 300 })))).code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("a body over the limit stops reading, with or without a length", async () => {
    const server = serve((_req, url) => {
      if (url.pathname === "/declared") return html("x".repeat(5000));
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("y".repeat(1000)));
          },
        }),
        { headers: { "Content-Type": "text/plain" } },
      );
    });
    const declared = await failure(fetchPage("http://lumi.test/declared", at(server, { maxBytes: 1000 })));
    expect([declared.code, declared.message]).toEqual(["too_large", "The page is too large."]);
    expect((await failure(fetchPage("http://lumi.test/stream", at(server, { maxBytes: 3000 })))).code).toBe(
      "too_large",
    );
  });

  test("a compressed bomb stops at the limit after decompression", async () => {
    const bomb = Bun.gzipSync(new Uint8Array(20 * 1024 * 1024).fill(32));
    const server = serve(
      () => new Response(bomb, { headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" } }),
    );
    expect((await failure(fetchPage("http://lumi.test/", at(server)))).code).toBe("too_large");
  });

  test.each(["application/json", "image/png", "application/octet-stream", ""])(
    "content type %p is not a text page",
    async (type) => {
      const body = new TextEncoder().encode("{}");
      const server = serve(() => new Response(body, { headers: type ? { "Content-Type": type } : {} }));
      const error = await failure(fetchPage("http://lumi.test/", at(server)));
      expect([error.code, error.message]).toEqual(["not_text", "Not a text page."]);
    },
  );

  test("an HTTP error status fails with the status only", async () => {
    const server = serve(() => new Response("nope", { status: 404, headers: { "Content-Type": "text/html" } }));
    const error = await failure(fetchPage("http://lumi.test/geheim?q=privat", at(server)));
    expect([error.code, error.message]).toEqual(["http_404", "The page answered with HTTP 404."]);
  });

  test("a cancel stops the fetch", async () => {
    const server = serve(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect((await failure(fetchPage("http://lumi.test/", at(server, { signal: controller.signal })))).code).toBe(
      "cancelled",
    );
  });
});

describe("readable text", () => {
  const article = `<!DOCTYPE html><html><head><title>Apfelkuchen | Backseite</title>
    <style>body { color: red }</style><script>var tracking = "SCRIPTTEXT";</script></head>
    <body>
      <header><nav><a href="/">Startseite</a> <a href="/rezepte">NAVTEXT Rezepte</a></nav></header>
      <main><article>
        <h1>Apfelkuchen</h1>
        <p>${"Ein saftiger Kuchen mit Äpfeln aus dem Garten,   der schnell   gebacken ist. ".repeat(8)}</p>
        <p>Den Teig eine Stunde kühlen.</p>
        <script>document.write("SCRIPTTEXT")</script>
      </article>
      <div class="comments"><p>KOMMENTAR: Bei mir ist er zu trocken geworden.</p></div></main>
      <footer>FOOTERTEXT Impressum</footer>
    </body></html>`;

  test("an article page gives its title and text, without navigation and scripts", () => {
    const { title, text } = readable(article, true);
    expect(title).toBe("Apfelkuchen | Backseite");
    expect(text).toContain("Ein saftiger Kuchen mit Äpfeln aus dem Garten, der schnell gebacken ist.");
    expect(text).toContain("\nDen Teig eine Stunde kühlen.");
    expect(text).not.toContain("SCRIPTTEXT");
    expect(text).not.toContain("NAVTEXT");
    expect(text).not.toContain("FOOTERTEXT");
    expect(text).not.toContain("color: red");
    // Only Readability drops the comments: this proves the article path ran.
    expect(text).not.toContain("KOMMENTAR");
  });

  test("a short page with comments takes the fallback, which keeps them", () => {
    const page = `<html><head><title>Kurz</title></head><body><main><p>Kurzer Text.</p>
      <div class="comments"><p>KOMMENTAR: Lecker.</p></div></main></body></html>`;
    expect(readable(page, true)).toEqual({ title: "Kurz", text: "Kurzer Text.\nKOMMENTAR: Lecker." });
  });

  test("a page without <html> and <body> still gives its text", () => {
    expect(readable("<title>A</title><p>Seite A</p>", true)).toEqual({ title: "A", text: "Seite A" });
    expect(readable("<html><title>A</title><p>Seite A</p></html>", true)).toEqual({ title: "A", text: "Seite A" });
  });

  test.each([
    ["<p>One</p><p>Two</p>", "One\nTwo"],
    ["Hallo", "Hallo"],
    ["Hallo <b>Welt</b>", "Hallo Welt"],
    ["", ""],
    ["<!-- <body> --><p>Eins</p><p>Zwei</p>", "Eins\nZwei"],
    ['<p data-x="<body>">Eins</p><p>Zwei</p>', "Eins\nZwei"],
  ])("the fragment %p served as HTML keeps all its text", (body, text) => {
    expect(readable(body, true)).toEqual({ title: "", text });
  });

  test("a page without an article falls back to the body without navigation, scripts and forms", () => {
    const page = `<html><head><title>Kurz</title></head><body>
      <nav>NAVTEXT</nav><header>HEADERTEXT</header><aside>ASIDETEXT</aside>
      <form><label>FORMTEXT</label></form><script>SCRIPTTEXT</script><style>STYLETEXT</style>
      <div>Öffnungszeiten</div><div>Mo bis Fr</div>
      <footer>FOOTERTEXT</footer></body></html>`;
    expect(readable(page, true)).toEqual({ title: "Kurz", text: "Öffnungszeiten\nMo bis Fr" });
  });

  test("a long title is clipped to 200 characters on one line", () => {
    const { title } = readable(
      `<html><head><title>${"Sehr\n langer   Titel ".repeat(20_000)}</title></head><body><p>x</p></body></html>`,
      true,
    );
    expect([...title]).toHaveLength(200);
    expect(title).toStartWith("Sehr langer Titel Sehr langer Titel");
    expect(title).toEndWith("…");
    expect(readable("<html><head><title> Kurz \n Titel </title></head><body><p>x</p></body></html>", true).title).toBe(
      "Kurz Titel",
    );
  });

  test("plain text keeps its lines with whitespace collapsed", () => {
    expect(readable("  Erste   Zeile \n\n\n zweite\tZeile  ", false)).toEqual({
      title: "",
      text: "Erste Zeile\nzweite Zeile",
    });
  });

  test("long text is clipped to 8,000 characters with a note", () => {
    const { text } = readable("ä".repeat(9000), false);
    expect(text).toStartWith("ä".repeat(8000));
    expect(text.slice(8000)).toBe("\n[The page was cut here: it is longer than 8000 characters.]");
  });

  test("the charset of the Content-Type header decodes the page; UTF-8 by default", async () => {
    const latin = new Uint8Array([...new TextEncoder().encode("Gr"), 0xfc, 0xdf, 0x65]);
    const server = serve((_req, url) =>
      url.pathname === "/latin"
        ? new Response(latin, { headers: { "Content-Type": 'text/plain; charset="windows-1252"' } })
        : new Response("Grüße", { headers: { "Content-Type": "text/plain" } }),
    );
    expect((await fetchPage("http://lumi.test/latin", at(server))).text).toBe("Grüße");
    expect((await fetchPage("http://lumi.test/utf", at(server))).text).toBe("Grüße");
  });

  test("a fetched page returns its final URL, title and text", async () => {
    const server = serve((_req, url) => (url.pathname === "/alt" ? redirect("/neu", 301) : html(article)));
    const page = await fetchPage("http://lumi.test/alt", at(server));
    expect(page.url).toBe("http://lumi.test/neu");
    expect(page.title).toBe("Apfelkuchen | Backseite");
    expect(page.text).toContain("Den Teig eine Stunde kühlen.");
  });
});

/** A raw TCP server that answers every request with `answer`, for responses Bun.serve won't send. */
function raw(answer: (socket: Bun.Socket) => void) {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => answer(socket) } });
  servers.push({ stop: () => Promise.resolve(server.stop(true)) });
  return server;
}

describe("errors while reading", () => {
  test("a broken gzip body fails with a fixed message", async () => {
    const server = serve(
      () =>
        new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), {
          headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" },
        }),
    );
    const error = await failure(fetchPage("http://lumi.test/kaputt?token=geheim", at(server)));
    expect([error.code, error.message]).toEqual(["network", "The page could not be loaded."]);
  });

  test("a connection closed in the middle of the body fails with a fixed message", async () => {
    const server = raw((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 100000\r\n\r\n<p>halb");
      setTimeout(() => socket.end(), 20);
    });
    const error = await failure(fetchPage("http://lumi.test/kaputt?token=geheim", at(server)));
    expect([error.code, error.message]).toEqual(["network", "The page could not be loaded."]);
  });

  test("a declared length over the limit is refused before the body is read", async () => {
    // Sends the headers and then nothing: reading the body would wait for the timeout.
    const server = raw((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 100000\r\n\r\n");
    });
    const started = Date.now();
    const error = await failure(fetchPage("http://lumi.test/", at(server, { maxBytes: 1000, timeoutMs: 2000 })));
    expect(error.code).toBe("too_large");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("proxy settings from the environment are ignored", async () => {
    const proxied: string[] = [];
    const proxy = serve((req) => {
      proxied.push(req.url);
      return html("<p>vom Proxy</p>");
    });
    const target = serve(() => html("<p>vom Ziel</p>"));
    const saved = { http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY, no: process.env.NO_PROXY };
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
    delete process.env.NO_PROXY;
    try {
      expect((await fetchPage("http://lumi.test/", at(target))).text).toBe("vom Ziel");
    } finally {
      for (const [name, value] of [
        ["HTTP_PROXY", saved.http],
        ["HTTPS_PROXY", saved.https],
        ["NO_PROXY", saved.no],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(proxied).toEqual([]);
  });
});

describe("text extraction runs off the main thread", () => {
  // Readability takes quadratic time on this pattern; 40 KB take seconds.
  const slow = `<html><body>${"<p>a<p>b<span>".repeat(4000)}</body></html>`;

  /** Records every Worker started while `run` runs, and waits until each has ended. */
  async function workers(run: () => Promise<unknown>) {
    const Original = globalThis.Worker;
    const closed: Promise<unknown>[] = [];
    globalThis.Worker = class extends Original {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        closed.push(new Promise((resolve) => this.addEventListener("close", resolve)));
      }
    };
    try {
      await run();
    } catch {
      // the caller checks the outcome
    } finally {
      globalThis.Worker = Original;
    }
    const ended = await Promise.race([Promise.all(closed).then(() => true), Bun.sleep(1000).then(() => false)]);
    return { started: closed.length, ended };
  }

  test("a page that is slow to extract ends at the deadline, and the event loop keeps running", async () => {
    const server = serve(() => html(slow));
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const started = Date.now();
    let error: FetchError | undefined;
    const result = await workers(async () => {
      error = await failure(fetchPage("http://lumi.test/", at(server, { timeoutMs: 300 })));
    });
    clearInterval(timer);
    expect(error?.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(800);
    expect(ticks).toBeGreaterThan(10);
    expect(result).toEqual({ started: 1, ended: true });
  });

  test("a cancel ends the extraction", async () => {
    const server = serve(() => html(slow));
    const controller = new AbortController();
    let error: FetchError | undefined;
    const result = await workers(async () => {
      setTimeout(() => controller.abort(), 150);
      error = await failure(fetchPage("http://lumi.test/", at(server, { signal: controller.signal })));
    });
    expect(error?.code).toBe("cancelled");
    expect(result).toEqual({ started: 1, ended: true });
  });

  test("no worker is left after a successful fetch", async () => {
    const server = serve(() => html("<p>Fertig</p>"));
    const result = await workers(async () => {
      expect((await fetchPage("http://lumi.test/", at(server))).text).toBe("Fertig");
    });
    expect(result).toEqual({ started: 1, ended: true });
  });
});
