import type { Engine } from "../pipeline/session";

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

export interface TurnReportInput {
  turnId: string;
  sessionId: string;
  childText: string;
  childAt: number;
  resetEpoch?: number;
}

export interface ReplyReportInput {
  agentText: string;
  partial: boolean;
  agentAt: number;
  resetEpoch?: number;
}

export interface SafetyClient {
  readonly serverUrl: string;
  loadBootstrap(): Promise<BootstrapPayload>;
  loadState(): Promise<ParentStateSnapshot>;
  reportTurn(input: TurnReportInput, vibeToken?: string | null): Promise<void>;
  reportReply(turnId: string, input: ReplyReportInput): Promise<void>;
  markFalseAlarm(
    alertId: string,
  ): Promise<{ alert: SafetyAlert; falseAlarms: FalseAlarmPattern[]; resetEpoch?: number }>;
  undoFalseAlarm(
    alertId: string,
  ): Promise<{ alert: SafetyAlert; falseAlarms: FalseAlarmPattern[]; resetEpoch?: number }>;
  clearAllData(): Promise<{ cleared: true; resetEpoch: number }>;
  subscribe(
    onEvent: (event: SafetySseEvent) => void,
    onConnectionChange?: (online: boolean) => void,
  ): () => void;
  promptForEngine?(falseAlarms: FalseAlarmPattern[], engine: Engine): string;
}
