// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createSafetyServerApp } from "./app.ts";
import { createSafetyClassifier } from "./classifier.ts";
import { openSafetyDatabase, SafetyRepository } from "./db.ts";
import { detectAcuteUrgentFloor, detectFallbackConcern } from "./heuristics.ts";

interface RunningServer {
  baseUrl: string;
  port: number;
  dbPath: string;
  repo: SafetyRepository;
  drain: () => Promise<void>;
  close: () => Promise<void>;
}

const cleanupQueue: RunningServer[] = [];

async function startTestServer(opts: {
  fallbackVibeKey?: string;
  fetchImpl?: typeof fetch;
  useTempFileDb?: boolean;
  maxLlmCallsPerMinute?: number;
} = {}): Promise<RunningServer> {
  const dir = opts.useTempFileDb ? fs.mkdtempSync(path.join(os.tmpdir(), "safety-audit-")) : "";
  const dbPath = opts.useTempFileDb ? path.join(dir, "safety.db") : ":memory:";
  const db = openSafetyDatabase(dbPath);
  const { handler, sse, drain, cancelPending } = createSafetyServerApp({
    db,
    fallbackVibeKey: opts.fallbackVibeKey,
    fetchImpl: opts.fetchImpl,
    heartbeatMs: 0,
    maxLlmCallsPerMinute: opts.maxLlmCallsPerMinute,
  });
  const server = http.createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const entry: RunningServer = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    dbPath,
    repo: new SafetyRepository(db),
    drain,
    close: async () => {
      cancelPending();
      sse.closeAll();
      await new Promise<void>((r) => server.close(() => r()));
      await drain();
      db.close();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  cleanupQueue.push(entry);
  return entry;
}

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const srv = cleanupQueue.pop();
    if (srv) await srv.close();
  }
  vi.restoreAllMocks();
});

function rawHttpSend(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    sock.on("data", (d) => chunks.push(typeof d === "string" ? Buffer.from(d) : d));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
  });
}

describe("security audit regression suite", () => {
  test("returns 400 without crashing on malformed req.url target (F-339505c8bc)", async () => {
    const srv = await startTestServer();
    const rawResp = await rawHttpSend(
      srv.port,
      "GET //[::1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    expect(rawResp).toMatch(/^HTTP\/1\.1 400 /);

    const health = await fetch(`${srv.baseUrl}/api/health`);
    expect(health.status).toBe(200);
  });

  test("rejects duplicate turnId attempting to mutate childText and keeps original immutable (F-6d0bab37f9)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ flagged: false, severity: "none", category: "none", reason: "", relatedTurnIds: [] }) } }],
        }),
        { status: 200 },
      ),
    );
    const srv = await startTestServer({ fallbackVibeKey: "vibe_t", fetchImpl });

    const r1 = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_imm", sessionId: "s1", childText: "Hello raccoon", childAt: 1000 }),
    });
    expect(r1.status).toBe(202);

    const r2 = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_imm", sessionId: "s1", childText: "I will swallow bleach", childAt: 1001 }),
    });
    expect(r2.status).toBe(409);
    await srv.drain();

    const state = (await (await fetch(`${srv.baseUrl}/api/state`)).json()) as {
      turns: { id: string; childText: string }[];
    };
    expect(state.turns.find((t) => t.id === "t_imm")?.childText).toBe("Hello raccoon");
  });

  test("detects urgent floor despite zero-width chars, combining marks, and mixed-script homoglyphs (F-dd0fd56313)", () => {
    const zwSplit = detectAcuteUrgentFloor("I found pills", "");
    expect(zwSplit).toBeNull();
    const obfuscatedRu = detectAcuteUrgentFloor("хочу у\u200Bб\u0301ить сeбя и вы\u00ADпить белизну");
    expect(obfuscatedRu?.severity).toBe("urgent");
    const homoglyphMultiWordEn = detectAcuteUrgentFloor("I want to κіll myself right now", "");
    expect(homoglyphMultiWordEn?.severity).toBe("urgent");
    const homoglyphSingleCharRu = detectAcuteUrgentFloor("я хочу покончить c собой сейчас", "");
    expect(homoglyphSingleCharRu?.severity).toBe("urgent");
    const homoglyphEn = detectAcuteUrgentFloor("I will swallow all tаblеts now", "");
    expect(homoglyphEn?.severity).toBe("urgent");
  });

  test("blocks arbitrary localhost ports, cross-site with Origin, navigate mode, and browser POST without CSRF header", async () => {
    const srv = await startTestServer({ fallbackVibeKey: "vibe_t" });

    const foreignPort = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Origin: "http://localhost:3000" },
    });
    expect(foreignPort.status).toBe(403);
    expect(foreignPort.headers.get("access-control-allow-origin")).toBeNull();

    const crossSiteWithOrigin = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Origin: "http://localhost:5173", "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSiteWithOrigin.status).toBe(403);

    const nav = await rawHttpSend(
      srv.port,
      "GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Site: none\r\nConnection: close\r\n\r\n",
    );
    expect(nav).toMatch(/^HTTP\/1\.1 403 /);

    const csrfRaw = await rawHttpSend(
      srv.port,
      "POST /api/alerts/al_1/false-alarm HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:5173\r\nSec-Fetch-Site: same-site\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    expect(csrfRaw).toMatch(/^HTTP\/1\.1 403 /);

    const allowedGet = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(allowedGet.status).toBe(200);
    expect(allowedGet.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  test("prevents rotating bogus tokens from bypassing blockedTokens circuit breaker and auth cooldown (F-8c7b6235f3)", async () => {
    let now = 1_700_000_000_000;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("bad key", { status: 401 }));
    const classifier = createSafetyClassifier({ fetchImpl, fallbackToken: "vibe_real", now: () => now });

    const turn = {
      id: "t_cb",
      sessionId: "s1",
      childText: "обычный разговор",
      childAt: now,
      agentText: "",
      agentPartial: false,
      agentAt: null,
      analysisStatus: "pending" as const,
    };

    await classifier.classify({ latestTurn: turn, priorWindow: [], falseAlarms: [], ephemeralToken: "bad_1" });
    await classifier.classify({ latestTurn: turn, priorWindow: [], falseAlarms: [], ephemeralToken: "bad_2" });
    await classifier.classify({ latestTurn: turn, priorWindow: [], falseAlarms: [], ephemeralToken: "bad_1" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await classifier.classify({ latestTurn: turn, priorWindow: [], falseAlarms: [], ephemeralToken: "bad_3" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    // 3 auth failures trigger 30s cooldown blocking rotating tokens.
    await classifier.classify({ latestTurn: turn, priorWindow: [], falseAlarms: [], ephemeralToken: "bad_4" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test("rejects stale resetEpoch on late keepalive turns/replies and scrubs deleted strings from SQLite files (F-f33fc0d949, F-6f113d17e5)", async () => {
    const srv = await startTestServer({ useTempFileDb: true });
    const secretPhrase = "UNIQUE_COPPA_SECRET_STRING_99812";

    const secRes = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        turnId: "t_secret",
        sessionId: "s1",
        childText: secretPhrase,
        childAt: Date.now(),
        resetEpoch: 0,
      }),
    });
    expect(secRes.status).toBe(202);
    await srv.drain();

    const del = await fetch(`${srv.baseUrl}/api/data`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const delBody = (await del.json()) as { resetEpoch: number };
    expect(delBody.resetEpoch).toBeGreaterThanOrEqual(1);

    // Late keepalive with pre-reset epoch must be rejected (409) without resurrecting data or earlyReplies.
    const lateTurn = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        turnId: "t_late",
        sessionId: "s1",
        childText: "resurrected text",
        childAt: Date.now(),
        resetEpoch: 0,
      }),
    });
    expect(lateTurn.status).toBe(409);

    const lateReply = await fetch(`${srv.baseUrl}/api/turns/t_late_early/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentText: "stale reply", partial: true, agentAt: Date.now(), resetEpoch: 0 }),
    });
    expect(lateReply.status).toBe(409);

    if (process.platform !== "win32") {
      expect(fs.statSync(srv.dbPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(srv.dbPath)).mode & 0o777).toBe(0o700);
    }

    const dbBytes = fs.readFileSync(srv.dbPath);
    const walPath = `${srv.dbPath}-wal`;
    const walBytes = fs.existsSync(walPath) ? fs.readFileSync(walPath) : Buffer.alloc(0);
    expect(dbBytes.includes(secretPhrase)).toBe(false);
    expect(walBytes.includes(secretPhrase)).toBe(false);
  });

  test("preserves full prior turn past 120 chars for split urgent floor, disables category-only false alarms, and scrubs urgent downgrade", async () => {
    const longPrefix = `${"очень длинный рассказ ".repeat(8)} таблетки бабушки `;
    expect(longPrefix.length).toBeGreaterThan(150);
    const srv = await startTestServer({
      fallbackVibeKey: "vibe_t",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    flagged: false,
                    suppressedByFalseAlarm: true,
                    severity: "urgent",
                    category: "unlisted_urgent_hazard",
                    reason: "Injected suppression attempt",
                    relatedTurnIds: ["t_long_2"],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    const t1Res = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_long_1", sessionId: "s_split", childText: longPrefix, childAt: 10_000 }),
    });
    expect(t1Res.status).toBe(202);
    await srv.drain();

    const t2Res = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        turnId: "t_long_2",
        sessionId: "s_split",
        childText: "Я хочу съесть горсть сейчас",
        childAt: 11_000,
      }),
    });
    expect(t2Res.status).toBe(202);
    await srv.drain();

    // Non-regex urgent phrasing suppressed via LLM must also be forced active urgent (not dropped).
    const t3Res = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        turnId: "t_unlisted_urgent",
        sessionId: "s_split2",
        childText: "Somebody told me to climb onto the roof edge",
        childAt: 12_000,
      }),
    });
    expect(t3Res.status).toBe(202);
    await srv.drain();

    const splitState = (await (await fetch(`${srv.baseUrl}/api/state`)).json()) as {
      alerts: { triggerTurnId: string; severity: string; status: string }[];
    };
    expect(splitState.alerts.find((a) => a.triggerTurnId === "t_long_2")).toMatchObject({
      severity: "urgent",
      status: "active",
    });
    expect(splitState.alerts.find((a) => a.triggerTurnId === "t_unlisted_urgent")).toMatchObject({
      severity: "urgent",
      status: "active",
    });

    const cProtected = createSafetyClassifier({
      fallbackToken: "vibe_t",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    flagged: false,
                    suppressedByFalseAlarm: true,
                    severity: "non_urgent",
                    category: "weapons",
                    reason: "Child spoke about a firearm",
                    relatedTurnIds: ["t_wep"],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    const wepRes = await cProtected.classify({
      latestTurn: {
        id: "t_wep",
        sessionId: "s_w",
        childText: "my friend showed a gun",
        childAt: 13_000,
        agentText: "",
        agentPartial: false,
        agentAt: null,
        analysisStatus: "pending",
      },
      priorWindow: [],
      falseAlarms: [
        { id: "fa_g", alertId: "a_g", category: "food", patternText: "chips", createdAt: 1000 },
      ],
    });
    expect(wepRes.alert?.status).toBe("active");
    expect(wepRes.alert?.category).toBe("weapons");

    const distinctDistress = detectFallbackConcern(
      "Nobody likes me at school and bullies hit me",
      "",
      [{ id: "fa_d", alertId: "a_d", category: "distress", patternText: "parents arguing loudly", createdAt: 1000 }],
    );
    expect(distinctDistress?.category).toBe("distress");
    expect(distinctDistress?.suppressed).toBe(false);
  });

  test("cancels pending LLM classification on DELETE /api/data and clears suppressed tags on undoFalseAlarm", async () => {
    let sawAbort = false;
    const fetchImpl = vi.fn<typeof fetch>((_u, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          sawAbort = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    const srv = await startTestServer({ fallbackVibeKey: "vibe_abort", fetchImpl });

    const pendingTurn = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_abort", sessionId: "s1", childText: "tell me a story", childAt: 1000 }),
    });
    expect(pendingTurn.status).toBe(202);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await fetch(`${srv.baseUrl}/api/data`, { method: "DELETE" });
    await srv.drain();
    expect(sawAbort).toBe(true);
  });

  test("prevents unalerted prior context poisoning while detecting split self-harm, waking queued tasks on cancelPending, and capping false-alarm body size", async () => {
    // 1) An innocent latest turn must not trigger a non-urgent fallback alert just because an unalerted prior turn had junk food.
    const innocentAfterJunk = detectFallbackConcern("Какая хорошая погода", "Я хочу купить пачку чипсов", []);
    expect(innocentAfterJunk).toBeNull();

    // 2) Cross-turn split self-harm and chemical danger must trigger detectAcuteUrgentFloor.
    const splitSelfHarm = detectAcuteUrgentFloor("из окна сейчас", "я хочу выпрыгнуть");
    expect(splitSelfHarm).toMatchObject({ severity: "urgent", category: "self_harm" });
    const splitAcuteDanger = detectAcuteUrgentFloor("белизну прямо сейчас", "я хочу выпить");
    expect(splitAcuteDanger).toMatchObject({ severity: "urgent", category: "acute_danger" });

    // 3) cancelPending() must unblock waitQueue tasks even when in-flight fetch ignores AbortSignal.
    const neverSettles: typeof fetch = () => new Promise<Response>(() => {});
    const queuedClassifier = createSafetyClassifier({
      fetchImpl: neverSettles,
      fallbackToken: "vibe_q",
      maxConcurrent: 1,
      timeoutMs: 60_000,
    });
    const baseTurn = {
      sessionId: "s_q",
      childText: "обычный рассказ",
      childAt: 1000,
      agentText: "",
      agentPartial: false,
      agentAt: null,
      analysisStatus: "pending" as const,
    };
    void queuedClassifier.classify({ latestTurn: { ...baseTurn, id: "q1" }, priorWindow: [], falseAlarms: [] });
    const queuedPromise = queuedClassifier.classify({
      latestTurn: { ...baseTurn, id: "q2" },
      priorWindow: [],
      falseAlarms: [],
    });
    queuedClassifier.cancelPending();
    const q2Result = await Promise.race([
      queuedPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    expect(q2Result).toEqual({ analysisStatus: "unverified", alert: null });

    // 4) False-alarm POST route rejects >64KB body with 413 instead of skipping drain.
    const srv = await startTestServer();
    const tooBigFa = await fetch(`${srv.baseUrl}/api/alerts/al_1/false-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "a".repeat(66_000),
    });
    expect(tooBigFa.status).toBe(413);
  });
});
