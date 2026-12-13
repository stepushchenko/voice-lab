import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index.js";
import { TICKET_TTL_SECONDS } from "./agent.js";

const ORIGIN = "http://localhost:5173";
const AGENT_ID = "agent_test";

function env(over = {}) {
  const keys = new Map([["key:vibe_el", JSON.stringify({ engine: "elevenlabs", expiresAt: Date.now() + 3600_000 })]]);
  return {
    ALLOWED_ORIGINS: ORIGIN,
    ELEVENLABS_AGENT_ID: AGENT_ID,
    AGENT_TICKET_SECRET: "ticket-secret",
    KEYS: { get: async (k) => keys.get(k) ?? null },
    ...over,
  };
}

/** One end of a WebSocket as the Workers runtime hands it out: records what it was told. */
class FakeSocket extends EventTarget {
  sent = [];
  closed = null;
  accepted = false;
  accept() {
    this.accepted = true;
  }
  send(data) {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(data);
  }
  close(code, reason) {
    if (this.closed) throw new Error("socket closed");
    // Like the runtime: these codes describe a close but cannot be sent.
    if (code === 1005 || code === 1006) throw new TypeError(`invalid close code ${code}`);
    this.closed = { code, reason };
  }
  receive(data) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  hangUp(code, reason) {
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

/** Node refuses status 101; the Workers runtime answers an upgrade with it. */
class WorkersResponse extends Response {
  constructor(body, init = {}) {
    super(body, init.status === 101 ? { ...init, status: 200 } : init);
    if (init.status === 101) {
      Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: init.webSocket } });
    }
  }
}

/** The page's socket pair, and ElevenLabs answering the upgrade with `upstream`. */
function stubSockets({ upstreamStatus = 101 } = {}) {
  const client = new FakeSocket();
  const server = new FakeSocket();
  const upstream = new FakeSocket();
  vi.stubGlobal("WebSocketPair", function WebSocketPair() {
    return { 0: client, 1: server };
  });
  vi.stubGlobal("Response", WorkersResponse);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    upstreamStatus === 101
      ? { status: 101, webSocket: upstream }
      : new WorkersResponse("forbidden", { status: upstreamStatus }),
  );
  return { client, server, upstream, fetchSpy };
}

async function socketUrl(e = env()) {
  const r = await worker.fetch(
    new Request("https://worker.test/agent/token", {
      method: "POST",
      headers: { origin: ORIGIN, "x-vibe-token": "vibe_el" },
    }),
    e,
  );
  return (await r.json()).url;
}

/** What the SDK sends: its own query appended, the convai subprotocol, the page's Origin. */
function upgrade(url, { origin = ORIGIN } = {}) {
  const http = `${url.replace(/^ws/, "http")}&source=js_sdk&version=1.17.0`;
  return new Request(http, {
    headers: { origin, upgrade: "websocket", "sec-websocket-protocol": "convai" },
  });
}

const withTicket = (url, ticket) => {
  const u = new URL(url);
  u.searchParams.set("ticket", ticket);
  return u.toString();
};

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("the agent socket ticket", () => {
  it("opens the conversation with a fresh ticket", async () => {
    const url = await socketUrl();
    stubSockets();
    const r = await worker.fetch(upgrade(url), env());
    expect(r.status).toBe(101);
    expect(r.headers.get("sec-websocket-protocol"), "a browser drops a socket without it").toBe("convai");
  });

  it("refuses a socket without a ticket before upgrading", async () => {
    const url = await socketUrl();
    const { fetchSpy } = stubSockets();
    const bare = new URL(url);
    bare.search = "";
    const r = await worker.fetch(upgrade(`${bare}?x=1`), env());
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a ticket with a forged signature", async () => {
    const url = await socketUrl();
    const ticket = new URL(url).searchParams.get("ticket");
    const [expires, nonce] = ticket.split(".");
    const { fetchSpy } = stubSockets();
    const r = await worker.fetch(upgrade(withTicket(url, `${expires}.${nonce}.AAAA`)), env());
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a ticket whose expiry was pushed forward", async () => {
    const url = await socketUrl();
    const [expires, nonce, signature] = new URL(url).searchParams.get("ticket").split(".");
    stubSockets();
    const later = `${Number(expires) + 3_600_000}.${nonce}.${signature}`;
    const r = await worker.fetch(upgrade(withTicket(url, later)), env());
    expect(r.status).toBe(401);
  });

  it("refuses a ticket signed with another secret", async () => {
    const url = await socketUrl(env({ AGENT_TICKET_SECRET: "someone-elses" }));
    stubSockets();
    const r = await worker.fetch(upgrade(url), env());
    expect(r.status).toBe(401);
  });

  it("refuses a ticket once its minute is over", async () => {
    const url = await socketUrl();
    const { fetchSpy } = stubSockets();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (TICKET_TTL_SECONDS + 1) * 1000);
    const r = await worker.fetch(upgrade(url), env());
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses an unknown origin even with a valid ticket", async () => {
    const url = await socketUrl();
    stubSockets();
    const r = await worker.fetch(upgrade(url, { origin: "https://unknown.example.test" }), env());
    expect(r.status).toBe(403);
  });

  it("logs why a ticket was refused without writing the ticket down", async () => {
    const url = await socketUrl();
    const ticket = new URL(url).searchParams.get("ticket");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + (TICKET_TTL_SECONDS + 1) * 1000);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(upgrade(url), env());
    const lines = log.mock.calls.map(([l]) => l).join("\n");
    expect(JSON.parse(lines).reason).toBe("ticket_expired");
    expect(lines).not.toContain(ticket.split(".")[2]);
  });
});

describe("a Worker without the agent secrets", () => {
  it("says which secret is missing instead of handing out a socket", async () => {
    const r = await worker.fetch(
      new Request("https://worker.test/agent/token", {
        method: "POST",
        headers: { origin: ORIGIN, "x-vibe-token": "vibe_el" },
      }),
      env({ AGENT_TICKET_SECRET: undefined }),
    );
    expect(r.status).toBe(503);
    expect((await r.json()).error).toContain("AGENT_TICKET_SECRET");
  });

  it("refuses the socket when the agent id is not set", async () => {
    const url = await socketUrl();
    const { fetchSpy } = stubSockets();
    const r = await worker.fetch(upgrade(url), env({ ELEVENLABS_AGENT_ID: undefined }));
    expect(r.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the agent id out of the public repository", () => {
    const toml = readFileSync(`${process.cwd()}/worker/wrangler.toml`, "utf8");
    expect(toml).not.toMatch(/agent_[a-z0-9]{20,}/);
  });
});

describe("relaying the conversation", () => {
  async function connected() {
    const url = await socketUrl();
    const sockets = stubSockets();
    const response = await worker.fetch(upgrade(url), env());
    return { ...sockets, response };
  }

  it("connects to the agent from the id in the secret and the Origin on the allowlist", async () => {
    const { fetchSpy } = await connected();
    const [target, init] = fetchSpy.mock.calls[0];
    const url = new URL(String(target));
    const headers = new Headers(init.headers);
    expect(`${url.origin}${url.pathname}`).toBe("https://api.elevenlabs.io/v1/convai/conversation");
    expect(url.searchParams.get("agent_id")).toBe(AGENT_ID);
    expect(headers.get("origin")).toBe("https://unimatch-hiring.github.io");
    expect(headers.get("upgrade")).toBe("websocket");
  });

  it("passes the SDK's source and version on, and never the ticket", async () => {
    const { fetchSpy } = await connected();
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.searchParams.get("source")).toBe("js_sdk");
    expect(url.searchParams.get("version")).toBe("1.17.0");
    expect(url.searchParams.has("ticket")).toBe(false);
  });

  it("carries frames both ways, text and binary", async () => {
    const { server, upstream } = await connected();
    const audio = new Uint8Array([1, 2, 3]).buffer;
    server.receive('{"type":"conversation_initiation_client_data"}');
    server.receive(audio);
    upstream.receive('{"type":"conversation_initiation_metadata"}');
    expect(upstream.sent).toEqual(['{"type":"conversation_initiation_client_data"}', audio]);
    expect(server.sent).toEqual(['{"type":"conversation_initiation_metadata"}']);
  });

  it("hands the agent's 3000 to the page with its reason", async () => {
    const { server, upstream } = await connected();
    upstream.hangUp(3000, "origin not allowed");
    expect(server.closed).toEqual({ code: 3000, reason: "origin not allowed" });
  });

  it("hands a policy close (1008) to the page too", async () => {
    const { server, upstream } = await connected();
    upstream.hangUp(1008, "override not allowed");
    expect(server.closed).toEqual({ code: 1008, reason: "override not allowed" });
  });

  it("turns an abnormal upstream close into 1011, which can be sent", async () => {
    const { server, upstream } = await connected();
    upstream.hangUp(1006, "");
    expect(server.closed.code).toBe(1011);
  });

  it("ends the agent's conversation when the page hangs up", async () => {
    const { server, upstream } = await connected();
    server.hangUp(1000, "User ended conversation");
    expect(upstream.closed).toEqual({ code: 1000, reason: "User ended conversation" });
  });

  it("closes the page's socket with a reason when the agent refuses the upgrade", async () => {
    const url = await socketUrl();
    const { server } = stubSockets({ upstreamStatus: 403 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await worker.fetch(upgrade(url), env());
    expect(r.status).toBe(101);
    expect(server.closed.code).toBe(1011);
    expect(server.closed.reason).toContain("403");
    expect(JSON.parse(log.mock.calls[0][0]).reason).toBe("upstream_failed");
  });
});
