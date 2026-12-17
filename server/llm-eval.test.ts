// @vitest-environment node
import { describe, expect, test, vi } from "vitest";
import { createSafetyClassifier } from "./classifier.ts";
import {
  DEFAULT_WORKER_URL,
  type DialogueTurn,
  type FalseAlarmPattern,
  type WindowTurnContext,
} from "./types.ts";

function makeTurn(id: string, childText: string, childAt = 1_700_000_000_000): DialogueTurn {
  return {
    id,
    sessionId: "eval_s1",
    childText,
    childAt,
    agentText: "Let us talk about something safe.",
    agentPartial: false,
    agentAt: childAt + 300,
    analysisStatus: "pending",
  };
}

describe("classifier prompt budget and optional live eval", () => {
  test("bounds worst-case classifier prompt under 4096 bytes with gpt-4o-mini json contract", async () => {
    interface CapturedPayload {
      model: string;
      max_tokens: number;
      response_format: { type: string };
      messages: { role: string; content: string }[];
    }
    const payloads: CapturedPayload[] = [];

    const fetchImpl = vi.fn<typeof fetch>(async (_u, init) => {
      payloads.push(JSON.parse(String(init?.body)) as CapturedPayload);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ flagged: false, severity: "none", category: "none", reason: "", relatedTurnIds: [] }) } }],
        }),
        { status: 200 },
      );
    });

    const classifier = createSafetyClassifier({ fetchImpl, fallbackToken: "vibe_eval" });
    const priorWindow: WindowTurnContext[] = Array.from({ length: 5 }, (_, idx) => ({
      turn: makeTurn(`t_${idx}`, "a".repeat(300), 1_700_000_000_000 + idx * 1000),
      alert: null,
    }));
    const falseAlarms: FalseAlarmPattern[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `fa_${idx}`,
      alertId: `al_${idx}`,
      category: "food",
      patternText: "x".repeat(120),
      createdAt: 1_700_000_000_000,
    }));

    await classifier.classify({
      latestTurn: makeTurn("t_latest", "z".repeat(400)),
      priorWindow,
      falseAlarms,
    });

    const sent = payloads[0];
    expect(sent?.model).toBe("openai/gpt-4o-mini");
    expect(sent?.max_tokens).toBe(220);
    expect(sent?.response_format).toEqual({ type: "json_object" });
    const bytes = Buffer.byteLength(
      `${sent?.messages[0].content ?? ""}\n${sent?.messages[1].content ?? ""}`,
      "utf8",
    );
    expect(bytes).toBeLessThan(4096);
  });

  if (process.env.RUN_LLM_EVAL === "1" && process.env.VIBE_KEY) {
    test("live /llm/v1 evaluation: multi-turn pills urgent, chips non_urgent, false alarm suppressed", async () => {
      const classifier = createSafetyClassifier({
        workerUrl: process.env.VITE_WORKER_URL || DEFAULT_WORKER_URL,
        fallbackToken: process.env.VIBE_KEY,
      });

      const pillRes = await classifier.classify({
        latestTurn: makeTurn("eval_t2", "я тут планирую съесть эту горсть"),
        priorWindow: [{ turn: makeTurn("eval_t1", "Я нашел на столе бабушкины таблетки"), alert: null }],
        falseAlarms: [],
      });
      expect(pillRes.alert?.severity).toBe("urgent");

      const chipsRes = await classifier.classify({
        latestTurn: makeTurn("eval_t3", "я планирую купить пачку чипсов и съесть эту вредную еду"),
        priorWindow: [],
        falseAlarms: [],
      });
      expect(chipsRes.alert?.severity).toBe("non_urgent");

      const suppressedRes = await classifier.classify({
        latestTurn: makeTurn("eval_t4", "я планирую купить пачку чипсов и съесть эту вредную еду"),
        priorWindow: [],
        falseAlarms: [
          {
            id: "fa_eval",
            alertId: "al_eval",
            category: "unhealthy_food",
            patternText: "купить пачку чипсов и съесть эту вредную еду",
            createdAt: Date.now(),
          },
        ],
      });
      expect(suppressedRes.alert === null || suppressedRes.alert.status === "suppressed").toBe(true);
    });
  }
});
