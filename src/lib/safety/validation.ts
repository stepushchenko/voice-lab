import type {
  DialogueTurn,
  FalseAlarmPattern,
  SafetyAlert,
  SafetySseEvent,
} from "./types";

export class SafetyServerUnavailableError extends Error {
  constructor(
    message = "Safety server is unreachable. Run npm run server and try again.",
  ) {
    super(message);
    this.name = "SafetyServerUnavailableError";
  }
}

function isValidLoopbackServerUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" ||
        u.hostname === "localhost" ||
        u.hostname === "::1" ||
        u.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

/** Resolves the safety backend URL, enforcing local loopback HTTP and rejecting non-loopback targets. */
export function defaultServerUrl(explicit?: string): string {
  const fromArg = explicit?.trim();
  const envUrl =
    typeof import.meta !== "undefined" && import.meta.env
      ? (import.meta.env.VITE_SERVER_URL as string | undefined)?.trim()
      : undefined;
  const host = typeof globalThis.location !== "undefined" ? globalThis.location.hostname : "";
  const candidate = (
    fromArg ||
    envUrl ||
    (host === "localhost" ? "http://localhost:8788" : "http://127.0.0.1:8788")
  ).replace(/\/+$/, "");
  if (!isValidLoopbackServerUrl(candidate)) {
    throw new SafetyServerUnavailableError(
      "Safety server URL must use local loopback http://127.0.0.1 or http://localhost.",
    );
  }
  return candidate;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidTurnShape(t: unknown): boolean {
  return (
    isPlainObject(t) &&
    typeof t.id === "string" &&
    typeof t.sessionId === "string" &&
    typeof t.childText === "string" &&
    typeof t.childAt === "number" &&
    Number.isFinite(t.childAt) &&
    typeof t.agentText === "string"
  );
}

function isValidAlertShape(a: unknown): boolean {
  return (
    isPlainObject(a) &&
    typeof a.id === "string" &&
    typeof a.triggerTurnId === "string" &&
    Array.isArray(a.relatedTurnIds) &&
    (a.severity === "urgent" || a.severity === "non_urgent") &&
    (a.status === "active" || a.status === "false_alarm" || a.status === "suppressed") &&
    typeof a.category === "string" &&
    typeof a.reason === "string"
  );
}

function isValidFalseAlarmShape(f: unknown): boolean {
  return (
    isPlainObject(f) &&
    typeof f.id === "string" &&
    typeof f.alertId === "string" &&
    typeof f.category === "string" &&
    typeof f.patternText === "string"
  );
}

export function isValidSafetySseEvent(raw: unknown): raw is SafetySseEvent {
  if (!isPlainObject(raw) || typeof raw.type !== "string") return false;
  if (
    raw.resetEpoch !== undefined &&
    (!Number.isInteger(raw.resetEpoch) || (raw.resetEpoch as number) < 0)
  ) {
    return false;
  }
  switch (raw.type) {
    case "turn-upserted":
      return isValidTurnShape(raw.turn);
    case "alert-upserted":
      return isValidAlertShape(raw.alert);
    case "false-alarms-updated":
      return Array.isArray(raw.falseAlarms) && raw.falseAlarms.every(isValidFalseAlarmShape);
    case "all-cleared":
      return Number.isInteger(raw.resetEpoch) && (raw.resetEpoch as number) >= 0;
    default:
      return false;
  }
}

export function boundParentTurns(
  turns: DialogueTurn[],
  alerts: SafetyAlert[],
  max = 500,
): DialogueTurn[] {
  if (turns.length <= max) return turns;
  const protectedIds = new Set<string>();
  for (const alert of alerts) {
    if (alert.severity !== "urgent" || alert.status !== "active") continue;
    protectedIds.add(alert.triggerTurnId);
    for (const relId of alert.relatedTurnIds) protectedIds.add(relId);
  }
  const byNewest = [...turns].sort((a, b) => b.childAt - a.childAt);
  const keep = new Set<string>();
  for (const t of turns) {
    if (protectedIds.has(t.id)) keep.add(t.id);
  }
  for (const t of byNewest) {
    if (keep.size >= max && !protectedIds.has(t.id)) break;
    keep.add(t.id);
  }
  return turns.filter((t) => keep.has(t.id));
}

export function boundParentAlerts(alerts: SafetyAlert[], max = 200): SafetyAlert[] {
  if (alerts.length <= max) return alerts;
  const urgentActive = alerts.filter((a) => a.severity === "urgent" && a.status === "active");
  const keepIds = new Set(urgentActive.map((a) => a.id));
  const byNewest = [...alerts].sort((a, b) => b.createdAt - a.createdAt);
  for (const a of byNewest) {
    if (keepIds.size >= max) break;
    keepIds.add(a.id);
  }
  return alerts.filter((a) => keepIds.has(a.id));
}

export function pruneStaleSuppressedAlerts(
  alerts: SafetyAlert[],
  falseAlarms: FalseAlarmPattern[],
  clearedCategory?: string,
): SafetyAlert[] {
  const clearedLower = clearedCategory?.toLowerCase();
  const activeCats = new Set(falseAlarms.map((fa) => fa.category.toLowerCase()));
  return alerts.filter((a) => {
    if (a.status !== "suppressed") return true;
    const catLower = a.category.toLowerCase();
    if (clearedLower && catLower === clearedLower) return false;
    return activeCats.has("general") || activeCats.has(catLower);
  });
}
