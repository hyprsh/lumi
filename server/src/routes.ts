import type { Database } from "bun:sqlite";
import {
  RuleError,
  adminListDevices,
  adminRevokeDevice,
  authenticate,
  createPairingCode,
  createUser,
  deleteUser,
  deletionPreview,
  listDevices,
  listUsers,
  pairDevice,
  pairingUrl,
  revokeDevice,
  updateProfile,
  validLocale,
  type Device,
} from "./auth.ts";
import { createChat, type ChatOptions, type ChatRequest } from "./chat.ts";
import type { EmbedConfig } from "./embed.ts";
import { createExtractor, type ExtractorOptions } from "./extract.ts";
import { createMemories, memoryJson, normalizeTags, tagsJson, type MemoryOptions } from "./memory.ts";
import { isSwiss, spell } from "./swiss.ts";
import { staticFile } from "./static.ts";
import { plainLine } from "./text.ts";
import { defaultTools, webSearchTool } from "./tools.ts";
import type { Health } from "./health.ts";
import { createVoice, type VoiceData, type VoiceOptions } from "./voice.ts";
import type { SearchProvider } from "./web-search.ts";
import {
  ForbiddenError,
  NotFoundError,
  createConversation,
  createMemory,
  deleteMemory,
  getConversation,
  getMemory,
  getUser,
  listConversations,
  listMemories,
  listMessagePage,
  memoryChanges,
  memoryTags,
  replySources,
  searchMessages,
  updateMemory,
  type Conversation,
  type Memory,
  type MessageHit,
  type User,
} from "./store.ts";

const PAIR_ATTEMPTS_PER_MINUTE = 10;
const COOKIE_NAME = "lumi_token";
const COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const MAX_TEXT_LENGTH = 100_000;
const SEARCH_LIMIT = 10;
const PREVIEW_LENGTH = 120;
const MAX_TAGS = 5;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const STATUS_BY_CODE: Record<string, number> = { bad_request: 400, reply_running: 409 };

export function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } });
}

function toErrorResponse(error: unknown): Response | undefined {
  if (error instanceof HttpError) return errorResponse(error.status, error.code, error.message);
  if (error instanceof RuleError) return errorResponse(STATUS_BY_CODE[error.code] ?? 400, error.code, error.message);
  if (error instanceof NotFoundError) return errorResponse(404, "not_found", "Not found");
  if (error instanceof ForbiddenError) return errorResponse(403, "forbidden", "Forbidden");
  return undefined;
}

export type Auth = { user: User; device: Device; viaCookie: boolean };

/**
 * Proof that a browser request comes from our own page: `Origin` matches `Host`. Without `Origin` (same-origin GET),
 * `Sec-Fetch-Site: same-origin` will do, but never for WebSocket upgrades.
 */
function sameSite(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin) return URL.canParse(origin) && new URL(origin).host === req.headers.get("host");
  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") return false;
  return req.headers.get("sec-fetch-site") === "same-origin";
}

/**
 * Identity comes only from the token: `Authorization: Bearer`, or the cookie of the browser test page.
 * A cookie request must prove it is same-site (CSRF), see sameSite. Throws HttpError.
 */
export function authenticateRequest(db: Database, req: Request, now: number): Auth {
  const bearer = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const cookie = req.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;\\s]+)`))?.[1];
  const token = bearer ?? cookie;
  const auth = token ? authenticate(db, token, now) : undefined;
  if (!auth) throw new HttpError(401, "unauthorized", "Missing or invalid token");
  const viaCookie = bearer === undefined;
  if (viaCookie && !sameSite(req)) throw new HttpError(403, "forbidden", "Origin does not match");
  return { ...auth, viaCookie };
}

type Kind = "string" | "boolean" | "id" | "tags" | "null" | readonly string[];

/** Parses a JSON object body (the text was read already). Unknown fields, wrong types and missing fields are a 400. */
function readBody(req: Request, text: string, required: Record<string, Kind>, optional: Record<string, Kind> = {}) {
  // A non-simple content type forces a CORS preflight, so a hostile web page cannot post here.
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(400, "bad_request", "Content-Type must be application/json");
  }
  const fields = { ...required, ...optional };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad_request", "Body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "bad_request", "Body must be an object");
  }
  const values = body as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) {
    const kind = Object.hasOwn(fields, key) ? fields[key] : undefined;
    const ok =
      kind === "boolean"
        ? typeof value === "boolean"
        : kind === "id"
          ? Number.isSafeInteger(value) && (value as number) > 0
          : kind === "string"
            ? typeof value === "string" && value.trim() !== ""
            : kind === "tags"
              ? Array.isArray(value) &&
                value.length <= MAX_TAGS &&
                value.every((tag) => typeof tag === "string" && tag.trim() !== "")
              : kind === "null"
                ? value === null
                : kind !== undefined && typeof value === "string" && kind.includes(value);
    if (!ok) throw new HttpError(400, "bad_request", `Invalid field: ${key}`);
  }
  for (const key of Object.keys(required)) {
    if (!Object.hasOwn(values, key)) throw new HttpError(400, "bad_request", `Missing field: ${key}`);
  }
  return values;
}

/** Rejects unknown locales and time zones. Returns the time zone in its canonical spelling. */
function checkLocale(locale?: string, timeZone?: string): string | undefined {
  try {
    // Intl accepts UTC offsets silently, so check by hand.
    if (locale !== undefined && !validLocale(locale)) throw new RangeError();
    if (timeZone === undefined) return undefined;
    if (/^[+-]/.test(timeZone)) throw new RangeError();
    return new Intl.DateTimeFormat(locale, { timeZone }).resolvedOptions().timeZone;
  } catch {
    throw new HttpError(400, "bad_request", "Invalid locale or timeZone");
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
/** `current` marks the device whose token made the request, so an app can tell itself from the others. */
const deviceJson = (device: Device, currentId: number) => ({
  id: device.id,
  name: device.name,
  platform: device.platform,
  lastSeenAt: device.lastSeenAt === null ? null : iso(device.lastSeenAt),
  current: device.id === currentId,
});

function idParam(text: string | undefined): number {
  const id = Number(text);
  if (!/^[1-9]\d*$/.test(text ?? "") || !Number.isSafeInteger(id)) throw new HttpError(404, "not_found", "Not found");
  return id;
}

/** A positive integer query parameter, or `fallback` when it is missing. */
function queryInt(url: URL, name: string, fallback: number | null, max = Number.MAX_SAFE_INTEGER): number | null {
  const text = url.searchParams.get(name);
  if (text === null) return fallback;
  const value = Number(text);
  if (!/^[1-9]\d*$/.test(text) || value > max) throw new HttpError(400, "bad_request", `Invalid parameter: ${name}`);
  return value;
}

const messageJson = (user: User, { untrusted: _, ...message }: MessageHit) => ({
  ...message,
  content: spell(user, message.content),
  createdAt: iso(message.createdAt),
});
/** The `scope` query parameter of the memory routes. */
function scopeParam(url: URL): Memory["scope"] | undefined {
  const scope = url.searchParams.get("scope");
  if (scope === null) return undefined;
  if (scope !== "family" && scope !== "user") throw new HttpError(400, "bad_request", "Invalid parameter: scope");
  return scope;
}
/** A stored `sources` event as the user spells it, like the live one. */
const sourcesJson = (user: User, event: unknown) => {
  const { query, items } = event as { query?: string; items: { title: string; url: string }[] };
  return {
    ...(query !== undefined && { query: spell(user, query) }),
    items: items.map(({ title, url }) => ({ title: spell(user, title), url })),
  };
};
const conversationJson = (user: User, conversation: Conversation) => ({
  id: conversation.id,
  title: conversation.title === null ? null : spell(user, conversation.title),
  updatedAt: iso(conversation.updatedAt),
});

type Ctx = { req: Request; server: Bun.Server<VoiceData>; text: string; now: number; params: string[]; auth: Auth };
// Handlers are synchronous: the body is read before, so nothing can change between the checks and the writes.
type Handler = (ctx: Ctx) => Response;
type Access = "public" | "user" | "admin";
type Route = [method: string, path: RegExp, access: Access, handler: Handler];

/** What tests inject. Only `llm` and `embed` are required. */
export type Options = Partial<Omit<ChatOptions, "memories" | "onTurn">> &
  Pick<ChatOptions, "llm"> & {
    embed: EmbedConfig;
    memory?: MemoryOptions;
    extract?: Pick<ExtractorOptions, "idleMs" | "sweepMs" | "pauseMs">;
    /** Without a provider there is no `web_search` tool. */
    search?: { providers: SearchProvider[]; timeoutMs?: number };
    voice?: VoiceOptions;
    /** The locale of new users created without one (`LUMI_LOCALE`), default de-DE. */
    locale?: string;
    /** Builds the watcher of the model servers; without it `GET /api/health` is always ok. */
    health?: (busy: () => boolean) => Health;
  };

/** Returns the request handler of the HTTP API and the handler of the voice socket. */
export function createHandler(db: Database, options: Options) {
  const {
    clock = Date.now,
    llm,
    keepaliveMs = 5_000,
    contextLimit = 32_000,
    tools = defaultTools,
    confirmMs = 2 * 60_000,
    autoFamily = false,
    embed,
    memory,
    extract,
    search,
    voice: voiceOptions = { url: "ws://127.0.0.1:8090" },
    locale = "de-DE",
    health: createWatcher,
  } = options;
  const memories = createMemories(db, embed, memory);
  memories.wake(); // the sweep at start
  // The extractor never starts while a reply runs, and every turn interrupts it.
  const extractor = createExtractor(db, {
    clock,
    llm,
    memories,
    autoFamily,
    busy: () => chat.busy() || voice.busy(),
    ...extract,
  });
  const chat = createChat(db, {
    clock,
    llm,
    keepaliveMs,
    contextLimit,
    tools: search && search.providers.length > 0 ? [...tools, webSearchTool(search)] : tools,
    confirmMs,
    autoFamily,
    memories,
    holds: (userId, conversationId) => voice.holds(userId, conversationId),
    onTurn: extractor.interrupt,
  });
  const voice = createVoice(db, chat, { ...voiceOptions, clock });
  const health = createWatcher?.(() => chat.busy() || voice.busy());
  // One counter for the whole server: behind a proxy every client has the same address, and identity must not come from the network.
  let failedPairings: number[] = [];

  const pair: Handler = ({ req, text, now }) => {
    failedPairings = failedPairings.filter((at) => at > now - 60_000);
    if (failedPairings.length >= PAIR_ATTEMPTS_PER_MINUTE) {
      throw new HttpError(429, "too_many_attempts", "Too many attempts, try again in a minute");
    }
    const body = readBody(
      req,
      text,
      { code: "string", deviceName: "string" },
      { platform: "string", cookie: "boolean" },
    ) as { code: string; deviceName: string; platform?: string; cookie?: boolean };
    if (body.cookie && !sameSite(req)) throw new HttpError(403, "forbidden", "Origin does not match");
    const paired = pairDevice(db, body.code, body.deviceName, body.platform ?? "unknown", now);
    if (!paired) {
      failedPairings.push(now);
      throw new HttpError(401, "unauthorized", "Invalid or expired code");
    }
    if (!body.cookie) return Response.json({ token: paired.token, user: paired.user });
    const secure = req.headers.get("origin")?.startsWith("http:") ? "" : "; Secure";
    const cookie = `${COOKIE_NAME}=${paired.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`;
    return Response.json({ user: paired.user }, { headers: { "Set-Cookie": cookie } });
  };

  /**
   * Undo sends the `updatedAt` of the event it undoes. A memory that was changed or shared since then is left alone:
   * its earlier private wording must not be written into what is now a family memory.
   */
  const unchangedSince = (userId: number, id: number, updatedAt: string | null | undefined) => {
    if (updatedAt == null) return;
    const memory = getMemory(db, userId, id);
    if (memory && new Date(memory.updatedAt).toISOString() !== updatedAt) {
      throw new HttpError(409, "changed", "The memory changed in the meantime");
    }
  };

  const routes: Route[] = [
    [
      "GET",
      /^\/api\/health$/,
      "public",
      () =>
        health?.degraded() ? Response.json({ status: "degraded" }, { status: 503 }) : Response.json({ status: "ok" }),
    ],
    ["POST", /^\/api\/pair$/, "public", pair],
    ["GET", /^\/api\/me$/, "user", ({ auth }) => Response.json(auth.user)],
    [
      "PATCH",
      /^\/api\/me$/,
      "user",
      ({ req, text, auth }) => {
        const body = readBody(req, text, {}, { name: "string", locale: "string", timeZone: "string", voice: "string" });
        const timeZone = checkLocale(body.locale as string | undefined, body.timeZone as string | undefined);
        return Response.json(updateProfile(db, auth.user.id, { ...body, timeZone }));
      },
    ],
    [
      "GET",
      /^\/api\/devices$/,
      "user",
      ({ auth }) => Response.json(listDevices(db, auth.user.id).map((d) => deviceJson(d, auth.device.id))),
    ],
    [
      "DELETE",
      /^\/api\/devices\/([^/]+)$/,
      "user",
      ({ auth, params }) => {
        if (!revokeDevice(db, auth.user.id, idParam(params[0]))) throw new NotFoundError();
        return new Response(null, { status: 204 });
      },
    ],
    [
      "POST",
      /^\/api\/chat$/,
      "user",
      ({ req, server, text, now, auth }) => {
        const body = readBody(
          req,
          text,
          { clientMessageId: "string" },
          { text: "string", conversationId: "id", thinking: "boolean" },
        ) as ChatRequest;
        if (body.text !== undefined && body.text.length > MAX_TEXT_LENGTH)
          throw new HttpError(400, "bad_request", "Text is too long");
        return chat.send(req, server, auth.user, auth.device.id, body, now);
      },
    ],
    [
      "POST",
      /^\/api\/responses\/([^/]+)\/cancel$/,
      "user",
      ({ auth, params }) => {
        if (!chat.cancel(auth.user.id, params[0] ?? "")) throw new NotFoundError();
        return new Response(null, { status: 204 });
      },
    ],
    [
      "POST",
      /^\/api\/confirmations\/([^/]+)$/,
      "user",
      ({ req, text, auth, params }) => {
        const body = readBody(req, text, { approve: "boolean" }) as { approve: boolean };
        if (!chat.answer(auth.user.id, params[0] ?? "", body.approve ? "yes" : "no")) throw new NotFoundError();
        return new Response(null, { status: 204 });
      },
    ],
    [
      "GET",
      /^\/api\/search$/,
      "user",
      ({ req, auth }) => {
        const q = new URL(req.url).searchParams.get("q")?.trim();
        if (!q) throw new HttpError(400, "bad_request", "Missing parameter: q");
        return Response.json({
          messages: searchMessages(db, auth.user.id, q, SEARCH_LIMIT).map((m) => messageJson(auth.user, m)),
          memories: listMemories(db, auth.user.id, { q, limit: SEARCH_LIMIT }).map((m) => memoryJson(m, auth.user)),
        });
      },
    ],
    [
      "GET",
      /^\/api\/conversations$/,
      "user",
      ({ auth }) => {
        const running = chat.runningMessages(auth.user.id);
        return Response.json(
          listConversations(db, auth.user.id).map((c) => ({
            ...conversationJson(auth.user, c),
            running: running.get(c.id) ?? null,
            preview: plainLine(spell(auth.user, c.preview), PREVIEW_LENGTH),
          })),
        );
      },
    ],
    [
      "POST",
      /^\/api\/conversations$/,
      "user",
      ({ req, text, now, auth }) => {
        const body = readBody(req, text, {}, { title: "string" }) as { title?: string };
        const created = createConversation(db, auth.user.id, body.title, now);
        return Response.json({ ...conversationJson(auth.user, created), running: null, preview: "" }, { status: 201 });
      },
    ],
    [
      "DELETE",
      /^\/api\/conversations\/([^/]+)$/,
      "user",
      ({ auth, params }) => {
        if (!chat.remove(auth.user.id, idParam(params[0]))) throw new NotFoundError();
        return new Response(null, { status: 204 });
      },
    ],
    [
      "GET",
      /^\/api\/conversations\/([^/]+)\/messages$/,
      "user",
      ({ req, auth, params }) => {
        const conversationId = idParam(params[0]);
        if (!getConversation(db, auth.user.id, conversationId)) throw new NotFoundError();
        const url = new URL(req.url);
        const before = queryInt(url, "before", null);
        const limit = queryInt(url, "limit", 50, 200) ?? 50;
        const messages = listMessagePage(db, auth.user.id, conversationId, before, limit);
        const ids = messages.map((m) => m.id);
        const changes = memoryChanges(db, auth.user.id, ids);
        const sources = replySources(db, auth.user.id, ids);
        return Response.json(
          messages.map((m) => ({
            ...m,
            content: spell(auth.user, m.content),
            interrupted: m.interrupted === 1,
            createdAt: iso(m.createdAt),
            memories: (changes.get(m.id) ?? []).map(({ action, changedSince, ...memory }) => ({
              ...memoryJson(memory, auth.user),
              action,
              changedSince,
            })),
            ...(m.role === "assistant" && { sources: (sources.get(m.id) ?? []).map((s) => sourcesJson(auth.user, s)) }),
          })),
        );
      },
    ],
    [
      "GET",
      /^\/api\/memories$/,
      "user",
      ({ req, auth }) => {
        const url = new URL(req.url);
        const q = url.searchParams.get("q")?.trim() || undefined;
        const tags = normalizeTags(url.searchParams.getAll("tag"));
        const filter = { scope: scopeParam(url), tags, q, swissTags: isSwiss(auth.user) };
        return Response.json(listMemories(db, auth.user.id, filter).map((m) => memoryJson(m, auth.user)));
      },
    ],
    [
      "GET",
      /^\/api\/memories\/tags$/,
      "user",
      ({ req, auth }) => Response.json(tagsJson(memoryTags(db, auth.user.id, scopeParam(new URL(req.url))), auth.user)),
    ],
    [
      "POST",
      /^\/api\/memories$/,
      "user",
      ({ req, text, now, auth }) => {
        const body = readBody(
          req,
          text,
          { content: "string", scope: ["family", "user"] },
          { tags: "tags", sensitive: "boolean" },
        ) as { content: string; scope: Memory["scope"]; tags?: string[]; sensitive?: boolean };
        const memory = createMemory(
          db,
          auth.user.id,
          { ...body, tags: normalizeTags(body.tags ?? []), createdBy: "user" },
          now,
        );
        memories.wake();
        return Response.json(memoryJson(memory, auth.user), { status: 201 });
      },
    ],
    [
      "PATCH",
      /^\/api\/memories\/([^/]+)$/,
      "user",
      ({ req, text, now, auth, params }) => {
        const id = idParam(params[0]);
        // `suggestedScope: null` dismisses the suggestion to share; nothing else may set it.
        const body = readBody(
          req,
          text,
          {},
          { content: "string", scope: ["family", "user"], tags: "tags", suggestedScope: "null", ifUpdatedAt: "string" },
        ) as {
          content?: string;
          scope?: Memory["scope"];
          tags?: string[];
          suggestedScope?: null;
          ifUpdatedAt?: string;
        };
        const { ifUpdatedAt, ...changes } = body;
        unchangedSince(auth.user.id, id, ifUpdatedAt);
        const tags = changes.tags && normalizeTags(changes.tags);
        // The user's own change: a mark from untrusted content goes, except on an Undo (#103).
        const memory = updateMemory(db, auth.user.id, id, { ...changes, tags, untrusted: false }, now);
        memories.wake();
        return Response.json(memoryJson(memory, auth.user));
      },
    ],
    [
      "DELETE",
      /^\/api\/memories\/([^/]+)$/,
      "user",
      ({ req, auth, params }) => {
        const id = idParam(params[0]);
        unchangedSince(auth.user.id, id, new URL(req.url).searchParams.get("ifUpdatedAt"));
        if (!deleteMemory(db, auth.user.id, id)) throw new NotFoundError();
        return new Response(null, { status: 204 });
      },
    ],
    ["GET", /^\/api\/users$/, "admin", ({ auth }) => Response.json(listUsers(db, auth.user.id))],
    [
      "POST",
      /^\/api\/users$/,
      "admin",
      ({ req, text, auth }) => {
        const body = readBody(
          req,
          text,
          { name: "string" },
          { role: ["admin", "member"], locale: "string", timeZone: "string" },
        ) as { name: string; role?: User["role"]; locale?: string; timeZone?: string };
        const timeZone = checkLocale(body.locale, body.timeZone);
        const user = createUser(db, auth.user.id, {
          name: body.name,
          role: body.role ?? "member",
          locale: body.locale ?? locale,
          timeZone: timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        return Response.json(user, { status: 201 });
      },
    ],
    [
      "DELETE",
      /^\/api\/users\/([^/]+)$/,
      "admin",
      ({ auth, params }) => {
        const userId = idParam(params[0]);
        // The same synchronous step: no reply of theirs runs again between the delete and its end.
        if (!deleteUser(db, auth.user.id, userId)) throw new NotFoundError();
        chat.endUser(userId);
        return new Response(null, { status: 204 });
      },
    ],
    [
      "GET",
      /^\/api\/users\/([^/]+)\/deletion$/,
      "admin",
      ({ auth, params }) => Response.json(deletionPreview(db, auth.user.id, idParam(params[0]))),
    ],
    [
      "POST",
      /^\/api\/users\/([^/]+)\/pairing-codes$/,
      "admin",
      ({ now, params }) => {
        const serverUrl = process.env.LUMI_URL;
        if (!serverUrl) throw new HttpError(500, "server_misconfigured", "LUMI_URL is not set");
        const userId = idParam(params[0]);
        if (!getUser(db, userId)) throw new NotFoundError();
        const { code, expiresAt } = createPairingCode(db, userId, now);
        return Response.json({ code, expiresAt: iso(expiresAt), url: pairingUrl(serverUrl, code) }, { status: 201 });
      },
    ],
    [
      "GET",
      /^\/api\/users\/([^/]+)\/devices$/,
      "admin",
      ({ auth, params }) => {
        const userId = idParam(params[0]);
        if (!getUser(db, userId)) throw new NotFoundError();
        return Response.json(adminListDevices(db, auth.user.id, userId).map((d) => deviceJson(d, auth.device.id)));
      },
    ],
    [
      "DELETE",
      /^\/api\/users\/([^/]+)\/devices\/([^/]+)$/,
      "admin",
      ({ auth, params }) => {
        if (!adminRevokeDevice(db, auth.user.id, idParam(params[0]), idParam(params[1]))) throw new NotFoundError();
        return new Response(null, { status: 204 });
      },
    ],
  ];

  const handle = async (req: Request, server: Bun.Server<VoiceData>): Promise<Response | undefined> => {
    const path = new URL(req.url).pathname;
    const file = req.method === "GET" ? staticFile(path) : undefined;
    if (file) return file;
    try {
      if (req.method === "GET" && path === "/api/voice") {
        const auth = authenticateRequest(db, req, clock());
        return voice.upgrade(req, server, auth.user, auth.device.id);
      }
      for (const [method, pattern, access, handler] of routes) {
        const match = req.method === method ? pattern.exec(path) : null;
        if (!match) continue;
        const check = (now: number) => {
          if (access === "public") return undefined;
          const auth = authenticateRequest(db, req, now);
          if (access === "admin" && auth.user.role !== "admin") throw new ForbiddenError();
          return auth;
        };
        check(clock()); // reject early, before reading a body
        const text = await req.text();
        // From here on everything is one synchronous step: authenticate again, then run the handler.
        const now = clock();
        return handler({ req, server, text, now, params: match.slice(1), auth: check(now) as Auth });
      }
      throw new NotFoundError();
    } catch (error) {
      const response = toErrorResponse(error);
      if (!response) throw error;
      return response;
    }
  };
  // No answer may be kept by a cache, such as the app's on-disk one: it holds family data.
  const fetch = async (req: Request, server: Bun.Server<VoiceData>): Promise<Response | undefined> => {
    const response = await handle(req, server);
    response?.headers.set("Cache-Control", "no-store");
    return response;
  };
  return { fetch, websocket: voice.websocket, health };
}
