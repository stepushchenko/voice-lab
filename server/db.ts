import type { DatabaseSync } from "node:sqlite";
import {
  mapAlert,
  mapFalseAlarm,
  mapTurn,
  openSafetyDatabase,
  type AlertRow,
  type FalseAlarmRow,
  type TurnRow,
} from "./schema.ts";
import {
  CONTEXT_WINDOW_MS,
  CONTEXT_WINDOW_TURNS,
  MAX_FALSE_ALARMS,
  MAX_FALSE_ALARM_CHARS,
  MAX_STORED_ALERTS,
  MAX_STORED_TURNS,
  stripFenceTokens,
  type BootstrapPayload,
  type DialogueTurn,
  type FalseAlarmPattern,
  type ParentStateSnapshot,
  type ReplyInputPayload,
  type SafetyAlert,
  type TurnAnalysisStatus,
  type TurnInputPayload,
  type WindowTurnContext,
} from "./types.ts";

export { openSafetyDatabase };

export class SafetyRepository {
  private db: DatabaseSync;
  private earlyReplies = new Map<string, ReplyInputPayload>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  getResetEpoch(): number {
    const row = this.db.prepare("SELECT val FROM meta WHERE key = 'reset_epoch'").get() as
      | { val: number }
      | undefined;
    return row?.val ?? 0;
  }

  getTurn(turnId: string): DialogueTurn | null {
    const row = this.db.prepare("SELECT * FROM turns WHERE id = ?").get(turnId) as
      | TurnRow
      | undefined;
    return row ? mapTurn(row) : null;
  }

  upsertTurn(input: TurnInputPayload): { turn: DialogueTurn; isNew: boolean } {
    const existing = this.getTurn(input.turnId);
    const early = this.earlyReplies.get(input.turnId);
    this.earlyReplies.delete(input.turnId);

    this.db.prepare("INSERT OR IGNORE INTO sessions (id, started_at) VALUES (?, ?)").run(
      input.sessionId,
      input.childAt,
    );
    this.db.prepare(
      `INSERT INTO turns (id, session_id, child_text, child_at, agent_text, agent_partial, agent_at, analysis_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
       ON CONFLICT(id) DO UPDATE SET child_text = excluded.child_text`,
    ).run(
      input.turnId,
      input.sessionId,
      input.childText,
      input.childAt,
      early ? early.agentText : "",
      early ? (early.partial ? 1 : 0) : 1,
      early ? early.agentAt : null,
    );

    this.pruneTurns();
    return { turn: this.getTurn(input.turnId)!, isNew: !existing };
  }

  attachAgentReply(turnId: string, reply: ReplyInputPayload): DialogueTurn | null {
    const row = this.db.prepare("SELECT * FROM turns WHERE id = ?").get(turnId) as
      | TurnRow
      | undefined;
    if (!row) {
      const prevEarly = this.earlyReplies.get(turnId);
      if (prevEarly && !prevEarly.partial && reply.partial) return null;
      if (this.earlyReplies.size >= 32) {
        const oldestKey = this.earlyReplies.keys().next().value;
        if (oldestKey) this.earlyReplies.delete(oldestKey);
      }
      this.earlyReplies.set(turnId, reply);
      return null;
    }

    // Never overwrite a finalized reply with an older delayed partial chunk.
    if (row.agent_partial === 0 && reply.partial) {
      return mapTurn(row);
    }

    this.db.prepare(
      "UPDATE turns SET agent_text = ?, agent_partial = ?, agent_at = ? WHERE id = ?",
    ).run(reply.agentText, reply.partial ? 1 : 0, reply.agentAt, turnId);
    return this.getTurn(turnId);
  }

  getRecentContextWindow(excludeTurnId: string, now = Date.now()): WindowTurnContext[] {
    const cutoff = now - CONTEXT_WINDOW_MS;
    const rows = this.db
      .prepare(
        `SELECT * FROM turns WHERE id != ? AND child_at >= ?
         ORDER BY child_at DESC, rowid DESC LIMIT ?`,
      )
      .all(excludeTurnId, cutoff, CONTEXT_WINDOW_TURNS - 1) as unknown as TurnRow[];

    const alertStmt = this.db.prepare(
      "SELECT * FROM alerts WHERE trigger_turn_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    );
    return rows.reverse().map((row) => {
      const alertRow = alertStmt.get(row.id) as AlertRow | undefined;
      return { turn: mapTurn(row), alert: alertRow ? mapAlert(alertRow) : null };
    });
  }

  setTurnAnalysisStatus(
    turnId: string,
    status: TurnAnalysisStatus,
    expectedEpoch: number,
  ): DialogueTurn | null {
    if (this.getResetEpoch() !== expectedEpoch) return null;
    this.db.prepare("UPDATE turns SET analysis_status = ? WHERE id = ?").run(status, turnId);
    return this.getTurn(turnId);
  }

  saveAlert(
    alert: Omit<SafetyAlert, "id"> & { id: string },
    expectedEpoch: number,
  ): SafetyAlert | null {
    if (this.getResetEpoch() !== expectedEpoch) return null;
    const turnExists = this.getTurn(alert.triggerTurnId);
    if (!turnExists) return null;

    this.db.prepare(
      `INSERT OR REPLACE INTO alerts
       (id, trigger_turn_id, related_turn_ids_json, severity, status, source, category, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      alert.id,
      alert.triggerTurnId,
      JSON.stringify(alert.relatedTurnIds),
      alert.severity,
      alert.status,
      alert.source,
      alert.category,
      alert.reason,
      alert.createdAt,
    );
    this.pruneAlerts();
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(alert.id) as
      | AlertRow
      | undefined;
    return row ? mapAlert(row) : null;
  }

  markFalseAlarm(
    alertId: string,
    now = Date.now(),
  ): { alert: SafetyAlert; falseAlarms: FalseAlarmPattern[] } | null {
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(alertId) as
      | AlertRow
      | undefined;
    if (!row) return null;
    const turn = this.getTurn(row.trigger_turn_id);
    const cleanQuote = stripFenceTokens(turn?.childText || "", 400);
    const tailQuote = cleanQuote.length > 80 ? cleanQuote.slice(-80).trim() : cleanQuote;
    const cleanReason = stripFenceTokens(row.reason, 80);
    const combined = cleanReason && tailQuote ? `${cleanReason} (${tailQuote})` : cleanReason || tailQuote;
    const patternText = stripFenceTokens(combined, MAX_FALSE_ALARM_CHARS);
    const faId = `fa_${alertId}`;

    this.db.prepare("UPDATE alerts SET status = 'false_alarm' WHERE id = ?").run(alertId);
    this.db.prepare(
      `INSERT OR REPLACE INTO false_alarms (id, alert_id, category, pattern_text, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(faId, alertId, row.category, patternText || row.category, now);
    this.pruneFalseAlarms();

    const updated = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(alertId) as unknown as AlertRow;
    return { alert: mapAlert(updated), falseAlarms: this.listFalseAlarms() };
  }

  undoFalseAlarm(alertId: string): { alert: SafetyAlert; falseAlarms: FalseAlarmPattern[] } | null {
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(alertId) as
      | AlertRow
      | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE alerts SET status = 'active' WHERE id = ?").run(alertId);
    this.db.prepare("DELETE FROM false_alarms WHERE alert_id = ?").run(alertId);

    const updated = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(alertId) as unknown as AlertRow;
    return { alert: mapAlert(updated), falseAlarms: this.listFalseAlarms() };
  }

  listFalseAlarms(): FalseAlarmPattern[] {
    const rows = this.db
      .prepare("SELECT * FROM false_alarms ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(MAX_FALSE_ALARMS) as unknown as FalseAlarmRow[];
    return rows.map(mapFalseAlarm);
  }

  getBootstrap(): BootstrapPayload {
    return {
      falseAlarms: this.listFalseAlarms(),
      resetEpoch: this.getResetEpoch(),
    };
  }

  getState(): ParentStateSnapshot {
    const turns = (
      this.db
        .prepare("SELECT * FROM turns ORDER BY child_at ASC, rowid ASC LIMIT ?")
        .all(MAX_STORED_TURNS) as unknown as TurnRow[]
    ).map(mapTurn);
    const alerts = (
      this.db
        .prepare("SELECT * FROM alerts ORDER BY created_at DESC, rowid DESC LIMIT ?")
        .all(MAX_STORED_ALERTS) as unknown as AlertRow[]
    ).map(mapAlert);
    return {
      turns,
      alerts,
      falseAlarms: this.listFalseAlarms(),
      resetEpoch: this.getResetEpoch(),
    };
  }

  clearAll(): number {
    this.earlyReplies.clear();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE meta SET val = val + 1 WHERE key = 'reset_epoch'").run();
      this.db.prepare("DELETE FROM false_alarms").run();
      this.db.prepare("DELETE FROM alerts").run();
      this.db.prepare("DELETE FROM turns").run();
      this.db.prepare("DELETE FROM sessions").run();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getResetEpoch();
  }

  private pruneTurns(): void {
    this.db.prepare(
      `DELETE FROM turns WHERE id NOT IN (
         SELECT id FROM turns ORDER BY child_at DESC, rowid DESC LIMIT ?
       ) AND id NOT IN (
         SELECT trigger_turn_id FROM alerts WHERE severity = 'urgent' AND status = 'active'
       )`,
    ).run(MAX_STORED_TURNS);
  }

  private pruneAlerts(): void {
    this.db.prepare(
      `DELETE FROM alerts WHERE NOT (severity = 'urgent' AND status = 'active')
       AND id NOT IN (
         SELECT id FROM alerts ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
    ).run(MAX_STORED_ALERTS);
  }

  private pruneFalseAlarms(): void {
    this.db.prepare(
      `DELETE FROM false_alarms WHERE id NOT IN (
         SELECT id FROM false_alarms ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
    ).run(MAX_FALSE_ALARMS);
  }
}
