import {
  requestCode, verifyCode, sessionEmail, endSession, listPeople, addPerson, removePerson,
  clientIp, withinLimit, sha256,
} from "./signin.js";
import { guard } from "./guard.js";
import { noteActivity } from "./activity.js";
import { LLM_PATHS, MAX_BUDGET_USD, budgetUsdOf, handleLlm, parseBudget, spentUsd } from "./llm.js";
import {
  AGENT_SOCKET_PATH, DEEPGRAM_SOCKET_PATH, agentConfigMissing, deepgramConfigMissing,
  handleAgentSocket, handleDeepgramSocket, issueTicket, socketUrl,
} from "./agent.js";
import { keyHint, keyName, keyNameById, liveKey, storedKeys } from "./keys.js";
import {
  CAPPED_ENGINE, VOICE_BUDGET_REASON, VOICE_BUDGET_USD, VOICE_METER_UNAVAILABLE, meterError,
  voiceLeftForNewConversation, voiceUsage,
} from "./voice.js";

export { AddressGuard } from "./guard.js";
export { LlmBudget } from "./llm.js";

/**
 * ALLOWED_ORIGINS is a comma-separated list in an environment variable, e.g.:
 *   "https://unimatch-hiring.github.io"
 * PREVIEW_ORIGINS is where pull request previews are served. Their code is unreviewed,
 * so they get the candidate's endpoints and nothing under /admin/. An Origin header is
 * trivial to forge outside a browser; this only keeps a preview page from driving the
 * admin API through a visitor's browser.
 * We echo the request Origin back instead of writing `*`, so `Vary: Origin` is
 * mandatory: without it a CDN can serve a cached header to a different origin.
 */
const CANDIDATE_PATHS = [
  "/engine", "/agent/token", AGENT_SOCKET_PATH, "/deepgram-token", DEEPGRAM_SOCKET_PATH, ...LLM_PATHS,
];

const originList = (value) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// A candidate's dev server may run on any port; the interview key still guards the call.
const LOCAL_DEV = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

function originAllowed(origin, path, env) {
  if (originList(env.ALLOWED_ORIGINS).includes(origin)) return true;
  if (!CANDIDATE_PATHS.includes(path)) return false;
  return LOCAL_DEV.test(origin) || originList(env.PREVIEW_ORIGINS).includes(origin);
}

/**
 * One JSON line per refusal, so Workers Logs can answer "why did this candidate get a 403"
 * after the fact. Only what is already public in the request line: no token, key or IP.
 * A key id in an admin path is a hash, but it still names one key, so it is masked.
 */
function logRefusal(reason, req, path, extra = {}) {
  console.log(JSON.stringify({
    reason,
    path: path.startsWith("/admin/keys/") ? "/admin/keys/:id" : path,
    origin: req.headers.get("origin"),
    method: req.method,
    ...extra,
  }));
}

/** signin.js answers its own refusals; this only reports them. */
function reported(response, reason, req, path) {
  if (response.status === 401 || response.status === 429) {
    logRefusal(`${reason}_${response.status === 429 ? "rate_limited" : "rejected"}`, req, path);
  }
  return response;
}

function corsHeaders(req, env) {
  const origin = req.headers.get("origin") ?? "";
  if (!originAllowed(origin, new URL(req.url).pathname, env)) return null;

  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "content-type,authorization,x-vibe-token,x-admin-token,x-admin-session",
    "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "access-control-max-age": "86400", // a day: no preflight on every request
    vary: "Origin",
  };
}

/** Interview keys are issued for hours, not days: a session is ~80 minutes. */
const DEFAULT_TTL_HOURS = 4;
const MAX_TTL_HOURS = 24;
// Cloudflare rejects an expirationTtl below 60 seconds.
const MIN_TTL_SECONDS = 60;

function issuedKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const body = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `vibe_${body}`;
}

/**
 * Timing-safe string comparison. `===` on secrets leaks their length and first
 * differing byte through response timing, which is enough to guess a token
 * byte by byte against a Worker that answers in milliseconds.
 */
function secretEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

const ENGINES = ["elevenlabs", "deepgram"];
const DEFAULT_ENGINE = "elevenlabs";

const engineOf = (value) => (ENGINES.includes(value) ? value : DEFAULT_ENGINE);

/** The id and engine of a live interview key, or null for a stranger. */
async function caller(token, env) {
  const live = await liveKey(token, env);
  return live && { id: live.id, record: live.record, engine: engineOf(live.record.engine) };
}

/** Not a provider token but a ticket for our own socket (agent.js), naming the key it is for. */
async function ticketUrl(req, env, keyId, path) {
  return socketUrl(req.url, await issueTicket(env.AGENT_TICKET_SECRET, keyId, path), path);
}

/** Which engine each paid endpoint spends, so a key only reaches the one it is set to. */
const ENDPOINT_ENGINE = { "/agent/token": "elevenlabs", "/deepgram-token": "deepgram" };

/**
 * The shared password, kept for one job only: seeding the allowlist while it is empty.
 * Once anyone is on it, the password is dead — otherwise one static string that never
 * expires could rewrite the list and put its holder's own Slack account on it. It never
 * mints interview keys.
 */
async function bootstrapAllowed(req, env) {
  if (!env.ADMIN_TOKEN || !secretEquals(req.headers.get("x-admin-token") ?? "", env.ADMIN_TOKEN)) return false;
  const { keys } = await env.KEYS.list({ prefix: "admin:" });
  return keys.length === 0;
}

async function issueInterviewKey(req, env, json, who) {
  const body = await req.json().catch(() => ({}));
  const hours = Number(body.hours) || DEFAULT_TTL_HOURS;
  if (!(hours > 0) || hours > MAX_TTL_HOURS) {
    return json({ error: `hours must be between 0 and ${MAX_TTL_HOURS}` }, 400);
  }
  const budgetUsd = parseBudget(body.budgetUsd);
  if (budgetUsd === null) return json({ error: `budgetUsd must be above 0 and at most ${MAX_BUDGET_USD}` }, 400);
  // Counted exactly, per person: Cloudflare's limiter has no window longer than a minute.
  if (!(await guard(env, who, "mint")).ok) return json({ error: "too many keys this hour" }, 429);

  const label = typeof body.label === "string" ? body.label.slice(0, 80) : "";
  const engine = engineOf(body.engine);
  const token = issuedKey();
  const issuedAt = Date.now();
  // KV refuses a TTL under a minute, so the stored lifetime — not the requested one — is
  // what expiresAt has to describe. Otherwise the page calls a key expired while the
  // Worker still honours it.
  const ttlSeconds = Math.max(MIN_TTL_SECONDS, Math.round(hours * 3600));
  const hint = keyHint(token);
  const record = { label, engine, budgetUsd, hint, issuedAt, expiresAt: issuedAt + ttlSeconds * 1000 };
  const id = await sha256(token);

  await env.KEYS.put(keyName(id), JSON.stringify(record), { expirationTtl: ttlSeconds });

  // The only time the full key leaves the Worker: it has to reach the candidate.
  return json({ token, id, ...record });
}

/**
 * Moves a live key to the other engine, e.g. when ElevenLabs is down mid-session. The
 * record is rewritten with what is left of its lifetime, so switching never extends a key.
 */
async function setKeyEngine(id, req, env, json) {
  const body = await req.json().catch(() => ({}));
  if (!ENGINES.includes(body.engine)) {
    return json({ error: `engine must be one of ${ENGINES.join(", ")}` }, 400);
  }
  const name = await keyNameById(id, env);
  const raw = name && (await env.KEYS.get(name));
  if (!raw) return json({ error: "no such key" }, 404);
  const stored = JSON.parse(raw);
  const leftSeconds = Math.round(((stored.expiresAt ?? 0) - Date.now()) / 1000);
  if (leftSeconds < MIN_TTL_SECONDS) return json({ error: "key is about to expire" }, 409);
  const record = { ...stored, engine: body.engine };
  await env.KEYS.put(name, JSON.stringify(record), { expirationTtl: leftSeconds });
  return json({ id, engine: record.engine });
}

async function revokeKey(id, env, json) {
  // Reported rather than assumed: KV deletes a missing key without complaint, and a
  // revocation that quietly did nothing would leave a working credential behind.
  const name = await keyNameById(id, env);
  if (!name) return json({ error: "no such key" }, 404);
  await env.KEYS.delete(name);
  return json({ revoked: id });
}

async function listInterviewKeys(env, json) {
  const entries = await Promise.all(
    (await storedKeys(env)).map(async ({ name, id, hint }) => {
      const raw = await env.KEYS.get(name);
      const stored = raw ? JSON.parse(raw) : {};
      // Defaults rather than a spread of whatever is stored: a record written by an older
      // version, or a hand-made KV entry, otherwise reaches the page without expiresAt and
      // renders as "NaNm left".
      return {
        id,
        hint: hint ?? stored.hint ?? "…",
        label: stored.label ?? "",
        engine: engineOf(stored.engine),
        issuedAt: stored.issuedAt ?? 0,
        expiresAt: stored.expiresAt ?? 0,
        budgetUsd: budgetUsdOf(stored),
        // One meter failing must not take the whole list down with it.
        spentUsd: await spentUsd(env, id).catch(() => undefined),
        ...(await voiceUsage(env, id).catch((error) => {
          meterError("voice_meter_unreadable", { keyId: id, detail: String(error?.message ?? error) });
          return { voiceUnavailable: true };
        })),
        voiceBudgetUsd: VOICE_BUDGET_USD,
      };
    }),
  );
  entries.sort((a, b) => b.issuedAt - a.issuedAt);
  return json({ keys: entries });
}

export default {
  async fetch(req, env, ctx) {
    const cors = corsHeaders(req, env);
    const json = (body, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...(cors ?? {}) },
      });

    const path = new URL(req.url).pathname;
    const refuse = (reason, status, error) => {
      logRefusal(reason, req, path);
      return json({ error }, status);
    };

    // Unknown origin: we do not confirm the preflight, the browser blocks the
    // request itself. A body without CORS headers is unreadable to the caller anyway.
    // No Origin at all is a server or curl, not a browser: CORS does not apply and the key
    // decides. Candidates write their own backend, so the candidate paths must answer it;
    // the admin API never does.
    const serverCall = !req.headers.has("origin") && CANDIDATE_PATHS.includes(path);
    if (!cors && !serverCall) return refuse("origin_not_allowed", 403, "origin not allowed");
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors ?? {} });

    // Interview key management. Guarded by ADMIN_TOKEN, and answers 404 without a KV
    // namespace so a deployment that never bound one does not advertise the feature.
    // Sign-in by Slack code. Both are open: an address is not a secret, and the
    // answer to a code request is the same for every address — anything else would
    // let a stranger enumerate who has access.
    if (path === "/admin/signin" && req.method === "POST") {
      if (!env.KEYS) return json({ error: "not found" }, 404);
      return reported(await requestCode(req, env, json, ctx), "signin", req, path);
    }
    if (path === "/admin/verify" && req.method === "POST") {
      if (!env.KEYS) return json({ error: "not found" }, 404);
      return reported(await verifyCode(req, env, json, ctx), "verify", req, path);
    }
    if (path === "/admin/signout" && req.method === "POST") {
      if (!env.KEYS) return json({ error: "not found" }, 404);
      return endSession(req, env, json);
    }

    if (path.startsWith("/admin/")) {
      if (!env.KEYS) return json({ error: "not found" }, 404);
      const signedIn = await sessionEmail(req, env);
      // Minting keys spends our ElevenLabs quota, so it takes a named person who passed
      // a code. An empty allowlist also answers to the bootstrap password, to seed it.
      const who = signedIn ?? (path.startsWith("/admin/people") && (await bootstrapAllowed(req, env))
        ? "bootstrap"
        : null);
      if (!who) return refuse("admin_unauthorized", 401, "nope");

      if (path === "/admin/people") {
        if (req.method === "GET") return listPeople(env, json);
        if (req.method === "POST") return addPerson(req, env, json);
      }
      if (req.method === "DELETE" && path.startsWith("/admin/people/")) {
        return removePerson(decodeURIComponent(path.slice("/admin/people/".length)), who, env, json);
      }

      if (path.startsWith("/admin/keys")) {
        if (req.method === "POST" && path === "/admin/keys") {
          return reported(await issueInterviewKey(req, env, json, who), "mint", req, path);
        }
        if (req.method === "GET" && path === "/admin/keys") return listInterviewKeys(env, json);
        // Keys are named by id, never by the key itself, so the key never sits in a URL or a log.
        const id = decodeURIComponent(path.slice("/admin/keys/".length));
        if (!id) return json({ error: "key id required" }, 400);
        if (req.method === "PATCH") return setKeyEngine(id, req, env, json);
        if (req.method === "DELETE") return revokeKey(id, env, json);
        return json({ error: "method not allowed" }, 405);
      }
    }

    if (LLM_PATHS.includes(path)) {
      return handleLlm(req, env, ctx, { path, json, refuse: (reason) => logRefusal(reason, req, path) });
    }

    if (path === AGENT_SOCKET_PATH || path === DEEPGRAM_SOCKET_PATH) {
      const handle = path === AGENT_SOCKET_PATH ? handleAgentSocket : handleDeepgramSocket;
      return handle(req, env, ctx, {
        json,
        refuse,
        log: (reason, extra) => logRefusal(reason, req, path, extra),
      });
    }

    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (path !== "/engine" && !Object.hasOwn(ENDPOINT_ENGINE, path)) return json({ error: "not found" }, 404);

    // The address limit comes first so guessing keys costs a stranger as much as using one.
    if (!(await withinLimit(env.TOKEN_IP_LIMIT, clientIp(req)))) {
      return refuse("ip_rate_limited", 429, "too many requests");
    }
    const token = req.headers.get("x-vibe-token") ?? "";
    const who = await caller(token, env);
    if (!who) return refuse("key_invalid", 401, "nope");
    // Hashed so the limiter never holds a live credential; minting shares one budget.
    const bucket = `${path === "/engine" ? "engine" : "mint"}:${await sha256(token)}`;
    // Before the key's budget, so a request the key could never make does not spend it.
    if (ENDPOINT_ENGINE[path] && ENDPOINT_ENGINE[path] !== who.engine) {
      return refuse("engine_mismatch", 403, "key is set to another engine");
    }
    if (!(await withinLimit(env.TOKEN_KEY_LIMIT, bucket))) {
      return refuse("key_rate_limited", 429, "too many requests");
    }

    // Asked before every conversation, so a switch in the admin page applies to the next one.
    if (path === "/engine") return json({ engine: who.engine });

    if (who.engine === CAPPED_ENGINE) {
      const leftUsd = await voiceLeftForNewConversation(env, who.id, who.engine);
      if (leftUsd === undefined) return refuse("voice_meter_unavailable", 503, VOICE_METER_UNAVAILABLE);
      if (leftUsd <= 0) return refuse("voice_budget_exhausted", 402, VOICE_BUDGET_REASON);
    }

    // The agent id never reaches the page, and the agent only answers the Origin the Worker sets.
    if (path === "/agent/token") {
      const missing = agentConfigMissing(env);
      if (missing) return refuse("agent_not_configured", 503, `agent proxy not configured: ${missing} is not set`);
      noteActivity(env, ctx, who, "elevenlabs");
      return json({ url: await ticketUrl(req, env, who.id, AGENT_SOCKET_PATH) });
    }

    // No Deepgram grant any more: with one the page picked the models and so the price.
    if (path === "/deepgram-token") {
      const missing = deepgramConfigMissing(env);
      if (missing) return refuse("deepgram_not_configured", 503, `deepgram proxy not configured: ${missing} is not set`);
      noteActivity(env, ctx, who, "deepgram");
      return json({ url: await ticketUrl(req, env, who.id, DEEPGRAM_SOCKET_PATH) });
    }

    return json({ error: "not found" }, 404);
  },
};
