import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EventBus } from "../events";
import type { Engine, VoiceSession } from "../pipeline/session";
import { createSafetyClient } from "./client";
import { buildFalseAlarmContextDelta, buildSafetySystemPrompt } from "./prompt";
import { SafetyTurnReporter } from "./turnReporter";
import type { FalseAlarmPattern, SafetyClient } from "./types";

interface UseSafetySessionArgs {
  bus: EventBus;
  vibeToken: string | null;
  sessionRef: React.RefObject<VoiceSession | null>;
  externalClient?: SafetyClient;
  serverUrl?: string;
  onAllCleared: () => void;
  onReportError?: (message: string) => void;
}

interface SafetySessionHandle {
  resetEpoch: number;
  loadBootstrap: () => Promise<{ falseAlarms: FalseAlarmPattern[]; resetEpoch: number }>;
  buildPrompt: (falseAlarms: FalseAlarmPattern[], engine: Engine) => string;
  startReporter: () => void;
  stopReporter: (flushPending?: boolean) => void;
  syncActiveContext: () => void;
}

/** Coordinates child safety reporting, false-alarm live context updates, and parent wipe events. */
export function useSafetySession({
  bus,
  vibeToken,
  sessionRef,
  externalClient,
  serverUrl,
  onAllCleared,
  onReportError,
}: UseSafetySessionArgs): SafetySessionHandle {
  const client = useMemo(
    () => externalClient ?? createSafetyClient({ serverUrl }),
    [externalClient, serverUrl],
  );
  const [resetEpoch, setResetEpoch] = useState(0);
  const resetEpochRef = useRef(0);
  const wasOfflineRef = useRef(false);

  const tokenRef = useRef(vibeToken);
  tokenRef.current = vibeToken;
  const onAllClearedRef = useRef(onAllCleared);
  onAllClearedRef.current = onAllCleared;
  const onReportErrorRef = useRef(onReportError);
  onReportErrorRef.current = onReportError;
  const lastAppliedFalseAlarmsRef = useRef<string | null>(null);
  const pendingDeltaRef = useRef<string | null>(null);

  const reporterRef = useRef<SafetyTurnReporter | null>(null);
  if (!reporterRef.current) {
    reporterRef.current = new SafetyTurnReporter({
      bus,
      reportTurn: (input) => client.reportTurn(input, tokenRef.current),
      reportReply: (turnId, input) => client.reportReply(turnId, input),
      getResetEpoch: () => resetEpochRef.current,
      onReportError: (err) =>
        onReportErrorRef.current?.(
          err instanceof Error
            ? err.message
            : "Safety server failed while monitoring conversation.",
        ),
    });
  }

  const applyContextDelta = useCallback(
    (delta: string) => {
      pendingDeltaRef.current = delta;
      if (delta === lastAppliedFalseAlarmsRef.current) return;
      const active = sessionRef.current;
      if (active?.isRunning && active.updateContext) {
        active.updateContext(delta);
        lastAppliedFalseAlarmsRef.current = delta;
        pendingDeltaRef.current = null;
      }
    },
    [sessionRef],
  );

  const triggerCleared = useCallback((nextEpoch: number) => {
    const resolvedEpoch = nextEpoch > 0 ? nextEpoch : resetEpochRef.current + 1;
    resetEpochRef.current = Math.max(resetEpochRef.current, resolvedEpoch);
    lastAppliedFalseAlarmsRef.current = null;
    pendingDeltaRef.current = null;
    reporterRef.current?.resetMemory();
    reporterRef.current?.stop(false);
    setResetEpoch((prev) => Math.max(prev, resolvedEpoch));
    onAllClearedRef.current();
  }, []);

  useEffect(() => {
    const unsub = client.subscribe(
      (event) => {
        if (event.type === "false-alarms-updated") {
          if (typeof event.resetEpoch === "number" && event.resetEpoch < resetEpochRef.current) {
            return;
          }
          applyContextDelta(buildFalseAlarmContextDelta(event.falseAlarms));
        } else if (event.type === "all-cleared") {
          if (event.resetEpoch > 0 && event.resetEpoch <= resetEpochRef.current) return;
          triggerCleared(event.resetEpoch);
        }
      },
      (online) => {
        if (!online) {
          wasOfflineRef.current = true;
          return;
        }
        if (!wasOfflineRef.current) return;
        wasOfflineRef.current = false;
        void client
          .loadBootstrap()
          .then((payload) => {
            if (payload.resetEpoch > resetEpochRef.current) {
              triggerCleared(payload.resetEpoch);
              return;
            }
            applyContextDelta(buildFalseAlarmContextDelta(payload.falseAlarms));
          })
          .catch(() => undefined);
      },
    );
    return () => {
      unsub();
    };
  }, [applyContextDelta, client, triggerCleared]);

  const loadBootstrap = useCallback(async () => {
    const payload = await client.loadBootstrap();
    resetEpochRef.current = Math.max(resetEpochRef.current, payload.resetEpoch);
    setResetEpoch((prev) => Math.max(prev, payload.resetEpoch));
    lastAppliedFalseAlarmsRef.current = buildFalseAlarmContextDelta(payload.falseAlarms);
    pendingDeltaRef.current = null;
    return payload;
  }, [client]);

  const syncActiveContext = useCallback(() => {
    if (pendingDeltaRef.current) applyContextDelta(pendingDeltaRef.current);
  }, [applyContextDelta]);

  const buildPrompt = useCallback(
    (falseAlarms: FalseAlarmPattern[], engine: Engine) =>
      client.promptForEngine
        ? client.promptForEngine(falseAlarms, engine)
        : buildSafetySystemPrompt(falseAlarms, engine),
    [client],
  );

  const startReporter = useCallback(() => {
    reporterRef.current?.start();
  }, []);

  const stopReporter = useCallback((flushPending = true) => {
    reporterRef.current?.stop(flushPending);
  }, []);

  return {
    resetEpoch,
    loadBootstrap,
    buildPrompt,
    startReporter,
    stopReporter,
    syncActiveContext,
  };
}
