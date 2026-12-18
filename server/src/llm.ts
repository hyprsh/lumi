// Streaming client for the OpenAI-compatible model server.

export type LlmConfig = {
  url: string;
  model: string;
  /** Wait for the first chunk of the answer; reading a long prompt takes a while. */
  firstChunkMs?: number;
  chunkMs?: number;
};
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export type Usage = { promptTokens: number; cachedTokens: number; completionTokens: number };
/** A call as the model asked for it. Its id is assigned by the server, never taken from the model. */
export type RequestedCall = { name: string; arguments: string };
export type LlmEvent =
  { type: "text"; text: string } | { type: "done"; finishReason: string; usage: Usage; toolCalls: RequestedCall[] };

export class LlmError extends Error {
  constructor(
    readonly code: "llm_unavailable" | "llm_timeout",
    message: string,
    /** The HTTP status if the server answered with an error. */
    readonly status?: number,
  ) {
    super(message);
  }
}

type ToolCallDelta = { index?: number; function?: { name?: string; arguments?: string } };
type Chunk = {
  choices?: {
    delta?: { content?: string | null; tool_calls?: ToolCallDelta[] | null };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number } };
};

/**
 * Streams one answer. Tool calls come with `done`; their parts arrive spread over chunks and are joined by `index`.
 * Thinking (`reasoning_content`, `reasoning`) is dropped here, so it never reaches a client or the database. Aborting `signal` aborts the HTTP request; the generator then throws the abort reason.
 */
export async function* streamChat(
  config: LlmConfig,
  request: { messages: ChatMessage[]; tools: object[]; maxTokens: number; thinking: boolean; signal?: AbortSignal },
): AsyncGenerator<LlmEvent> {
  const { firstChunkMs = 120_000, chunkMs = 30_000 } = config;
  const controller = new AbortController();
  const { signal } = request;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) onAbort();
  let timedOut = false;
  let timer: Timer | undefined;
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  };
  // Every failure becomes an LlmError, except the caller's own abort.
  const fail = (error: unknown): unknown => {
    if (signal?.aborted) return signal.reason;
    if (timedOut) return new LlmError("llm_timeout", "The model server did not answer in time");
    if (error instanceof LlmError) return error;
    return new LlmError("llm_unavailable", "The model server is not reachable");
  };

  arm(firstChunkMs);
  try {
    let response: Response;
    try {
      response = await fetch(`${config.url}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: config.model,
          messages: request.messages,
          ...(request.tools.length > 0 && { tools: request.tools }),
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: request.maxTokens,
          temperature: 1.0,
          top_p: 0.8,
          top_k: 20,
          enable_thinking: request.thinking,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      throw fail(error);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw fail(new LlmError("llm_unavailable", `The model server answered ${response.status}`, response.status));
    }

    let finishReason: string | undefined;
    let usage: Usage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
    const toolCalls: RequestedCall[] = [];
    const invalid = () => fail(new LlmError("llm_unavailable", "The model server sent invalid data"));
    let buffer = "";
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    for (let ended = false; !ended;) {
      const read = await reader.read().catch((error: unknown) => {
        throw fail(error);
      });
      ended = read.done;
      if (!ended) arm(chunkMs);
      buffer += read.value ?? "";
      const lines = buffer.split("\n");
      // The last line may be incomplete, unless the stream has ended.
      buffer = ended ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let chunk: Chunk;
        try {
          chunk = JSON.parse(data) as Chunk;
        } catch {
          throw invalid();
        }
        const choice = chunk.choices?.[0];
        const text = choice?.delta?.content;
        if (text) yield { type: "text", text };
        for (const part of choice?.delta?.tool_calls ?? []) {
          if (!Number.isSafeInteger(part.index) || (part.index as number) < 0) throw invalid();
          const call = (toolCalls[part.index as number] ??= { name: "", arguments: "" });
          call.name += part.function?.name ?? "";
          call.arguments += part.function?.arguments ?? "";
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens,
            cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
            completionTokens: chunk.usage.completion_tokens,
          };
        }
      }
    }
    if (!finishReason) throw fail(new LlmError("llm_unavailable", "The model server ended the answer early"));
    const calls = toolCalls.filter(Boolean);
    if (finishReason === "tool_calls" && calls.length === 0) throw invalid();
    yield { type: "done", finishReason, usage, toolCalls: calls };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.abort(); // a consumer that stops early must not leave the request open
  }
}
