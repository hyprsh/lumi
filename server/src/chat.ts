import type { Database } from "bun:sqlite";
import { RuleError, onRevoke } from "./auth.ts";
import { LlmError, streamChat, type LlmConfig, type LlmEvent, type Usage } from "./llm.ts";
import { buildPrompt, contextBlock, renderMessage } from "./prompt.ts";
import {
  NotFoundError,
  activeContext,
  appendMessage,
  createConversation,
  deleteConversation,
  findMessageByClientId,
  findReply,
  getConversation,
  isNewestMessage,
  lastMessageAt,
  setContextStart,
  type User,
} from "./store.ts";

const IDLE_MS = 30 * 60_000;
const MAX_TOKENS = 8192;
const TITLE_LENGTH = 60;

export type ChatOptions = { clock: () => number; llm: LlmConfig; keepaliveMs: number; contextLimit: number };
export type ChatRequest = { conversationId?: number; clientMessageId: string; text: string; thinking?: boolean };

type Subscriber = { send: (event: string, data: unknown) => void; close: () => void };
/** A reply being generated. It runs independently of any HTTP request. */
type Running = {
  id: string;
  userId: number;
  conversationId: number;
  userMessageId: number;
  text: string;
  controller: AbortController;
  subscribers: Set<Subscriber>;
};

const encoder = new TextEncoder();

export function createChat(db: Database, options: ChatOptions) {
  const running = new Map<string, Running>();

  const publish = (reply: Running, event: string, data: unknown) => {
    for (const subscriber of reply.subscribers) subscriber.send(event, data);
  };

  /** The last event of a reply: it leaves the registry and its streams end. */
  const finish = (reply: Running, event: string, data: unknown) => {
    running.delete(reply.id);
    publish(reply, event, data);
    for (const subscriber of [...reply.subscribers]) subscriber.close();
  };

  function startReply(user: User, conversationId: number, userMessageId: number, thinking: boolean): Running {
    const reply: Running = {
      id: crypto.randomUUID(),
      userId: user.id,
      conversationId,
      userMessageId,
      text: "",
      controller: new AbortController(),
      subscribers: new Set(),
    };
    running.set(reply.id, reply);
    void generate(reply, user, thinking);
    return reply;
  }

  async function generate(reply: Running, user: User, thinking: boolean) {
    const { signal } = reply.controller;
    const started = performance.now();
    let firstTokenMs: number | undefined;
    try {
      const messages = buildPrompt(user, activeContext(db, user.id, reply.conversationId));
      let done: Extract<LlmEvent, { type: "done" }> | undefined;
      for await (const event of streamChat(options.llm, { messages, maxTokens: MAX_TOKENS, thinking, signal })) {
        if (signal.aborted) return;
        if (event.type === "done") {
          done = event;
          continue;
        }
        firstTokenMs ??= Math.round(performance.now() - started);
        reply.text += event.text;
        publish(reply, "delta", { text: event.text });
      }
      // A cancel has already stored and announced what there was.
      if (signal.aborted) return;
      if (!done) throw new Error("The model stream ended without done");
      const message = appendMessage(
        db,
        user.id,
        reply.conversationId,
        { role: "assistant", content: reply.text, responseId: reply.id },
        options.clock(),
      );
      finish(reply, "done", { messageId: message.id, finishReason: done.finishReason });
      const { promptTokens, cachedTokens, completionTokens } = done.usage;
      console.log(
        `reply ${reply.id} firstTokenMs=${firstTokenMs ?? "none"} promptTokens=${promptTokens} cachedTokens=${cachedTokens} completionTokens=${completionTokens} finishReason=${done.finishReason}`,
      );
      trim(user, reply.conversationId, done.usage, thinking);
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof LlmError ? error.code : "internal";
      finish(reply, "error", { code, message: error instanceof LlmError ? error.message : "Internal error" });
      console.error(`reply ${reply.id} failed: ${code}`);
      if (!(error instanceof LlmError)) console.error(error);
    }
  }

  /**
   * Over the limit, move the context start forward to a user message so that about half of the active context's
   * characters remain. One batch, so the cache breaks once and not every turn. Then warm the cache with the new prefix.
   */
  function trim(user: User, conversationId: number, usage: Usage, thinking: boolean) {
    if (usage.promptTokens + usage.completionTokens <= options.contextLimit) return;
    const context = activeContext(db, user.id, conversationId);
    const sizes = context.map((message) => renderMessage(message).content.length);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    let remaining = total;
    let start: number | undefined;
    for (const [i, message] of context.entries()) {
      if (i > 0 && message.role === "user") {
        start = message.id;
        if (remaining <= total / 2) break;
      }
      remaining -= sizes[i] ?? 0;
    }
    if (start === undefined) return;
    setContextStart(db, user.id, conversationId, start);
    const messages = buildPrompt(user, activeContext(db, user.id, conversationId));
    Array.fromAsync(streamChat(options.llm, { messages, maxTokens: 1, thinking })).catch((error: unknown) =>
      console.error(`cache warm-up failed: ${error instanceof LlmError ? error.code : "internal"}`),
    );
  }

  /** Streams a reply as SSE. Without `reply` the stream ends after the initial events. */
  function stream(
    req: Request,
    server: Bun.Server<undefined>,
    deviceId: number,
    initial: [event: string, data: unknown][],
    reply?: Running,
  ): Response {
    server.timeout(req, 0);
    let closed = false;
    let cleanup = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const subscriber: Subscriber = {
          send: (event, data) => {
            if (!closed) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          },
          close: () => {
            if (closed) return;
            closed = true;
            cleanup();
            controller.close();
          },
        };
        for (const [event, data] of initial) subscriber.send(event, data);
        if (!reply) return subscriber.close();
        const keepalive = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode(": keepalive\n\n"));
        }, options.keepaliveMs);
        // A revoked device must stop receiving at once; the reply itself goes on.
        const unregister = onRevoke(deviceId, subscriber.close);
        reply.subscribers.add(subscriber);
        cleanup = () => {
          clearInterval(keepalive);
          unregister();
          reply.subscribers.delete(subscriber);
        };
      },
      // The client went away: only the subscription ends.
      cancel() {
        closed = true;
        cleanup();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }

  /**
   * `POST /api/chat`, in one synchronous step. A `clientMessageId` the user already sent is never stored again:
   * its running reply is attached to, its stored reply replayed, or after a failed attempt a reply is generated again.
   */
  function send(
    req: Request,
    server: Bun.Server<undefined>,
    user: User,
    deviceId: number,
    body: ChatRequest,
    now: number,
  ): Response {
    const thinking = body.thinking ?? false;
    const existing = findMessageByClientId(db, user.id, body.clientMessageId);
    if (existing) {
      const start = { conversationId: existing.conversationId, userMessageId: existing.id };
      const attached = [...running.values()].find((reply) => reply.userMessageId === existing.id);
      if (attached) {
        const initial: [string, unknown][] = [["start", { ...start, responseId: attached.id }]];
        if (attached.text) initial.push(["delta", { text: attached.text }]);
        return stream(req, server, deviceId, initial, attached);
      }
      const stored = findReply(db, user.id, existing.id);
      if (stored) {
        return stream(req, server, deviceId, [
          ["start", { ...start, responseId: stored.responseId }],
          ["delta", { text: stored.content }],
          ["done", { messageId: stored.id, finishReason: stored.interrupted ? "cancelled" : "stop" }],
        ]);
      }
      // Answering an older message now would put its reply after later turns.
      if (!isNewestMessage(db, user.id, existing.id)) {
        return stream(req, server, deviceId, [
          ["start", { ...start, responseId: null }],
          ["done", { messageId: null, finishReason: "none" }],
        ]);
      }
      const reply = startReply(user, existing.conversationId, existing.id, thinking);
      return stream(req, server, deviceId, [["start", { ...start, responseId: reply.id }]], reply);
    }
    // One reply per conversation at a time, so replies stay in the order of their messages.
    if (
      [...running.values()].some((reply) => reply.userId === user.id && reply.conversationId === body.conversationId)
    ) {
      throw new RuleError("reply_running", "A reply is still running in this conversation");
    }

    const message = db.transaction(() => {
      if (body.conversationId !== undefined && !getConversation(db, user.id, body.conversationId)) {
        throw new NotFoundError();
      }
      const conversationId =
        body.conversationId ??
        createConversation(db, user.id, [...body.text.trim()].slice(0, TITLE_LENGTH).join(""), now).id;
      const last = lastMessageAt(db, user.id, conversationId);
      const created = appendMessage(
        db,
        user.id,
        conversationId,
        {
          role: "user",
          content: body.text,
          clientMessageId: body.clientMessageId,
          contextBlock: contextBlock(now, user.timeZone),
        },
        now,
      );
      if (last !== undefined && now - last > IDLE_MS) setContextStart(db, user.id, conversationId, created.id);
      return created;
    })();
    const reply = startReply(user, message.conversationId, message.id, thinking);
    const start = { conversationId: message.conversationId, userMessageId: message.id, responseId: reply.id };
    return stream(req, server, deviceId, [["start", start]], reply);
  }

  /** Stops a reply and stores the text so far as interrupted. Returns false if it is not the user's or not running. */
  function cancel(userId: number, responseId: string): boolean {
    const reply = running.get(responseId);
    if (!reply || reply.userId !== userId) return false;
    reply.controller.abort();
    const messageId = reply.text
      ? appendMessage(
          db,
          userId,
          reply.conversationId,
          { role: "assistant", content: reply.text, responseId, interrupted: true },
          options.clock(),
        ).id
      : null;
    finish(reply, "done", { messageId, finishReason: "cancelled" });
    console.log(`reply ${responseId} finishReason=cancelled`);
    return true;
  }

  /** Deletes a conversation of the user. Its running replies are cancelled first, without storing them. */
  function remove(userId: number, conversationId: number): boolean {
    for (const reply of running.values()) {
      if (reply.userId !== userId || reply.conversationId !== conversationId) continue;
      reply.controller.abort();
      finish(reply, "done", { messageId: null, finishReason: "cancelled" });
    }
    return deleteConversation(db, userId, conversationId);
  }

  return { send, cancel, remove };
}
