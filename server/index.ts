import http from "node:http";
import { createSafetyServerApp } from "./app.ts";
import { openSafetyDatabase } from "./db.ts";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT) || 8788;
const dbPath = process.env.SAFETY_DB_PATH ?? "server/data/safety.db";

const db = openSafetyDatabase(dbPath);
const { handler, sse } = createSafetyServerApp({
  db,
  workerUrl: process.env.VITE_WORKER_URL,
  fallbackVibeKey: process.env.VIBE_KEY,
});

const server = http.createServer((req, res) => {
  void handler(req, res);
});

server.listen(port, host, () => {
  console.log(`Child safety server listening on http://${host}:${port}`);
});

const shutdown = () => {
  sse.closeAll();
  server.close(() => {
    db.close();
    process.exit(0);
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
