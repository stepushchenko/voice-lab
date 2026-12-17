import type { EventBus } from "../events";
import { isClientSilenceOrNoise } from "./prompt";
import type { ReplyReportInput, TurnReportInput } from "./types";

const DEFAULT_SETTLE_DELAY_MS = 800;
const MAX_CHILD_CHUNK_CHARS = 2000;
const MAX_AGENT_REPLY_CHARS = 4000;

function splitTextChunks(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length && chunks.length < 8) {
    let end = Math.min(text.length, offset + maxLen);
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > offset + Math.floor(maxLen / 2)) end = space;
    }
    const piece = text.slice(offset, end).trim();
    if (piece) chunks.push(piece);
    offset = end;
    while (offset < text.length && text[offset] === " ") offset += 1;
  }
  return chunks.length > 0 ? chunks : [text.slice(0, maxLen)];
}

function createId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

interface TurnReporterOptions {
  bus: EventBus;
  reportTurn: (input: TurnReportInput) => Promise<void> | void;
  reportReply: (turnId: string, input: ReplyReportInput) => Promise<void> | void;
  settleDelayMs?: number;
  getResetEpoch?: () => number;
  onReportError?: (err: unknown) => void;
}

/**
 * Pure ref-backed listener that captures child utterances and streamed/final agent replies
 * with zero React re-renders, flushing partials on barge-in, stop, or pagehide.
 */
export class SafetyTurnReporter {
  private readonly bus: EventBus;
  private readonly sendTurn: (input: TurnReportInput) => Promise<void> | void;
  private readonly sendReply: (turnId: string, input: ReplyReportInput) => Promise<void> | void;
  private readonly settleDelayMs: number;
  private readonly getResetEpoch: (() => number) | undefined;
  private readonly onReportError: ((err: unknown) => void) | undefined;

  private sessionId = createId("sess");
  private activeTurnId: string | null = null;
  private replyBuffer = "";
  private lastFlushedText = "";
  private lastFlushedPartial: boolean | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubBus: (() => void) | null = null;
  private running = false;
  private chunkGen = 0;

  private readonly onPageHide = () => {
    if (!this.running) return;
    this.flushReply(true);
  };

  constructor(opts: TurnReporterOptions) {
    this.bus = opts.bus;
    this.sendTurn = opts.reportTurn;
    this.sendReply = opts.reportReply;
    this.settleDelayMs = opts.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
    this.getResetEpoch = opts.getResetEpoch;
    this.onReportError = opts.onReportError;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.resetTurnState(true);
    this.unsubBus = this.bus.on((ev) => {
      if (ev.type === "stt-result") {
        this.handleChildTurn(ev.result.text);
      } else if (ev.type === "llm-token") {
        this.handleReplyToken(ev.token);
      } else if (ev.type === "turn-start") {
        this.flushReply(false);
      } else if (ev.type === "agent-reply") {
        this.handleFinalReply(ev.text);
      }
    });
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide);
    }
  }

  stop(flushPending = true): void {
    if (!this.running) return;
    if (flushPending) this.flushReply(false);
    this.running = false;
    this.unsubBus?.();
    this.unsubBus = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onPageHide);
    }
    this.resetTurnState(false);
  }

  /** Wipes in-memory turn buffers and starts a fresh session id after a parent full-delete. */
  resetMemory(): void {
    this.resetTurnState(true);
  }

  private resetTurnState(rotateSession: boolean): void {
    this.chunkGen += 1;
    this.clearSettleTimer();
    this.activeTurnId = null;
    this.replyBuffer = "";
    this.lastFlushedText = "";
    this.lastFlushedPartial = null;
    if (rotateSession) this.sessionId = createId("sess");
  }

  private handleChildTurn(rawText: string): void {
    // Flush any uncommitted streamed reply to the previous turn before starting the next one.
    this.flushReply(false);
    this.clearSettleTimer();

    if (isClientSilenceOrNoise(rawText)) {
      this.activeTurnId = null;
      this.replyBuffer = "";
      this.lastFlushedText = "";
      this.lastFlushedPartial = null;
      return;
    }

    const chunks = splitTextChunks(rawText.trim(), MAX_CHILD_CHUNK_CHARS);
    const epoch = this.getResetEpoch?.();
    const baseAt = Date.now();
    const turnIds = chunks.map(() => createId("turn"));
    const gen = this.chunkGen;
    const sendOne = (idx: number) =>
      Promise.resolve(
        this.sendTurn({
          turnId: turnIds[idx],
          sessionId: this.sessionId,
          childText: chunks[idx],
          childAt: baseAt + idx,
          resetEpoch: epoch,
        }),
      ).catch((err) => {
        this.onReportError?.(err);
      });

    let chain = sendOne(0);
    for (let idx = 1; idx < chunks.length; idx += 1) {
      chain = chain.then(() => (this.chunkGen === gen && this.running ? sendOne(idx) : undefined));
    }
    void chain;

    this.activeTurnId = turnIds[turnIds.length - 1];
    this.replyBuffer = "";
    this.lastFlushedText = "";
    this.lastFlushedPartial = null;
  }

  private handleReplyToken(token: string): void {
    if (!this.activeTurnId || !token) return;
    this.replyBuffer += token;
    this.clearSettleTimer();
    this.settleTimer = setTimeout(() => {
      this.flushReply(false);
    }, this.settleDelayMs);
  }

  private handleFinalReply(text: string): void {
    if (!this.activeTurnId) return;
    const clean = text.trim();
    if (!clean) return;
    this.clearSettleTimer();
    this.replyBuffer = clean;
    this.flushReply(false);
  }

  private flushReply(partial: boolean): void {
    this.clearSettleTimer();
    const turnId = this.activeTurnId;
    const clean = this.replyBuffer.trim().slice(0, MAX_AGENT_REPLY_CHARS);
    if (!turnId || !clean) return;
    if (clean === this.lastFlushedText && (!partial || this.lastFlushedPartial !== false)) {
      if (this.lastFlushedPartial === partial || this.lastFlushedPartial === false) return;
    }
    this.lastFlushedText = clean;
    this.lastFlushedPartial = partial;
    void Promise.resolve(
      this.sendReply(turnId, {
        agentText: clean,
        partial,
        agentAt: Date.now(),
        resetEpoch: this.getResetEpoch?.(),
      }),
    ).catch(() => undefined);
  }

  private clearSettleTimer(): void {
    if (this.settleTimer === null) return;
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }
}
