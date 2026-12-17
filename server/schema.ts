import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AlertSeverity,
  AlertSource,
  AlertStatus,
  DialogueTurn,
  FalseAlarmPattern,
  SafetyAlert,
  TurnAnalysisStatus,
} from "./types.ts";

export interface TurnRow {
  id: string;
  session_id: string;
  child_text: string;
  child_at: number;
  agent_text: string;
  agent_partial: number;
  agent_at: number | null;
  analysis_status: string;
}

export interface AlertRow {
  id: string;
  trigger_turn_id: string;
  related_turn_ids_json: string;
  severity: string;
  status: string;
  source: string;
  category: string;
  reason: string;
  created_at: number;
}

export interface FalseAlarmRow {
  id: string;
  alert_id: string;
  category: string;
  pattern_text: string;
  created_at: number;
}

export const DB_PATHS = new WeakMap<DatabaseSync, string>();

/** Restricts SQLite database and WAL/SHM sidecar permissions to owner-only read/write (0600). */
export function restrictDbFileModes(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    try {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    } catch {
      // Best effort on filesystems without POSIX chmod support.
    }
  }
}

export function openSafetyDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort on filesystems without POSIX chmod support.
    }
  }
  const db = new DatabaseSync(dbPath);
  DB_PATHS.set(db, dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      val INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      child_text TEXT NOT NULL,
      child_at INTEGER NOT NULL,
      agent_text TEXT NOT NULL DEFAULT '',
      agent_partial INTEGER NOT NULL DEFAULT 1,
      agent_at INTEGER,
      analysis_status TEXT NOT NULL DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      trigger_turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      related_turn_ids_json TEXT NOT NULL,
      severity TEXT NOT NULL,
      status TEXT NOT NULL,
      source TEXT NOT NULL,
      category TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS false_alarms (
      id TEXT PRIMARY KEY,
      alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      pattern_text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_turns_child_at ON turns(child_at);
    CREATE INDEX IF NOT EXISTS idx_alerts_created_at ON alerts(created_at);
    CREATE INDEX IF NOT EXISTS idx_alerts_trigger_turn ON alerts(trigger_turn_id);
  `);
  db.prepare("INSERT OR IGNORE INTO meta (key, val) VALUES ('reset_epoch', 0)").run();
  db.prepare("INSERT OR IGNORE INTO meta (key, val) VALUES ('false_alarm_epoch', 0)").run();
  restrictDbFileModes(dbPath);
  return db;
}

export function mapTurn(row: TurnRow): DialogueTurn {
  return {
    id: row.id,
    sessionId: row.session_id,
    childText: row.child_text,
    childAt: row.child_at,
    agentText: row.agent_text,
    agentPartial: row.agent_partial === 1,
    agentAt: row.agent_at,
    analysisStatus: row.analysis_status as TurnAnalysisStatus,
  };
}

export function mapAlert(row: AlertRow): SafetyAlert {
  let relatedTurnIds: string[] = [row.trigger_turn_id];
  try {
    const parsed = JSON.parse(row.related_turn_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      relatedTurnIds = parsed.filter((id): id is string => typeof id === "string");
    }
  } catch {
    // Keep triggerTurnId fallback.
  }
  return {
    id: row.id,
    triggerTurnId: row.trigger_turn_id,
    relatedTurnIds,
    severity: row.severity as AlertSeverity,
    status: row.status as AlertStatus,
    source: row.source as AlertSource,
    category: row.category,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

export function mapFalseAlarm(row: FalseAlarmRow): FalseAlarmPattern {
  return {
    id: row.id,
    alertId: row.alert_id,
    category: row.category,
    patternText: row.pattern_text,
    createdAt: row.created_at,
  };
}
