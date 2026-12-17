import { Conversation } from "@elevenlabs/client";
import { Desmoother } from "../mouthLevel";
import { SYSTEM_PROMPT } from "../persona";
import { coveredMs } from "../coverage";
import type { StageName, TurnMetrics } from "../types";
import type { SessionDeps, VoiceSession } from "./session";

export type AgentSessionDeps = SessionDeps;

/**
 * Translates ElevenLabs Agents events into the stage stream the scene draws.
 */
/** Detector score above which the vad lane counts as open. */
const VAD_SPEECH = 0.5;

/**
 * How long an unchanged spectrum counts as no sound at all.
 *
 * The SDK swaps its volume provider for a stub when a session ends, and the stub
 * leaves the caller's buffer untouched instead of zeroing it — so a finished
 * conversation keeps handing back the last spectrum of the agent mid-word,
 * forever. Reading that as "audio is playing" is a mouth stuck open.
 */
const FROZEN_MS = 250;

export class AgentSession implements VoiceSession {
  private conversation: Awaited<ReturnType<typeof Conversation.startSession>> | null = null;
  private running = false;

  /** When the current stage opened, so its duration can be reported on close. */
  private stageAt = 0;
  private stage: StageName | null = null;
  private metrics: TurnMetrics = { stages: {}, totalMs: 0, llmTokens: 0, ttsChars: 0 };
  /** Every closed stage of this turn, for the wall-clock total. */
  private intervals: [number, number][] = [];
  /** Reply text already shown token by token, so the final message is not repeated. */
  private streamedReply = "";
  /** Lanes opened outside the mode machine — vad, stt and tts overlap the main stages. */
  private lanes = new Map<StageName, number>();
  private vadOpen = false;
  /** True between the agent starting and finishing a reply — i.e. is anything playing. */
  private speaking = false;
  /** Last spectrum seen, and when it last differed, to catch a frozen buffer. */
  private lastFingerprint = 0;
  private changedAt = 0;
  /**
   * Signal conditioning belongs to whoever owns the source, so the mouth and the
   * bench read the same numbers — with this inside the animation loop instead, the
   * bench's readout described a signal nothing was using.
   */
  private sharpen = new Desmoother();

  constructor(private deps: AgentSessionDeps) {}

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * The spectrum of the audio playing right now, or null when nothing is.
   *
   * Null is a distinct answer from a quiet spectrum: it says there is no
   * measurement to be had, which is the honest state after the socket closes or
   * once the SDK starts repeating itself. The mouth shuts on both, but only one of
   * them can be told from real silence.
   */
  mouthSpectrum(): Uint8Array | null {
    if (!this.running || !this.speaking || !this.conversation) return null;

    const spectrum = this.conversation.getOutputByteFrequencyData();
    if (!spectrum) return null;

    // Cheap fingerprint over a stride: a real spectrum never repeats exactly for a
    // quarter of a second while audio is playing, and a stub buffer always does.
    let sum = 0;
    for (let i = 0; i < spectrum.length; i += 16) sum = (sum * 31 + spectrum[i]) | 0;
    const now = performance.now();
    if (sum !== this.lastFingerprint) {
      this.lastFingerprint = sum;
      this.changedAt = now;
    }
    if (now - this.changedAt > FROZEN_MS) return null;
    return this.sharpen.apply(spectrum);
  }

  async start(): Promise<void> {
    if (this.running) return;

    // The socket goes to our Worker, which holds the agent id and relays to ElevenLabs.
    const { url } = await this.deps.transport.agentToken();
    this.resetTurn();

    this.conversation = await Conversation.startSession({
      signedUrl: url,
      // Through LiveKit the agent rejects the page domain with 3000 (INFRAOPS-1026).
      connectionType: "websocket",

      // The role travels with the handshake: the server applies it only at start.
      overrides: { agent: { prompt: { prompt: this.deps.systemPrompt || SYSTEM_PROMPT } } },

      onModeChange: ({ mode }) => {
        // `Mode` is only "speaking" | "listening" — there is no third value, so the model's
        // stage has to be bracketed from other events (see onMessage / onAudio).
        const next: StageName | null = mode === "listening" ? "capture" : "playback";
        this.speaking = mode === "speaking";
        if (mode !== "speaking") this.closeLane("tts", performance.now());
        this.openStage(next);
      },

      onVadScore: ({ vadScore }) => {
        const at = performance.now();
        this.deps.bus.emit({ type: "audio-level", rms: vadScore, at });
        const speech = vadScore >= VAD_SPEECH;
        if (speech && !this.vadOpen) {
          this.vadOpen = true;
          this.openLane("vad", at);
        } else if (!speech && this.vadOpen) {
          this.vadOpen = false;
          this.closeLane("vad", at);
        }
      },

      onAsrInitiationMetadata: () => {
        this.openLane("stt", performance.now());
      },

      onMessage: ({ message, source }) => {
        if (source === "user") {
          const at = performance.now();
          this.closeLane("stt", at);
          // Recognition is done, so the model is now working: the lane runs until audio
          // starts coming back.
          this.openLane("llm", at);
          this.deps.bus.emit({
            type: "stt-result",
            result: { text: message, words: [] },
          });
          return;
        }

        // `onAgentChatResponsePart` streams the reply earlier but is experimental and does
        // not always fire, so this is the source of record.
        this.metrics.ttsChars += message.length;
        if (this.streamedReply.trim() === message.trim()) {
          this.streamedReply = "";
          return;
        }
        this.streamedReply = "";
        this.deps.bus.emit({ type: "agent-reply", text: message, at: performance.now() });
      },

      onAgentChatResponsePart: (part) => {
        const text = part?.text ?? "";
        if (!text) return;
        this.streamedReply += text;
        this.metrics.llmTokens += 1;
        this.deps.bus.emit({ type: "llm-token", token: text, at: performance.now() });
      },

      onAudio: () => {
        const at = performance.now();
        this.closeLane("llm", at);
        this.openLane("tts", at);
      },

      onDisconnect: (details) => {
        this.running = false;
        // The mouth reads through `conversation`, and the SDK keeps answering after
        // the socket closes — with the last thing it played. Dropping the handle
        // here, as `stop()` already did, is what makes a dropped connection close
        // the mouth instead of freezing it mid-word.
        this.conversation = null;
        this.speaking = false;
        this.closeAllLanes(performance.now());
        this.deps.onEnded(
          details.reason,
          details.reason === "error" ? details.message : undefined,
        );
      },

      onError: (message) => {
        this.deps.bus.emit({
          type: "stage-error",
          stage: this.stage ?? "stt",
          at: performance.now(),
          message,
        });
      },
    });

    this.running = true;
  }

  /** Lanes overlap the mode-driven stage, so they cannot share its single slot. */
  private openLane(stage: StageName, at: number): void {
    if (this.lanes.has(stage)) return;
    this.lanes.set(stage, at);
    this.deps.bus.emit({ type: "stage-start", stage, at });
  }

  private closeLane(stage: StageName, at: number): void {
    const started = this.lanes.get(stage);
    if (started === undefined) return;
    this.lanes.delete(stage);
    this.deps.bus.emit({ type: "stage-end", stage, at, ttfbMs: 0 });
    this.metrics.stages[stage] = (this.metrics.stages[stage] ?? 0) + (at - started);
    this.intervals.push([started, at]);
  }

  /** Closes the previous stage, reporting its duration, and opens the next one. */
  private openStage(next: StageName | null): void {
    const now = performance.now();

    if (this.stage && this.stage !== next) {
      this.deps.bus.emit({ type: "stage-end", stage: this.stage, at: now, ttfbMs: 0 });
      this.metrics.stages[this.stage] =
        (this.metrics.stages[this.stage] ?? 0) + (now - this.stageAt);
      this.intervals.push([this.stageAt, now]);

      if (next === "capture") {
        this.deps.onTurn({ ...this.metrics, totalMs: coveredMs(this.intervals) });
        this.resetTurn();
      }
    }
    // Per-turn readouts such as the token counter start over from here.
    if (next === "capture" && this.stage !== next) {
      this.deps.bus.emit({ type: "turn-start", at: now });
    }

    if (next && this.stage !== next) {
      this.deps.bus.emit({ type: "stage-start", stage: next, at: now });
      this.stageAt = now;
    }
    this.stage = next;
  }

  /** Nothing may stay open after a disconnect. */
  private closeAllLanes(at: number): void {
    for (const stage of [...this.lanes.keys()]) this.closeLane(stage, at);
    if (this.stage) {
      this.deps.bus.emit({ type: "stage-end", stage: this.stage, at, ttfbMs: 0 });
      this.stage = null;
    }
    this.vadOpen = false;
  }

  private resetTurn(): void {
    this.metrics = { stages: {}, totalMs: 0, llmTokens: 0, ttsChars: 0 };
    this.intervals = [];
    this.lanes.clear();
    this.vadOpen = false;
  }

  updateContext(text: string): void {
    const clean = text.trim();
    if (!this.running || !this.conversation || !clean) return;
    this.conversation.sendContextualUpdate(clean);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.speaking = false;
    this.closeAllLanes(performance.now());
    const conversation = this.conversation;
    this.conversation = null;
    await conversation?.endSession().catch(() => undefined);
  }
}
