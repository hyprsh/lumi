// The browser test page: the files in server/public/, served by exact name. Nothing else, no path is ever joined.
import { readdirSync } from "node:fs";

const PUBLIC_DIR = new URL("../public/", import.meta.url);
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
};
// Same-origin only; the page has no inline script or style. `'self'` also covers the worklet and the voice socket.
// Sent with every file, so the SVG cannot run script when opened by itself either.
const CSP = "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

const files = new Map(
  readdirSync(PUBLIC_DIR)
    .filter((name) => TYPES[name.split(".").pop() ?? ""] !== undefined)
    .map((name) => [`/${name}`, name]),
);
files.set("/", "index.html");

/** The response for `GET path` if it names a file of the page, else undefined. */
export function staticFile(path: string): Response | undefined {
  const name = files.get(path);
  if (name === undefined) return undefined;
  const type = TYPES[name.split(".").pop() ?? ""] as string;
  // A dev tool: always fresh.
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": CSP,
  };
  if (name.endsWith(".html")) headers["Referrer-Policy"] = "no-referrer";
  return new Response(Bun.file(new URL(name, PUBLIC_DIR)), { headers });
}
