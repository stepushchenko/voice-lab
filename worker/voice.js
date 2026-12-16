/**
 * Voice spend per interview key. The relays in agent.js record each conversation in the
 * key's LlmBudget object (llm.js): its id, engine, start and length. Dollars are worked out
 * when the admin list is read, because ElevenLabs prices a conversation only after it ends.
 * The same estimate caps a key's voice at VOICE_BUDGET_USD.
 */

import { meter } from "./llm.js";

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

/** Voice ceiling per key, both engines together: a two-hour interview on ElevenLabs is ~$10. */
export const VOICE_BUDGET_USD = 15;
/** The close reason the page shows the candidate; a close reason is capped at 123 bytes. */
export const VOICE_BUDGET_REASON =
  `This key has used its voice budget of $${VOICE_BUDGET_USD}. Ask the interviewer for a new key.`;
/** The key's other conversations spend the same budget, so a running one re-reads it this often. */
const RECHECK_MS = 60_000;

const PER_MINUTE = { elevenlabs: ELEVENLABS_USD_PER_MINUTE, deepgram: DEEPGRAM_USD_PER_MINUTE };
const CONVERSATION_ID = /^[\w-]{1,128}$/;

/**
 * Bookkeeping for one relayed socket. `start` once the provider names the conversation,
 * `end` when either side hangs up. Writes go through waitUntil so a close still lands.
 */
export function voiceSession(env, ctx, key, engine) {
  let id = null;
  let startedAt = 0;
  let ended = false;
  const write = (session) => {
    if (!env.LLM_BUDGET) return;
    const done = meter(env, key.id, "voice", { session, expiresAt: key.record.expiresAt }).catch(() => {});
    ctx?.waitUntil?.(done);
  };
  return {
    get started() {
      return id !== null;
    },
    start(conversationId) {
      if (id || !CONVERSATION_ID.test(conversationId ?? "")) return;
      id = conversationId;
      startedAt = Date.now();
      write({ id, engine, startedAt });
    },
    end() {
      if (!id || ended) return;
      ended = true;
      write({ id, engine, startedAt, ms: Date.now() - startedAt });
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

/**
 * { voiceMinutes, voiceUsd } for a key. A session still open counts up to now; one without a
 * bill yet is estimated at the list price per minute. Bills are kept once fetched.
 */
export async function voiceUsage(env, keyId, now = Date.now()) {
  if (!env.LLM_BUDGET) return { voiceMinutes: 0, voiceUsd: 0 };
  const { voice = [] } = await meter(env, keyId, "read");
  const sessions = await Promise.all(voice.map(async (s) => {
    if (s.engine !== "elevenlabs" || typeof s.costUsd === "number" || !env.ELEVENLABS_API_KEY) return s;
    const bill = await elevenLabsBill(env, s.id).catch(() => null);
    if (!bill) return s;
    await meter(env, keyId, "voice", { session: { id: s.id, ...bill } });
    return { ...s, ...bill };
  }));

  let ms = 0;
  let usd = 0;
  for (const s of sessions) {
    const length = s.ms ?? Math.max(0, now - (s.startedAt ?? now));
    ms += length;
    usd += typeof s.costUsd === "number" ? s.costUsd : (length / 60_000) * (PER_MINUTE[s.engine] ?? 0);
  }
  return { voiceMinutes: Math.round(ms / 6_000) / 10, voiceUsd: Math.round(usd * 10_000) / 10_000 };
}

/**
 * Dollars of voice the key has left. A meter that cannot be read leaves the conversation
 * running: an interview cut by a storage hiccup costs more than a minute of overspend.
 */
export async function voiceLeftUsd(env, keyId) {
  if (!env.LLM_BUDGET) return Infinity;
  try {
    return VOICE_BUDGET_USD - (await voiceUsage(env, keyId)).voiceUsd;
  } catch {
    return Infinity;
  }
}

/**
 * Calls `onExhausted` once the key's voice reaches the budget, starting from `leftUsd`.
 * Returns the function that stops watching.
 */
export function watchVoiceBudget(env, keyId, engine, leftUsd, onExhausted) {
  let timer = null;
  let stopped = false;
  const schedule = (left) => {
    if (stopped) return;
    if (left <= 0) {
      stopped = true;
      onExhausted();
      return;
    }
    const untilEmpty = (left / PER_MINUTE[engine]) * 60_000;
    timer = setTimeout(async () => schedule(await voiceLeftUsd(env, keyId)), Math.max(1_000, Math.min(RECHECK_MS, untilEmpty)));
  };
  schedule(leftUsd);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
