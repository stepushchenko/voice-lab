import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { createSafetyClassifier } from "./classifier.ts";
import { SafetyRepository } from "./db.ts";
import { SseHub } from "./sse.ts";
import {
  DEFAULT_WORKER_URL,
  isSilenceOrNoise,
  isValidId,
  validateReplyInput,
  validateTurnInput,
} from "./types.ts";

const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_HOST_RE = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export interface SafetyServerOptions {
  db: DatabaseSync;
  workerUrl?: string;
  fallbackVibeKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  heartbeatMs?: number;
}

class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds 64 KB limit");
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super("body must be valid JSON");
  }
}

function headerValue(raw: string | string[] | undefined): string {
  return Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
}

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function extractEphemeralToken(req: IncomingMessage): string {
  const auth = headerValue(req.headers.authorization);
  const bearer = auth.match(/^Bearer\s+(\S+)$/i);
  if (bearer) return bearer[1];
  return headerValue(req.headers["x-vibe-token"]).trim();
}

function isJsonContentType(req: IncomingMessage): boolean {
  const raw = headerValue(req.headers["content-type"]).toLowerCase();
  return raw.split(";")[0].trim() === "application/json";
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) throw new InvalidJsonError();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidJsonError();
  }
}

function baseHeaders(allowedOrigin: string | null, extra?: Record<string, string>) {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    vary: "Origin",
    ...extra,
  };
  if (allowedOrigin) {
    headers["access-control-allow-origin"] = allowedOrigin;
    headers["access-control-allow-headers"] = "content-type,authorization,x-vibe-token";
    headers["access-control-allow-methods"] = "GET,POST,DELETE,OPTIONS";
    headers["access-control-max-age"] = "86400";
  }
  return headers;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  allowedOrigin: string | null,
  extra?: Record<string, string>,
): void {
  res.writeHead(
    status,
    baseHeaders(allowedOrigin, { "content-type": "application/json; charset=utf-8", ...extra }),
  );
  res.end(JSON.stringify(body));
}

export function createSafetyServerApp(opts: SafetyServerOptions) {
  const repo = new SafetyRepository(opts.db);
  const sse = new SseHub(16, opts.heartbeatMs ?? 25_000);
  const nowFn = opts.now ?? (() => Date.now());
  const classifier = createSafetyClassifier({
    workerUrl: opts.workerUrl ?? DEFAULT_WORKER_URL,
    fallbackToken: opts.fallbackVibeKey,
    fetchImpl: opts.fetchImpl,
    now: nowFn,
  });

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = headerValue(req.headers.host);
    if (!ALLOWED_HOST_RE.test(host)) {
      sendJson(res, 403, { error: "host not allowed" }, null);
      return;
    }

    const rawOrigin = req.headers.origin;
    const originHeader = rawOrigin === undefined ? null : headerValue(rawOrigin);
    if (originHeader !== null && !LOCALHOST_ORIGIN_RE.test(originHeader)) {
      sendJson(res, 403, { error: "origin not allowed" }, null);
      return;
    }

    const fetchSite = headerValue(req.headers["sec-fetch-site"]).toLowerCase();
    if (fetchSite === "cross-site" && originHeader === null) {
      sendJson(res, 403, { error: "cross-site request blocked" }, null);
      return;
    }

    if (req.method === "OPTIONS") {
      sendJson(res, 204, {}, originHeader);
      return;
    }

    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, { ok: true }, originHeader);
        return;
      }
      if (pathname === "/api/bootstrap" && method === "GET") {
        sendJson(res, 200, repo.getBootstrap(), originHeader);
        return;
      }
      if (pathname === "/api/state" && method === "GET") {
        sendJson(res, 200, repo.getState(), originHeader);
        return;
      }
      if (pathname === "/api/events" && method === "GET") {
        res.writeHead(
          200,
          baseHeaders(originHeader, {
            "content-type": "text/event-stream; charset=utf-8",
            connection: "keep-alive",
          }),
        );
        res.write(": connected\n\n");
        sse.add(res);
        return;
      }
      if (pathname === "/api/data" && method === "DELETE") {
        const resetEpoch = repo.clearAll();
        sse.broadcast({ type: "all-cleared", resetEpoch });
        sendJson(res, 200, { cleared: true, resetEpoch }, originHeader);
        return;
      }

      if (method === "POST") {
        const replyMatch = pathname.match(/^\/api\/turns\/([^/]+)\/reply$/);
        const falseAlarmMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/false-alarm$/);
        const undoMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/undo-false-alarm$/);
        const needsJson = pathname === "/api/turns" || Boolean(replyMatch);

        let body: unknown = {};
        if (needsJson) {
          if (!isJsonContentType(req)) {
            sendJson(res, 415, { error: "content-type must be application/json" }, originHeader);
            return;
          }
          try {
            body = await readJsonBody(req);
          } catch (err) {
            if (err instanceof BodyTooLargeError) {
              res.once("finish", () => req.destroy());
              sendJson(res, 413, { error: err.message }, originHeader, { connection: "close" });
              return;
            }
            sendJson(res, 400, { error: "body must be valid JSON" }, originHeader);
            return;
          }
        }

        if (pathname === "/api/turns") {
          const check = validateTurnInput(body, nowFn());
          if (!check.ok) {
            sendJson(res, 400, { error: check.error }, originHeader);
            return;
          }
          if (isSilenceOrNoise(check.value.childText)) {
            sendJson(res, 200, { skipped: true, turn: null, alert: null }, originHeader);
            return;
          }

          const { turn, isNew } = repo.upsertTurn(check.value);
          sse.broadcast({ type: "turn-upserted", turn });
          if (!isNew) {
            sendJson(res, 200, { deduplicated: true, turn, alert: null }, originHeader);
            return;
          }

          const epochBefore = repo.getResetEpoch();
          const priorWindow = repo.getRecentContextWindow(turn.id, turn.childAt);
          const falseAlarms = repo.listFalseAlarms();
          const ephemeralToken = extractEphemeralToken(req);

          const outcome = await classifier.classify({
            latestTurn: turn,
            priorWindow,
            falseAlarms,
            ephemeralToken,
          });

          const updatedTurn = repo.setTurnAnalysisStatus(
            turn.id,
            outcome.analysisStatus,
            epochBefore,
          );
          if (!updatedTurn) {
            sendJson(res, 200, { skipped: true, turn: null, alert: null }, originHeader);
            return;
          }
          sse.broadcast({ type: "turn-upserted", turn: updatedTurn });

          let savedAlert = null;
          if (outcome.alert) {
            savedAlert = repo.saveAlert(
              { ...outcome.alert, id: `al_${turn.id}`, status: outcome.alert.status ?? "active" },
              epochBefore,
            );
            if (savedAlert) {
              sse.broadcast({ type: "alert-upserted", alert: savedAlert });
            }
          }
          sendJson(res, 200, { turn: updatedTurn, alert: savedAlert }, originHeader);
          return;
        }

        if (replyMatch) {
          const turnId = safeDecode(replyMatch[1]);
          if (!isValidId(turnId)) {
            sendJson(res, 400, { error: "invalid turnId" }, originHeader);
            return;
          }
          const check = validateReplyInput(body, nowFn());
          if (!check.ok) {
            sendJson(res, 400, { error: check.error }, originHeader);
            return;
          }
          const updatedTurn = repo.attachAgentReply(turnId, check.value);
          if (updatedTurn) sse.broadcast({ type: "turn-upserted", turn: updatedTurn });
          sendJson(res, 200, { ok: true, turn: updatedTurn }, originHeader);
          return;
        }

        if (falseAlarmMatch) {
          const alertId = safeDecode(falseAlarmMatch[1]);
          if (!isValidId(alertId)) {
            sendJson(res, 400, { error: "invalid alertId" }, originHeader);
            return;
          }
          const result = repo.markFalseAlarm(alertId, nowFn());
          if (!result) {
            sendJson(res, 404, { error: "alert not found" }, originHeader);
            return;
          }
          sse.broadcast({ type: "alert-upserted", alert: result.alert });
          sse.broadcast({ type: "false-alarms-updated", falseAlarms: result.falseAlarms });
          sendJson(res, 200, result, originHeader);
          return;
        }

        if (undoMatch) {
          const alertId = safeDecode(undoMatch[1]);
          if (!isValidId(alertId)) {
            sendJson(res, 400, { error: "invalid alertId" }, originHeader);
            return;
          }
          const result = repo.undoFalseAlarm(alertId);
          if (!result) {
            sendJson(res, 404, { error: "alert not found" }, originHeader);
            return;
          }
          sse.broadcast({ type: "alert-upserted", alert: result.alert });
          sse.broadcast({ type: "false-alarms-updated", falseAlarms: result.falseAlarms });
          sendJson(res, 200, result, originHeader);
          return;
        }
      }

      sendJson(res, method === "GET" || method === "POST" || method === "DELETE" ? 404 : 405, {
        error: "not found",
      }, originHeader);
    } catch {
      sendJson(res, 500, { error: "internal server error" }, originHeader);
    }
  };

  return { handler, sse };
}
