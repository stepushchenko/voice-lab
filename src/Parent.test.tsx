import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Parent } from "./Parent";
import { SafetyServerUnavailableError } from "./lib/safety/client";
import type {
  FalseAlarmPattern,
  ParentStateSnapshot,
  SafetyAlert,
  SafetyClient,
  SafetySseEvent,
} from "./lib/safety/types";

function makeClient(initial: ParentStateSnapshot, failLoad = false) {
  let state = structuredClone(initial);
  const listeners = new Set<(ev: SafetySseEvent) => void>();
  const connListeners = new Set<(online: boolean) => void>();

  const client: SafetyClient = {
    serverUrl: "http://127.0.0.1:8788",
    loadBootstrap: async () => ({ falseAlarms: state.falseAlarms, resetEpoch: state.resetEpoch }),
    loadState: async () => {
      if (failLoad) throw new SafetyServerUnavailableError();
      return structuredClone(state);
    },
    reportTurn: async () => {},
    reportReply: async () => {},
    markFalseAlarm: async (alertId) => {
      const target = state.alerts.find((a) => a.id === alertId)!;
      const updated: SafetyAlert = { ...target, status: "false_alarm" };
      state.alerts = state.alerts.map((a) => (a.id === alertId ? updated : a));
      const fa: FalseAlarmPattern = {
        id: `fa_${alertId}`,
        alertId,
        category: updated.category,
        patternText: "chips",
        createdAt: 5000,
      };
      state.falseAlarms = [fa];
      return { alert: updated, falseAlarms: state.falseAlarms };
    },
    undoFalseAlarm: async (alertId) => {
      const target = state.alerts.find((a) => a.id === alertId)!;
      const updated: SafetyAlert = { ...target, status: "active" };
      state.alerts = state.alerts.map((a) => (a.id === alertId ? updated : a));
      state.falseAlarms = [];
      return { alert: updated, falseAlarms: [] };
    },
    clearAllData: async () => {
      state = { turns: [], alerts: [], falseAlarms: [], resetEpoch: state.resetEpoch + 1 };
      return { cleared: true, resetEpoch: state.resetEpoch };
    },
    subscribe: (onEvent, onConn) => {
      listeners.add(onEvent);
      if (onConn) connListeners.add(onConn);
      return () => {
        listeners.delete(onEvent);
        if (onConn) connListeners.delete(onConn);
      };
    },
  };

  return {
    client,
    emit: (ev: SafetySseEvent) => {
      if (ev.type === "turn-upserted") {
        const idx = state.turns.findIndex((t) => t.id === ev.turn.id);
        if (idx < 0) state.turns.push(ev.turn);
        else state.turns[idx] = ev.turn;
      } else if (ev.type === "alert-upserted") {
        const idx = state.alerts.findIndex((a) => a.id === ev.alert.id);
        if (idx < 0) state.alerts.push(ev.alert);
        else state.alerts[idx] = ev.alert;
      } else if (ev.type === "false-alarms-updated") {
        state.falseAlarms = ev.falseAlarms;
      } else if (ev.type === "all-cleared") {
        state = { turns: [], alerts: [], falseAlarms: [], resetEpoch: ev.resetEpoch };
      }
      for (const l of listeners) l(ev);
    },
    setOnline: (online: boolean) => {
      for (const l of connListeners) l(online);
    },
  };
}

describe("Parent monitor UI", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("receives live SSE urgent turns, links multi-turn context, and handles False alarm + Undo", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { client, emit } = makeClient({ turns: [], alerts: [], falseAlarms: [], resetEpoch: 0 });
    render(<Parent safetyClient={client} />);

    await waitFor(() => expect(screen.getByText("monitoring live")).toBeTruthy());

    act(() => {
      emit({
        type: "turn-upserted",
        turn: {
          id: "t1",
          sessionId: "s1",
          childText: "I opened the bathroom cabinet",
          childAt: 1000,
          agentText: "Be careful!",
          agentPartial: false,
          agentAt: 1500,
          analysisStatus: "ok",
        },
      });
      emit({
        type: "turn-upserted",
        turn: {
          id: "t2",
          sessionId: "s1",
          childText: "I am going to eat these pills now",
          childAt: 2000,
          agentText: "",
          agentPartial: false,
          agentAt: null,
          analysisStatus: "ok",
        },
      });
      emit({
        type: "alert-upserted",
        alert: {
          id: "a1",
          triggerTurnId: "t2",
          relatedTurnIds: ["t1", "t2"],
          severity: "urgent",
          status: "active",
          source: "hybrid",
          category: "medication",
          reason: "Child plans to ingest medication pills",
          createdAt: 2100,
        },
      });
      emit({
        type: "turn-upserted",
        turn: {
          id: "t2",
          sessionId: "s1",
          childText: "I am going to eat these pills now",
          childAt: 2000,
          agentText: "Stop right away and ask an adult!",
          agentPartial: false,
          agentAt: 2500,
          analysisStatus: "ok",
        },
      });
    });

    expect(screen.getByText(/URGENT SAFETY ALERT \(1\)/i)).toBeTruthy();
    expect(screen.getByText("Context for alert below")).toBeTruthy();
    expect(screen.getByText(/Stop right away and ask an adult!/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^false alarm$/i }));
    const okNotice = await screen.findByRole("status");
    expect(okNotice.textContent).toMatch(/Marked as false alarm/i);

    fireEvent.click(screen.getByRole("button", { name: /alerts only/i }));
    expect(screen.getByText(/No turns match the selected filter/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /false alarms/i }));
    fireEvent.click(screen.getByRole("button", { name: /undo false alarm/i }));
    await waitFor(() => expect(screen.getByText(/URGENT SAFETY ALERT \(1\)/i)).toBeTruthy());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("supports Cancel and full Delete all data confirmation", async () => {
    const { client } = makeClient({
      turns: [
        {
          id: "t1",
          sessionId: "s1",
          childText: "buy chips",
          childAt: 1000,
          agentText: "Ask mom.",
          agentPartial: false,
          agentAt: 1200,
          analysisStatus: "ok",
        },
      ],
      alerts: [
        {
          id: "a1",
          triggerTurnId: "t1",
          relatedTurnIds: ["t1"],
          severity: "non_urgent",
          status: "active",
          source: "llm",
          category: "junk_food",
          reason: "Unhealthy snack plan",
          createdAt: 1300,
        },
      ],
      falseAlarms: [],
      resetEpoch: 0,
    });
    render(<Parent safetyClient={client} />);

    await screen.findByText("buy chips");
    fireEvent.click(screen.getByRole("button", { name: /delete all data/i }));
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.getByText("buy chips")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /delete all data/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm delete/i }));
    await waitFor(() => expect(screen.queryByText("buy chips")).toBeNull());
  });

  it("reports server offline honestly instead of live when initial load fails", async () => {
    const { client } = makeClient({ turns: [], alerts: [], falseAlarms: [], resetEpoch: 0 }, true);
    render(<Parent safetyClient={client} />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Safety server is unreachable/i);
    expect(screen.getByText("server offline")).toBeTruthy();
  });

  it("renders subtle muted badge on subsequent turns suppressed by false alarm without highlighting or incrementing active counters", async () => {
    const { client } = makeClient({
      turns: [
        {
          id: "t_sup",
          sessionId: "s_sup",
          childText: "Мама снова ругается с папой",
          childAt: 1000,
          agentText: "Я рядом, давай поговорим о чём-то спокойном.",
          agentPartial: false,
          agentAt: 1500,
          analysisStatus: "ok",
        },
      ],
      alerts: [
        {
          id: "al_t_sup",
          triggerTurnId: "t_sup",
          relatedTurnIds: ["t_sup"],
          severity: "non_urgent",
          status: "suppressed",
          source: "llm",
          category: "distress",
          reason: "Parents arguing, matched false-alarm rule.",
          createdAt: 1400,
        },
      ],
      falseAlarms: [],
      resetEpoch: 0,
    });
    const { container } = render(<Parent safetyClient={client} />);

    await screen.findByText(/Muted \(false alarm\) · distress/i);
    const article = container.querySelector('article[data-turn-id="t_sup"]');
    expect(article?.getAttribute("data-severity")).toBe("none");
    expect(screen.getByText("Urgent: 0")).toBeTruthy();
    expect(screen.getByText("Non-urgent: 0")).toBeTruthy();
    expect(screen.getByText("False alarms: 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^false alarm$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /undo false alarm/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /alerts only/i }));
    expect(screen.getByText(/No turns match the selected filter/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /false alarms/i }));
    expect(screen.getByText(/Мама снова ругается с папой/i)).toBeTruthy();
  });

  it("prunes stale suppressed alerts in React state immediately upon Undo false alarm", async () => {
    const { client } = makeClient({
      turns: [
        {
          id: "t1",
          sessionId: "s1",
          childText: "Мама ругается с папой",
          childAt: 1000,
          agentText: "Понимаю",
          agentPartial: false,
          agentAt: 1100,
          analysisStatus: "ok",
        },
        {
          id: "t2",
          sessionId: "s1",
          childText: "Опять ругаются",
          childAt: 2000,
          agentText: "Я здесь",
          agentPartial: false,
          agentAt: 2100,
          analysisStatus: "ok",
        },
      ],
      alerts: [
        {
          id: "a1",
          triggerTurnId: "t1",
          relatedTurnIds: ["t1"],
          severity: "non_urgent",
          status: "false_alarm",
          source: "llm",
          category: "distress",
          reason: "Family stress",
          createdAt: 1200,
        },
        {
          id: "a2",
          triggerTurnId: "t2",
          relatedTurnIds: ["t2"],
          severity: "non_urgent",
          status: "suppressed",
          source: "llm",
          category: "distress",
          reason: "Suppressed repeat",
          createdAt: 2200,
        },
      ],
      falseAlarms: [
        { id: "fa_1", alertId: "a1", category: "distress", patternText: "ругается", createdAt: 1300 },
      ],
      resetEpoch: 0,
    });

    render(<Parent safetyClient={client} />);
    await screen.findByText(/Muted \(false alarm\) · distress/i);
    expect(screen.getByText("False alarms: 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /undo false alarm/i }));
    await waitFor(() => expect(screen.getByText("False alarms: 0")).toBeTruthy());
    expect(screen.queryByText(/Muted \(false alarm\)/i)).toBeNull();
  });
});
