import type { ServerResponse } from "node:http";
import type { SafetySseEvent } from "./types.ts";

export class SseHub {
  private clients = new Set<ServerResponse>();
  private maxClients: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(maxClients = 16, heartbeatMs = 25_000) {
    this.maxClients = maxClients;
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        for (const res of [...this.clients]) {
          this.writeRaw(res, ": ping\n\n");
        }
      }, heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
  }

  get size(): number {
    return this.clients.size;
  }

  add(res: ServerResponse): void {
    if (this.clients.size >= this.maxClients) {
      const oldest = this.clients.values().next().value;
      if (oldest) {
        this.clients.delete(oldest);
        try {
          oldest.end();
        } catch {
          // Ignore already destroyed sockets.
        }
      }
    }
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
    res.on("error", () => this.clients.delete(res));
  }

  broadcast(event: SafetySseEvent): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of [...this.clients]) {
      this.writeRaw(res, payload);
    }
  }

  closeAll(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const res of [...this.clients]) {
      try {
        res.end();
      } catch {
        // Ignore sockets closed during teardown.
      }
    }
    this.clients.clear();
  }

  private writeRaw(res: ServerResponse, chunk: string): void {
    if (res.writableEnded || res.destroyed) {
      this.clients.delete(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      this.clients.delete(res);
    }
  }
}
