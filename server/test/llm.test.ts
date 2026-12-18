import { expect, test } from "bun:test";
import { LlmError, streamChat } from "../src/llm.ts";

/** Streams `body` as the model server's answer and returns what streamChat makes of it. */
async function read(body: string) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body) });
  try {
    const events = [];
    for await (const event of streamChat(
      { url: new URL("v1", server.url).href, model: "test-model" },
      { messages: [], maxTokens: 1, thinking: false },
    )) {
      events.push(event);
    }
    return events;
  } finally {
    await server.stop(true);
  }
}

test("malformed JSON from the model server is llm_unavailable", async () => {
  const error = await read("data: {not json\n\n").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LlmError);
  expect((error as LlmError).code).toBe("llm_unavailable");
});

test("a last line without a trailing newline is still read", async () => {
  const body =
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}';
  expect(await read(body)).toEqual([
    { type: "text", text: "Hi" },
    { type: "done", finishReason: "stop", usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 } },
  ]);
});
