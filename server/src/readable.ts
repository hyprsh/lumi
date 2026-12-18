// Readable text of a web page. Runs in a worker (readable-worker.ts): Readability can be very slow on some pages.
import { Readability, isProbablyReaderable } from "@mozilla/readability";
import { parseHTML } from "linkedom";

const TEXT_LIMIT = 8000;
const BLOCKS =
  "address, article, aside, blockquote, br, dd, div, dl, dt, figcaption, h1, h2, h3, h4, h5, h6, header, footer, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";
const HIDDEN = "head, title, script, style, nav, header, footer, aside, form, noscript, template";

/** Whitespace collapsed inside each line, empty lines dropped. */
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");

// The parts of linkedom's DOM used here; the project has no DOM types.
type Element = {
  textContent: string | null;
  querySelectorAll(selectors: string): Iterable<Element>;
  after(text: string): void;
  remove(): void;
};
type Dom = Element & {
  body: Element | null;
  documentElement: Element | null;
  querySelector(selectors: string): Element | null;
};

/** One line per block element. */
function blockText(root: Element): string {
  for (const block of root.querySelectorAll(BLOCKS)) block.after("\n");
  return lines(root.textContent ?? "");
}

const TITLE_LIMIT = 200;

/** The title on one line, at most TITLE_LIMIT characters. */
function titleLine(title: string): string {
  const chars = [...title.replace(/\s+/g, " ").trim()];
  return chars.length <= TITLE_LIMIT ? chars.join("") : `${chars.slice(0, TITLE_LIMIT - 1).join("")}…`;
}
const dom = (html: string) => (parseHTML(html) as unknown as { document: Dom }).document;

/**
 * Title and readable text of a page: the article Readability finds on a page that looks like one, otherwise the body
 * without navigation, scripts and forms.
 */
export function readable(body: string, html: boolean): { title: string; text: string } {
  if (!html) return { title: "", text: clip(lines(body)) };
  // linkedom adds no <html> or <body> a page left out, and keeps only the first element of a fragment.
  const parsed = dom(body);
  // Without a root element, reading `body` throws.
  const source =
    parsed.documentElement && parsed.body?.textContent?.trim()
      ? body
      : `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;
  const page = dom(source);
  const article = isProbablyReaderable(page) ? new Readability(page).parse() : null;
  if (article?.content) {
    const content = dom(`<!DOCTYPE html><html><body>${article.content}</body></html>`).body;
    const text = content ? blockText(content) : "";
    if (text) return { title: titleLine(article.title ?? ""), text: clip(text) };
  }
  const document = dom(source);
  const title = titleLine(document.querySelector("title")?.textContent ?? "");
  for (const element of document.querySelectorAll(HIDDEN)) element.remove();
  return { title, text: document.body ? clip(blockText(document.body)) : "" };
}

function clip(text: string): string {
  const chars = [...text];
  if (chars.length <= TEXT_LIMIT) return text;
  return `${chars.slice(0, TEXT_LIMIT).join("")}\n[The page was cut here: it is longer than ${TEXT_LIMIT} characters.]`;
}
