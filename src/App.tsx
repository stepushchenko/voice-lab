import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EventBus } from "./lib/events";
import { createSession } from "./lib/pipeline/createSession";
import type { Engine, SessionDeps, VoiceSession } from "./lib/pipeline/session";
import { BACKUP_ENGINE_NOTICE } from "./lib/engine";
import { createTransport } from "./lib/transport";
import { loadConfig } from "./lib/config";
import type { TurnMetrics } from "./lib/types";
import { loadToken } from "./lib/tokenStore";
import { Recorder, fixtureFilename, toFixtureJson } from "./lib/recorder";
import { startFailureMessage } from "./lib/startFailureMessage";
import type { SafetyClient } from "./lib/safety/types";
import { useSafetySession } from "./lib/safety/useSafetySession";
import { useAutoDismiss } from "./lib/useAutoDismiss";
import { TokenGate } from "./TokenGate";
import { Waterfall } from "./scene/Waterfall";
import { StageBreakdown } from "./scene/StageBreakdown";
import { Transcript } from "./scene/Transcript";
import { Mouth } from "./scene/Mouth";
import "./scene/tokens.css";
import "./parent.css";

export { startFailureMessage };

export interface AppProps {
  safetyClient?: SafetyClient;
  serverUrl?: string;
}

export function App({ safetyClient, serverUrl }: AppProps = {}) {
  // The token comes from IndexedDB, i.e. asynchronously, so config lives in state.
  // The first render is offline and flips to live mode once the token is read.
  const [storedToken, setStoredToken] = useState("");
  const [tokenReady, setTokenReady] = useState(false);
  const config = useMemo(() => loadConfig(storedToken), [storedToken]);

  useEffect(() => {
    let alive = true;
    loadToken().then((t) => {
      if (!alive) return;
      setStoredToken(t);
      setTokenReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);
  const bus = useMemo(() => new EventBus(), []);
  const [error, setError] = useState<string | null>(null);
  // The waterfall scrolls a 6s window, so a finished turn vanishes from it within
  // seconds. Keeping the metrics means the result of the run stays on screen —
  // which, for a product about honest timings, is the whole point.
  const [metrics, setMetrics] = useState<TurnMetrics | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [talking, setTalking] = useState(false);
  /** A start is in flight: each one opens a paid session, so a second press must not. */
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const stopReporterRef = useRef<() => void>(() => {});
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      stopReporterRef.current();
      void sessionRef.current?.stop();
      sessionRef.current = null;
    };
  }, []);
  /** Who ended the last conversation, so the transport row can say so. */
  const [endedBy, setEndedBy] = useState<"user" | "agent" | "error" | null>(null);
  // Detection knobs, adjustable between sessions from the settings panel.

  // Fixture recording, ours and off by default: `?record` adds a control that saves the
  // conversation to a JSON file.
  const recording = useMemo(() => new URLSearchParams(location.search).has("record"), []);
  const recorder = useMemo(() => new Recorder(bus), [bus]);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  // The session is built before the save helper exists, and its `onEnded` needs to call it.
  const saveRecordingRef = useRef<(() => void) | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const clearSavedAs = useCallback(() => setSavedAs(null), []);
  useAutoDismiss(error, clearError);
  useAutoDismiss(savedAs, clearSavedAs);

  const transport = useMemo(
    () => createTransport({ workerUrl: config.workerUrl, vibeToken: config.vibeToken }),
    [config],
  );

  // The engine is set per key in the admin page and can be switched mid-session, so it
  // is asked for on load (for the notice) and again before every conversation.
  const [engine, setEngine] = useState<Engine>("elevenlabs");
  useEffect(() => {
    if (config.offline) return;
    let alive = true;
    transport
      .engine()
      .then((e) => alive && setEngine(e))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [config, transport]);

  const sessionRef = useRef<VoiceSession | null>(null);
  /** The engine the last start attempt used, so its failure is worded for that engine. */
  const engineRef = useRef<Engine>("elevenlabs");

  const handleAllCleared = useCallback(() => {
    generationRef.current += 1;
    const active = sessionRef.current;
    sessionRef.current = null;
    recorder.clear();
    recorder.stop();
    if (active?.isRunning) void active.stop();
    setTalking(false);
    setMetrics(null);
    setEndedBy(null);
    setError(null);
    setSavedAs(null);
  }, [recorder]);

  const safety = useSafetySession({
    bus,
    vibeToken: config.vibeToken,
    sessionRef,
    externalClient: safetyClient,
    serverUrl,
    onAllCleared: handleAllCleared,
    onReportError: (msg) => setError(msg),
  });
  const stopReporter = safety.stopReporter;
  stopReporterRef.current = stopReporter;

  const sessionDeps = useMemo((): SessionDeps => {
    return {
      bus,
      transport,
      onTurn: (turn) => {
        setMetrics(turn);
        recorder.addTurn(turn);
      },
      onEnded: (reason, message) => {
        stopReporter();
        setTalking(false);
        // The agent can hang up on its own, in which case the transport button is never
        // pressed — without this the recording of that conversation is simply lost.
        if (reason !== "user") saveRecordingRef.current?.();
        // The agent hanging up is a normal ending, not a failure worth an error style.
        setError(
          reason === "error"
            ? (message ?? "The conversation dropped. Start it again to keep talking.")
            : null,
        );
        setEndedBy(reason);
      },
    };
  }, [bus, transport, recorder, stopReporter]);

  // Stable across renders on purpose. The mouth's animation loop depends on this
  // callback, and handing it a fresh arrow every render used to tear the loop down
  // mid-reply and leave the character frozen with its mouth open.
  const mouthSource = useCallback(() => sessionRef.current?.mouthSpectrum() ?? null, []);

  /** Downloads the finished conversation as a fixture file. */
  const saveRecording = () => {
    const conversation = recorder.stop();
    if (!conversation) return;

    const name = fixtureFilename(conversation);
    const url = URL.createObjectURL(
      new Blob([toFixtureJson(conversation)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
    setSavedAs(name);
  };
  saveRecordingRef.current = recording ? saveRecording : null;

  const toggleConversation = async () => {
    if (startingRef.current) return;
    setError(null);
    const running = sessionRef.current;
    if (running?.isRunning) {
      stopReporter();
      await running.stop();
      setTalking(false);
      setEndedBy("user");
      if (recording) saveRecording();
      return;
    }
    startingRef.current = true;
    setStarting(true);
    const generation = ++generationRef.current;
    try {
      setEndedBy(null);
      if (recording) {
        setSavedAs(null);
        recorder.start();
      }
      // Fail-closed: load active parent false-alarm exclusions and verify safety server before spending a voice ticket.
      const bootstrap = await safety.loadBootstrap();
      if (!mountedRef.current || generation !== generationRef.current) {
        recorder.clear();
        recorder.stop();
        return;
      }
      // An old Worker without the engine route means the default engine, not a failure.
      const current = await transport.engine().catch(() => "elevenlabs" as const);
      if (!mountedRef.current || generation !== generationRef.current) {
        recorder.clear();
        recorder.stop();
        return;
      }
      setEngine(current);
      engineRef.current = current;
      const systemPrompt = safety.buildPrompt(bootstrap.falseAlarms, current);
      let session: VoiceSession | null = null;
      session = createSession(current, {
        ...sessionDeps,
        systemPrompt,
        onTurn: (turn) => {
          if (!session || sessionRef.current !== session) return;
          sessionDeps.onTurn(turn);
        },
        onEnded: (reason, message) => {
          if (!session || sessionRef.current !== session) return;
          sessionDeps.onEnded(reason, message);
        },
      });
      sessionRef.current = session;
      safety.startReporter();
      await session.start();
      // Torn down mid-start: stop() then found nothing open yet, so the session is ours to close.
      if (generation !== generationRef.current) {
        stopReporter(false);
        recorder.clear();
        recorder.stop();
        await session.stop();
        return;
      }
      setTalking(true);
      safety.syncActiveContext();
    } catch (e) {
      stopReporter();
      setError(startFailureMessage(e, engineRef.current));
      setTalking(false);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  return (
    <main className="shell">
      <header className="masthead">
        <h1>voice-lab</h1>
        <p>
          Start talking and it answers back. Every stage of the pipeline reports the
          milliseconds it actually took, and the character articulates the reply from the
          real loudness of the voice you are hearing.
        </p>
      </header>

      <section className="panel">
        <div className="panel-head">
          <span className="mode" data-live={!config.offline}>
            {config.offline ? "no token" : "live"}
          </span>
          <span className="spacer" />
          <span>window 6s</span>
          <a className="settings-toggle" href="?parent">
            parent
          </a>
          {/* With no token the gate is open anyway, so the toggle would move nothing. */}
          {!config.offline && (
            <button
              type="button"
              className="settings-toggle"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              {settingsOpen ? "close" : "settings"}
            </button>
          )}
        </div>

        {/* Without a token nothing runs, so the field is on screen, not behind the toggle. */}
        {tokenReady && (config.offline || settingsOpen) && (
          <TokenGate
            token={storedToken}
            onChange={(next) => {
              setStoredToken(next);
              setSettingsOpen(false);
            }}
          />
        )}

        <div className="panel-body">
          {engine === "deepgram" && (
            <p className="engine-notice" role="status">
              {BACKUP_ENGINE_NOTICE}
            </p>
          )}

          <div className="transport">
            <button
              className="talk"
              data-talking={talking}
              onClick={toggleConversation}
              disabled={config.offline || starting}
            >
              {talking ? "End conversation" : "Start conversation"}
            </button>
            <span className="hint">
              {config.offline
                ? "Paste the access token above to start talking."
                : talking
                  ? "Listening. Just speak; pauses end your turn."
                  : endedBy === "agent"
                    ? "The agent ended the conversation. Start again whenever you like."
                    : "Step 2 — press it, allow the microphone, then just talk."}
            </span>
          </div>

          {recording && (
            <p className="hint">
              {talking
                ? "Recording. The conversation downloads as a fixture when it ends."
                : (savedAs ?? "Fixture recording is on for this tab.")}
            </p>
          )}

          <p className={error ? "status-line parent-error-text" : "status-line"} role={error ? "alert" : undefined}>
            {error}
          </p>

          <div className="run">
            <div className="run-left" key={safety.resetEpoch}>
              <Waterfall bus={bus} />
              <Transcript bus={bus} />
            </div>
            <Mouth source={mouthSource} />
          </div>

          <StageBreakdown metrics={metrics} />
        </div>
      </section>

    </main>
  );
}
