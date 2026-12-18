import type { Database } from "bun:sqlite";
import { createHandler, errorResponse, type Options } from "./routes.ts";

export function startServer(db: Database, port: number, options: Options) {
  const { fetch, websocket } = createHandler(db, options);
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch,
    websocket,
    error(error) {
      console.error(error);
      return errorResponse(500, "internal", "Internal error");
    },
  });
}
