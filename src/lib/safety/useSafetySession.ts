import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EventBus } from "../events";
import type { Engine, VoiceSession } from "../pipeline/session";
import { createSafetyClient } from "./client";
import { buildFalseAlarmContextDelta, buildSafetySystemPrompt } from "./prompt";
import { SafetyTurnReporter } from "./turnReporter";
import type { FalseAlarmPattern, SafetyClient } from "./types";

export interface UseSafetySessionArgs {
  bus: EventBus;
  vibeToken: string | null;
  sessionRef: React.RefObject<VoiceSession | null>;
  externalClient?: SafetyClient;
  serverUrl?: string;
  onAllCleared: () => void;
}

export interface SafetySessionHandle {
  resetEpoch: number;
  loadBootstrap: () => Promise<{ falseAlarms: FalseAlarmPattern[]; resetEpoch: number }>;
  buildPrompt: (falseAlarms: FalseAlarmPattern[], engine: Engine) => string;
  startReporter: () => void;
  stopReporter: () => void;
}

/** Coordinates child safety reporting, false-alarm live context updates, and parent wipe events. */
export function useSafetySession({
  bus,
  vibeToken,
  sessionRef,
  externalClient,
  serverUrl,
  onAllCleared,
}: UseSafetySessionArgs): SafetySessionHandle {
  const client = useMemo(
    () => externalClient ?? createSafetyClient({ serverUrl }),
    [externalClient, serverUrl],
  );
  const [resetEpoch, setResetEpoch] = useState(0);

  const tokenRef = useRef(vibeToken);
  tokenRef.current = vibeToken;
  const onAllClearedRef = useRef(onAllCleared);
  onAllClearedRef.current = onAllCleared;
  const lastAppliedFalseAlarmsRef = useRef<string | null>(null);

  const reporterRef = useRef<SafetyTurnReporter | null>(null);
  if (!reporterRef.current) {
    reporterRef.current = new SafetyTurnReporter({
      bus,
      reportTurn: (input) => client.reportTurn(input, tokenRef.current),
      reportReply: (turnId, input) => client.reportReply(turnId, input),
    });
  }

  useEffect(() => {
    const unsub = client.subscribe((event) => {
      if (event.type === "false-alarms-updated") {
        const delta = buildFalseAlarmContextDelta(event.falseAlarms);
        if (delta !== lastAppliedFalseAlarmsRef.current) {
          lastAppliedFalseAlarmsRef.current = delta;
          sessionRef.current?.updateContext?.(delta);
        }
      } else if (event.type === "all-cleared") {
        lastAppliedFalseAlarmsRef.current = null;
        reporterRef.current?.stop();
        reporterRef.current?.resetMemory();
        setResetEpoch((prev) => Math.max(prev + 1, event.resetEpoch || prev + 1));
        onAllClearedRef.current();
      }
    });
    return () => {
      unsub();
    };
  }, [client, sessionRef]);

  const loadBootstrap = useCallback(async () => {
    const payload = await client.loadBootstrap();
    lastAppliedFalseAlarmsRef.current = buildFalseAlarmContextDelta(payload.falseAlarms);
    return payload;
  }, [client]);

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

  const stopReporter = useCallback(() => {
    reporterRef.current?.stop();
  }, []);

  return {
    resetEpoch,
    loadBootstrap,
    buildPrompt,
    startReporter,
    stopReporter,
  };
}
