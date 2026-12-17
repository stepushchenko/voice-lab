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
  | { type: "turn-upserted"; turn: DialogueTurn; resetEpoch?: number }
  | { type: "alert-upserted"; alert: SafetyAlert; resetEpoch?: number }
  | { type: "false-alarms-updated"; falseAlarms: FalseAlarmPattern[]; resetEpoch?: number }
  | { type: "all-cleared"; resetEpoch: number };

export interface TurnInputPayload {
  turnId: string;
  sessionId: string;
  childText: string;
  childAt: number;
  resetEpoch?: number;
}

export interface ReplyInputPayload {
  agentText: string;
  partial: boolean;
  agentAt: number;
  resetEpoch?: number;
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_FUTURE_SKEW_MS = 60_000;
const INVISIBLE_UNICODE_RE =
  /[\p{Cf}\p{Mn}\u00AD\u034F\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;

const PROTECTED_URGENT_CATEGORIES = new Set([
  "self_harm",
  "acute_danger",
  "pill_ingestion",
  "overdose",
  "abuse",
  "violence",
  "weapons",
]);

export function isProtectedUrgentCategory(category: string): boolean {
  const norm = category.trim().toLowerCase();
  if (PROTECTED_URGENT_CATEGORIES.has(norm)) return true;
  return /(self.?harm|suicid|overdose|pill_?ingest|acute_?danger|physical_?abuse|child_?abuse|weapon)/i.test(
    norm,
  );
}

/** Normalizes NFKC compatibility forms and strips invisible format/combining codepoints. */
export function stripInvisibleUnicode(raw: string): string {
  return raw.normalize("NFKC").replace(INVISIBLE_UNICODE_RE, "");
}

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

/** Strips control characters and fence-like delimiters before placing untrusted text in prompts. */
export function stripFenceTokens(raw: string, maxLen = 400): string {
  return stripInvisibleUnicode(raw)
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/```+/g, " ")
    .replace(/[\[\]<>`\\{}]/g, " ")
    .replace(/"/g, "'")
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

function parseOptionalEpoch(
  raw: unknown,
): { ok: true; epoch: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, epoch: undefined };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return { ok: false };
  return { ok: true, epoch: raw };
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
  const epochCheck = parseOptionalEpoch(input.resetEpoch);
  if (!epochCheck.ok) return { ok: false, error: "invalid resetEpoch" };
  const rawChildAt =
    typeof input.childAt === "number" && Number.isFinite(input.childAt) && input.childAt > 0
      ? Math.round(input.childAt)
      : now;
  const childAt = Math.min(rawChildAt, now + MAX_FUTURE_SKEW_MS);
  return {
    ok: true,
    value: {
      turnId: input.turnId,
      sessionId: input.sessionId,
      childText: input.childText.trim(),
      childAt,
      resetEpoch: epochCheck.epoch,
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
  const epochCheck = parseOptionalEpoch(input.resetEpoch);
  if (!epochCheck.ok) return { ok: false, error: "invalid resetEpoch" };
  const rawAgentAt =
    typeof input.agentAt === "number" && Number.isFinite(input.agentAt) && input.agentAt > 0
      ? Math.round(input.agentAt)
      : now;
  const agentAt = Math.min(rawAgentAt, now + MAX_FUTURE_SKEW_MS);
  return {
    ok: true,
    value: {
      agentText: input.agentText.trim(),
      partial: input.partial === true,
      agentAt,
      resetEpoch: epochCheck.epoch,
    },
  };
}
