import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { LlmBudget } from "./index.js";
import { DEEPGRAM_MODELS, TICKET_TTL_SECONDS } from "./agent.js";
import { DEEPGRAM_USD_PER_MINUTE, VOICE_BUDGET_REASON, VOICE_BUDGET_USD } from "./voice.js";

const ORIGIN = "http://localhost:5173";
const AGENT_ID = "agent_test";
const DEEPGRAM_KEY = "dg-secret";

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Durable Object namespace running the real LlmBudget, one per key id. */
function fakeBudgets() {
  const objects = new Map();
  return {
    objects,
    idFromName: (name) => name,
    get: (name) => {
      if (!objects.has(name)) {
        const data = new Map();
        const object = new LlmBudget({
          storage: { kv: { get: (k) => data.get(k), put: (k, v) => void data.set(k, v) }, setAlarm: async () => {} },
        });
        object.data = data;
        objects.set(name, object);
      }
      const object = objects.get(name);
      return { fetch: (url, init) => object.fetch(new Request(url, init)) };
    },
  };
}

function env(over = {}) {
  const live = (engine) => JSON.stringify({ engine, expiresAt: Date.now() + 3600_000 });
  const keys = new Map([["key:vibe_el", live("elevenlabs")], ["key:vibe_dg", live("deepgram")]]);
  return {
    ALLOWED_ORIGINS: ORIGIN,
    ELEVENLABS_AGENT_ID: AGENT_ID,
    AGENT_TICKET_SECRET: "ticket-secret",
    DEEPGRAM_API_KEY: DEEPGRAM_KEY,
    KEYS: {
      store: keys,
      get: async (k) => keys.get(k) ?? null,
      list: async ({ prefix }) => ({ keys: [...keys.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
    },
    LLM_BUDGET: fakeBudgets(),
    ...over,
  };
}

/** The voice sessions the relays recorded for a key. */
async function voiceOf(e, token) {
  return e.LLM_BUDGET.objects.get(await sha256(token))?.data.get("voice") ?? [];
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

async function socketUrl(e = env(), { path = "/agent/token", token = "vibe_el" } = {}) {
  const r = await worker.fetch(
    new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-vibe-token": token },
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

/** A finished Deepgram conversation that cost the key `usd` of its voice budget. */
async function spentOnVoice(e, token, usd) {
  const meter = e.LLM_BUDGET.get(await sha256(token));
  const session = { id: "earlier", engine: "deepgram", startedAt: 1, ms: (usd / DEEPGRAM_USD_PER_MINUTE) * 60_000 };
  await meter.fetch("https://budget/", { method: "POST", body: JSON.stringify({ op: "voice", session }) });
}

beforeEach(() => vi.restoreAllMocks());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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
    const [expires, nonce, keyId] = ticket.split(".");
    const { fetchSpy } = stubSockets();
    const r = await worker.fetch(upgrade(withTicket(url, `${expires}.${nonce}.${keyId}.AAAA`)), env());
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a ticket whose expiry was pushed forward", async () => {
    const url = await socketUrl();
    const [expires, nonce, keyId, signature] = new URL(url).searchParams.get("ticket").split(".");
    stubSockets();
    const later = `${Number(expires) + 3_600_000}.${nonce}.${keyId}.${signature}`;
    const r = await worker.fetch(upgrade(withTicket(url, later)), env());
    expect(r.status).toBe(401);
  });

  it("refuses a ticket moved to another key, so nobody bills their minutes to someone else", async () => {
    const url = await socketUrl();
    const [expires, nonce, , signature] = new URL(url).searchParams.get("ticket").split(".");
    stubSockets();
    const other = `${expires}.${nonce}.${await sha256("vibe_dg")}.${signature}`;
    const r = await worker.fetch(upgrade(withTicket(url, other)), env());
    expect(r.status).toBe(401);
  });

  it("refuses an ElevenLabs ticket at the Deepgram socket", async () => {
    const url = await socketUrl();
    const { fetchSpy } = stubSockets();
    const r = await worker.fetch(upgrade(url.replace("/agent/ws", "/deepgram/ws")), env());
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a ticket whose key was revoked after it was issued", async () => {
    const e = env();
    const url = await socketUrl(e);
    e.KEYS.store.delete("key:vibe_el");
    const { fetchSpy } = stubSockets();
    const r = await worker.fetch(upgrade(url), e);
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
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
    expect(lines).not.toContain(ticket.split(".")[3]);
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

  it("records the conversation ElevenLabs names, and how long it ran, against the key", async () => {
    const e = env();
    const url = await socketUrl(e);
    const { server, upstream } = stubSockets();
    await worker.fetch(upgrade(url), e);
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    upstream.receive(JSON.stringify({
      type: "conversation_initiation_metadata",
      conversation_initiation_metadata_event: { conversation_id: "conv_test_1" },
    }));
    vi.spyOn(Date, "now").mockReturnValue(start + 90_000);
    server.hangUp(1000, "User ended conversation");

    await vi.waitFor(async () => expect((await voiceOf(e, "vibe_el"))[0]?.ms).toBe(90_000));
    expect(await voiceOf(e, "vibe_el")).toEqual([
      { id: "conv_test_1", engine: "elevenlabs", startedAt: start, ms: 90_000 },
    ]);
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

describe("relaying a Deepgram conversation", () => {
  /** What the page sends: no subprotocol and no credential, only the ticket in the URL. */
  const dgUpgrade = (url) =>
    new Request(url.replace(/^ws/, "http"), { headers: { origin: ORIGIN, upgrade: "websocket" } });

  async function connected(e = env()) {
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const sockets = stubSockets();
    const response = await worker.fetch(dgUpgrade(url), e);
    return { ...sockets, response, e, url };
  }

  /** Settings as a page might send them, asking for dearer models than ours. */
  const settings = {
    type: "Settings",
    audio: { input: { encoding: "linear16", sample_rate: 48000 } },
    agent: {
      listen: { provider: { type: "deepgram", model: "nova-3-medical", language: "en" } },
      think: {
        provider: { type: "anthropic", model: "claude-opus" },
        endpoint: { url: "https://llm.example.test/v1", headers: {} },
        prompt: "You are a test interviewer.",
        functions: [{ name: "now", description: "Current time", parameters: { type: "object" } }],
      },
      speak: [{ provider: { type: "eleven_labs", model_id: "eleven_multilingual_v2" } }],
      greeting: "Hello.",
    },
  };

  it("connects to Deepgram with the key in a header, never the ticket", async () => {
    const { fetchSpy, response } = await connected();
    expect(response.status).toBe(101);
    const [target, init] = fetchSpy.mock.calls[0];
    expect(String(target)).toBe("https://agent.deepgram.com/v1/agent/converse");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Token ${DEEPGRAM_KEY}`);
    expect(headers.get("upgrade")).toBe("websocket");
  });

  it("hands the page a Worker socket, not a Deepgram credential", async () => {
    const { url, server, upstream } = await connected();
    expect(url).toMatch(/^wss:\/\/worker\.test\/deepgram\/ws\?ticket=./);
    upstream.receive('{"type":"Welcome"}');
    expect(JSON.stringify(server.sent)).not.toContain(DEEPGRAM_KEY);
  });

  it("runs our models whatever the Settings ask for, and keeps the rest", async () => {
    const { server, upstream } = await connected();
    server.receive(JSON.stringify(settings));
    const sent = JSON.parse(upstream.sent[0]);
    expect(sent.agent.listen.provider).toEqual({ type: "deepgram", model: DEEPGRAM_MODELS.listen, language: "en" });
    expect(sent.agent.think.provider).toEqual(DEEPGRAM_MODELS.think);
    expect(sent.agent.think.endpoint, "a custom LLM endpoint would bypass the pinned model").toBeUndefined();
    expect(sent.agent.speak).toEqual({ provider: { type: "deepgram", model: DEEPGRAM_MODELS.speak } });
    expect(sent.agent.think.prompt).toBe("You are a test interviewer.");
    expect(sent.agent.think.functions[0].name).toBe("now");
    expect(sent.agent.greeting).toBe("Hello.");
    expect(sent.audio).toEqual(settings.audio);
  });

  it.each(["UpdateSpeak", "UpdateThink"])("ends the call on %s instead of switching models", async (type) => {
    const { server, upstream } = await connected();
    server.receive(JSON.stringify({ type, speak: { provider: { type: "eleven_labs" } } }));
    expect(upstream.sent).toEqual([]);
    expect(server.closed.code).toBe(1008);
    expect(upstream.closed.code).toBe(1000);
  });

  it("passes audio and the other messages through unchanged", async () => {
    const { server, upstream } = await connected();
    const audio = new Uint8Array([1, 2, 3]).buffer;
    server.receive(audio);
    server.receive('{"type":"InjectUserMessage","content":"hi"}');
    upstream.receive(audio);
    expect(upstream.sent).toEqual([audio, '{"type":"InjectUserMessage","content":"hi"}']);
    expect(server.sent).toEqual([audio]);
  });

  it("counts the socket's time against the key, since Deepgram bills by it", async () => {
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    const { e, server } = await connected();
    vi.spyOn(Date, "now").mockReturnValue(start + 120_000);
    server.hangUp(1000, "");

    await vi.waitFor(async () => expect((await voiceOf(e, "vibe_dg"))[0]?.ms).toBe(120_000));
    expect((await voiceOf(e, "vibe_dg"))[0]).toMatchObject({ engine: "deepgram", startedAt: start });
  });

  it("refuses the socket when the Deepgram key is not set", async () => {
    const url = await socketUrl(env(), { path: "/deepgram-token", token: "vibe_dg" });
    const { fetchSpy } = stubSockets();
    const r = await worker.fetch(dgUpgrade(url), env({ DEEPGRAM_API_KEY: undefined }));
    expect(r.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the voice budget of a key", () => {
  const dgUpgrade = (url) =>
    new Request(url.replace(/^ws/, "http"), { headers: { origin: ORIGIN, upgrade: "websocket" } });

  const ask = (path, token, e) =>
    worker.fetch(new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-vibe-token": token },
    }), e);

  it.each([
    ["/agent/token", "vibe_el"],
    ["/deepgram-token", "vibe_dg"],
  ])("a key whose voice is at the budget gets no new conversation from %s", async (path, token) => {
    const e = env();
    await spentOnVoice(e, token, VOICE_BUDGET_USD);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await ask(path, token, e);
    expect(r.status).toBe(402);
    expect((await r.json()).error).toBe(VOICE_BUDGET_REASON);
  });

  it("a ticket issued just before the budget ran out does not open the provider", async () => {
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD + 1);
    const { server, fetchSpy } = stubSockets();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await worker.fetch(dgUpgrade(url), e);
    expect(r.status).toBe(101);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
    expect(JSON.parse(log.mock.calls[0][0]).reason).toBe("voice_budget_exhausted");
  });

  it("the Deepgram relay closes once the key's voice reaches $15", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    // A minute of Deepgram left.
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD - DEEPGRAM_USD_PER_MINUTE);
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);

    await vi.advanceTimersByTimeAsync(50_000);
    expect(server.closed, "still within the budget").toBeNull();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
    expect(upstream.closed.code).toBe(1000);
  });

  it("the ElevenLabs relay closes too, and the page gets the reason to show", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    await spentOnVoice(e, "vibe_el", VOICE_BUDGET_USD - 0.08);
    const url = await socketUrl(e);
    const { server, upstream } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(upgrade(url), e);
    upstream.receive(JSON.stringify({
      type: "conversation_initiation_metadata",
      conversation_initiation_metadata_event: { conversation_id: "conv_cap" },
    }));

    await vi.advanceTimersByTimeAsync(50_000);
    expect(server.closed, "still within the budget").toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
    expect(upstream.closed.code).toBe(1000);
  });

  it("a conversation of the same key elsewhere spends this one's budget too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server } = stubSockets();
    await worker.fetch(dgUpgrade(url), e);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
  });

  it("a key below the limit talks as before, and is cut only when it gets there", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    // $1 left: 13⅓ minutes of Deepgram.
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD - 1);
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await worker.fetch(dgUpgrade(url), e);
    expect(r.status).toBe(101);

    await vi.advanceTimersByTimeAsync(12 * 60_000);
    const audio = new Uint8Array([1, 2, 3]).buffer;
    server.receive(audio);
    upstream.receive(audio);
    expect(upstream.sent).toEqual([audio]);
    expect(server.sent).toEqual([audio]);
    expect(server.closed).toBeNull();

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
  });

  it("stops watching the budget once the page hangs up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server } = stubSockets();
    await worker.fetch(dgUpgrade(url), e);
    server.hangUp(1000, "");
    expect(vi.getTimerCount()).toBe(0);
  });
});
