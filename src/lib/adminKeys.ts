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

/** Changes this admin made that the Worker's list may not reflect yet: KV list lags its writes. */
export interface PendingChanges {
  issued: InterviewKey[];
  revoked: string[];
}

export const NO_PENDING: PendingChanges = { issued: [], revoked: [] };

/** The issued key as a list row, without the token. */
export function pendingRow(k: IssuedKey): InterviewKey {
  return {
    id: k.id,
    hint: k.hint,
    label: k.label,
    engine: k.engine,
    budgetUsd: k.budgetUsd,
    issuedAt: k.issuedAt,
    expiresAt: k.expiresAt,
    lastActivityAt: null,
    lastActivityKind: null,
    conversationEngine: null,
  };
}

/**
 * The list with this admin's own changes applied, and what is still pending after it:
 * an issued key stops pending once listed, expired or revoked. A revoked id is kept for the whole
 * session: the list may catch up with the issue after the revoke and return the key again.
 */
export function withPending(
  list: InterviewKey[],
  pending: PendingChanges,
  now: number,
): { keys: InterviewKey[]; pending: PendingChanges } {
  const listed = new Set(list.map((k) => k.id));
  const revoked = new Set(pending.revoked);
  const issued = pending.issued.filter((k) => !listed.has(k.id) && !revoked.has(k.id) && k.expiresAt > now);
  const keys = [...issued, ...list.filter((k) => !revoked.has(k.id))].sort((a, b) => b.issuedAt - a.issuedAt);
  return { keys, pending: { issued, revoked: pending.revoked } };
}

/** "3h 04m": an expiry timestamp is not something to read off a clock mid-interview. */
export function formatRemaining(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) return "expired";
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** Under half an hour: the interview may end before the candidate does. */
export const runningOut = (expiresAt: number, now: number) => expiresAt - now < 30 * 60_000;

/** "issued 14:02 · 4h", in the admin's own time. */
export function formatIssued(k: InterviewKey): string {
  const at = new Date(k.issuedAt);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return `issued ${clock} · ${Math.round((k.expiresAt - k.issuedAt) / 3600_000)}h`;
}

export const formatUsd = (usd: number) => `$${usd.toFixed(2)}`;
const wholeOrCents = (usd: number) => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

export type MeterLevel = "ok" | "warn" | "bad";

export interface Meter {
  spent: string;
  budget: string;
  /** 0..1, for the bar. */
  share: number;
  level: MeterLevel;
}

/** Spent enough that the next few calls may be refused: worth a glance mid-interview. */
export const nearBudget = (spentUsd = 0, budgetUsd?: number) =>
  budgetUsd !== undefined && spentUsd >= budgetUsd * 0.8;

/** Spent against a ceiling; null when the Worker sends no ceiling or could not count. */
export function meter(spentUsd: number | undefined, budgetUsd: number | undefined): Meter | null {
  if (spentUsd === undefined || budgetUsd === undefined || budgetUsd <= 0) return null;
  const share = Math.min(1, spentUsd / budgetUsd);
  return {
    spent: formatUsd(spentUsd),
    budget: wholeOrCents(budgetUsd),
    share,
    level: share >= 0.95 ? "bad" : nearBudget(spentUsd, budgetUsd) ? "warn" : "ok",
  };
}

/** ElevenLabs dollars: the part of the voice spend that is not Deepgram. It has no ceiling. */
export const elevenLabsUsd = (k: InterviewKey) =>
  k.voiceUsd === undefined ? undefined : Math.max(0, k.voiceUsd - (k.deepgramUsd ?? 0));

/** A dash rather than $0.00 for an engine the key is not on and never used. */
export const unusedEngine = (k: InterviewKey, engine: Engine, usd: number | undefined) =>
  k.engine !== engine && !usd;

const ACTIVITY_LABEL: Record<ActivityKind, string> = { llm: "LLM", ...ENGINE_LABEL };

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const h = Math.floor(minutes / 60);
  return `${h}h ${minutes % 60}m ago`;
}

export interface Activity {
  state: "live" | "recent" | "none";
  text: string;
  /** What the key was used for. */
  detail?: string;
}

/**
 * The last-activity cell, or null for a Worker that does not report activity. A key that has
 * spent money with nothing on record was used before the Worker kept activity.
 */
export function describeActivity(k: InterviewKey, now: number): Activity | null {
  if (k.conversationEngine) {
    return { state: "live", text: "In conversation", detail: ENGINE_LABEL[k.conversationEngine] };
  }
  if (k.lastActivityAt && k.lastActivityKind) {
    return { state: "recent", text: ago(now - k.lastActivityAt), detail: ACTIVITY_LABEL[k.lastActivityKind] };
  }
  if (k.lastActivityAt !== null) return null;
  const spent = (k.spentUsd ?? 0) > 0 || (k.voiceUsd ?? 0) > 0;
  return { state: "none", text: spent ? "Used before activity tracking" : "Not used yet" };
}
