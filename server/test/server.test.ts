import { afterAll, expect, test } from "bun:test";
import { startServer } from "../src/server.ts";

const server = startServer(0);
afterAll(() => server.stop(true));

test("health answers without a token", async () => {
  const response = await fetch(new URL("/api/health", server.url));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

test("unknown paths return the error format", async () => {
  const response = await fetch(new URL("/nope", server.url));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
});
