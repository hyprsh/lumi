// A stand-in for the OpenAI-compatible embedding server. Each text becomes a bag of its words hashed into 64
// dimensions, normalized, so texts that share words are similar. It records every request body.

export type EmbedRequest = { model: string; input: string[] };
const DIMENSIONS = 64;

/** The vector the fake gives a text, after it removed the query or document prefix. */
export function fakeVector(text: string): Float32Array<ArrayBuffer> {
  const vector = new Float32Array(DIMENSIONS);
  const words = text
    .replace(/^task: search result \| query: |^title: none \| text: /, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  for (const word of words) {
    const index = Number(Bun.hash(word) % BigInt(DIMENSIONS));
    vector[index] = (vector[index] ?? 0) + 1;
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((value) => value / length);
}

export function startFakeEmbed() {
  const requests: EmbedRequest[] = [];
  const state = {
    /** `ok` answers, a number fails with that status, `hang` never answers, `{ json }` answers 200 with that body. */
    mode: "ok" as "ok" | "hang" | number | { json: unknown },
    /** Requests with a text containing this fail with 400, like a text the model can't take. */
    reject: undefined as string | undefined,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/embeddings") return new Response("no", { status: 404 });
      const body = (await req.json()) as EmbedRequest;
      requests.push(body);
      if (state.mode === "hang") return new Promise<Response>(() => {});
      if (typeof state.mode === "number") return new Response("failed", { status: state.mode });
      if (typeof state.mode === "object") return Response.json(state.mode.json);
      const { reject } = state;
      if (reject && body.input.some((text) => text.includes(reject))) return new Response("rejected", { status: 400 });
      return Response.json({
        object: "list",
        model: body.model,
        data: body.input.map((text, index) => ({ object: "embedding", index, embedding: [...fakeVector(text)] })),
      });
    },
  });
  return {
    url: new URL("v1", server.url).href,
    requests,
    state,
    stop: () => server.stop(true),
  };
}
