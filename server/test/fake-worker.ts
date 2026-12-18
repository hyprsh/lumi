// A scriptable stand-in for the voice worker socket (docs/api.md, "Voice worker socket"). The test decides when
// transcripts, speech events, audio frames and `segment.done` arrive; `ready` comes at once after `start`.

import type { ServerWebSocket } from "bun";

export type WorkerMessage = { type: string; [key: string]: unknown };

export type FakeWorkerSession = {
  /** JSON messages from the server, in order. */
  received: WorkerMessage[];
  /** Bytes of microphone audio received. */
  audioBytes: number;
  closed: boolean;
  send: (message: WorkerMessage) => void;
  /** One binary speech frame of `samples` samples (default 1 s) for a response. */
  frame: (response: number, samples?: number) => void;
  close: (code?: number) => void;
};

function frameFor(response: number, samples = 24000): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(4 + samples * 2);
  new DataView(frame.buffer).setUint32(0, response, true);
  return frame;
}

export function startFakeWorker() {
  const sessions: FakeWorkerSession[] = [];
  const state = {
    /** Answer `start` with `ready`; false answers with an error and closes, like an unknown voice. */
    ready: true,
    /** Answer each `speak` with one frame and `segment.done`, and `speak.end` with `speak.done`. */
    auto: false,
    durationMs: 1000,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      return server.upgrade(req, { data: { session: undefined as FakeWorkerSession | undefined } })
        ? undefined
        : new Response("no", { status: 400 });
    },
    websocket: {
      data: {} as { session: FakeWorkerSession | undefined },
      open(ws: ServerWebSocket<{ session: FakeWorkerSession | undefined }>) {
        const session: FakeWorkerSession = {
          received: [],
          audioBytes: 0,
          closed: false,
          send: (message) => {
            if (!session.closed) ws.send(JSON.stringify(message));
          },
          frame: (response, samples) => {
            if (!session.closed) ws.sendBinary(frameFor(response, samples));
          },
          close: (code = 1000) => ws.close(code),
        };
        ws.data.session = session;
        sessions.push(session);
      },
      message(ws, message) {
        const session = ws.data.session as FakeWorkerSession;
        if (typeof message !== "string") {
          session.audioBytes += message.byteLength;
          return;
        }
        const parsed = JSON.parse(message) as WorkerMessage;
        session.received.push(parsed);
        if (parsed.type === "start") {
          if (state.ready) session.send({ type: "ready", outputSampleRate: 24000 });
          else {
            session.send({ type: "error", message: "unknown voice" });
            session.close(1011);
          }
        }
        if (state.auto && parsed.type === "speak") {
          const { response, segment } = parsed as unknown as { response: number; segment: number };
          session.frame(response);
          session.send({ type: "segment.done", response, segment, durationMs: state.durationMs });
        }
        if (state.auto && parsed.type === "speak.end") session.send({ type: "speak.done", response: parsed.response });
      },
      close(ws) {
        const session = ws.data.session;
        if (session) session.closed = true;
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    sessions,
    state,
    last: () => sessions.at(-1) as FakeWorkerSession,
    stop: () => server.stop(true),
  };
}
