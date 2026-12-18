// A scriptable stand-in for the OpenAI-compatible model server. It records every request body.

export type Usage = { prompt: number; completion: number; cached?: number };
export type Step =
  | { text: string }
  | { reasoning: string; field?: "reasoning_content" | "reasoning" }
  | { wait: Promise<unknown> }
  | { delay: number }
  /** One `delta.tool_calls` chunk. Fields left out are not sent, so a call can be split over several chunks. */
  | { toolCall: { index: number; id?: string; name?: string; arguments?: string } }
  | { finish: string; usage: Usage };
/** Steps to stream, or a status code to fail with. */
export type Script = Step[] | number;
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type LlmMessage = { role: string; content: string; tool_calls?: ToolCall[]; tool_call_id?: string };
export type LlmRequest = {
  model: string;
  messages: LlmMessage[];
  tools?: { type: "function"; function: { name: string; description: string; parameters: object } }[];
  stream: boolean;
  stream_options: { include_usage: boolean };
  max_tokens: number;
  temperature: number;
  top_p: number;
  top_k: number;
  enable_thinking: boolean;
};

export const reply = (text: string, usage: Usage = { prompt: 10, completion: 5 }): Step[] => [
  { text },
  { finish: "stop", usage },
];

/** A model turn that asks for these tools, each in one chunk, and ends with `tool_calls`. */
export const callTools = (...calls: { id?: string; name: string; args: object | string }[]): Step[] => [
  ...calls.map(({ id, name, args }, index) => ({
    toolCall: { index, id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  })),
  { finish: "tool_calls", usage: { prompt: 10, completion: 5 } },
];

export function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

export function startFakeLlm() {
  const requests: LlmRequest[] = [];
  const aborted = new Set<number>();
  const scripts: Script[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("no", { status: 404 });
      const index = requests.push((await req.json()) as LlmRequest) - 1;
      const script = scripts.shift() ?? reply("Hallo!");
      if (typeof script === "number") return new Response("failed", { status: script });
      req.signal.addEventListener("abort", () => aborted.add(index));
      const body = new ReadableStream<string>({
        start(controller) {
          const send = (chunk: object) => controller.enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
          void (async () => {
            for (const step of script) {
              if ("wait" in step) await step.wait;
              else if ("delay" in step) await Bun.sleep(step.delay);
              else if ("text" in step) send({ choices: [{ index: 0, delta: { content: step.text } }] });
              else if ("toolCall" in step) {
                const { index, id, name, arguments: args } = step.toolCall;
                const call = {
                  index,
                  id,
                  type: id === undefined ? undefined : "function",
                  function: { name, arguments: args },
                };
                send({ choices: [{ index: 0, delta: { tool_calls: [call] } }] });
              } else if ("reasoning" in step) {
                send({ choices: [{ index: 0, delta: { [step.field ?? "reasoning_content"]: step.reasoning } }] });
              } else {
                send({ choices: [{ index: 0, delta: {}, finish_reason: step.finish }] });
                const { prompt, completion, cached = 0 } = step.usage;
                send({
                  choices: [],
                  usage: {
                    prompt_tokens: prompt,
                    completion_tokens: completion,
                    total_tokens: prompt + completion,
                    prompt_tokens_details: { cached_tokens: cached },
                  },
                });
              }
            }
            controller.enqueue("data: [DONE]\n\n");
            controller.close();
          })().catch(() => aborted.add(index));
        },
        cancel() {
          aborted.add(index);
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  return {
    url: new URL("v1", server.url).href,
    requests,
    aborted,
    /** Queues scripts for the next requests, in order. Without one the reply is "Hallo!". */
    script: (...next: Script[]) => scripts.push(...next),
    stop: () => server.stop(true),
  };
}
