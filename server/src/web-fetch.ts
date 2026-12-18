// Reading one web page without reaching the home network. See docs/tools.md#untrusted-content.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const USER_AGENT = "Mozilla/5.0 (compatible; Lumi)";
const ACCEPT = "text/html,application/xhtml+xml,text/plain;q=0.9";
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Ranges as [first address, prefix length]. Everything outside public unicast space is refused.
const IPV4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // this network, unspecified
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT and Tailscale
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
];

const ipv4Number = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const inRange = (n: number, [first, bits]: [string, number]) =>
  Math.floor(n / 2 ** (32 - bits)) === Math.floor(ipv4Number(first) / 2 ** (32 - bits));
const publicIpv4 = (n: number) => !IPV4_BLOCKED.some((range) => inRange(n, range));

/** The eight 16-bit groups of a valid IPv6 address, from the URL parser's canonical form. */
function ipv6Groups(ip: string): number[] {
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [head = "", tail] = canonical.split("::");
  const part = (text: string) => (text ? text.split(":").map((group) => Number.parseInt(group, 16)) : []);
  const left = part(head);
  const right = tail === undefined ? [] : part(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * True only for a public unicast address. IPv6 forms that carry an IPv4 address (mapped, NAT64, 6to4, Teredo) are
 * judged by that address. Anything that does not parse, or has a zone id, is not public.
 */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return publicIpv4(ipv4Number(ip));
  if (isIP(ip) !== 6 || ip.includes("%")) return false;
  const g = ipv6Groups(ip);
  const word = (i: number) => (g[i] ?? 0) * 65536 + (g[i + 1] ?? 0);
  const zeros = (from: number, to: number) => g.slice(from, to).every((group) => group === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return publicIpv4(word(6)); // ::ffff:0:0/96, IPv4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return publicIpv4(word(6)); // 64:ff9b::/96, NAT64
  if (g[0] === 0x2002) return publicIpv4(word(1)); // 2002::/16, 6to4
  // 2001::/32, Teredo: the server's address, and the client's stored inverted.
  if (g[0] === 0x2001 && g[1] === 0) return publicIpv4(word(2)) && publicIpv4(0xffffffff - word(6));
  const first = g[0] ?? 0;
  if (first < 0x2000 || first > 0x3fff) return false; // only 2000::/3 is global unicast
  if (first === 0x2001 && (g[1] ?? 0) < 0x200) return false; // 2001::/23, IETF protocol assignments
  if (first === 0x2001 && g[1] === 0xdb8) return false; // documentation
  if (first === 0x3fff && (g[1] ?? 0) < 0x1000) return false; // 3fff::/20, documentation
  return true;
}

/** `message` is short and fixed, for the model; `code` is for the log. Neither holds the URL. */
export class FetchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const refused = (code: string) => new FetchError(code, "That address is not allowed.");

export type FetchOptions = {
  /** All addresses of a name. */
  lookup?: (hostname: string) => Promise<string[]>;
  /**
   * Decides which addresses may be connected to. Injectable only so tests can reach their local fake servers: the
   * default is the real check, and the `web_fetch` tool never passes another one.
   */
  isPublic?: (ip: string) => boolean;
  /** The ports connected to, also only for tests' fake servers. A URL must still use the default port. */
  ports?: { "http:": number; "https:": number };
  /** Extra trusted certificate, for tests' fake HTTPS servers. */
  ca?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
};

export type Page = { url: string; title: string; text: string };

const systemLookup = async (hostname: string) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** The URL if it may be requested at all: http(s), default port, no login. */
function target(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refused("bad_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw refused("scheme");
  if (url.port !== "") throw refused("port");
  if (url.username || url.password) throw refused("credentials");
  return url;
}

/** Waits for `promise`, or rejects when `signal` aborts, for work that can't be aborted itself. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * The addresses to connect to: the literal, or the addresses of the name, resolved once, IPv4 first. Refused if any
 * address of the name is not public, so the name can't point somewhere else on a second try.
 */
async function pin(
  url: URL,
  lookup: (hostname: string) => Promise<string[]>,
  isPublic: (ip: string) => boolean,
  signal: AbortSignal,
) {
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (isIP(host)) {
    if (!isPublic(host)) throw refused("address");
    return { addresses: [host], literal: true };
  }
  let addresses: string[];
  try {
    addresses = await until(lookup(host), signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new FetchError("dns", "The page could not be loaded.");
  }
  if (addresses.length === 0) throw new FetchError("dns", "The page could not be loaded.");
  if (!addresses.every(isPublic)) throw refused("address");
  // Many home networks have no IPv6 route, and a name's IPv6 addresses often come first.
  return {
    addresses: [...addresses].sort((a, b) => Number(a.includes(":")) - Number(b.includes(":"))),
    literal: false,
  };
}

/** The body, read at most `max` bytes after decompression. */
async function readBody(response: Response, max: number): Promise<Uint8Array> {
  const tooLarge = () => new FetchError("too_large", "The page is too large.");
  if (Number(response.headers.get("content-length")) > max) {
    void response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw tooLarge();
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** The text of `bytes` in the charset of the Content-Type header; UTF-8 if it names none or an unknown one. */
function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder((charset ?? "utf-8") as Bun.Encoding).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/**
 * Title and readable text, extracted in a worker: Readability can take minutes on some small pages, and must not block
 * the server's event loop. The worker ends with the result, or when `signal` aborts.
 */
function extract(body: string, html: boolean, signal: AbortSignal): Promise<{ title: string; text: string }> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./readable-worker.ts", import.meta.url).href);
  let stop = () => {};
  return new Promise<{ title: string; text: string }>((resolve, reject) => {
    stop = () => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
    worker.onmessage = (event: MessageEvent<{ title: string; text: string }>) => resolve(event.data);
    worker.onerror = () => reject(new Error("extraction failed"));
    worker.postMessage({ body, html });
  }).finally(() => {
    signal.removeEventListener("abort", stop);
    worker.terminate();
  });
}

/**
 * Fetches a page and returns its readable text. Every hop is checked: http(s) on the default port, no login, and a
 * public address, resolved once and connected to directly with the original Host header and TLS name.
 */
export async function fetchPage(raw: string, options: FetchOptions = {}): Promise<Page> {
  const {
    lookup = systemLookup,
    isPublic = isPublicAddress,
    ports = { "http:": 80, "https:": 443 },
    ca,
    timeoutMs = 8000,
    maxBytes = 2 * 1024 * 1024,
    maxRedirects = 5,
  } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    let url = target(raw);
    for (let redirects = 0; ; redirects++) {
      const { addresses, literal } = await pin(url, lookup, isPublic, signal);
      const protocol = url.protocol as "http:" | "https:";
      let response: Response | undefined;
      // Each checked address in turn, until one answers.
      for (const [i, address] of addresses.entries()) {
        const host = address.includes(":") ? `[${address}]` : address;
        try {
          response = await fetch(`${protocol}//${host}:${ports[protocol]}${url.pathname}${url.search}`, {
            headers: { Host: url.host, "User-Agent": USER_AGENT, Accept: ACCEPT },
            redirect: "manual",
            signal,
            proxy: false,
            keepalive: false,
            // The certificate is verified against the original name.
            tls: { ...(literal ? {} : { serverName: url.hostname }), ...(ca ? { ca } : {}) },
          });
          break;
        } catch (error) {
          if (signal.aborted || i === addresses.length - 1) throw error;
        }
      }
      if (!response) throw new FetchError("network", "The page could not be loaded.");
      if (REDIRECTS.has(response.status) && response.headers.has("location")) {
        void response.body?.cancel();
        if (redirects >= maxRedirects) throw new FetchError("redirects", "Too many redirects.");
        let next: string;
        try {
          next = new URL(response.headers.get("location") ?? "", url).href;
        } catch {
          throw refused("bad_url");
        }
        url = target(next);
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel();
        throw new FetchError(`http_${response.status}`, `The page answered with HTTP ${response.status}.`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (!HTML_TYPES.has(type) && type !== "text/plain") {
        void response.body?.cancel();
        throw new FetchError("not_text", "Not a text page.");
      }
      const body = decode(await readBody(response, maxBytes), contentType);
      return { url: url.href, ...(await extract(body, HTML_TYPES.has(type), signal)) };
    }
  } catch (error) {
    if (timeout.aborted) throw new FetchError("timeout", "The page took too long.");
    if (options.signal?.aborted) throw new FetchError("cancelled", "Cancelled.");
    if (error instanceof FetchError) throw error;
    // Bun's errors name the connected address, path and query: none of that reaches the log or the model.
    throw new FetchError("network", "The page could not be loaded.");
  }
}
