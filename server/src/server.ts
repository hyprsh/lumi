export function startServer(port: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    routes: {
      "/api/health": { GET: () => Response.json({ status: "ok" }) },
    },
    fetch: () => Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 }),
  });
}
