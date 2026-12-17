import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { createSafetyClassifier } from "./classifier.ts";
import { SafetyRepository } from "./db.ts";
import {
  baseHeaders,
  BodyTooLargeError,
  drainBody,
  extractEphemeralToken,
  headerValue,
  isAllowedHost,
  isAllowedOrigin,
  isJsonContentType,
  readJsonBody,
  RequestTimeoutError,
  safeDecode,
  sendJson,
} from "./httpSecurity.ts";
import { SseHub } from "./sse.ts";
import {
  DEFAULT_WORKER_URL,
  isSilenceOrNoise,
  isValidId,
  validateReplyInput,
  validateTurnInput,
} from "./types.ts";

const DEFAULT_LLM_CALLS_PER_MINUTE = 24;

interface SafetyServerOptions {
  db: DatabaseSync;
  workerUrl?: string;
  fallbackVibeKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  heartbeatMs?: number;
  allowedOrigins?: string[];
  maxLlmCallsPerMinute?: number;
}

export function createSafetyServerApp(opts: SafetyServerOptions) {
  const repo = new SafetyRepository(opts.db);
  const sse = new SseHub(16, opts.heartbeatMs ?? 25_000);
  const nowFn = opts.now ?? (() => Date.now());
  const extraOrigins = new Set((opts.allowedOrigins ?? []).map((o) => o.toLowerCase()));
  const maxLlmPerMin = opts.maxLlmCallsPerMinute ?? DEFAULT_LLM_CALLS_PER_MINUTE;
  const llmCallTimes: number[] = [];
  const pendingClassifications = new Set<Promise<void>>();
  const classifier = createSafetyClassifier({
    workerUrl: opts.workerUrl ?? DEFAULT_WORKER_URL,
    fallbackToken: opts.fallbackVibeKey,
    fetchImpl: opts.fetchImpl,
    now: nowFn,
  });
  const cancelPending = (): void => {
    classifier.cancelPending?.();
  };
  const drain = async (): Promise<void> => {
    while (pendingClassifications.size > 0) {
      await Promise.allSettled([...pendingClassifications]);
    }
  };

  const consumeLlmRateSlot = (now: number): boolean => {
    const cutoff = now - 60_000;
    while (llmCallTimes.length > 0 && llmCallTimes[0] <= cutoff) llmCallTimes.shift();
    if (llmCallTimes.length >= maxLlmPerMin) return false;
    llmCallTimes.push(now);
    return true;
  };

  const readRequestBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    originHeader: string | null,
    parseJson: boolean,
  ): Promise<{ ok: true; body: unknown } | { ok: false }> => {
    try {
      const body = parseJson ? await readJsonBody(req) : (await drainBody(req), {});
      return { ok: true, body };
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        res.once("finish", () => req.destroy());
        sendJson(res, 413, { error: err.message }, originHeader, { connection: "close" });
        return { ok: false };
      }
      if (err instanceof RequestTimeoutError) {
        sendJson(res, 408, { error: err.message }, originHeader, { connection: "close" });
        return { ok: false };
      }
      if (parseJson) {
        sendJson(res, 400, { error: "body must be valid JSON" }, originHeader);
        return { ok: false };
      }
      return { ok: true, body: {} };
    }
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = headerValue(req.headers.host);
    if (!isAllowedHost(host)) {
      sendJson(res, 403, { error: "host not allowed" }, null);
      return;
    }

    const rawOrigin = req.headers.origin;
    const originHeader = rawOrigin === undefined ? null : headerValue(rawOrigin);
    if (originHeader !== null && !isAllowedOrigin(originHeader, host, extraOrigins)) {
      sendJson(res, 403, { error: "origin not allowed" }, null);
      return;
    }

    const fetchSite = headerValue(req.headers["sec-fetch-site"]).toLowerCase();
    const fetchMode = headerValue(req.headers["sec-fetch-mode"]).toLowerCase();
    if (
      fetchMode === "navigate" ||
      fetchSite === "cross-site" ||
      (fetchSite === "same-site" && originHeader === null)
    ) {
      sendJson(res, 403, { error: "cross-site or navigation request blocked" }, null);
      return;
    }

    if (req.method === "OPTIONS") {
      sendJson(res, 204, {}, originHeader);
      return;
    }

    try {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(req.url ?? "/", `http://${host}`);
      } catch {
        sendJson(res, 400, { error: "malformed request url" }, originHeader);
        return;
      }
      const pathname = parsedUrl.pathname;
      const method = (req.method ?? "GET").toUpperCase();
      const hasBrowserContext = originHeader !== null || fetchSite !== "";
      const isJson = isJsonContentType(req);
      const needsJsonEndpoint =
        method === "POST" && (pathname === "/api/turns" || /^\/api\/turns\/([^/]+)\/reply$/.test(pathname));

      if (needsJsonEndpoint && !isJson) {
        sendJson(res, 415, { error: "content-type must be application/json" }, originHeader);
        return;
      }

      if ((method === "POST" || method === "DELETE") && hasBrowserContext) {
        const hasAntiCsrf = isJson || headerValue(req.headers["x-safety-client"]) === "1";
        if (!hasAntiCsrf) {
          sendJson(res, 403, { error: "csrf protection header required" }, originHeader);
          return;
        }
      }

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
        req.setTimeout?.(0);
        res.setTimeout?.(0);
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
        const drained = await readRequestBody(req, res, originHeader, false);
        if (!drained.ok) return;
        const resetEpoch = repo.clearAll();
        classifier.cancelPending?.();
        sse.broadcast({ type: "all-cleared", resetEpoch });
        sendJson(res, 200, { cleared: true, resetEpoch }, originHeader);
        return;
      }

      if (method === "POST") {
        const replyMatch = pathname.match(/^\/api\/turns\/([^/]+)\/reply$/);
        const falseAlarmMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/false-alarm$/);
        const undoMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/undo-false-alarm$/);
        const needsJson = pathname === "/api/turns" || Boolean(replyMatch);
        const parsed = await readRequestBody(req, res, originHeader, needsJson);
        if (!parsed.ok) return;
        const body = parsed.body;

        if (pathname === "/api/turns") {
          const check = validateTurnInput(body, nowFn());
          if (!check.ok) {
            sendJson(res, 400, { error: check.error }, originHeader);
            return;
          }
          if (!repo.isEpochCurrent(check.value.resetEpoch)) {
            sendJson(res, 409, { skipped: true, reason: "stale resetEpoch", resetEpoch: repo.getResetEpoch() }, originHeader);
            return;
          }
          if (isSilenceOrNoise(check.value.childText)) {
            sendJson(res, 200, { skipped: true, turn: null, alert: null }, originHeader);
            return;
          }
          const upserted = repo.upsertTurn(check.value);
          if (upserted.stale) {
            sendJson(res, 409, { skipped: true, reason: "stale resetEpoch", resetEpoch: repo.getResetEpoch() }, originHeader);
            return;
          }
          if (upserted.conflict || !upserted.turn) {
            sendJson(res, 409, { error: "turnId conflict", turn: upserted.turn }, originHeader);
            return;
          }
          const { turn, isNew } = upserted;
          if (!isNew) {
            sendJson(res, 200, { deduplicated: true, turn, alert: null }, originHeader);
            return;
          }

          const epochBefore = repo.getResetEpoch();
          sse.broadcast({ type: "turn-upserted", turn, resetEpoch: epochBefore });
          const priorWindow = repo.getRecentContextWindow(turn.id, turn.childAt);
          const ephemeralToken = extractEphemeralToken(req);
          const allowFallbackToken = !hasBrowserContext || Boolean(ephemeralToken);
          const allowLlm = allowFallbackToken && consumeLlmRateSlot(nowFn());
          const classifyOpts = {
            latestTurn: turn,
            priorWindow,
            ephemeralToken,
            allowFallbackToken,
            skipLlm: !allowLlm,
            isStale: () => repo.getResetEpoch() !== epochBefore,
          };

          const runClassification = async (): Promise<void> => {
            let faEpochBefore = repo.getFalseAlarmEpoch();
            let outcome = await classifier.classify({ ...classifyOpts, falseAlarms: repo.listFalseAlarms() });
            if (outcome.alert?.status === "suppressed" && repo.getFalseAlarmEpoch() !== faEpochBefore) {
              faEpochBefore = repo.getFalseAlarmEpoch();
              outcome = await classifier.classify({ ...classifyOpts, falseAlarms: repo.listFalseAlarms() });
            }
            const updatedTurn = repo.setTurnAnalysisStatus(turn.id, outcome.analysisStatus, epochBefore);
            if (!updatedTurn) return;
            sse.broadcast({ type: "turn-upserted", turn: updatedTurn, resetEpoch: epochBefore });
            if (outcome.alert) {
              const savedAlert = repo.saveAlert(
                { ...outcome.alert, id: `al_${turn.id}`, status: outcome.alert.status ?? "active" },
                epochBefore,
                faEpochBefore,
              );
              if (savedAlert) {
                sse.broadcast({ type: "alert-upserted", alert: savedAlert, resetEpoch: epochBefore });
              }
            }
          };

          const task = Promise.resolve()
            .then(runClassification)
            .catch(() => {
              // Swallow background errors so closed DBs or aborted tests never trigger unhandledRejection.
            })
            .finally(() => {
              pendingClassifications.delete(task);
            });
          pendingClassifications.add(task);
          sendJson(res, 202, { accepted: true, turn, alert: null }, originHeader);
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
          if (!repo.isEpochCurrent(check.value.resetEpoch)) {
            sendJson(
              res,
              409,
              { ok: false, stale: true, turn: null, resetEpoch: repo.getResetEpoch() },
              originHeader,
            );
            return;
          }
          const updatedTurn = repo.attachAgentReply(turnId, check.value);
          if (updatedTurn) {
            sse.broadcast({
              type: "turn-upserted",
              turn: updatedTurn,
              resetEpoch: repo.getResetEpoch(),
            });
          }
          sendJson(res, 200, { ok: true, turn: updatedTurn }, originHeader);
          return;
        }

        const alertAction = falseAlarmMatch ?? undoMatch;
        if (alertAction) {
          const alertId = safeDecode(alertAction[1]);
          if (!isValidId(alertId)) {
            sendJson(res, 400, { error: "invalid alertId" }, originHeader);
            return;
          }
          const result = falseAlarmMatch
            ? repo.markFalseAlarm(alertId, nowFn())
            : repo.undoFalseAlarm(alertId);
          if (!result) {
            sendJson(res, 404, { error: "alert not found" }, originHeader);
            return;
          }
          sse.broadcast({ type: "alert-upserted", alert: result.alert, resetEpoch: result.resetEpoch });
          sse.broadcast({
            type: "false-alarms-updated",
            falseAlarms: result.falseAlarms,
            resetEpoch: result.resetEpoch,
          });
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

  return { handler, sse, drain, cancelPending };
}
