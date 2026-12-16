import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { LlmBudget } from "./index.js";
import { DEEPGRAM_MODELS, TICKET_TTL_SECONDS } from "./agent.js";
import {
  DEEPGRAM_USD_PER_MINUTE, KEY_GONE_REASON, MAX_DEEPGRAM_CONVERSATION_MINUTES, VOICE_BUDGET_REASON, VOICE_BUDGET_USD,
  VOICE_BUSY_REASON, VOICE_METER_UNAVAILABLE, VOICE_METER_WRITE_REASON, VOICE_TOO_LONG_REASON,
} from "./voice.js";

const ORIGIN = "http://localhost:5173";
const AGENT_ID = "agent_test";
const DEEPGRAM_KEY = "dg-secret";

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Durable Object namespace running the real LlmBudget, one per key id, its alarm on the test's
 * clock. `down` makes every call fail, `failing` only the ops named in it.
 */
function fakeBudgets() {
  const objects = new Map();
  const budgets = {
    objects,
    down: false,
    failing: new Set(),
    idFromName: (name) => name,
    get: (name) => {
      if (!objects.has(name)) {
        const data = new Map();
        let alarm = null;
        let alarmAt = null;
        const object = new LlmBudget({
          storage: {
            kv: { get: (k) => data.get(k), put: (k, v) => void data.set(k, v) },
            getAlarm: async () => alarmAt,
            setAlarm: async (at) => {
              clearTimeout(alarm);
              alarmAt = at;
              alarm = setTimeout(() => {
                alarmAt = null;
                object.alarm();
              }, Math.max(0, at - Date.now()));
              alarm.unref?.();
            },
            deleteAll: async () => {
              clearTimeout(alarm);
              alarmAt = null;
              data.clear();
            },
          },
        });
        object.alarmAt = () => alarmAt;
        object.data = data;
        objects.set(name, object);
      }
      const object = objects.get(name);
      return {
        fetch: async (url, init) => {
          if (budgets.down || budgets.failing.has(JSON.parse(init.body).op)) throw new Error("storage unavailable");
          return object.fetch(new Request(url, init));
        },
      };
    },
  };
  return budgets;
}

/** The KV name of a key, as keys.js writes it; computed in sync so env() can stay sync. */
const keyName = (token) => `key2:${createHash("sha256").update(token).digest("hex")}`;

function env(over = {}) {
  const live = (engine) => JSON.stringify({ engine, expiresAt: Date.now() + 3600_000 });
  const keys = new Map([[keyName("vibe_el"), live("elevenlabs")], [keyName("vibe_dg"), live("deepgram")]]);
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

/** The voice sessions the relays recorded for a key, still running or waiting for a bill. */
async function voiceOf(e, token) {
  return e.LLM_BUDGET.objects.get(await sha256(token))?.data.get("voice") ?? [];
}

/** The key's finished sessions, summed. */
async function closedOf(e, token) {
  return e.LLM_BUDGET.objects.get(await sha256(token))?.data.get("voiceClosed");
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

/** Every socket pair and upstream the relay opens, fresh ones each time. */
function stubSocketPairs() {
  const pairs = [];
  const upstreams = [];
  vi.stubGlobal("WebSocketPair", function WebSocketPair() {
    const pair = { 0: new FakeSocket(), 1: new FakeSocket() };
    pairs.push(pair);
    return pair;
  });
  vi.stubGlobal("Response", WorkersResponse);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    upstreams.push(new FakeSocket());
    return { status: 101, webSocket: upstreams.at(-1) };
  });
  return { pairs, upstreams, fetchSpy };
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

async function recorded(e, token, session) {
  const meter = e.LLM_BUDGET.get(await sha256(token));
  await meter.fetch("https://budget/", { method: "POST", body: JSON.stringify({ op: "voice", session }) });
}

/** A finished Deepgram conversation that cost the key `usd` of its voice budget. */
const spentOnVoice = (e, token, usd) =>
  recorded(e, token, { id: "earlier", engine: "deepgram", startedAt: 1, ms: (usd / DEEPGRAM_USD_PER_MINUTE) * 60_000 });

/** What went to console.error under the meter's label, parsed. */
const meterLines = (spy) =>
  spy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[voice-meter] "))
    .map((line) => JSON.parse(line.slice("[voice-meter] ".length)));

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
    e.KEYS.store.delete(keyName("vibe_el"));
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
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(start);
    await worker.fetch(upgrade(url), e);
    upstream.receive(JSON.stringify({
      type: "conversation_initiation_metadata",
      conversation_initiation_metadata_event: { conversation_id: "conv_test_1" },
    }));
    vi.spyOn(Date, "now").mockReturnValue(start + 90_000);
    server.hangUp(1000, "User ended conversation");

    await vi.waitFor(async () => expect((await voiceOf(e, "vibe_el"))[0]?.ms).toBe(90_000));
    expect((await voiceOf(e, "vibe_el"))[0]).toMatchObject(
      { conversationId: "conv_test_1", engine: "elevenlabs", startedAt: start, ms: 90_000 },
    );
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

    await vi.waitFor(async () => expect((await closedOf(e, "vibe_dg"))?.ms).toBe(120_000));
    expect((await closedOf(e, "vibe_dg")).deepgramUsd).toBeCloseTo(2 * DEEPGRAM_USD_PER_MINUTE, 6);
    expect(await voiceOf(e, "vibe_dg"), "a finished session is folded into the sum").toEqual([]);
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

  it("a key whose Deepgram is at the budget gets no new Deepgram conversation", async () => {
    const e = env();
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await ask("/deepgram-token", "vibe_dg", e);
    expect(r.status).toBe(402);
    expect((await r.json()).error).toBe(VOICE_BUDGET_REASON);
  });

  it("ElevenLabs has no ceiling: a key far past the Deepgram ceiling on it still gets a conversation", async () => {
    const e = env();
    await recorded(e, "vibe_el", { id: "el-big", engine: "elevenlabs", startedAt: 1, ms: 600_000, costUsd: 40 });
    const r = await ask("/agent/token", "vibe_el", e);
    expect(r.status).toBe(200);
    const { fetchSpy } = stubSockets();
    await worker.fetch(upgrade((await r.json()).url), e);
    expect(fetchSpy, "the agent is called").toHaveBeenCalledTimes(1);
  });

  it("ElevenLabs spend does not take from what Deepgram has left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    await recorded(e, "vibe_dg", { id: "el-big", engine: "elevenlabs", startedAt: 1, ms: 600_000, costUsd: 40 });
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD - 1);
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);

    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(server.closed, "$1 of Deepgram is 13⅓ minutes").toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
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

  it("the Deepgram relay closes once the key's Deepgram reaches the ceiling", async () => {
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

  it("an ElevenLabs conversation is not cut for money, however long it runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    await recorded(e, "vibe_el", { id: "el-big", engine: "elevenlabs", startedAt: 1, ms: 600_000, costUsd: 40 });
    const url = await socketUrl(e);
    const { server } = stubSockets();
    await worker.fetch(upgrade(url), e);

    // The key lives an hour; $40 of ElevenLabs is already far past what Deepgram may spend.
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    expect(server.closed).toBeNull();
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
    const timers = vi.getTimerCount();
    server.hangUp(1000, "");
    expect(vi.getTimerCount(), "the meter's expiry alarm stays, the recheck goes").toBe(timers - 1);
  });
});

describe("a voice meter that cannot be read or written", () => {
  const dgUpgrade = (url) =>
    new Request(url.replace(/^ws/, "http"), { headers: { origin: ORIGIN, upgrade: "websocket" } });
  const ask = (path, token, e) =>
    worker.fetch(new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-vibe-token": token },
    }), e);

  it.each([
    ["is down", (e) => void (e.LLM_BUDGET.down = true)],
    ["is not bound", (e) => void delete e.LLM_BUDGET],
    ["answers an error", (e) => void (e.LLM_BUDGET.get = () => ({ fetch: async () => Response.json({ error: "internal" }, { status: 500 }) }))],
  ])("an unreadable meter lets no new Deepgram conversation start: the meter %s", async (_, breakMeter) => {
    const e = env();
    breakMeter(e);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await ask("/deepgram-token", "vibe_dg", e);
    expect(r.status).toBe(503);
    expect((await r.json()).error).toBe(VOICE_METER_UNAVAILABLE);
    expect(meterLines(error)).toEqual([expect.objectContaining({
      reason: "voice_meter_unavailable", keyId: await sha256("vibe_dg"), engine: "deepgram",
    })]);
  });

  it("a ticket issued before the meter went down does not open Deepgram either", async () => {
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    e.LLM_BUDGET.down = true;
    const { fetchSpy } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await worker.fetch(dgUpgrade(url), e);
    expect(r.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("ElevenLabs gets its ticket without reading the meter, since it has no ceiling", async () => {
    const e = env();
    e.LLM_BUDGET.down = true;
    expect((await ask("/agent/token", "vibe_el", e)).status).toBe(200);
  });

  it.each([
    ["ElevenLabs", "/agent/token", "vibe_el"],
    ["Deepgram", "/deepgram-token", "vibe_dg"],
  ])("a %s session the meter would not take never reaches the provider", async (_, path, token) => {
    const e = env();
    const url = await socketUrl(e, { path, token });
    e.LLM_BUDGET.failing.add("open");
    const { server, fetchSpy } = stubSockets();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await worker.fetch(path === "/agent/token" ? upgrade(url) : dgUpgrade(url), e);
    expect(r.status).toBe(101);
    expect(server.closed).toEqual({ code: 1011, reason: VOICE_METER_WRITE_REASON });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(meterLines(error).map((l) => l.reason)).toEqual(["voice_meter_write_failed"]);
  });

  it("a failed read does not cut a running Deepgram conversation: it ends on the estimate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD - 1);
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);
    e.LLM_BUDGET.down = true;

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(server.closed).toBeNull();
    expect(meterLines(error).map((l) => l.reason)).toEqual(["voice_meter_unreadable", "voice_meter_unreadable"]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(meterLines(error).at(-1)).toMatchObject({ reason: "voice_meter_alert", failures: 3, engine: "deepgram" });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(server.closed, "$1 of Deepgram is 13⅓ minutes").toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
    expect(upstream.closed.code).toBe(1000);
  });

  it("a failed read is logged in an ElevenLabs conversation too, which goes on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e);
    const { server } = stubSockets();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.fetch(upgrade(url), e);
    e.LLM_BUDGET.down = true;

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(server.closed).toBeNull();
    const reasons = meterLines(error).map((l) => l.reason);
    expect(reasons).toHaveLength(5);
    expect(new Set(reasons)).toEqual(new Set(["voice_meter_unreadable"]));
  });

  it("a write that fails is logged, not swallowed", async () => {
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server } = stubSockets();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);
    e.LLM_BUDGET.down = true;
    server.hangUp(1000, "");

    const keyId = await sha256("vibe_dg");
    await vi.waitFor(() => expect(meterLines(error)).toEqual([expect.objectContaining({
      reason: "voice_meter_write_failed", keyId, engine: "deepgram",
    })]));
  });
});

describe("how many conversations a key holds", () => {
  const dgUpgrade = (url) =>
    new Request(url.replace(/^ws/, "http"), { headers: { origin: ORIGIN, upgrade: "websocket" } });

  it("a ticket opens one socket, however many times it is presented", async () => {
    const e = env();
    const url = await socketUrl(e);
    const { fetchSpy } = stubSocketPairs();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await worker.fetch(upgrade(url), e)).status).toBe(101);
    const again = await Promise.all([worker.fetch(upgrade(url), e), worker.fetch(upgrade(url), e)]);
    expect(again.map((r) => r.status)).toEqual([401, 401]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0]).reason).toBe("ticket_used");
  });

  it.each([
    ["/agent/token", "vibe_el", upgrade],
    ["/deepgram-token", "vibe_dg", dgUpgrade],
  ])("a key holds two conversations at once, not three (%s)", async (path, token, toRequest) => {
    const e = env();
    const urls = [];
    for (let i = 0; i < 3; i++) urls.push(await socketUrl(e, { path, token }));
    const { pairs, fetchSpy } = stubSocketPairs();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await Promise.all(urls.map((url) => worker.fetch(toRequest(url), e)));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(pairs.map((p) => p[1].closed)).toEqual(expect.arrayContaining([
      null, null, { code: 1008, reason: VOICE_BUSY_REASON },
    ]));
  });

  it("a conversation that ended frees its place", async () => {
    const e = env();
    const urls = [];
    for (let i = 0; i < 3; i++) urls.push(await socketUrl(e));
    const { pairs, fetchSpy } = stubSocketPairs();
    await worker.fetch(upgrade(urls[0]), e);
    await worker.fetch(upgrade(urls[1]), e);
    pairs[0][1].hangUp(1000, "");
    await vi.waitFor(async () => expect((await closedOf(e, "vibe_el"))?.ms).toBeDefined());
    await worker.fetch(upgrade(urls[2]), e);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("a session its relay stopped reporting, as after a redeploy mid-call, frees its place", async () => {
    const e = env();
    const lost = Date.now() - 10 * 60_000;
    await recorded(e, "vibe_el", { id: "lost-1", engine: "elevenlabs", startedAt: lost, lastSeenAt: lost });
    await recorded(e, "vibe_el", { id: "lost-2", engine: "elevenlabs", startedAt: lost, lastSeenAt: lost });
    const url = await socketUrl(e);
    const { fetchSpy } = stubSocketPairs();
    await worker.fetch(upgrade(url), e);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("a running conversation, rechecked", () => {
  const dgUpgrade = (url) =>
    new Request(url.replace(/^ws/, "http"), { headers: { origin: ORIGIN, upgrade: "websocket" } });

  it("marks the session seen at every recheck", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    stubSockets();
    const start = Date.now();
    await worker.fetch(dgUpgrade(url), e);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect((await voiceOf(e, "vibe_dg"))[0].lastSeenAt).toBe(start + 2 * 60_000);
  });

  it("counts a session that never ended only up to the last time it was seen", async () => {
    const e = env();
    const startedAt = Date.now() - 10 * 3600_000;
    // Ten hours ago, seen for a minute, then the relay was gone: one minute, not ten hours.
    await recorded(e, "vibe_dg", { id: "lost", engine: "deepgram", startedAt, lastSeenAt: startedAt + 60_000 });
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD - 1);
    const r = await worker.fetch(new Request("https://worker.test/deepgram-token", {
      method: "POST",
      headers: { origin: ORIGIN, "x-vibe-token": "vibe_dg" },
    }), e);
    expect(r.status).toBe(200);
  });

  it.each([
    ["ElevenLabs", "/agent/token", "vibe_el", upgrade],
    ["Deepgram", "/deepgram-token", "vibe_dg", dgUpgrade],
  ])("revoking the key ends a running %s conversation", async (_, path, token, toRequest) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path, token });
    const { server, upstream } = stubSockets();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(toRequest(url), e);
    e.KEYS.store.delete(keyName(token));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.closed).toEqual({ code: 1008, reason: KEY_GONE_REASON });
    expect(upstream.closed.code).toBe(1000);
    expect(log.mock.calls.map(([l]) => JSON.parse(l).reason)).toContain("key_invalid");
  });

  it.each([
    ["ElevenLabs", "/agent/token", "vibe_el", upgrade, "elevenlabs"],
    ["Deepgram", "/deepgram-token", "vibe_dg", dgUpgrade, "deepgram"],
  ])("the key expiring does not end a running %s conversation", async (_, path, token, toRequest, engine) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    e.KEYS.store.set(keyName(token), JSON.stringify({ engine, expiresAt: Date.now() + 2 * 60_000 }));
    const url = await socketUrl(e, { path, token });
    const { server } = stubSockets();
    await worker.fetch(toRequest(url), e);

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(server.closed, "past the expiry, still in KV").toBeNull();
    // KV drops the key by its TTL a little later.
    e.KEYS.store.delete(keyName(token));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(server.closed, "gone from KV after its expiry").toBeNull();
  });

  it("a key that expires mid-conversation keeps the Deepgram ceiling: the conversation ends on $5", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    e.KEYS.store.set(keyName("vibe_dg"), JSON.stringify({ engine: "deepgram", expiresAt: Date.now() + 2 * 60_000 }));
    await spentOnVoice(e, "vibe_dg", VOICE_BUDGET_USD - 1);
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    e.KEYS.store.delete(keyName("vibe_dg"));
    expect((await voiceOf(e, "vibe_dg"))[0], "the expiry alarm keeps a running session").toMatchObject({ engine: "deepgram" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(server.closed, "$1 of Deepgram is 13⅓ minutes").toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_BUDGET_REASON });
    expect(upstream.closed.code).toBe(1000);
  });

  it("the meter of an expired key is dropped once its last conversation ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    e.KEYS.store.set(keyName("vibe_dg"), JSON.stringify({ engine: "deepgram", expiresAt: Date.now() + 2 * 60_000 }));
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server } = stubSockets();
    await worker.fetch(dgUpgrade(url), e);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await voiceOf(e, "vibe_dg")).toHaveLength(1);

    server.hangUp(1000, "");
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(e.LLM_BUDGET.objects.get(await sha256("vibe_dg")).data.size, "at the alarm's next round").toBe(0);
  });

  it("a report without the engine and start creates no session, so it cannot reset the spend", async () => {
    const e = env();
    await recorded(e, "vibe_dg", { id: "orphan", lastSeenAt: Date.now() });
    expect(await voiceOf(e, "vibe_dg")).toEqual([]);
  });

  it("a session the meter lost is recorded again whole at the next recheck", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    stubSockets();
    const start = Date.now();
    await worker.fetch(dgUpgrade(url), e);
    e.LLM_BUDGET.objects.get(await sha256("vibe_dg")).data.clear();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(await voiceOf(e, "vibe_dg")).toEqual([
      expect.objectContaining({ engine: "deepgram", startedAt: start, lastSeenAt: start + 60_000 }),
    ]);
  });

  it(`a Deepgram conversation ends at ${MAX_DEEPGRAM_CONVERSATION_MINUTES} minutes, money left or not`, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    e.KEYS.store.set(keyName("vibe_dg"), JSON.stringify({ engine: "deepgram", expiresAt: Date.now() + 3 * 3600_000 }));
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);

    await vi.advanceTimersByTimeAsync((MAX_DEEPGRAM_CONVERSATION_MINUTES - 1) * 60_000);
    expect(server.closed, "$5 of Deepgram is 66⅔ minutes, the limit comes first").toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.closed).toEqual({ code: 1008, reason: VOICE_TOO_LONG_REASON });
    expect(upstream.closed.code).toBe(1000);
    expect(log.mock.calls.map(([l]) => JSON.parse(l).reason)).toContain("voice_conversation_too_long");
  });

  it("an ElevenLabs conversation has no length limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    e.KEYS.store.set(keyName("vibe_el"), JSON.stringify({ engine: "elevenlabs", expiresAt: Date.now() + 3 * 3600_000 }));
    const url = await socketUrl(e);
    const { server } = stubSockets();
    await worker.fetch(upgrade(url), e);
    await vi.advanceTimersByTimeAsync(2 * MAX_DEEPGRAM_CONVERSATION_MINUTES * 60_000);
    expect(server.closed).toBeNull();
  });

  it("revoking the key ends the conversation even while the meter is down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.fetch(dgUpgrade(url), e);
    e.LLM_BUDGET.down = true;
    e.KEYS.store.delete(keyName("vibe_dg"));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.closed).toEqual({ code: 1008, reason: KEY_GONE_REASON });
  });

  it("a socket that closes while the key is being checked leaves no ghost behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { pairs } = stubSocketPairs();
    await worker.fetch(dgUpgrade(url), e);

    const sent = [];
    const budgets = e.LLM_BUDGET.get;
    e.LLM_BUDGET.get = (name) => {
      const object = budgets(name);
      return { fetch: (u, init) => (sent.push(JSON.parse(init.body)), object.fetch(u, init)) };
    };
    let answer;
    const kvGet = e.KEYS.get;
    // KV holds back the recheck's first read until the socket has closed.
    e.KEYS.get = async (k) => {
      e.KEYS.get = kvGet;
      await new Promise((resolve) => (answer = resolve));
      return kvGet(k);
    };

    await vi.advanceTimersByTimeAsync(60_000);
    pairs[0][1].hangUp(1000, "");
    answer();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent.filter((b) => b.op === "voice").map((b) => b.session.ms), "only the end is written").toEqual([60_000]);
    expect(await voiceOf(e, "vibe_dg"), "no session comes back").toEqual([]);
    expect((await closedOf(e, "vibe_dg")).deepgramUsd, "the minute is counted once").toBeCloseTo(DEEPGRAM_USD_PER_MINUTE, 6);
    const urls = [await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" }),
      await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" })];
    for (const u of urls) await worker.fetch(dgUpgrade(u), e);
    expect(pairs.slice(1).map((p) => p[1].closed), "both places are free").toEqual([null, null]);
  });

  it("a late report of a conversation already summed does not bring it back", async () => {
    const e = env();
    const startedAt = Date.now() - 60_000;
    await recorded(e, "vibe_dg", { id: "done-1", engine: "deepgram", startedAt, ms: 60_000 });
    await recorded(e, "vibe_dg", { id: "done-1", engine: "deepgram", startedAt, lastSeenAt: Date.now() });
    expect(await voiceOf(e, "vibe_dg")).toEqual([]);
    expect((await closedOf(e, "vibe_dg")).deepgramUsd).toBeCloseTo(DEEPGRAM_USD_PER_MINUTE, 6);
  });

  it("past the expiry, rechecks do not pull the key's alarm in every minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    e.KEYS.store.set(keyName("vibe_dg"), JSON.stringify({ engine: "deepgram", expiresAt: Date.now() + 60_000 }));
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    stubSockets();
    await worker.fetch(dgUpgrade(url), e);
    const fired = vi.spyOn(e.LLM_BUDGET.objects.get(await sha256("vibe_dg")), "alarm");

    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(fired.mock.calls.length, "once at the expiry, then every three minutes").toBeLessThanOrEqual(5);
  });

  it("an expired key keeps its spend while a Deepgram conversation could still report", async () => {
    const e = env();
    const now = Date.now();
    await spentOnVoice(e, "vibe_dg", 2);
    // Unseen for five minutes, as when its relay lost the meter for a while.
    await recorded(e, "vibe_dg", { id: "quiet", engine: "deepgram", startedAt: now - 10 * 60_000, lastSeenAt: now - 5 * 60_000 });
    const object = e.LLM_BUDGET.objects.get(await sha256("vibe_dg"));

    await object.alarm();
    expect((await closedOf(e, "vibe_dg")).deepgramUsd).toBeCloseTo(2, 6);

    vi.spyOn(Date, "now").mockReturnValue(now + 60 * 60_000);
    await object.alarm();
    expect(object.data.size, "past its length limit it cannot come back").toBe(0);
  });

  it("a key past its expiry opens no new conversation", async () => {
    const e = env();
    const url = await socketUrl(e);
    e.KEYS.store.set(keyName("vibe_el"), JSON.stringify({ engine: "elevenlabs", expiresAt: Date.now() - 1 }));
    const { fetchSpy } = stubSockets();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await worker.fetch(upgrade(url), e)).status).toBe(401);
    const r = await worker.fetch(new Request("https://worker.test/agent/token", {
      method: "POST",
      headers: { origin: ORIGIN, "x-vibe-token": "vibe_el" },
    }), e);
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not let a Deepgram message through as a binary frame", async () => {
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    await worker.fetch(dgUpgrade(url), e);
    const asBinary = (message) => new TextEncoder().encode(` ${JSON.stringify(message)}`).buffer;
    server.receive(asBinary({ type: "Settings", agent: { think: { provider: { type: "anthropic", model: "claude-opus" } } } }));
    server.receive(asBinary({ type: "UpdateThink", think: { provider: { type: "anthropic" } } }));
    server.receive(new Uint8Array([0x7b, 0x00, 0xff]).buffer);
    server.receive(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"type":"Settings"}')]).buffer);
    const audio = new Uint8Array([1, 2, 3]).buffer;
    server.receive(audio);
    expect(upstream.sent).toEqual([audio]);
  });

  it("passes only the messages the page has a use for, and nothing that is not JSON", async () => {
    const e = env();
    const url = await socketUrl(e, { path: "/deepgram-token", token: "vibe_dg" });
    const { server, upstream } = stubSockets();
    await worker.fetch(dgUpgrade(url), e);
    server.receive('{"type":"Settings",}');
    server.receive("﻿" + JSON.stringify({ type: "Settings", agent: {} }).slice(1, -1));
    server.receive('{"type":"SomethingNew","think":{}}');
    server.receive('{"type":"KeepAlive","type":"Unknown"}');
    server.receive('{"type":"KeepAlive"}');
    expect(upstream.sent).toEqual(['{"type":"KeepAlive"}']);
  });
});

describe("the last activity of a key", () => {
  const dgUpgrade = (url) =>
    new Request(url.replace(/^ws/, "http"), { headers: { origin: ORIGIN, upgrade: "websocket" } });
  const activityOf = async (e, token) => e.LLM_BUDGET.objects.get(await sha256(token))?.data.get("activity");
  const askLlm = (e, token) => worker.fetch(new Request("https://worker.test/llm/v1/models", {
    headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.7" },
  }), e);

  it("is noted on a call to the LLM proxy", async () => {
    const e = env();
    await askLlm(e, "vibe_el");
    await vi.waitFor(async () => expect((await activityOf(e, "vibe_el"))?.kind).toBe("llm"));
  });

  it.each([
    ["/agent/token", "vibe_el", "elevenlabs"],
    ["/deepgram-token", "vibe_dg", "deepgram"],
  ])("is noted when %s hands out a ticket", async (path, token, kind) => {
    const e = env();
    await socketUrl(e, { path, token });
    await vi.waitFor(async () => expect((await activityOf(e, token))?.kind).toBe(kind));
  });

  it("is noted at every recheck of a running conversation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const e = env();
    const url = await socketUrl(e);
    stubSockets();
    await worker.fetch(upgrade(url), e);
    const start = Date.now();
    e.LLM_BUDGET.objects.get(await sha256("vibe_el")).data.set("activity", { at: start, kind: "llm" });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(await activityOf(e, "vibe_el")).toEqual({ at: start + 60_000, kind: "elevenlabs" });
  });

  it("is written at most once every 30 seconds", async () => {
    const e = env();
    const start = Date.now();
    const at = (ms) => vi.spyOn(Date, "now").mockReturnValue(start + ms);
    at(0);
    await askLlm(e, "vibe_el");
    await vi.waitFor(async () => expect(await activityOf(e, "vibe_el")).toEqual({ at: start, kind: "llm" }));

    at(10_000);
    await askLlm(e, "vibe_el");
    at(29_999);
    await socketUrl(e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await activityOf(e, "vibe_el"), "within 30 s nothing is written").toEqual({ at: start, kind: "llm" });

    at(30_000);
    await socketUrl(e);
    await vi.waitFor(async () =>
      expect(await activityOf(e, "vibe_el")).toEqual({ at: start + 30_000, kind: "elevenlabs" }));
  });
});
