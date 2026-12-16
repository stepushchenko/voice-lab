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
export const VOICE_BUDGET_USD = 5;
export const CAPPED_ENGINE = "deepgram";
/** Per key, both engines: the provider accounts allow only so many conversations at once. */
export const MAX_OPEN_SESSIONS = 2;
/** One Deepgram conversation; a socket kept alive on KeepAlive would otherwise run for as long as it is held. */
export const MAX_DEEPGRAM_CONVERSATION_MINUTES = 60;

// Close reasons reach the page; one is capped at 123 bytes.
export const VOICE_BUDGET_REASON =
  `This key has used its Deepgram voice budget of $${VOICE_BUDGET_USD}. Ask the interviewer for a new key.`;
export const VOICE_BUSY_REASON =
  `This key already has ${MAX_OPEN_SESSIONS} conversations open. End one, then start again.`;
export const VOICE_TOO_LONG_REASON =
  `This conversation reached its ${MAX_DEEPGRAM_CONVERSATION_MINUTES}-minute limit. Start a new one to go on.`;
export const KEY_GONE_REASON = "This key is no longer valid. Ask the interviewer for a new key.";
export const VOICE_METER_WRITE_REASON = "Voice usage could not be recorded. Try again in a minute.";
export const VOICE_METER_UNAVAILABLE =
  "Voice usage cannot be checked right now, so a new conversation cannot start. " +
  "Try again in a minute; if it repeats, tell the interviewer.";

/** The key's other conversations spend the same budget, so a running one re-reads it this often. */
const RECHECK_MS = 60_000;
const ALERT_AFTER_FAILURES = 3;
/** A session its relay stopped reporting (a redeploy mid-call) no longer holds one of the slots. */
export const STALE_MS = 3 * RECHECK_MS;
/** How long a failed ElevenLabs bill lookup is not repeated. */
export const BILL_RETRY_MS = 10 * 60_000;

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

/** Finished sessions, summed, so the list holds only what is running or waiting for a bill. */
const NOTHING_CLOSED = { ms: 0, usd: 0, deepgramUsd: 0 };
const settled = (s) => s.ms !== undefined && (s.engine !== "elevenlabs" || typeof s.costUsd === "number" || !s.conversationId);

/** Sessions still holding one of the key's slots. */
export const openSessions = (sessions, now = Date.now()) =>
  sessions.filter((s) => s.ms === undefined && now - (s.lastSeenAt ?? s.startedAt) < STALE_MS);

/**
 * Runs inside the key's LlmBudget object, where storage calls are synchronous, so the ticket,
 * the budget and the open sessions are checked and the session recorded as one step.
 */
export function openVoiceSession(kv, { session, nonce, nonceExpires }, now = Date.now()) {
  const nonces = Object.fromEntries(Object.entries(kv.get("nonces") ?? {}).filter(([, until]) => until > now));
  if (Object.hasOwn(nonces, nonce)) return { ok: false, refused: "ticket_used" };
  kv.put("nonces", { ...nonces, [nonce]: nonceExpires });

  const sessions = kv.get("voice") ?? [];
  const closed = kv.get("voiceClosed") ?? NOTHING_CLOSED;
  const leftUsd = VOICE_BUDGET_USD - roundUsd(closed.deepgramUsd + cappedUsd(sessions));
  if (session.engine === CAPPED_ENGINE && leftUsd <= 0) return { ok: false, refused: "budget" };
  if (openSessions(sessions, now).length >= MAX_OPEN_SESSIONS) return { ok: false, refused: "busy" };
  kv.put("voice", [...sessions, { ...session, lastSeenAt: session.startedAt }]);
  return { ok: true, leftUsd };
}

/** Ids of sessions already summed, so a late report cannot count one twice. */
const MAX_CLOSED_IDS = 500;

/**
 * Merges a report into the session with the same id, also inside LlmBudget. A session unknown
 * here is created only with its engine and start, or it would count as nothing spent, and never
 * when it was already summed.
 */
export function recordVoiceSession(kv, session) {
  const sessions = kv.get("voice") ?? [];
  const closedIds = kv.get("voiceClosedIds") ?? [];
  const at = sessions.findIndex((s) => s.id === session.id);
  if (at < 0 && (closedIds.includes(session.id) || !(session.engine && typeof session.startedAt === "number"))) {
    return false;
  }
  if (at < 0) sessions.push(session);
  else sessions[at] = { ...sessions[at], ...session };

  const done = sessions.filter(settled);
  if (done.length) {
    const closed = kv.get("voiceClosed") ?? NOTHING_CLOSED;
    kv.put("voiceClosed", {
      ms: closed.ms + done.reduce((sum, s) => sum + lengthOf(s), 0),
      usd: roundUsd(closed.usd + done.reduce((sum, s) => sum + usdOf(s), 0)),
      deepgramUsd: roundUsd(closed.deepgramUsd + cappedUsd(done)),
    });
    kv.put("voiceClosedIds", [...closedIds, ...done.map((s) => s.id)].slice(-MAX_CLOSED_IDS));
  }
  kv.put("voice", sessions.filter((s) => !settled(s)));
  return true;
}

/**
 * For the key's expiry alarm: a session that may still report. Open ones, and Deepgram ones
 * within their length limit even if unseen for a while, since their relay could come back.
 */
export const mayStillReport = (sessions, now = Date.now()) =>
  openSessions(sessions, now).length > 0 ||
  sessions.some((s) => s.ms === undefined && s.engine === CAPPED_ENGINE &&
    now - s.startedAt < MAX_DEEPGRAM_CONVERSATION_MINUTES * 60_000 + STALE_MS);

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
  // One after another, so a late report cannot land before the end; each carries the engine
  // and start, so the meter can recreate the session if it was dropped.
  let queue = Promise.resolve();
  const send = (fields, extra = {}) => {
    const sent = queue.then(() =>
      meter(env, key.id, "voice", { session: { id, engine, startedAt, ...fields }, expiresAt: key.record.expiresAt, ...extra }));
    queue = sent.catch(() => {});
    return sent;
  };
  const write = (fields) => {
    const done = send(fields).catch(failed("voice_meter_write_failed"));
    ctx?.waitUntil?.(done);
  };
  return {
    startedAt,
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
    seen: () => (ended ? Promise.resolve() : send({ lastSeenAt: Date.now() }, { activity: engine })),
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

const billable = (s, env, now) =>
  s.engine === "elevenlabs" && s.ms !== undefined && s.conversationId && typeof s.costUsd !== "number" &&
  !(s.billRetryAt > now) && env.ELEVENLABS_API_KEY;

/**
 * { voiceMinutes, voiceUsd, deepgramUsd, ... } for a key, both engines in the first two, plus its
 * last activity (activity.js) and the engine of a conversation running now. A session
 * without a bill yet is estimated at the list price per minute; bills are kept once fetched,
 * and a lookup that brought none is not repeated for BILL_RETRY_MS. Throws when the meter cannot be read.
 */
export async function voiceUsage(env, keyId) {
  if (!env.LLM_BUDGET) throw new Error("LLM_BUDGET is not bound");
  const { voice = [], voiceClosed: closed = NOTHING_CLOSED, activity } = await meter(env, keyId, "read");
  const now = Date.now();
  const sessions = await Promise.all(voice.map(async (s) => {
    if (!billable(s, env, now)) return s;
    const bill = await elevenLabsBill(env, s.conversationId).catch(() => null);
    const update = bill ?? { billRetryAt: now + BILL_RETRY_MS };
    await meter(env, keyId, "voice", { session: { id: s.id, ...update } });
    return { ...s, ...update };
  }));

  const ms = closed.ms + sessions.reduce((sum, s) => sum + lengthOf(s), 0);
  return {
    voiceMinutes: Math.round(ms / 6_000) / 10,
    voiceUsd: roundUsd(closed.usd + sessions.reduce((sum, s) => sum + usdOf(s), 0)),
    deepgramUsd: roundUsd(closed.deepgramUsd + cappedUsd(sessions)),
    lastActivityAt: activity?.at ?? null,
    lastActivityKind: activity?.kind ?? null,
    conversationEngine: openSessions(sessions, now)[0]?.engine ?? null,
  };
}

/** Dollars of Deepgram the key has left. Throws when the meter cannot be read. */
export async function voiceLeftUsd(env, keyId) {
  if (!env.LLM_BUDGET) throw new Error("LLM_BUDGET is not bound");
  const { voice = [], voiceClosed: closed = NOTHING_CLOSED } = await meter(env, keyId, "read");
  return VOICE_BUDGET_USD - roundUsd(closed.deepgramUsd + cappedUsd(voice));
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
 * revoked, and for Deepgram when the budget is spent or the conversation hits its length limit.
 * A failed Deepgram read does not cut the interview: what is left is estimated from the last
 * good read at Deepgram's price. Calls `onEnd(logReason, closeReason)` at most once; returns
 * the function that stops watching.
 */
export function watchVoiceBudget(env, key, engine, usage, leftUsd, onEnd) {
  const capped = engine === CAPPED_ENGINE;
  const endsAt = usage.startedAt + MAX_DEEPGRAM_CONVERSATION_MINUTES * 60_000;
  let timer = null;
  let stopped = false;
  let failures = 0;
  let known = { leftUsd, at: Date.now() };
  const finish = (logReason, closeReason) => {
    if (stopped) return;
    stopped = true;
    onEnd(logReason, closeReason);
  };
  const schedule = () => {
    if (stopped) return;
    if (!capped) {
      timer = setTimeout(recheck, RECHECK_MS);
      return;
    }
    const now = Date.now();
    if (now >= endsAt) return finish("voice_conversation_too_long", VOICE_TOO_LONG_REASON);
    const left = known.leftUsd - ((now - known.at) / 60_000) * PER_MINUTE[engine];
    if (left <= 0) return finish("voice_budget_exhausted", VOICE_BUDGET_REASON);
    const untilEmpty = (left / PER_MINUTE[engine]) * 60_000;
    timer = setTimeout(recheck, Math.max(1_000, Math.min(RECHECK_MS, untilEmpty, endsAt - now)));
  };
  const revoked = async () => {
    try {
      // KV drops an expired key on its own, so a key gone before its expiry is a revoked one;
      // expiry mid-interview must not cut the conversation.
      return !(await liveKeyById(key.id, env)) && Date.now() < key.record.expiresAt;
    } catch (error) {
      meterError("key_unreadable", { keyId: key.id, engine, detail: detailOf(error) });
      return false;
    }
  };
  const recheck = async () => {
    // Before the meter, so a meter that is down does not keep a revoked key talking.
    const gone = await revoked();
    // The socket may have closed while KV answered; a report now would bring the session back.
    if (stopped) return;
    if (gone) return finish("key_invalid", KEY_GONE_REASON);
    try {
      await usage.seen();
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
