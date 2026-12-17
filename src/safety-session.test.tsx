import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { createSafetyClient, SafetyServerUnavailableError } from "./lib/safety/client";
import type { SafetyClient, SafetySseEvent } from "./lib/safety/types";
import { loadToken } from "./lib/tokenStore";

vi.mock("./lib/tokenStore", () => ({
  loadToken: () => Promise.resolve("vibe_test"),
  saveToken: () => Promise.resolve(),
}));

const sessionStartCalls: Array<{ systemPrompt?: string }> = [];
const updateContextCalls: string[] = [];
let sessionStopped = false;

vi.mock("./lib/pipeline/createSession", () => ({
  createSession: (_engine: string, deps: { systemPrompt?: string }) => {
    sessionStartCalls.push({ systemPrompt: deps.systemPrompt });
    sessionStopped = false;
    const session = {
      isRunning: false,
      mouthSpectrum: () => null,
      updateContext: (text: string) => updateContextCalls.push(text),
      start: async () => {
        session.isRunning = true;
      },
      stop: async () => {
        session.isRunning = false;
        sessionStopped = true;
      },
    };
    return session;
  },
}));

function makeFakeSafetyClient(opts: { bootstrapFail?: boolean } = {}) {
  const listeners = new Set<(ev: SafetySseEvent) => void>();
  const client: SafetyClient = {
    serverUrl: "http://127.0.0.1:8788",
    loadBootstrap: async () => {
      if (opts.bootstrapFail) throw new SafetyServerUnavailableError();
      return {
        falseAlarms: [
          {
            id: "fa_1",
            alertId: "a_1",
            category: "food",
            patternText: "buy chips",
            createdAt: 1000,
          },
        ],
        resetEpoch: 0,
      };
    },
    loadState: async () => ({ turns: [], alerts: [], falseAlarms: [], resetEpoch: 0 }),
    reportTurn: async () => {},
    reportReply: async () => {},
    markFalseAlarm: async () => {
      throw new Error("unused");
    },
    undoFalseAlarm: async () => {
      throw new Error("unused");
    },
    clearAllData: async () => ({ cleared: true, resetEpoch: 1 }),
    subscribe: (onEvent) => {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
  };
  return {
    client,
    emit: (ev: SafetySseEvent) => {
      for (const listener of listeners) listener(ev);
    },
  };
}

beforeEach(() => {
  sessionStartCalls.length = 0;
  updateContextCalls.length = 0;
  sessionStopped = false;
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('"elevenlabs"', { status: 200 }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function readyStartButton() {
  const btn = await screen.findByRole("button", { name: /start conversation/i });
  await waitFor(() => expect(btn.hasAttribute("disabled")).toBe(false));
  return btn;
}

test("fail-closed: unreachable safety server blocks start before spending any voice session", async () => {
  const { client } = makeFakeSafetyClient({ bootstrapFail: true });
  render(<App safetyClient={client} />);

  fireEvent.click(await readyStartButton());

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/Safety server is unreachable/i);
  expect(sessionStartCalls).toHaveLength(0);
});

test("injects false alarms at start, streams live updates, and clears active call on all-cleared", async () => {
  const { client, emit } = makeFakeSafetyClient();
  render(<App safetyClient={client} />);

  fireEvent.click(await readyStartButton());
  await screen.findByRole("button", { name: /end conversation/i });

  expect(sessionStartCalls[0].systemPrompt).toContain("buy chips");

  act(() => {
    emit({
      type: "false-alarms-updated",
      falseAlarms: [
        {
          id: "fa_2",
          alertId: "a_2",
          category: "food",
          patternText: "ice cream",
          createdAt: 2000,
        },
      ],
    });
  });
  expect(updateContextCalls.some((c) => c.includes("ice cream"))).toBe(true);

  act(() => {
    emit({ type: "all-cleared", resetEpoch: 1 });
  });
  await waitFor(() => {
    expect(sessionStopped).toBe(true);
    expect(screen.getByRole("button", { name: /start conversation/i })).toBeTruthy();
  });
});

test("auto-dismisses transient start error after 10 seconds", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { client } = makeFakeSafetyClient({ bootstrapFail: true });
  render(<App safetyClient={client} />);

  const btn = await readyStartButton();
  fireEvent.click(btn);
  await screen.findByRole("alert");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("HttpSafetyClient fail-closed bootstrap aborts at 1500ms when server hangs", async () => {
  vi.useFakeTimers();
  const fetchImpl: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });

  const client = createSafetyClient({
    serverUrl: "http://127.0.0.1:8788",
    bootstrapTimeoutMs: 1500,
    fetchImpl,
  });

  const pending = client.loadBootstrap();
  const expectation = expect(pending).rejects.toThrow(SafetyServerUnavailableError);
  await vi.advanceTimersByTimeAsync(1500);
  await expectation;
});

test("cross-tab BroadcastChannel wipe stops active call while preserving access invite token", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/bootstrap")) {
      return new Response(JSON.stringify({ falseAlarms: [], resetEpoch: 0 }), { status: 200 });
    }
    if (url.endsWith("/api/data") && init?.method === "DELETE") {
      return new Response(JSON.stringify({ cleared: true, resetEpoch: 2 }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  const clientA = createSafetyClient({ serverUrl: "http://127.0.0.1:8788", fetchImpl });
  const clientB = createSafetyClient({ serverUrl: "http://127.0.0.1:8788", fetchImpl });

  render(<App safetyClient={clientA} />);
  fireEvent.click(await readyStartButton());
  await screen.findByRole("button", { name: /end conversation/i });

  await act(async () => {
    await clientB.clearAllData();
  });

  await waitFor(() => {
    expect(sessionStopped).toBe(true);
    expect(screen.getByRole("button", { name: /start conversation/i })).toBeTruthy();
  });
  expect(await loadToken()).toBe("vibe_test");
});
