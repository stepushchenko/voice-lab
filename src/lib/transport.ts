import type { Engine } from "./pipeline/session";

export interface TransportConfig {
  workerUrl: string;
  vibeToken: string;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Transport {
  /** Socket URL of the Worker's agent proxy, with a ticket valid for about a minute. */
  agentToken(): Promise<{ url: string }>;
  /** Socket URL of the Worker's Deepgram proxy, with a ticket valid for about a minute. */
  deepgramToken(): Promise<{ url: string }>;
  /** Which engine this key was set to in the admin page. */
  engine(): Promise<Engine>;
}

type FetchLike = typeof fetch;

/** The Worker answered, but not with 2xx: the status says whose fault it was. */
export class WorkerError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`token-minter ${path} failed: ${status}`);
    this.name = "WorkerError";
  }
}

export function createTransport(cfg: TransportConfig, fetchImpl: FetchLike = fetch): Transport {
  const post = async (path: string, body?: unknown): Promise<Response> => {
    const r = await fetchImpl(`${cfg.workerUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibe-token": cfg.vibeToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new WorkerError(path, r.status);
    return r;
  };


  return {
    agentToken: async () => {
      const r = await post("/agent/token");
      return (await r.json()) as { url: string };
    },

    deepgramToken: async () => {
      const r = await post("/deepgram-token");
      return (await r.json()) as { url: string };
    },

    engine: async () => {
      const r = await post("/engine");
      const { engine } = (await r.json()) as { engine?: string };
      return engine === "deepgram" ? "deepgram" : "elevenlabs";
    },
  };
}
