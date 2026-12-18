// Short texts the server writes for people: titles, previews and the clipped text in confirmations.

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/**
 * Control, direction, zero-width and other format characters: they can hide text or reorder what is shown. The
 * zero-width joiner stays, since it joins emoji such as 👨‍👩‍👧.
 */
const HIDDEN = /(?!\u200D)[\p{Cc}\p{Cf}]/gu;
/** Line breaks of every kind. */
export const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/g;

/** `text` without control and format characters. */
export const visible = (text: string) => text.replace(HIDDEN, "");

/**
 * `text` with at most `max` characters (as people count them, so an emoji is never split): cut at the last space that
 * fits, with "…". A first word longer than that is cut inside the word.
 */
export function cut(text: string, max: number): string {
  const chars = Array.from(graphemes.segment(text), (part) => part.segment);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join("");
  // A space right after the head means the head ends with a whole word.
  const space = /\s/.test(chars[max - 1] ?? "") ? head.length : head.search(/\s\S*$/);
  return `${(space > 0 ? head.slice(0, space) : head).replace(/[\s,;:]+$/u, "")}…`;
}

/** A conversation's title from its first message: the first line, at most `max` characters. */
export function titleOf(text: string, max: number): string {
  const line = visible((text.trim().split(LINE_BREAK)[0] ?? "").replace(/\s+/g, " ")).trim();
  return cut(line, max);
}

/** Markdown emphasis around text: `**a**`, `*a*`, `~~a~~`, and `__a__`, `_a_` that are not inside a word. */
const EMPHASIS = [
  /\*\*(\S(?:.*?\S)?)\*\*/g,
  /\*(\S(?:.*?\S)?)\*/g,
  /~~(\S(?:.*?\S)?)~~/g,
  /(?<![\p{L}\p{N}])__(\S(?:.*?\S)?)__(?![\p{L}\p{N}])/gu,
  /(?<![\p{L}\p{N}])_(\S(?:.*?\S)?)_(?![\p{L}\p{N}])/gu,
];

/** The start of a message as plain text on one line, without Markdown marks, at most `max` characters. */
export function plainLine(markdown: string, max: number): string {
  let text = markdown
    .split(LINE_BREAK)
    .filter((line) => !/^\s*```/.test(line))
    // Headings, quotes and bullets; a number with a full stop stays, it may be a date ("3. Mai").
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)+/, ""))
    .join(" ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "");
  for (const pattern of EMPHASIS) text = text.replace(pattern, "$1");
  return cut(visible(text.replace(/\s+/g, " ")).trim(), max);
}
