import type { Engine } from "./pipeline/session";
import { SafetyServerUnavailableError } from "./safety/client";
import { WorkerError } from "./transport";

/**
 * Turns a failed start into something the visitor can act on. The browser's own wording
 * for a denied microphone ("Permission denied") does not say which permission, or where.
 */
export function startFailureMessage(e: unknown, engine: Engine = "elevenlabs"): string {
  if (e instanceof SafetyServerUnavailableError) {
    return e.message;
  }
  const name = e instanceof DOMException ? e.name : "";
  const raw = e instanceof Error ? e.message : String(e);

  if (name === "NotAllowedError" || /permission|denied/i.test(raw)) {
    return "The microphone is blocked. Allow it in the address bar, then start again.";
  }
  if (name === "NotFoundError") {
    return "No microphone found. Connect one and start again.";
  }
  // The Worker answers a spent voice budget with 402 for a ticket and a close reason on the socket.
  if ((e instanceof WorkerError && e.status === 402) || /voice budget/i.test(raw)) {
    return "This key has used its voice budget. Ask the interviewer for a new key.";
  }
  // Past the microphone, the backup engine fails on our key or on a service it depends on:
  // a Worker 502 or a dropped socket is not the visitor's token.
  if (engine === "deepgram") {
    if (e instanceof WorkerError && e.status === 401) {
      return "The access token was not accepted or has expired. Open settings and paste it again.";
    }
    return "Backup engine is unavailable right now, try again later.";
  }
  if (/401|403|token/i.test(raw)) {
    return "The access token was rejected. Open settings and paste it again.";
  }
  return raw;
}
