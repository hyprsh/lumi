import type { Database } from "bun:sqlite";
import { z } from "zod";
import { RuleError, onRevoke } from "./auth.ts";
import { languageOf } from "./language.ts";
import { LlmError, streamChat, type LlmConfig, type LlmEvent, type ToolCall, type Usage } from "./llm.ts";
import {
  currentMemoryLines,
  isSmallTalk,
  memoryLine,
  questionOf,
  searchMemoriesHybrid,
  type Memories,
} from "./memory.ts";
import { buildPrompt, contextBlock, renderMessages, untrusted as markUntrusted, type PromptMessage } from "./prompt.ts";
import {
  NotFoundError,
  activeContext,
  appendMessage,
  appendToUserMessage,
  countToolRounds,
  createConversation,
  deleteConversation,
  findMessageByClientId,
  findReply,
  getConversation,
  getMemory,
  getUserMessage,
  hasUntrustedContext,
  isLastMessage,
  isNewestUserMessage,
  lastMessageAt,
  linkMemories,
  linkUrls,
  markShown,
  storeSources,
  memoriesInContext,
  type NewMessage,
  setContextMemories,
  setContextStart,
  type User,
} from "./store.ts";
import { spell } from "./swiss.ts";
import { titleOf } from "./text.ts";
import { toolSpec, type Tool, type ToolContext, type ToolOutput } from "./tools.ts";

const IDLE_MS = 30 * 60_000;
const MAX_TOKENS = 8192;
const TITLE_LENGTH = 60;
const MAX_TOOL_ROUNDS = 5;
const TOOL_LIMIT = "Tool limit reached. Answer with what you have.";
const DECLINED = "The user declined.";
const NO_ANSWER = "No answer. Nothing was done.";
// Measured with the real model: after a no it asked again or claimed it had done it anyway, whatever the tool result
// said. So after a no the server ends the reply itself with this sentence, in the language of the user's profile.
// The same holds after a write that failed: it was reported as done in 5 of 16 tries.
// A round can have several outcomes; each distinct one gets a sentence, in the order of CLOSING. `next` is the form after
// an earlier sentence.
const CLOSING = {
  failed: {
    de: { first: "Das hat leider nicht geklappt.", next: "Das hat leider nicht geklappt." },
    en: { first: "Sorry, that didn't work.", next: "Sorry, that didn't work." },
  },
  declined: {
    de: { first: "Okay, dann lasse ich das.", next: "Dann lasse ich das." },
    en: { first: "Okay, I'll leave it.", next: "I'll leave it." },
  },
  // A no to a family save saved it for the user alone (a tool's `declined` hook).
  private: {
    de: { first: "Okay, ich habe es nur für dich gespeichert.", next: "Den Rest habe ich nur für dich gespeichert." },
    en: { first: "Okay, I saved it just for you.", next: "I saved the rest just for you." },
  },
};
const OUTCOMES = Object.keys(CLOSING) as (keyof typeof CLOSING)[];
const closing = (outcomes: Set<keyof typeof CLOSING>, lang: "de" | "en") =>
  OUTCOMES.filter((outcome) => outcomes.has(outcome))
    .map((outcome, i) => CLOSING[outcome][lang][i === 0 ? "first" : "next"])
    .join(" ");
const CANCELLED = "Cancelled.";
const CANCELLED_RUNNING = "Cancelled while running. It may have taken effect.";
const CHANGED = "It changed while waiting. Nothing was done.";
const CONTEXT_MEMORIES = 8;

export type ChatOptions = {
  clock: () => number;
  llm: LlmConfig;
  keepaliveMs: number;
  contextLimit: number;
  tools: Tool[];
  /** How long a confirmation waits for an answer before it counts as declined. */
  confirmMs: number;
  /** Family memories are saved without asking; off until the release gate passed (docs/memory.md#family-or-private). */
  autoFamily: boolean;
  memories: Memories;
  /** True while a voice session still plays or settles an answer in this conversation: it counts as a running reply. */
  holds?: (userId: number, conversationId: number) => boolean;
  /** Called at the start of every turn, before its model call: background extraction yields to it. */
  onTurn?: () => void;
};
/** `text` may be missing only for a `clientMessageId` the user already sent. */
export type ChatRequest = { conversationId?: number; clientMessageId: string; text?: string; thinking?: boolean };

export type Subscriber = {
  send: (event: string, data: unknown) => void;
  close: () => void;
  /** Called after each model call with its token counts. */
  usage?: (usage: Usage) => void;
};
type Confirmation = {
  id: string;
  call: ToolCall;
  summary: string;
  /** What a no does: `keep_private` if the tool's `declined` hook then saves the memory for the user alone. */
  decline: "keep_private" | "nothing";
  /** The spoken question, in `lang`. */
  question?: (lang: "de" | "en") => string | undefined;
  /** False once what the question shows is no longer true, such as a memory that became private. */
  current: () => boolean;
  answer: (answer: Answer) => void;
};
/** `none`: a timeout, a cancel, or something that was neither yes nor no. */
/** How a question ended. "cancel" declines like a no but means "do nothing"; "none" is no decision at all. */
export type Answer = "yes" | "no" | "cancel" | "none";
type ToolResult = { content: string; untrusted: boolean; memoryIds?: number[]; urls?: string[]; sources?: unknown[] };
/** The tool round in progress: the calls the model asked for, the results so far, and whether the next one runs. */
type Round = { calls: ToolCall[]; results: ToolResult[]; running: boolean; ended: Set<keyof typeof CLOSING> };
/** A reply being generated. It runs independently of any HTTP request. */
/** A `memory` event as the memory tools publish it. */
type MemoryEvent = { action: string; memory: { id: number } };

type Running = {
  id: string;
  userId: number;
  conversationId: number;
  userMessageId: number;
  /** The `clientMessageId` of the user message; a spoken one has none. */
  clientMessageId?: string;
  /** All text streamed so far, for clients that attach late. */
  text: string;
  /** Text of the current model call, not stored yet. */
  pending: string;
  confirmation?: Confirmation;
  round?: Round;
  /** The `memory` and `sources` events sent so far, replayed to a client that attaches. */
  memoryEvents: MemoryEvent[];
  sourceEvents: unknown[];
  /** The last `tool` event, replayed while its call runs or waits. */
  tool?: { id: string; name: string; status: string };
  controller: AbortController;
  subscribers: Set<Subscriber>;
};

const encoder = new TextEncoder();

export function createChat(db: Database, options: ChatOptions) {
  const running = new Map<string, Running>();
  /**
   * Per conversation, the memories written without a question while web content was in its context. A second such
   * write to one of them asks: otherwise the text Undo restores would itself come from the web content.
   */
  const unasked = new Map<number, Set<number>>();
  for (const tool of options.tools) {
    if ((tool.writes || tool.deletes) && !tool.summary) throw new Error(`Tool ${tool.name} writes but has no summary`);
  }
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  const toolSpecs = options.tools.map(toolSpec);

  const publish = (reply: Running, event: string, data: unknown) => {
    for (const subscriber of reply.subscribers) subscriber.send(event, data);
  };

  /** The last event of a reply: it leaves the registry and its streams end. */
  const finish = (reply: Running, event: string, data: unknown) => {
    running.delete(reply.id);
    publish(reply, event, data);
    for (const subscriber of [...reply.subscribers]) subscriber.close();
  };

  function startReply(
    user: User,
    conversationId: number,
    userMessageId: number,
    thinking: boolean,
    subscriber?: Subscriber,
    clientMessageId?: string,
  ): Running {
    const reply: Running = {
      id: crypto.randomUUID(),
      userId: user.id,
      conversationId,
      userMessageId,
      clientMessageId,
      text: "",
      pending: "",
      controller: new AbortController(),
      subscribers: new Set(subscriber ? [subscriber] : []),
      memoryEvents: [],
      sourceEvents: [],
    };
    running.set(reply.id, reply);
    if (!contextUntrusted(reply)) unasked.delete(conversationId);
    options.onTurn?.();
    void generate(reply, user, thinking);
    return reply;
  }

  /**
   * One turn: call the model; while it asks for tools, run them, store the round and call it again. Each round's rows
   * are stored in one transaction once it is complete (or on cancel, see storeRound), so tool calls are never stored
   * without their results. The round limit counts per user message, across attempts.
   */
  async function generate(reply: Running, user: User, thinking: boolean) {
    const { signal } = reply.controller;
    const ctx: ToolContext = {
      db,
      user,
      conversationId: reply.conversationId,
      userMessageId: reply.userMessageId,
      signal,
      clock: options.clock,
      autoFamily: options.autoFamily,
      memories: options.memories,
      publish: (event, data) => {
        if (event === "memory") reply.memoryEvents.push(data as MemoryEvent);
        if (event === "sources") reply.sourceEvents.push(data);
        publish(reply, event, data);
      },
      roundMemoryIds: () => reply.round?.results.flatMap((result) => result.memoryIds ?? []) ?? [],
    };
    const started = performance.now();
    let firstTokenMs: number | undefined;
    try {
      await addContextMemories(reply, user);
      if (signal.aborted) return;
      for (let round = countToolRounds(db, user.id, reply.userMessageId); ; round++) {
        const messages = buildPrompt(user, activeContext(db, user.id, reply.conversationId));
        let done: Extract<LlmEvent, { type: "done" }> | undefined;
        const request = { messages, tools: toolSpecs, maxTokens: MAX_TOKENS, thinking, signal };
        for await (const event of streamChat(options.llm, request)) {
          if (signal.aborted) return;
          if (event.type === "done") {
            done = event;
            continue;
          }
          firstTokenMs ??= Math.round(performance.now() - started);
          // Written for a de-CH user without ß. One character becomes two and nothing depends on what follows, so
          // each chunk is converted on its own: no buffering, and the joined chunks equal the converted whole.
          const text = spell(user, event.text);
          reply.text += text;
          reply.pending += text;
          publish(reply, "delta", { text });
        }
        // A cancel has already stored and announced what there was.
        if (signal.aborted) return;
        if (!done) throw new Error("The model stream ended without done");
        for (const subscriber of reply.subscribers) subscriber.usage?.(done.usage);
        const { promptTokens, cachedTokens, completionTokens } = done.usage;
        const log = `reply ${reply.id} firstTokenMs=${firstTokenMs ?? "none"} promptTokens=${promptTokens} cachedTokens=${cachedTokens} completionTokens=${completionTokens} finishReason=${done.finishReason}`;

        if (done.toolCalls.length === 0) {
          const message = appendMessage(
            db,
            user.id,
            reply.conversationId,
            { role: "assistant", content: reply.pending, responseId: reply.id, untrusted: contextUntrusted(reply) },
            options.clock(),
          );
          finish(reply, "done", { messageId: message.id, finishReason: done.finishReason });
          console.log(log);
          trim(user, reply.conversationId, done.usage, thinking);
          return;
        }
        if (round > MAX_TOOL_ROUNDS) {
          finish(reply, "error", { code: "tool_limit", message: "The model kept calling tools" });
          console.error(`${log} failed: tool_limit`);
          return;
        }
        // The server names every call, so two calls in a conversation never share an id.
        const calls = done.toolCalls.map((call, i): ToolCall => ({
          id: `call_${reply.id}_${round}_${i}`,
          type: "function",
          function: call,
        }));
        const current: Round = { calls, results: [], running: false, ended: new Set() };
        reply.round = current;
        for (const call of calls) {
          if (round === MAX_TOOL_ROUNDS) {
            publish(reply, "tool", { id: call.id, name: call.function.name, status: "error" });
            current.results.push({ content: TOOL_LIMIT, untrusted: false });
            if (tools.get(call.function.name)?.writes) current.ended.add("failed");
            continue;
          }
          await runTool(reply, ctx, call, current);
          if (signal.aborted) return;
        }
        storeRound(reply, current);
        if (current.ended.size > 0) {
          const written = closing(current.ended, user.locale.toLowerCase().startsWith("de") ? "de" : "en");
          const delta = (reply.text ? "\n\n" : "") + spell(user, written);
          reply.text += delta;
          publish(reply, "delta", { text: delta });
          const message = appendMessage(
            db,
            user.id,
            reply.conversationId,
            // Stored as it was streamed, so a resend shows the same text.
            { role: "assistant", content: delta, responseId: reply.id, untrusted: contextUntrusted(reply) },
            options.clock(),
          );
          finish(reply, "done", { messageId: message.id, finishReason: "stop" });
          console.log(`${log} ${OUTCOMES.filter((outcome) => current.ended.has(outcome)).join("+")}`);
          trim(user, reply.conversationId, done.usage, thinking);
          return;
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof LlmError ? error.code : "internal";
      finish(reply, "error", { code, message: error instanceof LlmError ? error.message : "Internal error" });
      console.error(`reply ${reply.id} failed: ${code}`);
      if (!(error instanceof LlmError)) console.error(error);
    }
  }

  /**
   * Completes the user message's saved context block with the memories found for its text, skipping those already in
   * the active context. Only while nothing follows the message, so a resumed turn keeps the prompt it had.
   */
  async function addContextMemories(reply: Running, user: User) {
    if (!isLastMessage(db, user.id, reply.userMessageId)) return;
    const message = getUserMessage(db, user.id, reply.userMessageId);
    if (!message || message.contextBlock === null) throw new Error("The user message has no context block");
    // A greeting, thanks or goodbye alone searches nothing (issue 108).
    const small = isSmallTalk(message.content);
    const vector = small ? undefined : await options.memories.embedQuery(message.content);
    // From here on one synchronous step, so no memory can change between the search and saving the block.
    const skip = memoriesInContext(db, user.id, reply.conversationId, reply.userMessageId);
    const found = small
      ? []
      : searchMemoriesHybrid(db, user.id, questionOf(message.content), vector, CONTEXT_MEMORIES, {
          time: { now: message.createdAt, timeZone: user.timeZone },
          tags: true,
          exclude: skip,
        });
    // The lines before the memories (time, spoken, language) stay; earlier memory lines of a failed attempt are replaced.
    const head = message.contextBlock.split("\n").filter((line) => !line.startsWith("- #"));
    // The model reads a relative's memory as the user spells it, and answers in that spelling. A memory written beside
    // untrusted content is marked as data after its id, so the line is still found by it (#103).
    const lines = found.map((memory) => {
      const line = spell(user, memoryLine(memory, user.timeZone));
      const id = `- #${memory.id} `;
      return memory.untrusted ? id + markUntrusted("memory", line.slice(id.length), true) : line;
    });
    const block = [...head, ...lines].join("\n");
    setContextMemories(
      db,
      user.id,
      reply.userMessageId,
      block,
      found.map((memory) => memory.id),
    );
  }

  /** True if the active context holds untrusted content: an answer written now inherits the flag. */
  const contextUntrusted = (reply: Running) => hasUntrustedContext(db, reply.userId, reply.conversationId);

  /**
   * Stores a tool round in one transaction: the assistant message with the round's text and calls, then one result per
   * call. After a cancel, the call that was running may have taken effect, and calls that never started get `Cancelled.`.
   */
  function storeRound(reply: Running, round: Round) {
    db.transaction(() => {
      const now = options.clock();
      const assistant = {
        role: "assistant",
        content: reply.pending,
        responseId: reply.id,
        toolCalls: round.calls,
        untrusted: contextUntrusted(reply),
      } as const;
      appendMessage(db, reply.userId, reply.conversationId, assistant, now);
      for (const [i, call] of round.calls.entries()) {
        const running = i === round.results.length && round.running;
        const {
          memoryIds = [],
          urls = [],
          sources,
          ...result
        } = round.results[i] ?? {
          content: running ? CANCELLED_RUNNING : CANCELLED,
          untrusted: false,
        };
        // A memory may have changed while the round ran; only lines that are still current go in, and get linked.
        const shown = currentMemoryLines(db, reply.userId, result.content, memoryIds);
        const message = {
          role: "tool",
          toolCallId: call.id,
          responseId: reply.id,
          ...result,
          content: shown.content,
        } as const;
        const stored = appendMessage(db, reply.userId, reply.conversationId, message, now);
        linkMemories(db, stored.id, shown.memoryIds);
        // The model saw them all, also the lines that changed meanwhile.
        markShown(db, reply.conversationId, memoryIds);
        linkUrls(db, stored.id, urls);
        storeSources(db, stored.id, sources ?? []);
      }
    })();
    reply.pending = "";
    reply.round = undefined;
  }

  /**
   * Runs one tool call and adds its result for the model to the round, in the step in which the call ends: a cancel
   * right after that step stores the result instead of `Cancelled.`. Unknown tools and invalid arguments run nothing.
   * A delete, or a write while untrusted content is in the active context or in earlier results of this round, runs
   * only after the user confirms. In text chat a write the tool calls safe without asking runs anyway, once per memory and reply;
   * voice still asks, since a speaking user may not be looking at the screen.
   */
  async function runTool(reply: Running, ctx: ToolContext, call: ToolCall, round: Round): Promise<void> {
    const { name } = call.function;
    const status = (value: string) => {
      reply.tool = { id: call.id, name, status: value };
      publish(reply, "tool", reply.tool);
    };
    // The result keeps the `sources` events the call sent, so a reopened chat shows them.
    const sourcesBefore = reply.sourceEvents.length;
    const done = (result: ToolResult) =>
      void round.results.push({ ...result, sources: reply.sourceEvents.slice(sourcesBefore) });
    const fail = (content: string) => {
      status("error");
      done({ content, untrusted: false });
    };
    const tool = tools.get(name);
    if (!tool) return fail(`Unknown tool: ${name}`);
    let input: unknown;
    try {
      input = JSON.parse(call.function.arguments || "{}");
    } catch {
      input = undefined;
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return fail(`Invalid arguments for ${name}: not a JSON object`);
    }
    const parsed = tool.parameters.strict().safeParse(input);
    if (!parsed.success) return fail(`Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}`);
    const args = parsed.data;
    try {
      const untrusted = () =>
        round.results.some((result) => result.untrusted) || hasUntrustedContext(db, ctx.user.id, ctx.conversationId);
      let output: ToolOutput | undefined;
      const safe = () =>
        (tool.safeWithoutAsking?.(args, ctx) ?? false) &&
        !(typeof args.id === "number" && unasked.get(ctx.conversationId)?.has(args.id)) &&
        getUserMessage(db, ctx.user.id, ctx.userMessageId)?.modality === "text";
      const asks = tool.deletes || tool.confirm?.(args, ctx) || (tool.writes && untrusted() && !safe());
      // A write without the user's yes beside untrusted content marks what it writes; a yes clears the mark (#103).
      const marks = tool.writes && !asks && untrusted();
      let callCtx: ToolContext = marks ? { ...ctx, untrustedWrite: true } : ctx;
      const sent = reply.memoryEvents.length;
      if (asks) {
        // A tool's `declined` hook applies only if the question came from `confirm` alone, not from untrusted content.
        const instead = !tool.deletes && !untrusted() ? tool.declined : undefined;
        if (!tool.summary) throw new Error(`Tool ${name} has no summary`);
        const summary = tool.summary(args, ctx);
        const state = tool.state?.(args, ctx);
        status("waiting");
        const ask = tool.question;
        const question = ask && ((lang: "de" | "en") => ask(args, ctx, lang));
        // Shown as the user spells it; `summary` itself is compared after the answer.
        const decline = instead ? "keep_private" : "nothing";
        const current = () => tool.summary?.(args, ctx) === summary && tool.state?.(args, ctx) === state;
        const answer = await confirm(reply, call, spell(ctx.user, summary), decline, question, current);
        // A cancel may have come right after the answer: the reply writes nothing then.
        if (ctx.signal.aborted) return done({ content: CANCELLED, untrusted: false });
        if (answer === "no" && instead) {
          // The hook runs in this step, so a cancel cannot interrupt it. The user decided: nothing to mark.
          output = instead({ ...ctx, untrustedWrite: false }, args);
          round.ended.add("private");
        } else if (answer !== "yes") {
          status("declined");
          round.ended.add("declined");
          // An unanswered question is not a decision.
          return done({ content: answer === "none" ? NO_ANSWER : DECLINED, untrusted: false });
        } else if (tool.summary(args, ctx) !== summary || tool.state?.(args, ctx) !== state) {
          // The yes was for what the user saw. If that changed meanwhile, the call does not run.
          round.ended.add("failed");
          return fail(CHANGED);
        }
        callCtx = { ...ctx, untrustedWrite: false };
      }
      if (output === undefined) {
        status("running");
        round.running = true;
        try {
          // A tool that returns at once is not awaited, so no cancel fits between its write and its result.
          const value = tool.run(callCtx, args);
          output = value instanceof Promise ? await value : value;
        } finally {
          round.running = false;
        }
      }
      status("done");
      if (marks) {
        const ids = unasked.get(ctx.conversationId) ?? new Set();
        for (const event of reply.memoryEvents.slice(sent)) ids.add(event.memory.id);
        unasked.set(ctx.conversationId, ids);
      }
      const result = typeof output === "string" ? { content: output } : output;
      done({
        content: result.content,
        untrusted: (tool.external ?? false) || (result.untrusted ?? false),
        memoryIds: result.memoryIds,
        urls: result.urls,
      });
    } catch (error) {
      // The arguments may hold private text, so they are never logged.
      console.error(`reply ${reply.id} tool ${name} failed: ${error instanceof Error ? error.message : "unknown"}`);
      status("error");
      if (tool.writes) round.ended.add("failed");
      done({
        content: `Tool failed. ${error instanceof Error ? error.message : ""}`.trim(),
        untrusted: tool.external ?? false,
      });
    }
  }

  /** Publishes a confirmation and waits for the user's answer. Unanswered within `confirmMs` it is `none`. */
  function confirm(
    reply: Running,
    call: ToolCall,
    summary: string,
    decline: Confirmation["decline"],
    question: Confirmation["question"],
    current: Confirmation["current"],
  ): Promise<Answer> {
    return new Promise((resolve) => {
      const settle = (approve: Answer) => {
        clearTimeout(timer);
        reply.confirmation = undefined;
        resolve(approve);
      };
      const timer = setTimeout(() => settle("none"), options.confirmMs);
      reply.confirmation = { id: crypto.randomUUID(), call, summary, decline, question, current, answer: settle };
      publish(reply, "confirm", confirmEvent(reply.confirmation));
    });
  }

  const confirmEvent = (confirmation: Confirmation) => ({
    confirmationId: confirmation.id,
    tool: confirmation.call.function.name,
    summary: confirmation.summary,
    decline: confirmation.decline,
  });

  /** `POST /api/confirmations/:id`, and what voice heard. Returns false if it is not the user's or not pending. */
  function answer(userId: number, confirmationId: string, answer: Answer): boolean {
    for (const reply of running.values()) {
      if (reply.userId !== userId || reply.confirmation?.id !== confirmationId) continue;
      reply.confirmation.answer(answer);
      return true;
    }
    return false;
  }

  /** The spoken question of the user's pending confirmation, or undefined. */
  function question(userId: number, confirmationId: string, lang: "de" | "en"): string | undefined {
    for (const reply of running.values()) {
      if (reply.userId === userId && reply.confirmation?.id === confirmationId)
        return reply.confirmation.question?.(lang);
    }
    return undefined;
  }

  /** Fills the model server's prompt cache with this prefix by generating one token. */
  function warmUp(messages: ReturnType<typeof buildPrompt>, thinking: boolean) {
    Array.fromAsync(streamChat(options.llm, { messages, tools: toolSpecs, maxTokens: 1, thinking })).catch(
      (error: unknown) => console.error(`cache warm-up failed: ${error instanceof LlmError ? error.code : "internal"}`),
    );
  }

  /**
   * Over the limit, move the context start forward to a user message so that about half of the active context's
   * characters remain. One batch, so the cache breaks once and not every turn. Then warm the cache with the new prefix.
   */
  function trim(user: User, conversationId: number, usage: Usage, thinking: boolean) {
    if (usage.promptTokens + usage.completionTokens <= options.contextLimit) return;
    const context = activeContext(db, user.id, conversationId);
    const sizes = renderMessages(context).map(
      (message) => message.content.length + ("tool_calls" in message ? JSON.stringify(message.tool_calls).length : 0),
    );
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
    warmUp(buildPrompt(user, activeContext(db, user.id, conversationId)), thinking);
  }

  /** The context the next user message will see: none after a pause of IDLE_MS, see addUserMessage. */
  function nextContext(user: User, conversationId: number, now: number): PromptMessage[] {
    const last = lastMessageAt(db, user.id, conversationId);
    return last !== undefined && now - last > IDLE_MS ? [] : activeContext(db, user.id, conversationId);
  }

  /** Warms the prompt cache for the next turn of a conversation, such as when a voice session opens. */
  function warm(user: User, conversationId: number, now: number) {
    warmUp(buildPrompt(user, nextContext(user, conversationId, now)), false);
  }

  /** Streams a reply as SSE. Without `reply` the stream ends after the initial events. */
  function stream(
    req: Request,
    server: Bun.Server<unknown>,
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
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }

  /** One reply per conversation at a time, so replies stay in the order of their messages. */
  function assertIdle(userId: number, conversationId: number) {
    if (
      options.holds?.(userId, conversationId) ||
      [...running.values()].some((reply) => reply.userId === userId && reply.conversationId === conversationId)
    ) {
      throw new RuleError("reply_running", "A reply is still running in this conversation");
    }
  }

  /** Stores a user message. After a pause of IDLE_MS the active context starts with it. */
  function addUserMessage(
    user: User,
    conversationId: number,
    message: Omit<NewMessage, "role" | "contextBlock">,
    block: string,
    now: number,
  ) {
    const last = lastMessageAt(db, user.id, conversationId);
    const created = appendMessage(db, user.id, conversationId, { role: "user", ...message, contextBlock: block }, now);
    if (last !== undefined && now - last > IDLE_MS) setContextStart(db, user.id, conversationId, created.id);
    return created;
  }

  /** A spoken turn: the transcript becomes a voice message, answered with thinking off. Throws like `send`. */
  function speak(
    user: User,
    conversationId: number,
    text: string,
    lang: string | undefined,
    subscriber: Subscriber,
    now: number,
  ): { responseId: string; userMessageId: number } {
    assertIdle(user.id, conversationId);
    const message = addUserMessage(
      user,
      conversationId,
      { content: text, modality: "voice", lang },
      contextBlock(now, user.timeZone, true, languageOf(text)),
      now,
    );
    const reply = startReply(user, conversationId, message.id, false, subscriber);
    return { responseId: reply.id, userMessageId: message.id };
  }

  /**
   * The user went on talking before hearing the reply, which was dropped: adds the new words to the same user message
   * and answers it again. Tool rounds that ran stay, so a finished write is not repeated.
   */
  function extend(user: User, conversationId: number, userMessageId: number, text: string, subscriber: Subscriber) {
    assertIdle(user.id, conversationId);
    appendToUserMessage(db, user.id, userMessageId, ` ${text}`);
    const reply = startReply(user, conversationId, userMessageId, false, subscriber);
    return { responseId: reply.id, userMessageId };
  }

  /**
   * `POST /api/chat`, in one synchronous step. A `clientMessageId` the user already sent is never stored again:
   * its running reply is attached to, its stored reply replayed, or after a failed attempt a reply is generated again.
   */
  function send(
    req: Request,
    server: Bun.Server<unknown>,
    user: User,
    deviceId: number,
    body: ChatRequest,
    now: number,
  ): Response {
    const thinking = body.thinking ?? false;
    const existing = findMessageByClientId(db, user.id, body.clientMessageId);
    if (existing && body.conversationId !== undefined && body.conversationId !== existing.conversationId) {
      throw new NotFoundError();
    }
    if (existing) {
      const start = { conversationId: existing.conversationId, userMessageId: existing.id };
      const attached = [...running.values()].find((reply) => reply.userMessageId === existing.id);
      if (attached) {
        const initial: [string, unknown][] = [["start", { ...start, responseId: attached.id }]];
        if (attached.text) initial.push(["delta", { text: attached.text }]);
        for (const event of attached.sourceEvents) initial.push(["sources", event]);
        // Not what the user can no longer see: a family memory may have become private since.
        for (const event of attached.memoryEvents) {
          if (event.action === "deleted" || getMemory(db, user.id, event.memory.id)) initial.push(["memory", event]);
        }
        // A question whose text is no longer true (a memory made private, changed or deleted) is not shown again: it
        // ends unanswered, and the call does not run.
        const { confirmation } = attached;
        if (confirmation && !confirmation.current()) confirmation.answer("none");
        // Only a call that runs or waits now; finished ones are not replayed.
        const { tool } = attached;
        if (tool?.status === "running" || (tool?.status === "waiting" && attached.confirmation)) {
          initial.push(["tool", tool]);
        }
        if (attached.confirmation) initial.push(["confirm", confirmEvent(attached.confirmation)]);
        return stream(req, server, deviceId, initial, attached);
      }
      const stored = findReply(db, user.id, existing.id);
      if (stored) {
        return stream(req, server, deviceId, [
          ["start", { ...start, responseId: stored.responseId }],
          ...(stored.content ? [["delta", { text: spell(user, stored.content) }] as [string, unknown]] : []),
          ["done", { messageId: stored.id, finishReason: stored.interrupted ? "cancelled" : "stop" }],
        ]);
      }
      // Answering an older message now would put its reply after later turns.
      if (!isNewestUserMessage(db, user.id, existing.id)) {
        return stream(req, server, deviceId, [
          ["start", { ...start, responseId: null }],
          ["done", { messageId: null, finishReason: "none" }],
        ]);
      }
      const reply = startReply(user, existing.conversationId, existing.id, thinking, undefined, body.clientMessageId);
      return stream(req, server, deviceId, [["start", { ...start, responseId: reply.id }]], reply);
    }
    const { text } = body;
    if (text === undefined) throw new RuleError("bad_request", "Missing field: text");
    if (body.conversationId !== undefined) assertIdle(user.id, body.conversationId);
    const message = db.transaction(() => {
      if (body.conversationId !== undefined && !getConversation(db, user.id, body.conversationId)) {
        throw new NotFoundError();
      }
      const conversationId =
        body.conversationId ??
        createConversation(db, user.id, titleOf(spell(user, text), TITLE_LENGTH) || undefined, now).id;
      const message = { content: text, clientMessageId: body.clientMessageId };
      return addUserMessage(
        user,
        conversationId,
        message,
        contextBlock(now, user.timeZone, false, languageOf(text)),
        now,
      );
    })();
    const reply = startReply(user, message.conversationId, message.id, thinking, undefined, body.clientMessageId);
    const start = { conversationId: message.conversationId, userMessageId: message.id, responseId: reply.id };
    return stream(req, server, deviceId, [["start", start]], reply);
  }

  /**
   * Stops a reply and stores the text so far as interrupted, also when there is none: a resend then replays the cancel
   * instead of generating the reply again. Returns false if it is not the user's or not running.
   */
  function cancel(userId: number, responseId: string): boolean {
    const reply = running.get(responseId);
    if (!reply || reply.userId !== userId) return false;
    reply.controller.abort();
    reply.confirmation?.answer("none");
    let messageId: number | null = null;
    try {
      // A round in which a tool finished or started is kept, so a write that may have happened leaves its trace.
      if (reply.round && (reply.round.results.length > 0 || reply.round.running)) storeRound(reply, reply.round);
      const message = { role: "assistant", content: reply.pending, responseId, interrupted: true } as const;
      const untrusted = contextUntrusted(reply);
      messageId = appendMessage(db, userId, reply.conversationId, { ...message, untrusted }, options.clock()).id;
    } catch (error) {
      // The conversation was deleted (with its user): nothing to store, but the reply still ends.
      if (!(error instanceof NotFoundError)) throw error;
    }
    finish(reply, "done", { messageId, finishReason: "cancelled" });
    console.log(`reply ${responseId} finishReason=cancelled`);
    return true;
  }

  /** Cancels the user's running replies (of one conversation, if given) without storing them. */
  function drop(userId: number, conversationId?: number) {
    for (const reply of running.values()) {
      if (reply.userId !== userId || (conversationId !== undefined && reply.conversationId !== conversationId))
        continue;
      reply.controller.abort();
      reply.confirmation?.answer("none");
      finish(reply, "done", { messageId: null, finishReason: "cancelled" });
    }
  }

  /** Deletes a conversation of the user. Its running replies are cancelled first, without storing them. */
  function remove(userId: number, conversationId: number): boolean {
    drop(userId, conversationId);
    return deleteConversation(db, userId, conversationId);
  }

  /** For a deleted user: their running replies end without storing anything. */
  const endUser = (userId: number) => drop(userId);

  /** Per conversation of the user, the `clientMessageId` of the message whose reply runs; a spoken one has none. */
  function runningMessages(userId: number): Map<number, string | null> {
    const byConversation = new Map<number, string | null>();
    for (const reply of running.values()) {
      if (reply.userId === userId) byConversation.set(reply.conversationId, reply.clientMessageId ?? null);
    }
    return byConversation;
  }

  return {
    send,
    speak,
    extend,
    warm,
    cancel,
    remove,
    endUser,
    answer,
    question,
    runningMessages,
    busy: () => running.size > 0,
  };
}
