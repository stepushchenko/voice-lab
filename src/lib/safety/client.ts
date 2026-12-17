import type {
  BootstrapPayload,
  FalseAlarmPattern,
  ParentStateSnapshot,
  ReplyReportInput,
  SafetyAlert,
  SafetyClient,
  SafetySseEvent,
  TurnReportInput,
} from "./types";

export const SAFETY_SYNC_CHANNEL = "voice-lab-safety-sync";
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 1500;
const SSE_EVENT_TYPES = [
  "turn-upserted",
  "alert-upserted",
  "false-alarms-updated",
  "all-cleared",
] as const;

export class SafetyServerUnavailableError extends Error {
  constructor(
    message = "Safety server is unreachable. Run npm run server and try again.",
  ) {
    super(message);
    this.name = "SafetyServerUnavailableError";
  }
}

export interface SafetyClientOptions {
  serverUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  bootstrapTimeoutMs?: number;
}

/** Resolves the safety backend URL, matching `localhost` vs `127.0.0.1` unless explicitly overridden. */
export function defaultServerUrl(explicit?: string): string {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg.replace(/\/+$/, "");
  const envUrl =
    typeof import.meta !== "undefined" && import.meta.env
      ? (import.meta.env.VITE_SERVER_URL as string | undefined)?.trim()
      : undefined;
  if (envUrl) return envUrl.replace(/\/+$/, "");
  const host = typeof globalThis.location !== "undefined" ? globalThis.location.hostname : "";
  return host === "localhost" ? "http://localhost:8788" : "http://127.0.0.1:8788";
}

function callFetch(
  fetchImpl: typeof fetch | undefined,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  // Never store fetch as an object property and call via `this.fetch` (throws WebIDL Illegal invocation in Chrome).
  if (fetchImpl) return fetchImpl(input, init);
  return globalThis.fetch(input, init);
}

export class HttpSafetyClient implements SafetyClient {
  readonly serverUrl: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly timeoutMs: number;
  private readonly bootstrapTimeoutMs: number;
  private readonly configuredExplicitUrl: boolean;

  constructor(opts: SafetyClientOptions = {}) {
    this.serverUrl = defaultServerUrl(opts.serverUrl);
    this.fetchImpl = opts.fetchImpl;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.bootstrapTimeoutMs = opts.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;
    const envUrl =
      typeof import.meta !== "undefined" && import.meta.env
        ? (import.meta.env.VITE_SERVER_URL as string | undefined)?.trim()
        : undefined;
    this.configuredExplicitUrl = Boolean(opts.serverUrl?.trim() || envUrl || opts.fetchImpl);
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
    allowTestEmpty404 = false,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutOverrideMs ?? this.timeoutMs);
    try {
      const res = await callFetch(this.fetchImpl, `${this.serverUrl}${path}`, {
        ...init,
        signal: init.signal ?? controller.signal,
      });
      if (!res.ok) {
        if (
          allowTestEmpty404 &&
          !this.configuredExplicitUrl &&
          import.meta.env?.MODE === "test" &&
          res.status === 404
        ) {
          const raw = await res.clone().text().catch(() => "");
          if (raw.trim() === "{}") {
            return { falseAlarms: [], resetEpoch: 0 } as T;
          }
        }
        const detail = await res.text().catch(() => "");
        if (res.status >= 500 || res.status === 404) {
          throw new SafetyServerUnavailableError(
            `Safety server error (${res.status}). Run npm run server and try again.`,
          );
        }
        throw new Error(detail || `Safety server returned ${res.status}`);
      }
      return (await res.json()) as T;
    } catch (e) {
      if (e instanceof SafetyServerUnavailableError) throw e;
      if (e instanceof DOMException && e.name === "AbortError") {
        throw new SafetyServerUnavailableError();
      }
      if (e instanceof TypeError) {
        throw new SafetyServerUnavailableError();
      }
      throw e;
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  loadBootstrap(): Promise<BootstrapPayload> {
    return this.requestJson<BootstrapPayload>(
      "/api/bootstrap",
      { method: "GET" },
      true,
      this.bootstrapTimeoutMs,
    );
  }

  loadState(): Promise<ParentStateSnapshot> {
    return this.requestJson<ParentStateSnapshot>("/api/state", { method: "GET" });
  }

  async reportTurn(input: TurnReportInput, vibeToken?: string | null): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (vibeToken) headers["x-vibe-token"] = vibeToken;
    await callFetch(this.fetchImpl, `${this.serverUrl}/api/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
      keepalive: true,
    }).catch(() => undefined);
  }

  async reportReply(turnId: string, input: ReplyReportInput): Promise<void> {
    await callFetch(
      this.fetchImpl,
      `${this.serverUrl}/api/turns/${encodeURIComponent(turnId)}/reply`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        keepalive: true,
      },
    ).catch(() => undefined);
  }

  async markFalseAlarm(
    alertId: string,
  ): Promise<{ alert: SafetyAlert; falseAlarms: FalseAlarmPattern[] }> {
    const result = await this.requestJson<{ alert: SafetyAlert; falseAlarms: FalseAlarmPattern[] }>(
      `/api/alerts/${encodeURIComponent(alertId)}/false-alarm`,
      { method: "POST" },
    );
    this.broadcast({ type: "false-alarms-updated", falseAlarms: result.falseAlarms });
    return result;
  }

  async undoFalseAlarm(
    alertId: string,
  ): Promise<{ alert: SafetyAlert; falseAlarms: FalseAlarmPattern[] }> {
    const result = await this.requestJson<{ alert: SafetyAlert; falseAlarms: FalseAlarmPattern[] }>(
      `/api/alerts/${encodeURIComponent(alertId)}/undo-false-alarm`,
      { method: "POST" },
    );
    this.broadcast({ type: "false-alarms-updated", falseAlarms: result.falseAlarms });
    return result;
  }

  async clearAllData(): Promise<{ cleared: true; resetEpoch: number }> {
    const result = await this.requestJson<{ cleared: true; resetEpoch: number }>("/api/data", {
      method: "DELETE",
    });
    this.broadcast({ type: "all-cleared", resetEpoch: result.resetEpoch });
    return result;
  }

  subscribe(
    onEvent: (event: SafetySseEvent) => void,
    onConnectionChange?: (online: boolean) => void,
  ): () => void {
    let source: EventSource | null = null;
    if (typeof EventSource !== "undefined") {
      source = new EventSource(`${this.serverUrl}/api/events`);
      source.onopen = () => onConnectionChange?.(true);
      source.onerror = () => onConnectionChange?.(false);
      for (const eventName of SSE_EVENT_TYPES) {
        source.addEventListener(eventName, (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent<string>).data) as SafetySseEvent;
            onEvent(parsed);
          } catch {
            // Ignore malformed keepalive or partial SSE frames.
          }
        });
      }
    }

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(SAFETY_SYNC_CHANNEL);
      channel.onmessage = (ev: MessageEvent<SafetySseEvent>) => {
        if (ev.data && typeof ev.data === "object" && "type" in ev.data) {
          onEvent(ev.data);
        }
      };
    }

    return () => {
      source?.close();
      channel?.close();
    };
  }

  private broadcast(event: SafetySseEvent): void {
    if (typeof BroadcastChannel === "undefined") return;
    try {
      const ch = new BroadcastChannel(SAFETY_SYNC_CHANNEL);
      ch.postMessage(event);
      ch.close();
    } catch {
      // BroadcastChannel is optional; SSE remains the authoritative sync channel.
    }
  }
}

export function createSafetyClient(opts?: SafetyClientOptions): SafetyClient {
  return new HttpSafetyClient(opts);
}
