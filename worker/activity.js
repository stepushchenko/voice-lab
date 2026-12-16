/**
 * When a key was last used and for what, for the admin list. Kept in the key's LlmBudget object
 * (llm.js) and written there at most once every ACTIVITY_EVERY_MS.
 */

import { meter } from "./meter.js";

export const ACTIVITY_KINDS = ["llm", "elevenlabs", "deepgram"];
export const ACTIVITY_EVERY_MS = 30_000;

/** Runs inside LlmBudget. True when it wrote. */
export function recordActivity(kv, kind, now = Date.now()) {
  if (!ACTIVITY_KINDS.includes(kind)) return false;
  const last = kv.get("activity");
  if (last && now - last.at < ACTIVITY_EVERY_MS) return false;
  kv.put("activity", { at: now, kind });
  return true;
}

/** Off the request's path: a meter that is down must not refuse a call over a timestamp. */
export function noteActivity(env, ctx, key, kind) {
  if (!env.LLM_BUDGET) return;
  const done = meter(env, key.id, "activity", { activity: kind, expiresAt: key.record.expiresAt }).catch((error) =>
    console.error(`[activity] ${JSON.stringify({ keyId: key.id, kind, detail: String(error?.message ?? error) })}`));
  ctx?.waitUntil?.(done);
}
