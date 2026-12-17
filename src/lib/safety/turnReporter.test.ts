import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../events";
import { SafetyTurnReporter } from "./turnReporter";
import type { ReplyReportInput, TurnReportInput } from "./types";

describe("SafetyTurnReporter", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("captures streamed llm-token replies even when agent-reply is skipped (agentSession behavior)", async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const turns: TurnReportInput[] = [];
    const replies: Array<{ turnId: string } & ReplyReportInput> = [];

    const reporter = new SafetyTurnReporter({
      bus,
      reportTurn: (t) => {
        turns.push(t);
      },
      reportReply: (turnId, r) => {
        replies.push({ turnId, ...r });
      },
      settleDelayMs: 500,
    });
    reporter.start();

    bus.emit({ type: "stt-result", result: { text: "Я хочу съесть пачку чипсов", words: [] } });
    expect(turns).toHaveLength(1);

    bus.emit({ type: "llm-token", token: "Better ask ", at: 10 });
    bus.emit({ type: "llm-token", token: "your parents first.", at: 20 });
    expect(replies).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(replies).toEqual([
      expect.objectContaining({
        turnId: turns[0].turnId,
        agentText: "Better ask your parents first.",
        partial: false,
      }),
    ]);

    reporter.stop();
  });

  it("flushes previous reply on barge-in before attaching the next turnId", () => {
    const bus = new EventBus();
    const turns: TurnReportInput[] = [];
    const replies: Array<{ turnId: string } & ReplyReportInput> = [];

    const reporter = new SafetyTurnReporter({
      bus,
      reportTurn: (t) => {
        turns.push(t);
      },
      reportReply: (turnId, r) => {
        replies.push({ turnId, ...r });
      },
      settleDelayMs: 800,
    });
    reporter.start();

    bus.emit({ type: "stt-result", result: { text: "Привет", words: [] } });
    bus.emit({ type: "llm-token", token: "Привет! Как", at: 10 });
    bus.emit({ type: "stt-result", result: { text: "Да", words: [] } });

    expect(turns).toHaveLength(2);
    expect(turns[1].childText).toBe("Да");
    expect(replies).toHaveLength(1);
    expect(replies[0].turnId).toBe(turns[0].turnId);
    expect(replies[0].agentText).toBe("Привет! Как");

    reporter.stop();
  });

  it("flushes partial streamed reply on pagehide and skips punctuation-only noise", () => {
    const bus = new EventBus();
    const turns: TurnReportInput[] = [];
    const replies: Array<{ turnId: string } & ReplyReportInput> = [];

    const reporter = new SafetyTurnReporter({
      bus,
      reportTurn: (t) => {
        turns.push(t);
      },
      reportReply: (turnId, r) => {
        replies.push({ turnId, ...r });
      },
      settleDelayMs: 1000,
    });
    reporter.start();

    bus.emit({ type: "stt-result", result: { text: "...", words: [] } });
    expect(turns).toHaveLength(0);

    bus.emit({ type: "stt-result", result: { text: "Yes", words: [] } });
    bus.emit({ type: "llm-token", token: "Got it!", at: 5 });
    window.dispatchEvent(new Event("pagehide"));

    expect(turns).toHaveLength(1);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      turnId: turns[0].turnId,
      agentText: "Got it!",
      partial: true,
    });

    reporter.stop();
  });
});
