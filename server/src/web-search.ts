// Web search through several providers in parallel. See docs/tools.md#web-search.
import { z } from "zod";

export type SearchResult = { title: string; url: string; snippet: string };
export type Lang = "de" | "en";
export type SearchProvider = {
  name: string;
  search(query: string, opts: { lang: Lang; signal: AbortSignal }): Promise<SearchResult[]>;
};

const RRF_K = 60;
const RESULTS = 8;
const TITLE = 120;
const SNIPPET = 300;
const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";

/** Carries only a short code, so nothing it says can hold the query or a key. */
class SearchError extends Error {}

/** A provider's answer is never larger than this. */
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_URL = 2000;

/** The body as JSON, read at most MAX_BYTES. */
async function readJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new SearchError("too_large");
  if (!response.body) throw new SearchError("bad_response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new SearchError("too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(await new Blob(chunks).text());
  } catch {
    throw new SearchError("bad_response");
  }
}

/** Redirects are an error: a key in a header must never follow one to another origin. */
async function getJson(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { headers, signal, redirect: "error" });
  } catch {
    throw new SearchError(signal.aborted ? "aborted" : "network");
  }
  if (!response.ok) {
    void response.body?.cancel();
    throw new SearchError(`http_${response.status}`);
  }
  try {
    return await readJson(response);
  } catch (error) {
    throw error instanceof SearchError ? error : new SearchError("aborted");
  }
}

/** The entries of `list` that have a URL and only strings; one bad entry does not cost the others. */
function entries<S extends z.ZodType>(list: unknown, shape: S): z.infer<S>[] {
  const found: z.infer<S>[] = [];
  for (const item of Array.isArray(list) ? (list as unknown[]) : []) {
    const parsed = shape.safeParse(item);
    if (parsed.success) found.push(parsed.data);
  }
  return found;
}

const text = z.string().optional().default("");

/** A SearXNG server with `json` in its `search.formats`. */
export function searxng(baseUrl: string): SearchProvider {
  const item = z.object({ title: text, url: z.string(), content: text });
  return {
    name: "searxng",
    search: async (query, { lang, signal }) => {
      const url = new URL("search", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
      url.search = new URLSearchParams({ q: query, format: "json", language: lang }).toString();
      const body = await getJson(url, { Accept: "application/json" }, signal);
      const list = (body as { results?: unknown } | null)?.results;
      if (!Array.isArray(list)) throw new SearchError("bad_response");
      return entries(list, item).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
    },
  };
}

const decoded = (url: string) => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};

/** The Brave Web Search API. `endpoint` is for tests. */
export function brave(key: string, endpoint = BRAVE_URL): SearchProvider {
  const item = z.object({ title: text, url: z.string(), description: text });
  return {
    name: "brave",
    search: async (query, { lang, signal }) => {
      const url = new URL(endpoint);
      const params = new URLSearchParams({ q: query, search_lang: lang, count: "10", text_decorations: "false" });
      if (lang === "de") params.set("country", "DE");
      url.search = params.toString();
      const body = await getJson(url, { Accept: "application/json", "X-Subscription-Token": key }, signal);
      const web = (body as { web?: unknown } | null)?.web;
      if (web !== undefined && (typeof web !== "object" || web === null)) throw new SearchError("bad_response");
      const list = (web as { results?: unknown } | undefined)?.results;
      if (list !== undefined && !Array.isArray(list)) throw new SearchError("bad_response");
      return entries(list, item)
        .map((r) => ({ title: r.title, url: r.url, snippet: r.description }))
        .filter((r) => ![clean(r.title), clean(r.snippet), r.url, decoded(r.url)].some((value) => value.includes(key)));
    },
  };
}

/** The same page under different spellings has the same key; null if it is not a plain, short http(s) URL. */
function parsePage(raw: string): { key: string; href: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // The parsed form has no line breaks, so a result can't fake another entry; a login in it is private data.
  if (url.username || url.password || url.href.length > MAX_URL) return null;
  const params = [...url.searchParams].filter(([name]) => !name.toLowerCase().startsWith("utm_"));
  const query = new URLSearchParams(params).toString();
  const key = `${url.host.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
  return { key, href: url.href };
}

/** Text for the model: no invisible or direction-changing characters, no tags, one line. */
const clean = (value: string) =>
  value
    .replace(/[\p{Cf}\u0085]/gu, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

const tidy = (value: string, max: number) => {
  const flat = clean(value);
  return [...flat].length > max ? `${[...flat].slice(0, max - 1).join("")}…` : flat;
};

/**
 * Asks every provider at once. One that fails or is too slow is left out and logged by name and code only. Results
 * merge by page with reciprocal rank fusion. Throws if every provider failed; an empty list if they found nothing.
 */
export async function searchWeb(
  providers: SearchProvider[],
  query: string,
  lang: Lang,
  { timeoutMs = 2500, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<SearchResult[]> {
  const answers = await Promise.all(
    providers.map(async (provider) => {
      const timeout = AbortSignal.timeout(timeoutMs);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      // A provider that ignores the signal can't hold the search up: the race ends at the timeout or a cancel.
      const stopped = new Promise<never>((_, reject) => {
        const fail = () => reject(new Error("aborted"));
        if (stop.aborted) fail();
        else stop.addEventListener("abort", fail, { once: true });
      });
      try {
        return await Promise.race([provider.search(query, { lang, signal: stop }), stopped]);
      } catch (error) {
        const code = timeout.aborted
          ? "timeout"
          : signal?.aborted
            ? "cancelled"
            : error instanceof SearchError
              ? error.message
              : "failed";
        console.error(`web search: ${provider.name} failed: ${code}`);
        return undefined;
      }
    }),
  );
  if (answers.every((answer) => answer === undefined)) throw new Error("The search failed.");
  const pages = new Map<string, { result: SearchResult; href: string; rank: number; score: number }>();
  for (const answer of answers) {
    const counted = new Set<string>();
    let rank = 0;
    for (const result of answer ?? []) {
      const parsed = parsePage(result.url);
      if (parsed === null) continue;
      const earlier = pages.get(parsed.key);
      if (counted.has(parsed.key)) {
        if (earlier?.href.startsWith("http:") && parsed.href.startsWith("https:")) earlier.href = parsed.href;
        continue;
      }
      counted.add(parsed.key);
      const page = pages.get(parsed.key) ?? { result, href: parsed.href, rank, score: 0 };
      page.score += 1 / (RRF_K + rank + 1);
      if (rank < page.rank) Object.assign(page, { result, rank });
      if (page.href.startsWith("http:") && parsed.href.startsWith("https:")) page.href = parsed.href;
      pages.set(parsed.key, page);
      rank++;
    }
  }
  return [...pages.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, RESULTS)
    .map(({ result, href }) => ({
      title: tidy(result.title, TITLE),
      url: href,
      snippet: tidy(result.snippet, SNIPPET),
    }));
}
