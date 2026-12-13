/**
 * One Durable Object per admin address, holding its sign-in code and counters. KV cannot
 * count: parallel read-modify-writes see the same tally. Synchronous DO storage never yields
 * mid-step, so each check-and-increment below is atomic.
 */

const MINUTE = 60_000;

/** The code dies ten minutes after it is sent, or after this many wrong guesses. */
export const CODE_TTL_MS = 10 * MINUTE;
export const MAX_TRIES = 5;
/**
 * Codes per address and source: a short window for a fat finger, a daily ceiling for a
 * script. Counted per source, otherwise anyone who knows an admin's address could spend
 * that admin's codes for the day.
 */
export const CODE_LIMIT = 3;
export const CODE_LIMIT_WINDOW_MS = 15 * MINUTE;
export const CODES_PER_DAY = 10;
/** Codes per address from all sources together, so many machines still cannot farm codes. */
export const CODES_PER_DAY_PER_ADDRESS = 30;
const DAY_MS = 24 * 60 * MINUTE;
/** Above this many wrong codes or code requests per window: a person burns a code at five. */
export const ALERT_THRESHOLD = 10;
export const ALERT_WINDOW_MS = 10 * MINUTE;

/** Interview keys one admin may issue per hour: a day of interviews, not a stolen session's script. */
export const KEYS_PER_HOUR = 30;
const HOUR_MS = 60 * MINUTE;

const recent = (stamps, now, window) => (stamps ?? []).filter((t) => now - t < window);

/** Time between the last alert and now has to cover a whole window before the next one. */
export function alertSlot(store, { now }) {
  const last = store.get("alertedAt") ?? 0;
  if (now - last < ALERT_WINDOW_MS) return { ok: false };
  store.put("alertedAt", now);
  return { ok: true };
}

const shouldAlert = (store, count, now) => count > ALERT_THRESHOLD && alertSlot(store, { now }).ok;

/** Each source's issue times over the last day; sources gone quiet are dropped. */
function issuedBySource(store, now) {
  const entries = Object.entries(store.get("issuedBy") ?? {})
    .map(([source, stamps]) => [source, recent(stamps, now, DAY_MS)])
    .filter(([, stamps]) => stamps.length > 0);
  return Object.fromEntries(entries);
}

function refusal(issued, mine, now) {
  if (mine.filter((t) => now - t < CODE_LIMIT_WINDOW_MS).length >= CODE_LIMIT) return "window";
  if (mine.length >= CODES_PER_DAY) return "daily";
  if (issued.length >= CODES_PER_DAY_PER_ADDRESS) return "address";
  return null;
}

/** Records a code request; stores the new code's hash only if the address is under its caps. */
export function issue(store, { hash, source = "unknown", now }) {
  const requests = [...recent(store.get("requests"), now, ALERT_WINDOW_MS), now];
  store.put("requests", requests);
  const alert = shouldAlert(store, requests.length, now) ? requests.length : 0;

  const issued = recent(store.get("issued"), now, DAY_MS);
  const bySource = issuedBySource(store, now);
  const mine = bySource[source] ?? [];
  const reason = refusal(issued, mine, now);
  if (reason) return { issued: false, reason, alert };

  store.put("issued", [...issued, now]);
  store.put("issuedBy", { ...bySource, [source]: [...mine, now] });
  store.put("code", { hash, tries: 0, expiresAt: now + CODE_TTL_MS });
  return { issued: true, alert };
}

/**
 * Spends one try on the live code. The try is taken before the hash is compared, so a
 * burst of parallel guesses cannot all slip under the cap.
 */
export function verify(store, { hash, now }) {
  const code = store.get("code");
  if (!code || code.expiresAt <= now) {
    if (code) store.delete("code");
    // An address that never had a code here is not ours to count; it would only create rows.
    if (store.get("issued") === undefined) return { ok: false, reason: "expired", alert: 0 };
    return failure(store, now, "expired");
  }

  if (code.hash === hash) {
    store.delete("code");
    return { ok: true, alert: 0 };
  }

  const tries = code.tries + 1;
  if (tries >= MAX_TRIES) store.delete("code");
  else store.put("code", { ...code, tries });
  return failure(store, now, tries >= MAX_TRIES ? "burned" : "wrong");
}

function failure(store, now, reason) {
  const failures = [...recent(store.get("failures"), now, ALERT_WINDOW_MS), now];
  store.put("failures", failures);
  return { ok: false, reason, alert: shouldAlert(store, failures.length, now) ? failures.length : 0 };
}

/** Counts one key issued by this address, unless it is already at the hourly cap. */
export function mint(store, { now }) {
  const minted = recent(store.get("minted"), now, HOUR_MS);
  if (minted.length >= KEYS_PER_HOUR) return { ok: false };
  store.put("minted", [...minted, now]);
  return { ok: true };
}

const OPS = { issue, verify, mint, alertSlot };

/**
 * Plain class with a fetch handler rather than an RPC subclass: `DurableObject` comes from
 * `cloudflare:workers`, which the test runner cannot import.
 */
export class AddressGuard {
  constructor(state) {
    this.store = state.storage.kv;
  }

  async fetch(req) {
    const { op, ...args } = await req.json();
    const run = OPS[op];
    if (!run) return Response.json({ error: "unknown op" }, { status: 400 });
    return Response.json(run(this.store, { ...args, now: Date.now() }));
  }
}

/** Calls the guard of one address. */
export async function guard(env, email, op, args = {}) {
  const stub = env.GUARD.get(env.GUARD.idFromName(email));
  const r = await stub.fetch("https://guard/", {
    method: "POST",
    body: JSON.stringify({ op, ...args }),
  });
  return r.json();
}
