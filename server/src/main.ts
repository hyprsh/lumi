import { startServer } from "./server.ts";

const server = startServer(Number(process.env.PORT ?? 3000));
console.log(`Lumi listens on ${server.url}`);
