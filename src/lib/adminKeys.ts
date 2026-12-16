/**
 * Interview key management against the Worker's /admin/keys endpoints.
 *
 * Kept apart from `transport.ts` deliberately: that one carries the candidate's key and is
 * reachable from the page the candidate uses. This one carries the admin session and is
 * only ever imported by the admin route.
 */

import type { Engine } from "./pipeline/session";
import { ENGINE_LABEL } from "./engine";

/** A key as the list shows it: the key itself never comes back after it is issued. */
export interface InterviewKey {
  /** Stable handle for revoking or switching; not usable as a key. */
  id: string;
  /** The first and last few characters, to tell keys apart on screen. */
  hint: string;
  label: string;
  engine: Engine;
  issuedAt: number;
  expiresAt: number;
  /** Dollars the key may spend through the Worker's LLM proxy, and has spent so far. */
  budgetUsd?: number;
  spentUsd?: number;
  /** Conversations through the Worker's voice relays: minutes, and dollars as billed or estimated. */
  voiceMinutes?: number;
  voiceUsd?: number;
  /** The Deepgram part of voiceUsd, and where the Worker ends Deepgram conversations; ElevenLabs has no ceiling. */
  deepgramUsd?: number;
  voiceBudgetUsd?: number;
  /** The Worker could not read the key's voice meter. */
  voiceUnavailable?: boolean;
  /** Last LLM call, ticket or conversation recheck, kept to within 30 seconds; null when never used. */
  lastActivityAt?: number | null;
  lastActivityKind?: ActivityKind | null;
  /** The engine of a conversation the key has running now, or null. */
  conversationEngine?: Engine | null;
}

export type ActivityKind = "llm" | Engine;

/** What issuing returns: the only answer that carries the full key, to hand to the candidate. */
export interface IssuedKey extends InterviewKey {
  token: string;
}

export interface AdminClient {
  issue(hours: number, label: string, engine?: Engine): Promise<IssuedKey>;
  list(): Promise<InterviewKey[]>;
  revoke(id: string): Promise<void>;
  /** Takes effect from the key's next conversation. */
  setEngine(id: string, engine: Engine): Promise<void>;
  /** Ends the session on the Worker, so a copy of it left anywhere stops working. */
  signOut(): Promise<void>;
}

type FetchLike = typeof fetch;

/** A 401 has to be distinguishable from a network failure: it means a wrong or dead session. */
export class AdminUnauthorized extends Error {
  constructor() {
    super("admin session rejected");
    this.name = "AdminUnauthorized";
  }
}

/** Asks for a Slack code. The answer is the same for any address, so it cannot enumerate us. */
export async function requestCode(
  workerUrl: string,
  email: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  await fetchImpl(`${workerUrl}/admin/signin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
}

/** Trades the code for a session token, or throws AdminUnauthorized. */
export async function verifyCode(
  workerUrl: string,
  email: string,
  code: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const r = await fetchImpl(`${workerUrl}/admin/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
  if (r.status === 401) throw new AdminUnauthorized();
  if (!r.ok) throw new Error(`verify failed: ${r.status}`);
  return ((await r.json()) as { session: string }).session;
}

export function createAdminClient(
  workerUrl: string,
  session: string,
  fetchImpl: FetchLike = fetch,
): AdminClient {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const r = await fetchImpl(`${workerUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", "x-admin-session": session },
    });
    if (r.status === 401) throw new AdminUnauthorized();
    if (!r.ok) throw new Error(`admin ${path} failed: ${r.status}`);
    return r;
  };

  return {
    issue: async (hours, label, engine = "elevenlabs") => {
      const r = await call("/admin/keys", {
        method: "POST",
        body: JSON.stringify({ hours, label, engine }),
      });
      return (await r.json()) as IssuedKey;
    },

    list: async () => {
      const r = await call("/admin/keys", { method: "GET" });
      return ((await r.json()) as { keys: InterviewKey[] }).keys;
    },

    revoke: async (id) => {
      await call(`/admin/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
    },

    setEngine: async (id, engine) => {
      await call(`/admin/keys/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ engine }),
      });
    },

    signOut: async () => {
      await call("/admin/signout", { method: "POST" });
    },
  };
}

/** "in 3h 40m" — an expiry timestamp is not something to read off a clock mid-interview. */
export function formatRemaining(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) return "expired";
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

const dollars = (usd: number) => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

/** "LLM $0.42 / $5": an older Worker sends no budget, and then there is nothing to show. */
export function formatSpend(spentUsd: number | undefined, budgetUsd: number | undefined): string {
  if (budgetUsd === undefined) return "";
  return `LLM ${dollars(spentUsd ?? 0)} / ${dollars(budgetUsd)}`;
}

/** "Voice 12 min ≈ $0.90": approximate, since a call still going is priced at list rate. */
export function formatVoice(minutes: number | undefined, usd: number | undefined): string {
  if (minutes === undefined || usd === undefined) return "";
  return `Voice ${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min ≈ $${usd.toFixed(2)}`;
}

export function formatDeepgramCap(usd: number | undefined, budgetUsd: number | undefined): string {
  if (usd === undefined || budgetUsd === undefined) return "";
  return `Deepgram $${usd.toFixed(2)} / ${dollars(budgetUsd)}`;
}

/** Everything the key has spent, on one line. */
export const formatUsage = (k: InterviewKey) =>
  [
    k.voiceUnavailable ? "Voice usage unavailable" : formatVoice(k.voiceMinutes, k.voiceUsd),
    formatDeepgramCap(k.deepgramUsd, k.voiceBudgetUsd),
    formatSpend(k.spentUsd, k.budgetUsd),
  ]
    .filter(Boolean)
    .join(" · ");

const ACTIVITY_LABEL: Record<ActivityKind, string> = { llm: "LLM", ...ENGINE_LABEL };

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const h = Math.floor(minutes / 60);
  return `${h}h ${minutes % 60}m ago`;
}

/** "active 3 min ago · LLM", "in a conversation now · ElevenLabs" or "not used yet". */
export function formatActivity(k: InterviewKey, now: number): string {
  if (k.conversationEngine) return `in a conversation now · ${ENGINE_LABEL[k.conversationEngine]}`;
  if (k.lastActivityAt && k.lastActivityKind) {
    return `active ${ago(now - k.lastActivityAt)} · ${ACTIVITY_LABEL[k.lastActivityKind]}`;
  }
  // undefined: an older Worker, or the meter could not be read.
  return k.lastActivityAt === null ? "not used yet" : "";
}

/** Spent enough that the next few calls may be refused: worth a glance mid-interview. */
export const nearBudget = (spentUsd = 0, budgetUsd?: number) =>
  budgetUsd !== undefined && spentUsd >= budgetUsd * 0.8;

/** Near either limit, LLM or Deepgram. */
export const nearAnyBudget = (k: InterviewKey) =>
  nearBudget(k.spentUsd, k.budgetUsd) || nearBudget(k.deepgramUsd, k.voiceBudgetUsd);
