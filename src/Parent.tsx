import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createSafetyClient } from "./lib/safety/client";
import type { DialogueTurn, ParentStateSnapshot, SafetyAlert, SafetyClient } from "./lib/safety/types";
import { useAutoDismiss } from "./lib/useAutoDismiss";
import { ParentDeleteDialog } from "./ParentDeleteDialog";
import { ParentTimeline, type ParentFilter } from "./ParentTimeline";
import "./scene/tokens.css";
import "./parent.css";

function upsertById<T extends { id: string }>(items: T[], next: T): T[] {
  const index = items.findIndex((item) => item.id === next.id);
  if (index < 0) return [...items, next];
  const copy = items.slice();
  copy[index] = next;
  return copy;
}

export interface ParentProps {
  safetyClient?: SafetyClient;
  serverUrl?: string;
}

/** Live parent safety dashboard showing real-time urgent alerts, full conversation log, and data deletion. */
export function Parent({ safetyClient: externalClient, serverUrl }: ParentProps = {}) {
  const client = useMemo(
    () => externalClient ?? createSafetyClient({ serverUrl }),
    [externalClient, serverUrl],
  );

  const [snapshot, setSnapshot] = useState<ParentStateSnapshot>({
    turns: [],
    alerts: [],
    falseAlarms: [],
    resetEpoch: 0,
  });
  const [filter, setFilter] = useState<ParentFilter>("all");
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAlertId, setBusyAlertId] = useState<string | null>(null);
  const [jumpTurnId, setJumpTurnId] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const prevOnlineRef = useRef<boolean | null>(null);

  const clearNotice = useCallback(() => setNotice(null), []);
  const clearActionError = useCallback(() => setActionError(null), []);
  useAutoDismiss(notice, clearNotice);
  useAutoDismiss(actionError, clearActionError);

  const syncState = useCallback(async () => {
    try {
      const next = await client.loadState();
      setSnapshot(next);
      setServerOnline(true);
      setLoadError(null);
    } catch (e) {
      setServerOnline(false);
      setLoadError(
        e instanceof Error
          ? e.message
          : "Safety server is unreachable. Run npm run server and try again.",
      );
    }
  }, [client]);

  useEffect(() => {
    void syncState();
    const unsub = client.subscribe(
      (event) => {
        if (event.type === "turn-upserted") {
          setSnapshot((prev) => ({ ...prev, turns: upsertById<DialogueTurn>(prev.turns, event.turn) }));
        } else if (event.type === "alert-upserted") {
          setSnapshot((prev) => ({ ...prev, alerts: upsertById<SafetyAlert>(prev.alerts, event.alert) }));
        } else if (event.type === "false-alarms-updated") {
          setSnapshot((prev) => ({ ...prev, falseAlarms: event.falseAlarms }));
        } else if (event.type === "all-cleared") {
          setSnapshot({ turns: [], alerts: [], falseAlarms: [], resetEpoch: event.resetEpoch });
        }
      },
      (online) => {
        setServerOnline(online);
        if (online && prevOnlineRef.current === false) void syncState();
        prevOnlineRef.current = online;
      },
    );
    const onFocusOrVisible = () => {
      if (document.visibilityState !== "hidden") void syncState();
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      unsub();
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [client, syncState]);

  const urgentAlerts = useMemo(
    () =>
      snapshot.alerts
        .filter((a) => a.status === "active" && a.severity === "urgent")
        .sort((a, b) => b.createdAt - a.createdAt),
    [snapshot.alerts],
  );
  const nonUrgentCount = useMemo(
    () => snapshot.alerts.filter((a) => a.status === "active" && a.severity === "non_urgent").length,
    [snapshot.alerts],
  );
  const falseAlarmCount = useMemo(
    () =>
      snapshot.alerts.filter((a) => a.status === "false_alarm" || a.status === "suppressed").length,
    [snapshot.alerts],
  );
  const latestUrgent = urgentAlerts[0] ?? null;
  const turnMap = useMemo(() => new Map(snapshot.turns.map((t) => [t.id, t])), [snapshot.turns]);

  const handleMarkFalseAlarm = async (alertId: string) => {
    setBusyAlertId(alertId);
    setActionError(null);
    try {
      const res = await client.markFalseAlarm(alertId);
      setSnapshot((prev) => ({
        ...prev,
        alerts: upsertById(prev.alerts, res.alert),
        falseAlarms: res.falseAlarms,
      }));
      setNotice("Marked as false alarm. The voice agent will treat similar topics calmly.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not mark alert as false alarm.");
    } finally {
      setBusyAlertId(null);
    }
  };

  const handleUndoFalseAlarm = async (alertId: string) => {
    setBusyAlertId(alertId);
    setActionError(null);
    try {
      const res = await client.undoFalseAlarm(alertId);
      setSnapshot((prev) => ({
        ...prev,
        alerts: upsertById(prev.alerts, res.alert),
        falseAlarms: res.falseAlarms,
      }));
      setNotice("Returned alert to active safety monitoring.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not undo false-alarm mark.");
    } finally {
      setBusyAlertId(null);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await client.clearAllData();
      setSnapshot({ turns: [], alerts: [], falseAlarms: [], resetEpoch: res.resetEpoch });
      setDeleteOpen(false);
      setNotice("All child dialogue data, alerts, and false-alarm patterns were deleted.");
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : "Could not delete child data.");
    } finally {
      setDeleting(false);
    }
  };

  const statusText =
    serverOnline === null ? "connecting" : serverOnline ? "monitoring live" : "server offline";

  return (
    <main className="shell">
      <header className="masthead">
        <h1>parent safety monitor</h1>
        <p>
          Review real-time urgent child safety alerts, non-urgent flags, exact conversation
          timestamps, and agent replies, or clear all stored dialogue data.
        </p>
      </header>

      <section className="panel">
        <div className="panel-head">
          <span
            className="mode"
            data-live={serverOnline === true}
            data-offline={serverOnline === false}
          >
            {statusText}
          </span>
          <span className="spacer" />
          <a className="parent-btn" href="./">
            child view
          </a>
          <button
            type="button"
            className="parent-btn"
            data-tone="danger"
            onClick={() => {
              setDeleteError(null);
              setDeleteOpen(true);
            }}
          >
            Delete all data
          </button>
        </div>

        <div className="panel-body">
          {loadError && (
            <p className="parent-feedback" data-kind="error" role="alert">
              {loadError}
            </p>
          )}
          {actionError && (
            <p className="parent-feedback" data-kind="error" role="alert">
              {actionError}
            </p>
          )}
          {notice && (
            <p className="parent-feedback" data-kind="ok" role="status">
              {notice}
            </p>
          )}

          {latestUrgent && (
            <div className="parent-urgent-banner" role="alert">
              <div>
                <strong>URGENT SAFETY ALERT ({urgentAlerts.length})</strong>
                <p className="parent-urgent-meta">
                  “{turnMap.get(latestUrgent.triggerTurnId)?.childText ?? latestUrgent.reason}” —{" "}
                  {latestUrgent.reason}
                </p>
              </div>
              <button
                type="button"
                className="parent-btn"
                data-tone="danger"
                onClick={() => {
                  setFilter("all");
                  setJumpTurnId(latestUrgent.triggerTurnId);
                }}
              >
                Jump to alert
              </button>
            </div>
          )}

          <div className="parent-toolbar">
            <div className="parent-counts">
              <span className="parent-count-urgent">Urgent: {urgentAlerts.length}</span>
              <span className="parent-count-nonurgent">Non-urgent: {nonUrgentCount}</span>
              <span>False alarms: {falseAlarmCount}</span>
              <span>Turns: {snapshot.turns.length}</span>
            </div>
            <div className="parent-filters">
              <button
                type="button"
                className="parent-btn"
                data-active={filter === "all"}
                aria-pressed={filter === "all"}
                onClick={() => setFilter("all")}
              >
                All turns
              </button>
              <button
                type="button"
                className="parent-btn"
                data-active={filter === "alerts"}
                aria-pressed={filter === "alerts"}
                onClick={() => setFilter("alerts")}
              >
                Alerts only
              </button>
              <button
                type="button"
                className="parent-btn"
                data-active={filter === "false_alarm"}
                aria-pressed={filter === "false_alarm"}
                onClick={() => setFilter("false_alarm")}
              >
                False alarms
              </button>
            </div>
          </div>

          <ParentTimeline
            turns={snapshot.turns}
            alerts={snapshot.alerts}
            filter={filter}
            busyAlertId={busyAlertId}
            jumpTargetTurnId={jumpTurnId}
            onJumpHandled={() => setJumpTurnId(null)}
            onMarkFalseAlarm={handleMarkFalseAlarm}
            onUndoFalseAlarm={handleUndoFalseAlarm}
          />
        </div>
      </section>

      <ParentDeleteDialog
        open={deleteOpen}
        busy={deleting}
        error={deleteError}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={handleConfirmDelete}
      />
    </main>
  );
}
