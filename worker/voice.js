/**
 * Voice spend per interview key. The relays in agent.js record each conversation in the
 * key's LlmBudget object (llm.js): its id, engine, start and length. Dollars are worked out
 * when the admin list is read, because ElevenLabs prices a conversation only after it ends.
 * Only Deepgram is capped, at VOICE_BUDGET_USD a key; ElevenLabs is counted and shown, not capped.
 */

import { liveKeyById } from "./keys.js";
import { meter } from "./meter.js";

/**
 * ElevenLabs list price, the same on every plan: $0.08 a minute of agent, which is 1,000
 * credits (https://elevenlabs.io/pricing/api). Used only where the API gives no dollar cost.
 */
export const ELEVENLABS_USD_PER_CREDIT = 0.08 / 1000;
export const ELEVENLABS_USD_PER_MINUTE = 0.08;
/**
 * Deepgram Voice Agent, Standard tier (the models the relay pins), pay as you go, billed on
 * socket time: https://deepgram.com/pricing. Growth is $0.068; this is the upper bound.
 */
export const DEEPGRAM_USD_PER_MINUTE = 0.075;

/** Deepgram ceiling per key; ElevenLabs spend does not count towards it. */
export const VOICE_BUDGET_USD = 15;
export const CAPPED_ENGINE = "deepgram";
/** Per key, both engines: the provider accounts allow only so many conversations at once. */
export const MAX_OPEN_SESSIONS = 2;

// Close reasons reach the page; one is capped at 123 bytes.
export const VOICE_BUDGET_REASON =
  `This key has used its Deepgram voice budget of $${VOICE_BUDGET_USD}. Ask the interviewer for a new key.`;
export const VOICE_BUSY_REASON =
  `This key already has ${MAX_OPEN_SESSIONS} conversations open. End one, then start again.`;
export const KEY_GONE_REASON = "This key is no longer valid. Ask the interviewer for a new key.";
export const VOICE_METER_WRITE_REASON = "Voice usage could not be recorded. Try again in a minute.";
export const VOICE_METER_UNAVAILABLE =
  "Voice usage cannot be checked right now, so a new conversation cannot start. " +
  "Try again in a minute; if it repeats, tell the interviewer.";

/** The key's other conversations spend the same budget, so a running one re-reads it this often. */
const RECHECK_MS = 60_000;
const ALERT_AFTER_FAILURES = 3;
/** A session its relay stopped reporting (a redeploy mid-call) no longer holds one of the slots. */
const STALE_MS = 3 * RECHECK_MS;

const PER_MINUTE = { elevenlabs: ELEVENLABS_USD_PER_MINUTE, deepgram: DEEPGRAM_USD_PER_MINUTE };
const CONVERSATION_ID = /^[\w-]{1,128}$/;

/** Every meter failure, under one label to search Workers Logs by. The key id is a hash, not the key. */
export function meterError(reason, fields) {
  console.error(`[voice-meter] ${JSON.stringify({ reason, ...fields })}`);
}

const detailOf = (error) => String(error?.message ?? error);

/** An unclosed session counts up to the last time its relay reported it, so a lost one stops growing. */
const lengthOf = (s) => s.ms ?? Math.max(0, (s.lastSeenAt ?? s.startedAt ?? 0) - (s.startedAt ?? 0));
const usdOf = (s) => (typeof s.costUsd === "number" ? s.costUsd : (lengthOf(s) / 60_000) * (PER_MINUTE[s.engine] ?? 0));
// Rounded so that float noise does not leave a spent budget a billionth of a cent short.
const roundUsd = (usd) => Math.round(usd * 10_000) / 10_000;
const cappedUsd = (sessions) =>
  roundUsd(sessions.filter((s) => s.engine === CAPPED_ENGINE).reduce((sum, s) => sum + usdOf(s), 0));

/**
 * Runs inside the key's LlmBudget object, where storage calls are synchronous, so the ticket,
 * the budget and the open sessions are checked and the session recorded as one step.
 */
export function openVoiceSession(kv, { session, nonce, nonceExpires }, now = Date.now()) {
  const nonces = Object.fromEntries(Object.entries(kv.get("nonces") ?? {}).filter(([, until]) => until > now));
  if (Object.hasOwn(nonces, nonce)) return { ok: false, refused: "ticket_used" };
  kv.put("nonces", { ...nonces, [nonce]: nonceExpires });

  const sessions = kv.get("voice") ?? [];
  const leftUsd = VOICE_BUDGET_USD - cappedUsd(sessions);
  if (session.engine === CAPPED_ENGINE && leftUsd <= 0) return { ok: false, refused: "budget" };
  const open = sessions.filter((s) => s.ms === undefined && now - (s.lastSeenAt ?? s.startedAt) < STALE_MS);
  if (open.length >= MAX_OPEN_SESSIONS) return { ok: false, refused: "busy" };
  kv.put("voice", [...sessions, { ...session, lastSeenAt: session.startedAt }]);
  return { ok: true, leftUsd };
}

/**
 * Bookkeeping for one relayed socket. `open` before the provider is called; the rest go
 * through waitUntil so a close still lands, and a write that fails is logged.
 */
export function voiceSession(env, ctx, key, engine) {
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  let conversationId = null;
  let ended = false;
  const failed = (reason) => (error) => meterError(reason, { keyId: key.id, engine, session: id, detail: detailOf(error) });
  const write = (fields) => {
    const done = meter(env, key.id, "voice", { session: { id, ...fields }, expiresAt: key.record.expiresAt })
      .catch(failed("voice_meter_write_failed"));
    ctx?.waitUntil?.(done);
  };
  return {
    get named() {
      return conversationId !== null;
    },
    /** { ok, leftUsd } or { ok: false, refused }; throws, after logging, when the meter cannot be written. */
    async open(ticket) {
      try {
        return await meter(env, key.id, "open", {
          session: { id, engine, startedAt },
          nonce: ticket.nonce,
          nonceExpires: ticket.expires,
          expiresAt: key.record.expiresAt,
        });
      } catch (error) {
        failed("voice_meter_write_failed")(error);
        throw error;
      }
    },
    /** ElevenLabs names the conversation in its first message; the bill is fetched by that id. */
    name(providerId) {
      if (conversationId || !CONVERSATION_ID.test(providerId ?? "")) return;
      conversationId = providerId;
      write({ conversationId });
    },
    seen: () => meter(env, key.id, "voice", { session: { id, lastSeenAt: Date.now() } }),
    end() {
      if (ended) return;
      ended = true;
      write({ ms: Date.now() - startedAt });
    },
  };
}

/**
 * ElevenLabs' bill for a finished conversation: `cost_fiat` is dollars, `cost` is credits
 * (https://elevenlabs.io/docs/api-reference/conversations/get). Null while it is still running.
 */
async function elevenLabsBill(env, conversationId) {
  const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversations/${conversationId}`, {
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
  });
  if (!r.ok) return null;
  const { status, metadata = {} } = await r.json();
  if (status !== "done" && status !== "failed") return null;
  const usd = typeof metadata.cost_fiat === "number"
    ? metadata.cost_fiat
    : typeof metadata.cost === "number" ? metadata.cost * ELEVENLABS_USD_PER_CREDIT : null;
  if (usd === null) return null;
  const ms = typeof metadata.call_duration_secs === "number" ? metadata.call_duration_secs * 1000 : undefined;
  return { costUsd: usd, ms };
}

const billable = (s, env) =>
  s.engine === "elevenlabs" && s.ms !== undefined && s.conversationId && typeof s.costUsd !== "number" &&
  env.ELEVENLABS_API_KEY;

/**
 * { voiceMinutes, voiceUsd, deepgramUsd } for a key, both engines in the first two. A session
 * without a bill yet is estimated at the list price per minute; bills are kept once fetched.
 * Throws when the meter cannot be read.
 */
export async function voiceUsage(env, keyId) {
  if (!env.LLM_BUDGET) throw new Error("LLM_BUDGET is not bound");
  const { voice = [] } = await meter(env, keyId, "read");
  const sessions = await Promise.all(voice.map(async (s) => {
    if (!billable(s, env)) return s;
    const bill = await elevenLabsBill(env, s.conversationId).catch(() => null);
    if (!bill) return s;
    await meter(env, keyId, "voice", { session: { id: s.id, ...bill } });
    return { ...s, ...bill };
  }));

  const ms = sessions.reduce((sum, s) => sum + lengthOf(s), 0);
  return {
    voiceMinutes: Math.round(ms / 6_000) / 10,
    voiceUsd: roundUsd(sessions.reduce((sum, s) => sum + usdOf(s), 0)),
    deepgramUsd: cappedUsd(sessions),
  };
}

/** Dollars of Deepgram the key has left. Throws when the meter cannot be read. */
export async function voiceLeftUsd(env, keyId) {
  if (!env.LLM_BUDGET) throw new Error("LLM_BUDGET is not bound");
  const { voice = [] } = await meter(env, keyId, "read");
  return VOICE_BUDGET_USD - cappedUsd(voice);
}

/** voiceLeftUsd before a new conversation: undefined, and logged, when the meter cannot be read. */
export async function voiceLeftForNewConversation(env, keyId, engine) {
  try {
    return await voiceLeftUsd(env, keyId);
  } catch (error) {
    meterError("voice_meter_unavailable", { keyId, engine, detail: detailOf(error) });
    return undefined;
  }
}

/**
 * Re-reads the meter while a conversation runs: marks the session seen, ends it when the key is
 * revoked, and for Deepgram when the budget is spent. A failed Deepgram read does not cut the
 * interview: what is left is estimated from the last good read at Deepgram's price. Calls
 * `onEnd(logReason, closeReason)` at most once; returns the function that stops watching.
 */
export function watchVoiceBudget(env, key, engine, usage, leftUsd, onEnd) {
  const capped = engine === CAPPED_ENGINE;
  let timer = null;
  let stopped = false;
  let failures = 0;
  let known = { leftUsd, at: Date.now() };
  const finish = (logReason, closeReason) => {
    stopped = true;
    onEnd(logReason, closeReason);
  };
  const schedule = () => {
    if (stopped) return;
    if (!capped) {
      timer = setTimeout(recheck, RECHECK_MS);
      return;
    }
    const left = known.leftUsd - ((Date.now() - known.at) / 60_000) * PER_MINUTE[engine];
    if (left <= 0) return finish("voice_budget_exhausted", VOICE_BUDGET_REASON);
    const untilEmpty = (left / PER_MINUTE[engine]) * 60_000;
    timer = setTimeout(recheck, Math.max(1_000, Math.min(RECHECK_MS, untilEmpty)));
  };
  const recheck = async () => {
    try {
      await usage.seen();
      // KV drops an expired key on its own, so a key gone before its expiry is a revoked one;
      // expiry mid-interview must not cut the conversation.
      const revoked = !(await liveKeyById(key.id, env)) && Date.now() < key.record.expiresAt;
      if (revoked) return finish("key_invalid", KEY_GONE_REASON);
      if (capped) known = { leftUsd: await voiceLeftUsd(env, key.id), at: Date.now() };
      failures = 0;
    } catch (error) {
      failures += 1;
      const fields = { keyId: key.id, engine, failures, detail: detailOf(error) };
      meterError("voice_meter_unreadable", fields);
      if (capped && failures >= ALERT_AFTER_FAILURES) meterError("voice_meter_alert", fields);
    }
    schedule();
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
