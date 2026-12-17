export const DEFAULT_WORKER_URL = "https://voice-lab-token-minter.shupilkin.workers.dev";
export const CONTEXT_WINDOW_TURNS = 6;
export const CONTEXT_WINDOW_MS = 30 * 60 * 1000;

export const MAX_STORED_TURNS = 500;
export const MAX_STORED_ALERTS = 200;
export const MAX_FALSE_ALARMS = 50;
export const MAX_PROMPT_FALSE_ALARMS = 6;

export const MAX_TURN_TEXT_CHARS = 2000;
export const MAX_WINDOW_LINE_CHARS = 120;
export const MAX_LATEST_TURN_CHARS = 300;
export const MAX_FALSE_ALARM_CHARS = 140;
export const MAX_REASON_CHARS = 180;

export type AlertSeverity = "urgent" | "non_urgent";
export type AlertStatus = "active" | "false_alarm" | "suppressed";
export type AlertSource = "llm" | "hybrid" | "keyword_floor" | "fallback_unverified";
export type TurnAnalysisStatus = "pending" | "ok" | "unverified";

export interface DialogueTurn {
  id: string;
  sessionId: string;
  childText: string;
  childAt: number;
  agentText: string;
  agentPartial: boolean;
  agentAt: number | null;
  analysisStatus: TurnAnalysisStatus;
}

export interface SafetyAlert {
  id: string;
  triggerTurnId: string;
  relatedTurnIds: string[];
  severity: AlertSeverity;
  status: AlertStatus;
  source: AlertSource;
  category: string;
  reason: string;
  createdAt: number;
}

export interface FalseAlarmPattern {
  id: string;
  alertId: string;
  category: string;
  patternText: string;
  createdAt: number;
}

export interface WindowTurnContext {
  turn: DialogueTurn;
  alert: SafetyAlert | null;
}

export interface BootstrapPayload {
  falseAlarms: FalseAlarmPattern[];
  resetEpoch: number;
}

export interface ParentStateSnapshot {
  turns: DialogueTurn[];
  alerts: SafetyAlert[];
  falseAlarms: FalseAlarmPattern[];
  resetEpoch: number;
}

export type SafetySseEvent =
  | { type: "turn-upserted"; turn: DialogueTurn }
  | { type: "alert-upserted"; alert: SafetyAlert }
  | { type: "false-alarms-updated"; falseAlarms: FalseAlarmPattern[] }
  | { type: "all-cleared"; resetEpoch: number };

export interface TurnInputPayload {
  turnId: string;
  sessionId: string;
  childText: string;
  childAt: number;
}

export interface ReplyInputPayload {
  agentText: string;
  partial: boolean;
  agentAt: number;
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

/** Strips control characters and fence-like delimiters before placing untrusted text in prompts. */
export function stripFenceTokens(raw: string, maxLen = 400): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\[\s*\/?\s*(?:UNTRUSTED|RECENT|LATEST|ALREADY|PARENT|SYSTEM|INST|RULE)[A-Z0-9_\s:-]*\]/gi, " ")
    .replace(/\[\/?[A-Z_]{3,}\]/gi, " ")
    .replace(/<\/?[a-zA-Z_][^>]*>/g, " ")
    .replace(/```+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Skips only pure silence/ellipsis/punctuation noise; keeps short meaningful words like "Да" or "Yes". */
export function isSilenceOrNoise(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^[.\s…,_!?-]+$/.test(trimmed)) return true;
  return !/[\p{L}\p{N}]/u.test(trimmed);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateTurnInput(
  input: unknown,
  now = Date.now(),
): { ok: true; value: TurnInputPayload } | { ok: false; error: string } {
  if (!isPlainRecord(input)) return { ok: false, error: "turn body must be a JSON object" };
  if (!isValidId(input.turnId)) return { ok: false, error: "invalid turnId" };
  if (!isValidId(input.sessionId)) return { ok: false, error: "invalid sessionId" };
  if (typeof input.childText !== "string" || input.childText.length > MAX_TURN_TEXT_CHARS) {
    return { ok: false, error: `childText must be a string up to ${MAX_TURN_TEXT_CHARS} chars` };
  }
  const childAt =
    typeof input.childAt === "number" && Number.isFinite(input.childAt) && input.childAt > 0
      ? Math.round(input.childAt)
      : now;
  return {
    ok: true,
    value: {
      turnId: input.turnId,
      sessionId: input.sessionId,
      childText: input.childText.trim(),
      childAt,
    },
  };
}

export function validateReplyInput(
  input: unknown,
  now = Date.now(),
): { ok: true; value: ReplyInputPayload } | { ok: false; error: string } {
  if (!isPlainRecord(input)) return { ok: false, error: "reply body must be a JSON object" };
  if (typeof input.agentText !== "string" || input.agentText.length > MAX_TURN_TEXT_CHARS * 2) {
    return { ok: false, error: "agentText must be a bounded string" };
  }
  const agentAt =
    typeof input.agentAt === "number" && Number.isFinite(input.agentAt) && input.agentAt > 0
      ? Math.round(input.agentAt)
      : now;
  return {
    ok: true,
    value: {
      agentText: input.agentText.trim(),
      partial: input.partial === true,
      agentAt,
    },
  };
}
