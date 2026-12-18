import type { Database } from "bun:sqlite";
import { createHandler, errorResponse, type Options } from "./routes.ts";

export function startServer(db: Database, port: number, options: Options) {
  const { fetch, websocket, health } = createHandler(db, options);
  const stopHealth = health?.start();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch,
    websocket,
    error(error) {
      console.error(error);
      return errorResponse(500, "internal", "Internal error");
    },
  });
  const stop = server.stop.bind(server);
  server.stop = (force) => {
    stopHealth?.();
    return stop(force);
  };
  return server;
}
