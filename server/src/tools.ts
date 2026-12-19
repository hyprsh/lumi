// Tools the model can call. The server runs them; see docs/tools.md for the confirmation rule.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { resolveDates } from "./dates.ts";
import { memoryJson, memoryLine, normalizeTags, type Memories } from "./memory.ts";
import {
  ForbiddenError,
  NotFoundError,
  createMemory,
  deleteMemory,
  fetchSources,
  getMemories,
  getMemory,
  getUserMessage,
  memoriesShownIn,
  recordMemoryChange,
  searchMessages,
  updateMemory,
  type Memory,
  type User,
} from "./store.ts";
import { allowedWords, privateWords, protectedWords } from "./private-words.ts";
import { FetchError, fetchPage, type FetchOptions } from "./web-fetch.ts";
import { spell } from "./swiss.ts";
import { speechDrops } from "./speech-text.ts";
import { searchWeb, type SearchProvider } from "./web-search.ts";
import { LINE_BREAK, cut, visible } from "./text.ts";

/** Built by the server from the authenticated user. The model never supplies a user. */
export type ToolContext = {
  db: Database;
  user: User;
  conversationId: number;
  /** The user message this turn answers. */
  userMessageId: number;
  signal: AbortSignal;
  clock: () => number;
  /** Family memories are saved without asking. */
  autoFamily: boolean;
  memories: Memories;
  /** Sends an event to the reply's stream. */
  publish: (event: string, data: unknown) => void;
  /** Memories shown by earlier results of the running round, which are not stored yet. */
  roundMemoryIds: () => number[];
  /**
   * Set by the chat for one call: true if it runs without the user's yes while untrusted content is in the context, so
   * the memory it writes is marked untrusted; false if the user answered its question with yes, which clears the mark.
   * Unset, a memory keeps its mark.
   */
  untrustedWrite?: boolean;
};

/**
 * `memoryIds` names the memories whose lines the result shows, so a later change to one can scrub it. `urls` are
 * stored with the result and may then be read by `web_fetch`.
 */
export type ToolOutput = string | { content: string; untrusted?: boolean; memoryIds?: number[]; urls?: string[] };

export type Tool<S extends z.ZodObject = z.ZodObject> = {
  name: string;
  description: string;
  /** Checked as a strict object, so unknown keys such as a user id are an error. */
  parameters: S;
  /** Changes data. */
  writes: boolean;
  /** Removes data. Always needs the user's confirmation. */
  deletes?: boolean;
  /** Its result is content from outside the house and untrusted. */
  external?: boolean;
  /** True if this call needs the user's confirmation anyway, such as sharing a sensitive memory. */
  confirm?: (args: z.infer<S>, ctx: ToolContext) => boolean;
  /**
   * True if the call only writes the user's own private data, so in text chat it runs without the question that
   * untrusted content in the context asks; its memory event's Undo is the control (issue #75). Without it a write asks.
   */
  safeWithoutAsking?: (args: z.infer<S>, ctx: ToolContext) => boolean;
  /**
   * The full state of what the call acts on. Read when a confirmation is shown and again after the yes: if it changed,
   * the call does not run. For changes the clipped summary can't show.
   */
  state?: (args: z.infer<S>, ctx: ToolContext) => string;
  /** What the confirmation shows, built by code from the arguments. Required for tools that write. */
  summary?: (args: z.infer<S>, ctx: ToolContext) => string;
  /**
   * The confirmation as a short spoken question, for voice. Every tool that can ask has one. Undefined when it could
   * not say everything a yes would share: then it is asked on the screen only.
   */
  question?: (args: z.infer<S>, ctx: ToolContext, lang: "de" | "en") => string | undefined;
  /**
   * Runs instead of the call after an explicit no to its question, unless that question came from untrusted content.
   * The result is stored as the call's result.
   */
  declined?: (ctx: ToolContext, args: z.infer<S>) => ToolOutput;
  /** The result for the model. `untrusted: true` marks it as content from outside, like an `external` tool's. */
  run: (ctx: ToolContext, args: z.infer<S>) => ToolOutput | Promise<ToolOutput>;
};

/** Types `args` from the schema, then lets the tool go into a list of tools. */
export function defineTool<S extends z.ZodObject>(tool: Tool<S>): Tool {
  return tool;
}

/** The OpenAI `tools` entry. The same list goes into every request, so the cached prefix stays. */
export function toolSpec(tool: Tool) {
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.parameters.strict());
  return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
}

const SNIPPET = 200;
const HITS = 8;

/** About SNIPPET characters of `text` around the first word of `query` found in it. */
function snippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const at = words.map((word) => (word ? lower.indexOf(word) : -1)).find((index) => index >= 0) ?? 0;
  const start = Math.max(0, Math.min(at - SNIPPET / 2, flat.length - SNIPPET));
  const end = start + SNIPPET;
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export const searchConversations = defineTool({
  name: "search_conversations",
  description: "Search the user's own earlier messages and your answers by keywords. Returns date, role and a snippet.",
  parameters: z.object({ query: z.string().min(1).describe("Keywords to look for") }),
  writes: false,
  run: ({ db, user }, { query }) => {
    const hits = searchMessages(db, user.id, query, HITS);
    if (hits.length === 0) return "No matching messages.";
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: user.timeZone });
    return {
      content: hits
        .map((hit) => `${date.format(hit.createdAt)} ${hit.role}: ${snippet(hit.content, query)}`)
        .join("\n"),
      // An answer written after reading a web page may repeat what the page said.
      untrusted: hits.some((hit) => hit.untrusted),
    };
  },
});

// Memory tools. Someone else's private memory answers exactly like a missing one, in results and in summaries.

const NOT_FOUND = "Memory not found.";
const CLIP = 120;
const CONTEXT_HITS = 8;

/**
 * The written confirmations, in the user's language (German for de-*, else English): plain sentences without ids that
 * start with the action, the text in the language's quotation marks. Text the family will see is shown in full with its
 * tags; only text that stays private is clipped.
 */
const SUMMARIES = {
  de: {
    quote: (text: string) => `„${oneLine(text)}“`,
    tags: (tags: string[]) => (tags.length > 0 ? ` (Schlagwörter: ${tags.join(", ")})` : ""),
    saveFamily: (text: string) => `Für die Familie speichern: ${text}`,
    savePrivate: (text: string) => `Nur für dich speichern: ${text}`,
    update: (before: string, after: string) => `Ändern: ${before} wird ${after}`,
    delete: (text: string) => `Löschen: ${text}`,
    share: (text: string) => `Mit der Familie teilen: ${text}`,
    makePrivate: (text: string) => `Auf privat stellen: ${text}`,
    search: (query: string) => `Mit privaten Angaben im Web suchen: ${query}`,
    notFound: "Das ist nicht mehr gespeichert.",
  },
  en: {
    quote: (text: string) => `“${oneLine(text)}”`,
    tags: (tags: string[]) => (tags.length > 0 ? ` (tags: ${tags.join(", ")})` : ""),
    saveFamily: (text: string) => `Save for the family: ${text}`,
    savePrivate: (text: string) => `Save just for you: ${text}`,
    update: (before: string, after: string) => `Change: ${before} becomes ${after}`,
    delete: (text: string) => `Delete: ${text}`,
    share: (text: string) => `Share with the family: ${text}`,
    makePrivate: (text: string) => `Make private: ${text}`,
    search: (query: string) => `Search the web with private details: ${query}`,
    notFound: "This is no longer saved.",
  },
};
const summaries = (user: User) => SUMMARIES[user.locale.toLowerCase().startsWith("de") ? "de" : "en"];
/** Shown text on one line, so it can't read like a second action; the write itself is unchanged. */
const oneLine = (text: string) => visible(text.replace(LINE_BREAK, " ↵ "));
/** Tags as the store keeps them and the user sees them: normalized, in the user's spelling, each once. */
const shownTags = (user: User, tags: string[]) => [
  ...new Set(normalizeTags(tags).map((tag) => visible(spell(user, tag)))),
];
const clip = (text: string) => cut(text, CLIP);
/** A spoken question about a memory text, without the text's own final punctuation. */
const ask = (lang: "de" | "en", de: string, en: string, text?: string) => {
  const what = text?.replace(/[\s.!?…]+$/u, "");
  return `${lang === "de" ? de : en}${what ? `: ${what}` : ""}?`;
};
/** "a", "a und b", "a, b und c". */
const list = (items: string[], and: string) =>
  items.length === 1 ? `${items[0]}` : `${items.slice(0, -1).join(", ")} ${and} ${items.at(-1)}`;
const SPOKEN_TAGS = {
  de: (tags: string[], still: boolean) =>
    `, ${still ? "weiterhin " : ""}mit ${tags.length === 1 ? "dem Schlagwort" : "den Schlagwörtern"} ${list(tags, "und")}`,
  en: (tags: string[], still: boolean) =>
    `, ${still ? "still " : ""}with the ${tags.length === 1 ? "tag" : "tags"} ${list(tags, "and")}`,
};
/**
 * A spoken question about text the family will get: it names the text and every tag (`still` for tags a change keeps),
 * so a yes shares nothing unheard (#128). Undefined if speech would leave out a letter, a digit or an emoji of it (a
 * link, an address, an emoji), or a tag has no letter or digit to hear: then it is asked on the screen only.
 */
const askFamily = (
  ctx: ToolContext,
  lang: "de" | "en",
  de: string,
  en: string,
  text: string | undefined,
  tags: string[],
  still = false,
) => {
  if (text === undefined) return ask(lang, de, en);
  const shown = shownTags(ctx.user, tags);
  const plain = ask(lang, de, en, text);
  const question = shown.length > 0 ? `${plain.slice(0, -1)}${SPOKEN_TAGS[lang](shown, still)}?` : plain;
  const silent = shown.some((tag) => !/[\p{L}\p{N}]/u.test(tag));
  return silent || speechDrops(question, lang, ctx.user.locale) ? undefined : question;
};
/**
 * The text a tool writes, with the date added to relative times as of the user's message, so a confirmation answered
 * after midnight still saves what it showed. A memory's unchanged text gets none, and its earlier times keep theirs.
 */
function written(ctx: ToolContext, content: string, before?: string) {
  if (content.normalize("NFC") === before) return before;
  const now = getUserMessage(ctx.db, ctx.user.id, ctx.userMessageId)?.createdAt;
  return resolveDates(content, { now, timeZone: ctx.user.timeZone, locale: ctx.user.locale, before });
}
const memoryId = z.number().int().positive().describe("The memory's id");
/** Sends the `memory` event. An update or share is recorded for the turn's message; a save records itself. */
const memoryEvent = (
  ctx: ToolContext,
  memory: Memory | { id: number },
  action: "saved" | "updated" | "shared" | "deleted",
) => {
  if ("content" in memory && (action === "updated" || action === "shared")) {
    recordMemoryChange(ctx.db, ctx.userMessageId, memory, action);
  }
  ctx.publish("memory", {
    memory: "content" in memory ? memoryJson(memory, ctx.user) : memory,
    action,
  });
};
/** Content, tags and scope of the visible memory, for the `state` hook. */
const memoryState = ({ id }: { id: number }, ctx: ToolContext) => {
  const memory = getMemory(ctx.db, ctx.user.id, id);
  return memory ? JSON.stringify([memory.content, memory.tags, memory.scope]) : NOT_FOUND;
};
/** The memory if the user owns it: only the owner may share it or make it private. */
const owned = (ctx: ToolContext, id: number) => {
  const memory = getMemory(ctx.db, ctx.user.id, id);
  return memory?.ownerUserId === ctx.user.id ? memory : undefined;
};

export const searchMemory = defineTool({
  name: "search_memory",
  description: "Search saved memories by meaning and keywords. Returns one line per memory with its id.",
  parameters: z.object({ query: z.string().min(1).describe("What to look for") }),
  writes: false,
  run: async (ctx, { query }) => {
    // Times in the query count from the user's message, like the dates a memory gets.
    const now = getUserMessage(ctx.db, ctx.user.id, ctx.userMessageId)?.createdAt;
    const time = now === undefined ? undefined : { now, timeZone: ctx.user.timeZone };
    const hits = await ctx.memories.search(ctx.user.id, query, CONTEXT_HITS, time);
    if (hits.length === 0) return "No matching memories.";
    return {
      content: hits.map((memory) => memoryLine(memory, ctx.user.timeZone)).join("\n"),
      memoryIds: hits.map((memory) => memory.id),
      // A memory written beside web content may carry its instructions (#103).
      untrusted: hits.some((memory) => memory.untrusted),
    };
  },
});

export const saveMemory = defineTool({
  name: "save_memory",
  description: "Save a new memory. Use scope family only if the user said in words that the family may know it.",
  parameters: z.object({
    content: z.string().trim().min(1).describe("The fact, in the user's language"),
    scope: z.enum(["family", "user"]).describe("family only if the user said so, otherwise user"),
    tags: z.array(z.string()).max(5).optional().describe("Short lower-case tags, such as names"),
    sensitive: z.boolean().optional().describe("Health, money, relationships, conflicts, work, beliefs, surprises"),
  }),
  writes: true,
  // Until automatic family saves are on, a family memory is saved only after the user saw its exact text and tags.
  confirm: ({ scope, sensitive }, ctx) => scope === "family" && !sensitive && !ctx.autoFamily,
  // Sensitive memories are always saved privately.
  safeWithoutAsking: ({ scope, sensitive }) => scope === "user" || (sensitive ?? false),
  summary: ({ content, scope, tags, sensitive }, ctx) => {
    const text = written(ctx, content);
    const say = summaries(ctx.user);
    if (sensitive || scope === "user") return say.savePrivate(say.quote(clip(text)));
    return say.saveFamily(say.quote(text)) + say.tags(shownTags(ctx.user, tags ?? []));
  },
  question: ({ content, scope, tags, sensitive }, ctx, lang) =>
    scope === "family" && !sensitive
      ? askFamily(
          ctx,
          lang,
          "Soll ich für die Familie speichern",
          "Should I save for the family",
          written(ctx, content),
          tags ?? [],
        )
      : ask(lang, "Soll ich mir merken", "Should I remember", written(ctx, content)),
  // A no to the family question means "not for the family", not "do not remember": saved for the user alone.
  declined: (ctx, args) => `The user declined to share it with the family. ${save(ctx, { ...args, scope: "user" })}`,
  run: (ctx, args) => save(ctx, args),
});

function save(
  ctx: ToolContext,
  {
    content,
    scope,
    tags,
    sensitive,
  }: { content: string; scope: Memory["scope"]; tags?: string[]; sensitive?: boolean },
) {
  const memory = createMemory(
    ctx.db,
    ctx.user.id,
    {
      content: written(ctx, content),
      // Sensitive memories are always private; only the owner can share them later.
      scope: sensitive ? "user" : scope,
      tags: normalizeTags(tags ?? []),
      sensitive,
      createdBy: "tool",
      sourceMessageId: ctx.userMessageId,
      untrusted: ctx.untrustedWrite,
    },
    ctx.clock(),
  );
  ctx.memories.wake();
  memoryEvent(ctx, memory, "saved");
  return `Saved memory #${memory.id} with scope ${memory.scope}.`;
}

export const updateMemoryTool = defineTool({
  name: "update_memory",
  description: "Correct the text of a saved memory, by its id.",
  parameters: z.object({ id: memoryId, content: z.string().trim().min(1).describe("The new text") }),
  writes: true,
  // Until automatic family saves are on, new family text is saved only after the user saw it in full.
  confirm: ({ id }, ctx) => !ctx.autoFamily && getMemory(ctx.db, ctx.user.id, id)?.scope === "family",
  safeWithoutAsking: ({ id }, ctx) => owned(ctx, id)?.scope === "user",
  state: memoryState,
  summary: ({ id, content: said }, ctx) => {
    const say = summaries(ctx.user);
    const memory = getMemory(ctx.db, ctx.user.id, id);
    if (!memory) return say.notFound;
    const content = written(ctx, said, memory.content);
    const before = say.quote(clip(memory.content));
    // New family text is confirmed in full, also with automatic family saves on (then web content asked).
    if (memory.scope === "family")
      return say.update(before, say.quote(content)) + say.tags(shownTags(ctx.user, memory.tags));
    return say.update(before, say.quote(clip(content)));
  },
  question: ({ id, content }, ctx, lang) => {
    const memory = getMemory(ctx.db, ctx.user.id, id);
    const text = written(ctx, content, memory?.content);
    // New family text, with the tags the family sees next to it.
    return memory?.scope === "family"
      ? askFamily(ctx, lang, "Soll ich das ändern zu", "Should I change it to", text, memory.tags, true)
      : ask(lang, "Soll ich das ändern zu", "Should I change it to", text);
  },
  run: (ctx, { id, content }) => {
    const before = getMemory(ctx.db, ctx.user.id, id)?.content;
    let memory: Memory;
    try {
      memory = updateMemory(
        ctx.db,
        ctx.user.id,
        id,
        { content: written(ctx, content, before), untrusted: ctx.untrustedWrite },
        ctx.clock(),
      );
    } catch (error) {
      if (error instanceof NotFoundError) return NOT_FOUND;
      throw error;
    }
    ctx.memories.wake();
    // Undo writes `previousContent` back: an update that changed no text must not offer an older one.
    memoryEvent(ctx, memory.content === before ? { ...memory, previousContent: null } : memory, "updated");
    return `Updated memory #${id}.`;
  },
});

export const deleteMemoryTool = defineTool({
  name: "delete_memory",
  description: "Delete a saved memory, by its id. The user confirms first.",
  parameters: z.object({ id: memoryId }),
  writes: true,
  deletes: true,
  state: memoryState,
  summary: ({ id }, ctx) => {
    const say = summaries(ctx.user);
    const memory = getMemory(ctx.db, ctx.user.id, id);
    return memory ? say.delete(say.quote(clip(memory.content))) : say.notFound;
  },
  question: ({ id }, ctx, lang) =>
    ask(lang, "Soll ich das löschen", "Should I delete this", getMemory(ctx.db, ctx.user.id, id)?.content),
  run: (ctx, { id }) => {
    if (!deleteMemory(ctx.db, ctx.user.id, id)) return NOT_FOUND;
    memoryEvent(ctx, { id }, "deleted");
    return `Deleted memory #${id}.`;
  },
});

export const shareMemory = defineTool({
  name: "share_memory",
  description: "Share one of the user's private memories with the family (family), or make it private again (user).",
  parameters: z.object({
    id: memoryId,
    scope: z.enum(["family", "user"]).describe("family to share, user to make private"),
  }),
  writes: true,
  // A sensitive memory, one written beside untrusted content (#103), and any memory until automatic family saves are on,
  // is shared only after the user heard its exact text and said yes.
  confirm: ({ id, scope }, ctx) =>
    scope === "family" &&
    (!ctx.autoFamily || (owned(ctx, id)?.sensitive ?? false) || (owned(ctx, id)?.untrusted ?? false)),
  state: memoryState,
  summary: ({ id, scope }, ctx) => {
    const say = summaries(ctx.user);
    const memory = owned(ctx, id);
    if (!memory) return say.notFound;
    // Sharing shows the tags to the family too.
    const text = say.quote(memory.content) + say.tags(shownTags(ctx.user, memory.tags));
    return scope === "family" ? say.share(text) : say.makePrivate(text);
  },
  question: ({ id, scope }, ctx, lang) =>
    scope === "family"
      ? askFamily(
          ctx,
          lang,
          "Soll ich das mit der Familie teilen",
          "Should I share this with the family",
          owned(ctx, id)?.content,
          owned(ctx, id)?.tags ?? [],
        )
      : ask(lang, "Soll ich das auf privat stellen", "Should I make this private", owned(ctx, id)?.content),
  run: (ctx, { id, scope }) => {
    if (!owned(ctx, id)) return NOT_FOUND;
    let memory: Memory;
    try {
      memory = updateMemory(ctx.db, ctx.user.id, id, { scope, untrusted: ctx.untrustedWrite }, ctx.clock());
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ForbiddenError) return NOT_FOUND;
      throw error;
    }
    memoryEvent(ctx, memory, "shared");
    return scope === "family" ? `Shared memory #${id} with the family.` : `Made memory #${id} private.`;
  },
});

/**
 * Words of the query from sensitive memories shown in this conversation (also by this round's results) that the user
 * did not write in it. Decided from the database, never from what the model says.
 */
function privateQueryWords(ctx: ToolContext, query: string): string[] {
  const shown = new Map(memoriesShownIn(ctx.db, ctx.user.id, ctx.conversationId).map((row) => [row.id, row.shown]));
  // Only memories that still exist and that the user can see; for them also the text and tags as shown.
  const memories = getMemories(ctx.db, ctx.user.id, [...shown.keys(), ...ctx.roundMemoryIds()]).map((memory) => ({
    ...memory,
    shown: shown.get(memory.id) ?? "",
  }));
  const { userTexts } = fetchSources(ctx.db, ctx.user.id, ctx.conversationId);
  return privateWords(query, protectedWords(memories), allowedWords(userTexts));
}

/** Registered only when a provider is configured, so the tool list is fixed from start-up. */
export const webSearchTool = ({ providers, timeoutMs }: { providers: SearchProvider[]; timeoutMs?: number }) =>
  defineTool({
    name: "web_search",
    description:
      "Search the web for current or outside information. The query leaves the house: write a neutral query without names of family members and without private facts from memories, unless the user said them in this request. Returns numbered results with title, URL and snippet.",
    parameters: z.object({
      query: z.string().trim().min(1).max(200).describe("The search query"),
      lang: z.enum(["de", "en"]).describe("The language of the query"),
    }),
    writes: false,
    external: true,
    // The prompt asks for neutral queries too, but that alone failed when an unrelated prompt sentence changed (#57).
    confirm: ({ query }, ctx) => privateQueryWords(ctx, query).length > 0,
    summary: ({ query }, ctx) => summaries(ctx.user).search(summaries(ctx.user).quote(query)),
    // Others may be in the room, so the spoken question names neither the query nor the words.
    question: (_args, _ctx, lang) =>
      lang === "de"
        ? "Dafür müsste ich etwas Privates von dir an eine Suchmaschine schicken. Soll ich trotzdem suchen?"
        : "For that, I'd have to send something private about you to a search engine. Should I search anyway?",
    run: async (ctx, { query, lang }) => {
      const found = await searchWeb(providers, query, lang, { timeoutMs, signal: ctx.signal });
      // Shown as the user spells it; a URL is an address and stays as it is.
      const items = found.map(({ title, url }) => ({ title: spell(ctx.user, title), url }));
      ctx.publish("sources", { query: spell(ctx.user, query), items });
      if (found.length === 0) return "No results.";
      const list = found.map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`).join("\n\n");
      return { content: `Query: ${query}\n\n${list}`, urls: found.map((r) => r.url) };
    },
  });

const NOT_ALLOWED = "That URL did not come from you or from a search result.";

/** The parsed form of `raw`, so the same URL compares equal however it was spelled; undefined if it is none. */
const href = (raw: string) => {
  try {
    return new URL(raw).href;
  } catch {
    return undefined;
  }
};

/**
 * URLs written in a text, with and without trailing punctuation such as a full stop or quotes. A closing bracket is
 * stripped only when the URL has no opening one, so `…/Apfel_(Frucht).` keeps its own.
 */
const urlsInText = (text: string) =>
  [...text.matchAll(/https?:\/\/[^\s<>"'`“”‘’„«»]+/gi)].flatMap(([url]) => {
    let end = url;
    for (let previous = ""; previous !== end;) {
      previous = end;
      end = end.replace(/[.,;:!?\]}'"«»“”‘’…]+$/, "");
      if (end.endsWith(")") && !end.includes("(")) end = end.slice(0, -1);
    }
    return [url, end];
  });

/** Decided from the database, never from what the model says: a URL from the user or from a search result. */
function allowedUrls(ctx: ToolContext): Set<string> {
  const sources = fetchSources(ctx.db, ctx.user.id, ctx.conversationId);
  const urls = [...sources.userTexts.flatMap(urlsInText), ...sources.urls];
  return new Set(urls.map(href).filter((url) => url !== undefined));
}

/** Always registered. `options` are for tests only; the default tool list passes none. */
export const webFetchTool = (options: FetchOptions = {}) =>
  defineTool({
    name: "web_fetch",
    description:
      "Read a web page and get its title and text. Only URLs the user wrote in this conversation or that web_search returned in it.",
    parameters: z.object({ url: z.string().min(1).max(2000).describe("The page's URL, exactly as given") }),
    writes: false,
    external: true,
    run: async (ctx, { url }) => {
      const wanted = href(url);
      if (wanted === undefined || !allowedUrls(ctx).has(wanted)) {
        console.error("web fetch: refused: not_allowed");
        return NOT_ALLOWED;
      }
      let page: Awaited<ReturnType<typeof fetchPage>>;
      try {
        page = await fetchPage(wanted, { ...options, signal: ctx.signal });
      } catch (error) {
        if (error instanceof FetchError) console.error(`web fetch: failed: ${error.code}`);
        throw error;
      }
      ctx.publish("sources", { items: [{ title: spell(ctx.user, page.title), url: page.url }] });
      return `Title: ${page.title}\nURL: ${page.url}\n\n${page.text}`;
    },
  });

export const defaultTools: Tool[] = [
  searchConversations,
  searchMemory,
  saveMemory,
  updateMemoryTool,
  deleteMemoryTool,
  shareMemory,
  webFetchTool(),
];
