/**
 * Both voice engines run through this Worker: the page holds a short-lived ticket, the
 * Worker holds the agent id and the Deepgram key. ElevenLabs checks the Origin of the
 * upgrade request against the agent's allowlist, and only a server can set that header, so
 * the agent stays closed to anyone who merely learns its id. Deepgram is told which models
 * to run by the Worker, whatever the page asks for, so a minute costs what we priced.
 */

import { liveKeyById } from "./keys.js";
import {
  CAPPED_ENGINE, VOICE_BUDGET_REASON, VOICE_BUSY_REASON, VOICE_METER_UNAVAILABLE, VOICE_METER_WRITE_REASON,
  voiceLeftForNewConversation, voiceSession, watchVoiceBudget,
} from "./voice.js";

export const AGENT_SOCKET_PATH = "/agent/ws";
export const DEEPGRAM_SOCKET_PATH = "/deepgram/ws";
/** Long enough for the page to open the socket right after asking, too short to pass around. */
export const TICKET_TTL_SECONDS = 60;
/** The one host on the agent's allowlist. */
export const AGENT_ORIGIN = "https://unimatch-hiring.github.io";
const UPSTREAM = "https://api.elevenlabs.io/v1/convai/conversation";
const SUBPROTOCOL = "convai";
/** What the SDK appends to the URL; it reaches ElevenLabs as if the page had connected. */
const FORWARDED_QUERY = ["source", "version"];

const DEEPGRAM_UPSTREAM = "https://agent.deepgram.com/v1/agent/converse";
/** Deepgram's Standard tier, the price voice.js counts with. */
export const DEEPGRAM_MODELS = {
  listen: "nova-3",
  think: { type: "open_ai", model: "gpt-4o-mini" },
  speak: "aura-2-thalia-en",
};
/** Messages that switch models mid-conversation; the relay ends the call instead. */
const MODEL_CHANGES = ["UpdateSpeak", "UpdateThink"];

const enc = new TextEncoder();

const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const fromBase64url = (text) => {
  const plain = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(plain, (c) => c.charCodeAt(0));
};

const hmacKey = (secret) =>
  crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

/** What is missing for the proxy to work, or null. Names only, never values. */
export function agentConfigMissing(env) {
  if (!env.AGENT_TICKET_SECRET) return "AGENT_TICKET_SECRET";
  if (!env.ELEVENLABS_AGENT_ID) return "ELEVENLABS_AGENT_ID";
  return null;
}

export function deepgramConfigMissing(env) {
  if (!env.AGENT_TICKET_SECRET) return "AGENT_TICKET_SECRET";
  if (!env.DEEPGRAM_API_KEY) return "DEEPGRAM_API_KEY";
  return null;
}

/**
 * The ticket names the key it was issued to, so the socket can meter that key, and is signed
 * for one socket path, so an ElevenLabs ticket does not open Deepgram or the other way round.
 */
export async function issueTicket(secret, keyId, path, now = Date.now()) {
  const expires = now + TICKET_TTL_SECONDS * 1000;
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `${expires}.${nonce}.${keyId}`;
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`${path} ${payload}`));
  return `${payload}.${base64url(signature)}`;
}

/** { verdict: "ok", keyId, nonce, expires }, or the verdict why it is refused: missing, invalid, expired. */
export async function checkTicket(ticket, secret, path, now = Date.now()) {
  if (!ticket) return { verdict: "missing" };
  const parts = ticket.split(".");
  if (parts.length !== 4) return { verdict: "invalid" };
  const [expires, nonce, keyId, signature] = parts;
  let signatureBytes;
  try {
    signatureBytes = fromBase64url(signature);
  } catch {
    return { verdict: "invalid" };
  }
  // subtle.verify compares in constant time, unlike comparing two strings.
  const valid = await crypto.subtle.verify(
    "HMAC", await hmacKey(secret), signatureBytes, enc.encode(`${path} ${expires}.${nonce}.${keyId}`),
  );
  if (!valid) return { verdict: "invalid" };
  return Number(expires) > now ? { verdict: "ok", keyId, nonce, expires: Number(expires) } : { verdict: "expired" };
}

/** Where the page opens its socket: this Worker, on whatever host the request reached. */
export function socketUrl(requestUrl, ticket, path = AGENT_SOCKET_PATH) {
  const url = new URL(path, requestUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams({ ticket }).toString();
  return url.toString();
}

/** A WebSocket close reason is capped at 123 bytes; a longer one makes close() throw. */
function shortReason(reason) {
  let out = String(reason ?? "");
  while (enc.encode(out).length > 123) out = out.slice(0, -1);
  return out;
}

/**
 * Closes with the peer's code when the runtime lets us send it. 1005 and 1006 only ever
 * describe a close, they cannot be sent, so those become 1011.
 */
function closeWith(socket, code, reason) {
  const text = shortReason(reason);
  try {
    socket.close(code, text);
  } catch {
    try {
      socket.close(1011, text);
    } catch {
      // Already closed: nothing left to tell.
    }
  }
}

/** `rewrite` may change a frame on its way, or return null to drop it. */
function pipe(from, to, { onClose, rewrite } = {}) {
  from.addEventListener("message", (event) => {
    const data = rewrite ? rewrite(event.data) : event.data;
    if (data === null) return;
    try {
      to.send(data);
    } catch {
      // The other side is gone; its own close event ends both.
    }
  });
  from.addEventListener("close", (event) => {
    onClose?.(event);
    closeWith(to, event.code, event.reason);
  });
  from.addEventListener("error", () => closeWith(to, 1011, "connection error"));
}

function upgradeResponse(client, req, subprotocol) {
  const asked = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
  // A browser drops the socket if it offered a subprotocol and the answer names none.
  const headers = subprotocol && asked.includes(subprotocol) ? { "sec-websocket-protocol": subprotocol } : {};
  return new Response(null, { status: 101, webSocket: client, headers });
}

/**
 * The part both engines share: ticket, a key that is still live, the upstream socket and a
 * relay both ways, close codes included. `spec` says how to reach the provider and what to
 * watch on the way.
 */
async function relay(req, env, ctx, { json, refuse, log }, spec) {
  if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
    return json({ error: "expected a websocket upgrade" }, 426);
  }
  const missing = spec.missing(env);
  if (missing) return refuse(`${spec.label}_not_configured`, 503, `${spec.label} proxy not configured: ${missing} is not set`);

  const query = new URL(req.url).searchParams;
  const ticket = await checkTicket(query.get("ticket"), env.AGENT_TICKET_SECRET, spec.path);
  if (ticket.verdict !== "ok") return refuse(`ticket_${ticket.verdict}`, 401, `ticket ${ticket.verdict}`);
  const { keyId } = ticket;
  // Revoking a key also stops a ticket issued to it a few seconds earlier.
  const key = await liveKeyById(keyId, env);
  if (!key) return refuse("key_invalid", 401, "key is no longer valid");

  /** The page shows a close reason; a refused handshake would reach it as a bare 1006. */
  const closedAtOnce = (code, reason) => {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    closeWith(server, code, reason);
    return upgradeResponse(client, req, spec.subprotocol);
  };

  // A ticket lives a minute, so the budget is checked again here, not only when it is issued.
  if (spec.engine === CAPPED_ENGINE) {
    const leftUsd = await voiceLeftForNewConversation(env, keyId, spec.engine);
    if (leftUsd === undefined) return refuse("voice_meter_unavailable", 503, VOICE_METER_UNAVAILABLE);
    if (leftUsd <= 0) {
      log("voice_budget_exhausted");
      return closedAtOnce(1008, VOICE_BUDGET_REASON);
    }
  }

  // On the meter before the provider is called, or a socket could talk unmetered.
  const usage = voiceSession(env, ctx, key, spec.engine);
  let opened;
  try {
    opened = await usage.open(ticket);
  } catch {
    return closedAtOnce(1011, VOICE_METER_WRITE_REASON);
  }
  if (opened.refused === "ticket_used") return refuse("ticket_used", 401, "ticket used");
  if (opened.refused === "budget") {
    log("voice_budget_exhausted");
    return closedAtOnce(1008, VOICE_BUDGET_REASON);
  }
  if (opened.refused === "busy") {
    log("voice_sessions_busy");
    return closedAtOnce(1008, VOICE_BUSY_REASON);
  }

  let upstream = null;
  let failure = "";
  try {
    const r = await fetch(spec.target(query), { headers: { upgrade: "websocket", ...spec.headers } });
    upstream = r.webSocket ?? null;
    if (!upstream) failure = `${spec.engine} refused the connection (${r.status})`;
  } catch {
    failure = `${spec.engine} unreachable`;
  }
  if (!upstream) {
    usage.end();
    log("upstream_failed", { detail: failure });
    return closedAtOnce(1011, failure);
  }

  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  upstream.accept();
  const hangUp = (reason) => {
    unwatch();
    usage.end();
    closeWith(server, 1008, reason);
    closeWith(upstream, 1000, "");
  };
  const unwatch = watchVoiceBudget(env, key, spec.engine, usage, opened.leftUsd, (logReason, closeReason) => {
    log(logReason);
    hangUp(closeReason);
  });
  for (const socket of [server, upstream]) {
    for (const type of ["close", "error"]) {
      socket.addEventListener(type, () => {
        unwatch();
        usage.end();
      });
    }
  }
  pipe(upstream, server, {
    rewrite: spec.fromUpstream && ((data) => spec.fromUpstream(data, usage)),
    onClose: (event) => {
      if (event.code !== 1000) log("upstream_closed", { code: event.code, closeReason: shortReason(event.reason) });
    },
  });
  pipe(server, upstream, { rewrite: spec.fromPage && ((data) => spec.fromPage(data, hangUp)) });
  return upgradeResponse(client, req, spec.subprotocol);
}

function conversationIdOf(data) {
  if (typeof data !== "string" || !data.includes("conversation_initiation_metadata")) return null;
  try {
    return JSON.parse(data).conversation_initiation_metadata_event?.conversation_id ?? null;
  } catch {
    return null;
  }
}

/**
 * Opens the agent conversation for a page holding a valid ticket. 3000 and 1008 from
 * ElevenLabs are how the page learns why it was cut, so they pass through.
 */
export function handleAgentSocket(req, env, ctx, tools) {
  return relay(req, env, ctx, tools, {
    engine: "elevenlabs",
    label: "agent",
    path: AGENT_SOCKET_PATH,
    missing: agentConfigMissing,
    subprotocol: SUBPROTOCOL,
    headers: { origin: AGENT_ORIGIN, "sec-websocket-protocol": SUBPROTOCOL },
    target(query) {
      const target = new URL(UPSTREAM);
      target.searchParams.set("agent_id", env.ELEVENLABS_AGENT_ID);
      for (const name of FORWARDED_QUERY) {
        if (query.has(name)) target.searchParams.set(name, query.get(name));
      }
      return target.toString();
    },
    fromUpstream(data, usage) {
      // Audio frames are JSON too, and large: stop looking once the id is known.
      if (!usage.named) usage.name(conversationIdOf(data));
      return data;
    },
  });
}

/** The page's Settings with our models in place of whatever it asked for; the rest is kept. */
export function pinModels(settings) {
  const agent = settings.agent ?? {};
  const think = (Array.isArray(agent.think) ? agent.think[0] : agent.think) ?? {};
  // `endpoint` would point Deepgram at an LLM or TTS of the page's choosing.
  const { provider: _provider, endpoint: _endpoint, ...thinkRest } = think;
  const listen = agent.listen?.provider ?? {};
  return {
    ...settings,
    agent: {
      ...agent,
      listen: { provider: { type: "deepgram", model: DEEPGRAM_MODELS.listen, language: listen.language } },
      think: { ...thinkRest, provider: { ...DEEPGRAM_MODELS.think } },
      speak: { provider: { type: "deepgram", model: DEEPGRAM_MODELS.speak } },
    },
  };
}

const WHITESPACE = [0x20, 0x09, 0x0a, 0x0d];
const BOM = [0xef, 0xbb, 0xbf];

/**
 * Audio is binary and messages are text; a message sent as binary would skip the checks on
 * text. Anything that could read as JSON is dropped, at the cost of a rare audio frame.
 */
function looksLikeJson(data) {
  const bytes = new Uint8Array(data);
  if (BOM.every((b, i) => bytes[i] === b)) return true;
  return bytes.find((b) => !WHITESPACE.includes(b)) === 0x7b;
}

/** What the page may say to Deepgram; Settings is rewritten, model changes end the call. */
const PAGE_MESSAGES = [
  "Settings", "KeepAlive", "InjectUserMessage", "InjectAgentMessage", "FunctionCallResponse", "UpdatePrompt",
];

/** Deepgram's Voice Agent, with the API key on our side of the socket and the models pinned. */
export function handleDeepgramSocket(req, env, ctx, tools) {
  return relay(req, env, ctx, tools, {
    engine: "deepgram",
    label: "deepgram",
    path: DEEPGRAM_SOCKET_PATH,
    missing: deepgramConfigMissing,
    headers: { authorization: `Token ${env.DEEPGRAM_API_KEY}` },
    target: () => DEEPGRAM_UPSTREAM,
    fromPage(data, hangUp) {
      if (typeof data !== "string") return looksLikeJson(data) ? null : data;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return null;
      }
      if (MODEL_CHANGES.includes(message?.type)) {
        hangUp(`${message.type} is not allowed: the models are fixed`);
        return null;
      }
      if (!PAGE_MESSAGES.includes(message?.type)) return null;
      return message.type === "Settings" ? JSON.stringify(pinModels(message)) : JSON.stringify(message);
    },
  });
}
