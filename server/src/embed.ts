// Client for the OpenAI-compatible embedding server (EmbeddingGemma, see docs/models.md#embeddings).

export type EmbedConfig = { url: string; model: string; timeoutMs?: number };

export class EmbedError extends Error {
  constructor(
    message: string,
    /** The HTTP status if the server answered with an error. */
    readonly status?: number,
  ) {
    super(message);
  }
}

// EmbeddingGemma needs different prefixes for queries and documents.
const PREFIX = { query: "task: search result | query: ", document: "title: none | text: " };

/** One vector per text. Every failure, also a timeout, is an EmbedError; its message never holds the texts. */
export async function embed(config: EmbedConfig, texts: string[], kind: "query" | "document"): Promise<Float32Array[]> {
  let response: Response;
  try {
    response = await fetch(`${config.url}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.model, input: texts.map((text) => PREFIX[kind] + text) }),
      signal: AbortSignal.timeout(config.timeoutMs ?? 5_000),
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    throw new EmbedError(
      timedOut ? "The embedding server did not answer in time" : "The embedding server is not reachable",
    );
  }
  let body: unknown;
  try {
    if (!response.ok) throw new EmbedError(`The embedding server answered ${response.status}`, response.status);
    body = await response.json();
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    if (error instanceof EmbedError) throw error;
    throw new EmbedError("The embedding server sent invalid data");
  }
  const data = (body as { data?: unknown } | null)?.data;
  const items: unknown[] = Array.isArray(data) ? data : [];
  const isItem = (item: unknown): item is { index?: number; embedding: number[] } => {
    const embedding = (item as { embedding?: unknown } | null)?.embedding;
    return Array.isArray(embedding) && embedding.every(Number.isFinite);
  };
  if (!items.every(isItem) || items.length !== texts.length) {
    throw new EmbedError("The embedding server sent invalid data");
  }
  return items.toSorted((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => new Float32Array(item.embedding));
}
