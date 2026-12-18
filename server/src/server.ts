import type { Database } from "bun:sqlite";
import { createHandler, errorResponse } from "./routes.ts";

export function startServer(db: Database, port: number, clock: () => number = Date.now) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: createHandler(db, clock),
    error(error) {
      console.error(error);
      return errorResponse(500, "internal", "Internal error");
    },
  });
}
