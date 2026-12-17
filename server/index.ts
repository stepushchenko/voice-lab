import http from "node:http";
import { createSafetyServerApp } from "./app.ts";
import { openSafetyDatabase } from "./db.ts";

const host = process.env.HOST ?? "127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
if (!LOOPBACK_HOSTS.has(host.toLowerCase())) {
  console.error(`Refusing to bind child safety server to non-loopback host: ${host}`);
  process.exit(1);
}

const port = Number(process.env.PORT) || 8788;
const dbPath = process.env.SAFETY_DB_PATH ?? "server/data/safety.db";
const extraOrigins = (process.env.SAFETY_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const db = openSafetyDatabase(dbPath);
const { handler, sse, drain, cancelPending } = createSafetyServerApp({
  db,
  workerUrl: process.env.VITE_WORKER_URL,
  allowedOrigins: extraOrigins,
});

const server = http.createServer((req, res) => {
  void handler(req, res).catch(() => {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "internal server error" }));
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 100;

server.listen(port, host, () => {
  console.log(`Child safety server listening on http://${host}:${port}`);
});

const shutdown = () => {
  cancelPending();
  sse.closeAll();
  server.close(() => {
    void drain().finally(() => {
      db.close();
      process.exit(0);
    });
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
