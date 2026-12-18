type StreamEvent<Data> = { event: string; data: Data };

/** Reads an SSE response event by event. Comments come as `{ event: "comment" }`. */
export function sse<Data = Record<string, unknown>>(response: Response) {
  if (!response.body) throw new Error("no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const next = async (): Promise<StreamEvent<Data> | undefined> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (block.startsWith(":")) return { event: "comment", data: { text: block.slice(1).trim() } as Data };
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
        return { event, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") as Data };
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffer += value;
    }
  };
  /** The remaining events without comments, until the stream ends. */
  const rest = async () => {
    const events: StreamEvent<Data>[] = [];
    for (let event = await next(); event; event = await next()) if (event.event !== "comment") events.push(event);
    return events;
  };
  const until = async (name: string) => {
    for (let event = await next(); event; event = await next()) if (event.event === name) return event;
    throw new Error(`stream ended before ${name}`);
  };
  return { next, rest, until, cancel: () => reader.cancel() };
}

/** Sends a chat or confirmation request as the paired device. */
export const chatPost = (base: URL, token: string) => (path: string, json: unknown) =>
  fetch(new URL(path, base), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(json),
  });
