import type { EventBus } from "../events";
import type { Transport } from "../transport";
import type { TurnMetrics } from "../types";

/** Which managed service runs the conversation. Chosen per key, in the admin page. */
export type Engine = "elevenlabs" | "deepgram";

export interface SessionDeps {
  bus: EventBus;
  transport: Transport;
  /** Optional safety-aware system prompt override used at session start. */
  systemPrompt?: string;
  /** Called when a turn completes, with what each stage cost. */
  onTurn: (metrics: TurnMetrics) => void;
  /**
   * The conversation ended. `reason` says who ended it: the user pressed stop, the agent
   * decided it was done, or the connection failed.
   */
  onEnded: (reason: "user" | "agent" | "error", message?: string) => void;
}

/** What the page drives, whichever engine is underneath. */
export interface VoiceSession {
  readonly isRunning: boolean;
  /** The spectrum of the audio playing right now, or null when nothing is. */
  mouthSpectrum(): Uint8Array | null;
  /** Pushes live non-interrupting context (e.g., parent false-alarm exclusions) to an active session. */
  updateContext?(text: string): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}
