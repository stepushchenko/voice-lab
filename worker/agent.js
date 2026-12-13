/**
 * The interview conversation runs through this Worker: the page holds a short-lived ticket,
 * the Worker holds the agent id. ElevenLabs checks the Origin of the upgrade request against
 * the agent's allowlist, and only a server can set that header, so the agent stays closed to
 * anyone who merely learns its id.
 */

export const AGENT_SOCKET_PATH = "/agent/ws";
/** Long enough for the page to open the socket right after asking, too short to pass around. */
export const TICKET_TTL_SECONDS = 60;
/** The one host on the agent's allowlist. */
export const AGENT_ORIGIN = "https://unimatch-hiring.github.io";
const UPSTREAM = "https://api.elevenlabs.io/v1/convai/conversation";
const SUBPROTOCOL = "convai";
/** What the SDK appends to the URL; it reaches ElevenLabs as if the page had connected. */
const FORWARDED_QUERY = ["source", "version"];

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

export async function issueTicket(secret, now = Date.now()) {
  const expires = now + TICKET_TTL_SECONDS * 1000;
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `${expires}.${nonce}`;
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return `${payload}.${base64url(signature)}`;
}

/** "ok", or why the ticket is refused: missing, invalid, expired. */
export async function checkTicket(ticket, secret, now = Date.now()) {
  if (!ticket) return "missing";
  const parts = ticket.split(".");
  if (parts.length !== 3) return "invalid";
  const [expires, nonce, signature] = parts;
  let signatureBytes;
  try {
    signatureBytes = fromBase64url(signature);
  } catch {
    return "invalid";
  }
  // subtle.verify compares in constant time, unlike comparing two strings.
  const valid = await crypto.subtle.verify(
    "HMAC", await hmacKey(secret), signatureBytes, enc.encode(`${expires}.${nonce}`),
  );
  if (!valid) return "invalid";
  return Number(expires) > now ? "ok" : "expired";
}

/** Where the page opens its socket: this Worker, on whatever host the request reached. */
export function socketUrl(requestUrl, ticket) {
  const url = new URL(AGENT_SOCKET_PATH, requestUrl);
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

function pipe(from, to, onClose) {
  from.addEventListener("message", (event) => {
    try {
      to.send(event.data);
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

function upgradeResponse(client, req) {
  const asked = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
  // A browser drops the socket if it offered a subprotocol and the answer names none.
  const headers = asked.includes(SUBPROTOCOL) ? { "sec-websocket-protocol": SUBPROTOCOL } : {};
  return new Response(null, { status: 101, webSocket: client, headers });
}

/**
 * Opens the agent conversation for a page holding a valid ticket and relays it both ways,
 * close codes included: 3000 and 1008 from ElevenLabs are how the page learns why it was cut.
 */
export async function handleAgentSocket(req, env, { json, refuse, log }) {
  if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
    return json({ error: "expected a websocket upgrade" }, 426);
  }
  const missing = agentConfigMissing(env);
  if (missing) return refuse("agent_not_configured", 503, `agent proxy not configured: ${missing} is not set`);

  const query = new URL(req.url).searchParams;
  const verdict = await checkTicket(query.get("ticket"), env.AGENT_TICKET_SECRET);
  if (verdict !== "ok") return refuse(`ticket_${verdict}`, 401, `ticket ${verdict}`);

  const target = new URL(UPSTREAM);
  target.searchParams.set("agent_id", env.ELEVENLABS_AGENT_ID);
  for (const name of FORWARDED_QUERY) {
    if (query.has(name)) target.searchParams.set(name, query.get(name));
  }

  let upstream = null;
  let failure = "";
  try {
    const r = await fetch(target.toString(), {
      headers: { upgrade: "websocket", origin: AGENT_ORIGIN, "sec-websocket-protocol": SUBPROTOCOL },
    });
    upstream = r.webSocket ?? null;
    if (!upstream) failure = `agent refused the connection (${r.status})`;
  } catch {
    failure = "agent unreachable";
  }

  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  if (!upstream) {
    log("upstream_failed", { detail: failure });
    // The SDK shows a close reason; a failed handshake would reach it as a bare 1006.
    closeWith(server, 1011, failure);
    return upgradeResponse(client, req);
  }

  upstream.accept();
  pipe(upstream, server, (event) => {
    if (event.code !== 1000) log("upstream_closed", { code: event.code, closeReason: shortReason(event.reason) });
  });
  pipe(server, upstream);
  return upgradeResponse(client, req);
}
