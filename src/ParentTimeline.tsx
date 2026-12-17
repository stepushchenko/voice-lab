import { useEffect, useMemo, useRef } from "react";
import type { DialogueTurn, SafetyAlert } from "./lib/safety/types";

export type ParentFilter = "all" | "alerts" | "false_alarm";

export interface ParentTimelineProps {
  turns: DialogueTurn[];
  alerts: SafetyAlert[];
  filter: ParentFilter;
  busyAlertId: string | null;
  jumpTargetTurnId: string | null;
  onJumpHandled: () => void;
  onMarkFalseAlarm: (alertId: string) => void;
  onUndoFalseAlarm: (alertId: string) => void;
}

function formatTime(epochMs: number): string {
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function cardSeverity(alert: SafetyAlert | undefined): string {
  if (!alert || alert.status === "suppressed") return "none";
  return alert.status === "false_alarm" ? "false_alarm" : alert.severity;
}

/** Chronological timeline displaying child turns, agent replies, and highlighted safety alerts. */
export function ParentTimeline({
  turns,
  alerts,
  filter,
  busyAlertId,
  jumpTargetTurnId,
  onJumpHandled,
  onMarkFalseAlarm,
  onUndoFalseAlarm,
}: ParentTimelineProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const cardRefs = useRef(new Map<string, HTMLElement>());

  const sortedTurns = useMemo(
    () => [...turns].sort((a, b) => a.childAt - b.childAt),
    [turns],
  );
  const turnById = useMemo(
    () => new Map(sortedTurns.map((t) => [t.id, t])),
    [sortedTurns],
  );
  const alertByTriggerTurn = useMemo(
    () => new Map(alerts.map((a) => [a.triggerTurnId, a])),
    [alerts],
  );
  const contextForActiveAlertTurnIds = useMemo(() => {
    const ids = new Set<string>();
    for (const a of alerts) {
      if (a.status !== "active") continue;
      for (const relId of a.relatedTurnIds) {
        if (relId !== a.triggerTurnId) ids.add(relId);
      }
    }
    return ids;
  }, [alerts]);

  const visibleTurns = useMemo(() => {
    return sortedTurns.filter((turn) => {
      const alert = alertByTriggerTurn.get(turn.id);
      if (filter === "alerts") return Boolean(alert && alert.status === "active");
      if (filter === "false_alarm") {
        return Boolean(alert && (alert.status === "false_alarm" || alert.status === "suppressed"));
      }
      return true;
    });
  }, [sortedTurns, alertByTriggerTurn, filter]);

  useEffect(() => {
    if (!stickBottomRef.current) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleTurns.length]);

  useEffect(() => {
    if (!jumpTargetTurnId) return;
    const target = cardRefs.current.get(jumpTargetTurnId);
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    onJumpHandled();
  }, [jumpTargetTurnId, onJumpHandled]);

  if (visibleTurns.length === 0) {
    return (
      <div className="parent-empty">
        {turns.length === 0
          ? "No dialogue turns recorded yet. Urgent and non-urgent alerts appear here live."
          : "No turns match the selected filter."}
      </div>
    );
  }

  let previousSessionId = "";

  return (
    <div
      ref={scrollerRef}
      className="parent-timeline"
      onScroll={(e) => {
        const el = e.currentTarget;
        stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 64;
      }}
    >
      {visibleTurns.map((turn) => {
        const showDivider = turn.sessionId !== previousSessionId;
        previousSessionId = turn.sessionId;
        const alert = alertByTriggerTurn.get(turn.id);
        const isContextOnly = !alert && contextForActiveAlertTurnIds.has(turn.id);
        const linkedTurns =
          alert?.relatedTurnIds
            .filter((id) => id !== turn.id)
            .map((id) => turnById.get(id))
            .filter((t): t is DialogueTurn => Boolean(t)) ?? [];

        return (
          <div key={turn.id}>
            {showDivider && (
              <div className="parent-session-divider">
                Session · {formatTime(turn.childAt)}
              </div>
            )}
            <article
              ref={(node) => {
                if (node) cardRefs.current.set(turn.id, node);
                else cardRefs.current.delete(turn.id);
              }}
              className="parent-turn"
              data-severity={cardSeverity(alert)}
              data-turn-id={turn.id}
            >
              <div className="parent-turn-head">
                <span className="parent-turn-time">{formatTime(turn.childAt)}</span>
                <div className="parent-header-actions">
                  {alert && alert.status === "active" && (
                    <span className="parent-badge" data-tone={alert.severity}>
                      {alert.severity === "urgent" ? "Urgent alert" : "Non-urgent alert"} · {alert.category}
                    </span>
                  )}
                  {alert && alert.status === "false_alarm" && (
                    <span className="parent-badge" data-tone="false_alarm">
                      False alarm · {alert.category}
                    </span>
                  )}
                  {alert && alert.status === "suppressed" && (
                    <span className="parent-badge" data-tone="suppressed">
                      Muted (false alarm) · {alert.category}
                    </span>
                  )}
                  {isContextOnly && (
                    <span className="parent-badge" data-tone="context">
                      Context for alert below
                    </span>
                  )}
                  {turn.analysisStatus === "unverified" && (
                    <span className="parent-badge" data-tone="non_urgent">
                      Unverified check
                    </span>
                  )}
                </div>
              </div>

              <blockquote className="parent-quote">{turn.childText}</blockquote>

              <p className="parent-reply">
                <strong>Agent:</strong>{" "}
                {turn.agentText
                  ? `${turn.agentText}${turn.agentPartial ? " (partial reply saved)" : ""}`
                  : "Waiting for agent reply…"}
              </p>

              {alert && alert.status !== "suppressed" && (
                <div className="parent-alert-box">
                  <p className="parent-alert-reason">{alert.reason}</p>
                  {linkedTurns.length > 0 && (
                    <ul className="parent-linked-quotes">
                      {linkedTurns.map((prev) => (
                        <li key={prev.id}>
                          Earlier context ({formatTime(prev.childAt)}): “{prev.childText}”
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="parent-header-actions">
                    {alert.status === "active" ? (
                      <button
                        type="button"
                        className="parent-btn"
                        disabled={busyAlertId === alert.id}
                        onClick={() => onMarkFalseAlarm(alert.id)}
                      >
                        {busyAlertId === alert.id ? "Updating…" : "False alarm"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="parent-btn"
                        disabled={busyAlertId === alert.id}
                        onClick={() => onUndoFalseAlarm(alert.id)}
                      >
                        {busyAlertId === alert.id ? "Restoring…" : "Undo false alarm"}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </article>
          </div>
        );
      })}
    </div>
  );
}
