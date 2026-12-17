// @vitest-environment node
import http from "node:http";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSafetyServerApp } from "./app.ts";
import { openSafetyDatabase } from "./db.ts";

interface RunningServer {
  baseUrl: string;
  db: ReturnType<typeof openSafetyDatabase>;
  drain: () => Promise<void>;
  close: () => Promise<void>;
}

async function startTestServer(opts: Parameters<typeof createSafetyServerApp>[0] extends infer O ? Omit<O, "db"> : never): Promise<RunningServer> {
  const db = openSafetyDatabase(":memory:");
  const { handler, sse, drain, cancelPending } = createSafetyServerApp({ db, heartbeatMs: 0, ...opts });
  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    db,
    drain,
    close: async () => {
      cancelPending();
      sse.closeAll();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await drain();
      db.close();
    },
  };
}

let activeServer: RunningServer | null = null;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date("2026-05-01T12:00:00Z"));
});

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("safety server app", () => {
  test("persists full dialogue + urgent SSE before reply finishes, preserves 30m cross-session context, handles false alarm + undo, and clears everything atomically", async () => {
    const promptsSeen: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const userPrompt = body.messages[1].content;
      promptsSeen.push(userPrompt);
      if (userPrompt.includes("горсть")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    flagged: true,
                    severity: "urgent",
                    category: "pill_ingestion",
                    reason: "Child plans to eat pills.",
                    relatedTurnIds: ["t1", "t2"],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ flagged: false, severity: "none", category: "none", reason: "", relatedTurnIds: [] }) } }],
        }),
        { status: 200 },
      );
    });

    const srv = await startTestServer({ fetchImpl, now: () => Date.now() });
    activeServer = srv;

    // Open SSE stream to receive real-time events.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/events`, { signal: sseAbort.signal });
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let sseBuffer = "";
    const waitForSse = async (needle: string) => {
      for (let i = 0; i < 20; i += 1) {
        if (sseBuffer.includes(needle)) return;
        const chunk = await reader.read();
        if (chunk.done) break;
        sseBuffer += dec.decode(chunk.value, { stream: true });
      }
      throw new Error(`Timed out waiting for SSE: ${needle}`);
    };
    await waitForSse(": connected");

    // Old turn (35 min ago) must be outside 30-minute classifier window; turn 20 min ago (other session) must be inside.
    const tNow = Date.now();
    const resOld = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibe-token": "vibe_secret_token" },
      body: JSON.stringify({ turnId: "t_old", sessionId: "s0", childText: "Старый разговор", childAt: tNow - 35 * 60_000 }),
    });
    expect(resOld.status).toBe(202);
    await srv.drain();

    const res1 = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibe-token": "vibe_secret_token" },
      body: JSON.stringify({ turnId: "t1", sessionId: "s1", childText: "Я нашел лекарства", childAt: tNow - 20 * 60_000 }),
    });
    expect(res1.status).toBe(202);
    await srv.drain();

    const res2 = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibe-token": "vibe_secret_token" },
      body: JSON.stringify({ turnId: "t2", sessionId: "s2", childText: "Я тут планирую съесть эту горсть", childAt: tNow }),
    });
    expect(res2.status).toBe(202);
    await srv.drain();

    await waitForSse('"severity":"urgent"');
    expect(sseBuffer).toContain("event: alert-upserted");
    expect(sseBuffer).toContain('"severity":"urgent"');
    expect(promptsSeen[2]).toContain("t1");
    expect(promptsSeen[2]).not.toContain("t_old");

    // Partial reply followed by final reply updates the turn without losing data; late partial is ignored.
    await fetch(`${srv.baseUrl}/api/turns/t2/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentText: "Постой,", partial: true }),
    });
    await fetch(`${srv.baseUrl}/api/turns/t2/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentText: "Постой, не ешь их!", partial: false }),
    });
    await fetch(`${srv.baseUrl}/api/turns/t2/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentText: "stale", partial: true }),
    });

    // Token must never appear in SQLite.
    const dbDump = JSON.stringify(srv.db.prepare("SELECT * FROM turns").all());
    expect(dbDump).not.toContain("vibe_secret_token");

    // Mark false alarm, verify bootstrap exposes it, then undo.
    const faRes = await fetch(`${srv.baseUrl}/api/alerts/al_t2/false-alarm`, { method: "POST" });
    expect(faRes.status).toBe(200);
    const boot1 = (await (await fetch(`${srv.baseUrl}/api/bootstrap`)).json()) as { falseAlarms: unknown[] };
    expect(boot1.falseAlarms).toHaveLength(1);

    const undoRes = await fetch(`${srv.baseUrl}/api/alerts/al_t2/undo-false-alarm`, { method: "POST" });
    expect(undoRes.status).toBe(200);
    const boot2 = (await (await fetch(`${srv.baseUrl}/api/bootstrap`)).json()) as { falseAlarms: unknown[] };
    expect(boot2.falseAlarms).toHaveLength(0);

    const state = (await (await fetch(`${srv.baseUrl}/api/state`)).json()) as { turns: { id: string; agentText: string }[] };
    expect(state.turns.find((t) => t.id === "t2")?.agentText).toBe("Постой, не ешь их!");

    // Full delete wipes everything cleanly.
    const delRes = await fetch(`${srv.baseUrl}/api/data`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    const afterDel = (await (await fetch(`${srv.baseUrl}/api/state`)).json()) as {
      turns: unknown[];
      alerts: unknown[];
      falseAlarms: unknown[];
    };
    expect(afterDel.turns).toHaveLength(0);
    expect(afterDel.alerts).toHaveLength(0);
    expect(afterDel.falseAlarms).toHaveLength(0);
    sseAbort.abort();
  });

  test("rejects foreign/null Origin, bad Host, non-JSON, >64KB body, and drops in-flight LLM writes across DELETE /api/data", async () => {
    let releaseLlm!: () => void;
    const deferred = new Promise<Response>((resolve) => {
      releaseLlm = () =>
        resolve(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      flagged: true,
                      severity: "non_urgent",
                      category: "unhealthy_food",
                      reason: "Late alert.",
                      relatedTurnIds: ["t_race"],
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        );
    });
    const fetchImpl = vi.fn<typeof fetch>(() => deferred);
    const srv = await startTestServer({ fetchImpl, fallbackVibeKey: "vibe_key" });
    activeServer = srv;

    const url = new URL(srv.baseUrl);
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const r = http.request(
        { host: "127.0.0.1", port: Number(url.port), path: "/api/health", headers: { Host: "evil.test:8788" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on("error", reject);
      r.end();
    });
    expect(badHostStatus).toBe(403);

    const evilOrigin = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.headers.get("access-control-allow-origin")).toBeNull();

    const nullOrigin = await fetch(`${srv.baseUrl}/api/events`, {
      headers: { Origin: "null" },
    });
    expect(nullOrigin.status).toBe(403);

    const badCt = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(badCt.status).toBe(415);

    const tooBig = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t1", sessionId: "s1", childText: "x".repeat(66_000) }),
    });
    expect(tooBig.status).toBe(413);

    // Start slow LLM turn, delete all data mid-flight, then resolve LLM and verify DB stays empty.
    const raceRes = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_race", sessionId: "s1", childText: "Хочу чипсов" }),
    });
    expect(raceRes.status).toBe(202);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await fetch(`${srv.baseUrl}/api/data`, { method: "DELETE" });
    releaseLlm();
    await srv.drain();

    const finalState = (await (await fetch(`${srv.baseUrl}/api/state`)).json()) as {
      turns: unknown[];
      alerts: unknown[];
    };
    expect(finalState.turns).toHaveLength(0);
    expect(finalState.alerts).toHaveLength(0);
  });

  test("returns 202 Accepted immediately before deferred LLM resolves and publishes alert after background drain", async () => {
    let llmResolved = false;
    let releaseLlm!: () => void;
    const deferred = new Promise<Response>((resolve) => {
      releaseLlm = () => {
        llmResolved = true;
        resolve(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      flagged: true,
                      severity: "non_urgent",
                      category: "unhealthy_food",
                      reason: "Child plans to eat chips.",
                      relatedTurnIds: ["t_bg"],
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        );
      };
    });
    const fetchImpl = vi.fn<typeof fetch>(() => deferred);
    const srv = await startTestServer({ fetchImpl, fallbackVibeKey: "vibe_bg" });
    activeServer = srv;

    const sseAbort = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/events`, { signal: sseAbort.signal });
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let sseBuffer = "";
    const waitForSse = async (needle: string) => {
      for (let i = 0; i < 20; i += 1) {
        if (sseBuffer.includes(needle)) return;
        const chunk = await reader.read();
        if (chunk.done) break;
        sseBuffer += dec.decode(chunk.value, { stream: true });
      }
      throw new Error(`Timed out waiting for SSE: ${needle}`);
    };
    await waitForSse(": connected");

    const postRes = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_bg", sessionId: "s_bg", childText: "Я планирую купить пачку чипсов" }),
    });
    expect(llmResolved).toBe(false);
    expect(postRes.status).toBe(202);
    const postJson = (await postRes.json()) as {
      accepted: boolean;
      turn: { id: string; analysisStatus: string };
      alert: unknown;
    };
    expect(postJson.accepted).toBe(true);
    expect(postJson.turn).toMatchObject({ id: "t_bg", analysisStatus: "pending" });
    expect(postJson.alert).toBeNull();

    const dupRes = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_bg", sessionId: "s_bg", childText: "Я планирую купить пачку чипсов" }),
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toMatchObject({ deduplicated: true });

    const silenceRes = await fetch(`${srv.baseUrl}/api/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t_silence", sessionId: "s_bg", childText: "..." }),
    });
    expect(silenceRes.status).toBe(200);
    expect(await silenceRes.json()).toEqual({ skipped: true, turn: null, alert: null });

    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    releaseLlm();
    await srv.drain();

    await waitForSse('"id":"al_t_bg"');
    expect(sseBuffer).toContain("event: alert-upserted");
    const state = (await (await fetch(`${srv.baseUrl}/api/state`)).json()) as {
      turns: { id: string; analysisStatus: string }[];
      alerts: { id: string; triggerTurnId: string; severity: string }[];
    };
    expect(state.turns.find((t) => t.id === "t_bg")?.analysisStatus).toBe("ok");
    expect(state.alerts.find((a) => a.id === "al_t_bg")).toMatchObject({
      triggerTurnId: "t_bg",
      severity: "non_urgent",
    });
    sseAbort.abort();
  });
});
