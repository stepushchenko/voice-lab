import { readFileSync } from "node:fs";
import { describe, expect, it, vi, beforeEach } from "vitest";
import worker, { AddressGuard, LlmBudget } from "./index.js";
import { BILL_RETRY_MS, DEEPGRAM_USD_PER_MINUTE, ELEVENLABS_USD_PER_CREDIT, ELEVENLABS_USD_PER_MINUTE } from "./voice.js";
import { ALERT_THRESHOLD, CODES_PER_DAY, CODES_PER_DAY_PER_ADDRESS, KEYS_PER_HOUR, MAX_TRIES } from "./guard.js";

const ORIGIN = "http://localhost:5173";

/** KV double: only what the Worker uses, with TTL recorded rather than honoured. */
function fakeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  const ttls = new Map();
  const reads = [];
  return {
    store,
    ttls,
    reads,
    get: async (k) => {
      reads.push(k);
      return store.get(k) ?? null;
    },
    put: async (k, v, opts) => {
      store.set(k, v);
      if (opts?.expirationTtl) ttls.set(k, opts.expirationTtl);
    },
    delete: async (k) => void store.delete(k),
    list: async ({ prefix }) => ({
      keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
    }),
  };
}

const IN_AN_HOUR = Date.now() + 3600_000;
/** A stored key record that is still within its lifetime. */
const live = (record = {}) => JSON.stringify({ expiresAt: IN_AN_HOUR, ...record });

/** Two live interview keys, one per engine. */
const LIVE_KEYS = {
  "key:vibe_el": live({ engine: "elevenlabs" }),
  "key:vibe_dg": live({ engine: "deepgram" }),
};

/**
 * Durable Object namespace double running the real AddressGuard, one instance per name,
 * over a synchronous store the way SQLite-backed storage is.
 */
function fakeGuards() {
  const objects = new Map();
  const make = () => {
    const data = new Map();
    const kv = {
      get: (k) => (data.has(k) ? structuredClone(data.get(k)) : undefined),
      put: (k, v) => void data.set(k, structuredClone(v)),
      delete: (k) => data.delete(k),
    };
    return new AddressGuard({ storage: { kv } });
  };
  return {
    objects,
    idFromName: (name) => name,
    get: (name) => {
      if (!objects.has(name)) objects.set(name, make());
      const object = objects.get(name);
      return { fetch: (url, init) => object.fetch(new Request(url, init)) };
    },
  };
}

/** LlmBudget namespace double, one real object per key id. */
function fakeBudgets() {
  const objects = new Map();
  return {
    idFromName: (name) => name,
    get: (name) => {
      if (!objects.has(name)) {
        const data = new Map();
        objects.set(name, new LlmBudget({
          storage: {
            kv: { get: (k) => data.get(k), put: (k, v) => void data.set(k, v) },
            getAlarm: async () => null,
            setAlarm: async () => {},
          },
        }));
      }
      const object = objects.get(name);
      return { fetch: (url, init) => object.fetch(new Request(url, init)) };
    },
  };
}

/** Rate limiter double: allows `limit` calls per key, records every key it was asked about. */
function fakeLimiter(limit) {
  const counts = new Map();
  return {
    counts,
    limit: async ({ key }) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { success: counts.get(key) <= limit };
    },
  };
}

function env(over = {}) {
  return {
    ALLOWED_ORIGINS: ORIGIN,
    ELEVENLABS_AGENT_ID: "agent_test",
    AGENT_TICKET_SECRET: "ticket-secret",
    ELEVENLABS_API_KEY: "el-key",
    ADMIN_TOKEN: "admin-secret",
    KEYS: fakeKv(LIVE_KEYS),
    GUARD: fakeGuards(),
    LLM_BUDGET: fakeBudgets(),
    ...over,
  };
}

const SESSION = "admin-session-token";

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Puts an address on the list and gives it a live session; returns the header for it. */
async function signIn(kv, email = "admin@example.test") {
  await kv.put(`admin:${email}`, "U0ADMIN");
  await kv.put(`sess2:${await sha256(SESSION)}`, email);
  return { "x-admin-session": SESSION };
}

/** Slack double: records what the bot was asked to send. */
function stubSlack() {
  const sent = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ ok: true }));
  });
  return sent;
}

/** Stands in for the Worker's execution context, holding whatever was deferred. */
function fakeCtx() {
  const deferred = [];
  return { waitUntil: (p) => deferred.push(p), settle: () => Promise.all(deferred) };
}

function req(path, { method = "POST", origin = ORIGIN, headers = {}, body, ip = "203.0.113.7" } = {}) {
  return new Request(`https://worker.test${path}`, {
    method,
    headers: { origin, "cf-connecting-ip": ip, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** ElevenLabs is never really called; the API key must not leave the Worker. */
function stubElevenLabs() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ token: "session-token" }), { status: 200 }),
  );
}

beforeEach(() => vi.restoreAllMocks());

describe("asking for the agent socket", () => {
  it("accepts a live key on the ElevenLabs engine", async () => {
    stubElevenLabs();
    const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_el" } }), env());
    expect(r.status).toBe(200);
    expect((await r.json()).url).toContain("/agent/ws?ticket=");
  });

  it("hands out a socket on this Worker, never the agent id", async () => {
    const fetchSpy = stubElevenLabs();
    const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_el" } }), env());
    const text = await r.text();
    expect(JSON.parse(text).url).toMatch(/^wss:\/\/worker\.test\/agent\/ws\?ticket=./);
    expect(text).not.toContain("agent_test");
    expect(fetchSpy, "nothing is asked of ElevenLabs until the socket opens").not.toHaveBeenCalled();
  });

  it("no longer honours a permanent token from the environment: every key expires", async () => {
    const fetchSpy = stubElevenLabs();
    const e = env({ VIBE_TOKEN: "permanent" });
    const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "permanent" } }), e);
    expect(r.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("accepts an interview key that is still in KV", async () => {
    stubElevenLabs();
    const e = env({ KEYS: fakeKv({ "key:vibe_abc": live({ label: "cand" }) }) });
    const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_abc" } }), e);
    expect(r.status).toBe(200);
  });

  it("rejects a key that is not in KV — this is what expiry and revocation rely on", async () => {
    const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_gone" } }), env());
    expect(r.status).toBe(401);
  });

  it("rejects an unknown origin before looking at any token", async () => {
    const r = await worker.fetch(
      req("/agent/token", { origin: "https://evil.test", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(r.status).toBe(403);
  });

  it("refuses everyone when no KV is bound, since there is nothing to check a key against", async () => {
    const r = await worker.fetch(
      req("/agent/token", { headers: { "x-vibe-token": "vibe_el" } }),
      env({ KEYS: undefined }),
    );
    expect(r.status).toBe(401);
  });
});

describe("who may call the candidate's endpoints", () => {
  /** A request with no Origin header, the way a server or curl sends it. */
  const serverReq = (path, headers = {}) =>
    new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.7", ...headers },
    });

  it("serves a candidate's own backend, which sends no Origin, with a live key", async () => {
    stubElevenLabs();
    const r = await worker.fetch(serverReq("/agent/token", { "x-vibe-token": "vibe_el" }), env());
    expect(r.status).toBe(200);
  });

  it("still wants a live key from a caller without Origin", async () => {
    const r = await worker.fetch(serverReq("/agent/token", { "x-vibe-token": "vibe_gone" }), env());
    expect(r.status).toBe(401);
  });

  // 23.11: :5173 was taken, Vite moved to :5174, and the candidate got 403 mid-interview.
  it("serves Vite when it falls back to the next port", async () => {
    stubElevenLabs();
    const r = await worker.fetch(
      req("/agent/token", { origin: "http://localhost:5174", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(r.status).toBe(200);
  });

  it("serves a candidate's dev server on a localhost port outside the list", async () => {
    stubElevenLabs();
    const r = await worker.fetch(
      req("/agent/token", { origin: "http://localhost:3000", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(r.status).toBe(200);
  });

  it("serves 127.0.0.1 on any port too", async () => {
    const r = await worker.fetch(
      req("/engine", { origin: "http://127.0.0.1:8080", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(r.status).toBe(200);
  });

  it("refuses a domain that only starts like localhost", async () => {
    const r = await worker.fetch(
      req("/agent/token", { origin: "http://localhost.evil.test", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(r.status).toBe(403);
  });

  it("refuses an unknown domain even with a live key", async () => {
    const r = await worker.fetch(
      req("/agent/token", { origin: "https://unknown.example.test", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(r.status).toBe(403);
  });

  it("keeps the admin API closed to calls without Origin", async () => {
    const e = env();
    const r = await worker.fetch(
      new Request("https://worker.test/admin/keys", { headers: await signIn(e.KEYS) }),
      e,
    );
    expect(r.status).toBe(403);
  });

  it("keeps the admin API closed to a localhost port outside the list", async () => {
    const e = env();
    const r = await worker.fetch(
      req("/admin/keys", { method: "GET", origin: "http://localhost:3000", headers: await signIn(e.KEYS) }),
      e,
    );
    expect(r.status).toBe(403);
  });
});

describe("logging a refusal", () => {
  const logged = (spy) => spy.mock.calls.map(([line]) => JSON.parse(line));

  it("says why an origin was refused, and from where", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(
      req("/agent/token", { origin: "https://unknown.example.test", headers: { "x-vibe-token": "vibe_el" } }),
      env(),
    );
    expect(logged(log)).toEqual([
      { reason: "origin_not_allowed", path: "/agent/token", origin: "https://unknown.example.test", method: "POST" },
    ]);
  });

  it("says a key was refused without writing the key or the address down", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_secret_guess" } }), env());
    const line = log.mock.calls.map(([l]) => l).join("\n");
    expect(logged(log)[0].reason).toBe("key_invalid");
    expect(line).not.toMatch(/vibe_secret_guess|203\.0\.113\.7/);
  });

  it("says a caller hit the rate limit", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(
      req("/agent/token", { headers: { "x-vibe-token": "vibe_el" } }),
      env({ TOKEN_IP_LIMIT: fakeLimiter(0) }),
    );
    expect(logged(log)[0].reason).toBe("ip_rate_limited");
  });

  it("stays quiet when the request goes through", async () => {
    stubElevenLabs();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_el" } }), env());
    expect(log).not.toHaveBeenCalled();
  });
});

describe("a pull request preview", () => {
  // Previews run unreviewed code, so their origin must never reach the admin API.
  const PREVIEW = "https://previews.example.test";
  const withPreview = (over = {}) => env({ PREVIEW_ORIGINS: PREVIEW, ...over });

  it("can ask for the agent socket with an interview key", async () => {
    stubElevenLabs();
    const r = await worker.fetch(
      req("/agent/token", { origin: PREVIEW, headers: { "x-vibe-token": "vibe_el" } }),
      withPreview(),
    );
    expect(r.status).toBe(200);
  });

  it("can ask which engine its key is set to", async () => {
    const r = await worker.fetch(
      req("/engine", { origin: PREVIEW, headers: { "x-vibe-token": "vibe_el" } }),
      withPreview(),
    );
    expect(await r.json()).toEqual({ engine: "elevenlabs" });
  });

  it("is refused by the admin API even with a live session", async () => {
    const e = withPreview();
    const r = await worker.fetch(
      req("/admin/keys", { origin: PREVIEW, headers: await signIn(e.KEYS), body: { hours: 4 } }),
      e,
    );
    expect(r.status).toBe(403);
  });

  it("issues no key when refused by the admin API", async () => {
    const e = withPreview();
    await worker.fetch(
      req("/admin/keys", { origin: PREVIEW, headers: await signIn(e.KEYS), body: { hours: 4 } }),
      e,
    );
    expect([...e.KEYS.store.keys()].filter((k) => k.startsWith("key:"))).toEqual(Object.keys(LIVE_KEYS));
  });

  it("gets no CORS confirmation for an admin preflight", async () => {
    const r = await worker.fetch(req("/admin/verify", { method: "OPTIONS", origin: PREVIEW }), withPreview());
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("cannot start an admin sign-in", async () => {
    const r = await worker.fetch(
      req("/admin/signin", { origin: PREVIEW, body: { email: "admin@example.com" } }),
      withPreview(),
    );
    expect(r.status).toBe(403);
  });

  it("is deployed as a preview origin, not as one trusted with the admin API", () => {
    const toml = readFileSync(`${process.cwd()}/worker/wrangler.toml`, "utf8");
    const listed = (name) => toml.match(new RegExp(`^${name} = "(.*)"$`, "m"))[1].split(",");
    const previews = listed("PREVIEW_ORIGINS");
    expect(previews.filter((o) => listed("ALLOWED_ORIGINS").includes(o))).toEqual([]);
  });

  it("leaves the main site's admin API working", async () => {
    const e = withPreview();
    const r = await worker.fetch(req("/admin/keys", { method: "GET", headers: await signIn(e.KEYS) }), e);
    expect(r.status).toBe(200);
  });
});

/** Deepgram is never called while minting; anything that reaches fetch is recorded. */
function stubDeepgram() {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
}

describe("asking for the Deepgram socket", () => {
  const dg = (over = {}) => env({ DEEPGRAM_API_KEY: "dg-secret", ...over });

  it("hands out a socket on this Worker and asks Deepgram for nothing", async () => {
    const fetchSpy = stubDeepgram();
    const r = await worker.fetch(
      req("/deepgram-token", { headers: { "x-vibe-token": "vibe_dg" } }),
      dg(),
    );

    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text).url).toMatch(/^wss:\/\/worker\.test\/deepgram\/ws\?ticket=./);
    expect(JSON.parse(text).token, "no grant: with one the page would choose the models").toBeUndefined();
    expect(text, "the API key never leaves the Worker").not.toContain("dg-secret");
    expect(fetchSpy, "the grant endpoint is gone").not.toHaveBeenCalled();
  });

  it("names the key in the ticket by its id, never the key itself", async () => {
    stubDeepgram();
    const r = await worker.fetch(req("/deepgram-token", { headers: { "x-vibe-token": "vibe_dg" } }), dg());
    const ticket = new URL((await r.json()).url).searchParams.get("ticket");
    expect(ticket.split(".")[2]).toBe(await sha256("vibe_dg"));
    expect(ticket).not.toContain("vibe_dg");
  });

  it("accepts a live issued key", async () => {
    stubDeepgram();
    const e = dg({ KEYS: fakeKv({ "key:vibe_abc": live({ engine: "deepgram" }) }) });
    const r = await worker.fetch(req("/deepgram-token", { headers: { "x-vibe-token": "vibe_abc" } }), e);
    expect(r.status).toBe(200);
  });

  it("refuses a caller without a key", async () => {
    const r = await worker.fetch(req("/deepgram-token", { headers: { "x-vibe-token": "vibe_gone" } }), dg());
    expect(r.status).toBe(401);
  });

  it("says which secret is missing rather than handing out a socket that cannot connect", async () => {
    const r = await worker.fetch(
      req("/deepgram-token", { headers: { "x-vibe-token": "vibe_dg" } }),
      env(),
    );
    expect(r.status).toBe(503);
    expect((await r.json()).error).toContain("DEEPGRAM_API_KEY");
  });
});

describe("choosing the engine", () => {
  const engineFor = async (token, e) =>
    worker.fetch(req("/engine", { headers: { "x-vibe-token": token } }), e);

  it("tells the page which engine its key is set to", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_dg": live({ engine: "deepgram" }) }) });
    expect(await (await engineFor("vibe_dg", e)).json()).toEqual({ engine: "deepgram" });
  });

  it("defaults to ElevenLabs for keys issued before the switch", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_old": live({ label: "x" }) }) });
    expect((await (await engineFor("vibe_old", e)).json()).engine).toBe("elevenlabs");
  });

  it("refuses a stranger", async () => {
    expect((await engineFor("vibe_gone", env())).status).toBe(401);
  });

  it("issues a key on the engine asked for", async () => {
    const e = env();
    const r = await worker.fetch(
      req("/admin/keys", { headers: await signIn(e.KEYS), body: { engine: "deepgram" } }),
      e,
    );
    const issued = await r.json();
    expect(issued.engine).toBe("deepgram");
    expect((await (await engineFor(issued.token, e)).json()).engine).toBe("deepgram");
  });

  it("switches a live key without extending its life", async () => {
    const e = env();
    const headers = await signIn(e.KEYS);
    const expiresAt = Date.now() + 3600_000;
    await e.KEYS.put("key:vibe_k", JSON.stringify({ label: "c", engine: "elevenlabs", issuedAt: 1, expiresAt }));

    const r = await worker.fetch(
      req(`/admin/keys/${await sha256("vibe_k")}`, { method: "PATCH", headers, body: { engine: "deepgram" } }),
      e,
    );

    expect(r.status).toBe(200);
    expect((await (await engineFor("vibe_k", e)).json()).engine).toBe("deepgram");
    const stored = JSON.parse(await e.KEYS.get("key:vibe_k"));
    expect(stored.expiresAt).toBe(expiresAt);
    expect(e.KEYS.ttls.get("key:vibe_k")).toBeLessThanOrEqual(3600);
  });

  it("refuses an engine it does not know", async () => {
    const e = env();
    const headers = await signIn(e.KEYS);
    await e.KEYS.put("key:vibe_k", JSON.stringify({ expiresAt: Date.now() + 3600_000 }));
    const r = await worker.fetch(
      req(`/admin/keys/${await sha256("vibe_k")}`, { method: "PATCH", headers, body: { engine: "openai" } }),
      e,
    );
    expect(r.status).toBe(400);
  });

  it("will not let a key holder switch its own engine: it takes an admin session", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_k": live({ expiresAt: Date.now() + 3600_000 }) }) });
    const r = await worker.fetch(
      req("/admin/keys/vibe_k", {
        method: "PATCH",
        headers: { "x-vibe-token": "vibe_k" },
        body: { engine: "deepgram" },
      }),
      e,
    );
    expect(r.status).toBe(401);
  });

  it("lets the browser send PATCH across origins", async () => {
    const r = await worker.fetch(req("/admin/keys/x", { method: "OPTIONS" }), env());
    expect(r.headers.get("access-control-allow-methods")).toContain("PATCH");
  });
});

describe("issuing interview keys", () => {
  it("issues a prefixed key and stores it under a TTL", async () => {
    const e = env();
    const r = await worker.fetch(
      req("/admin/keys", { headers: await signIn(e.KEYS), body: { hours: 4, label: "Ivan" } }),
      e,
    );
    const issued = await r.json();

    expect(issued.token).toMatch(/^vibe_[0-9a-f]{48}$/);
    expect(issued.label).toBe("Ivan");
    expect(e.KEYS.ttls.get(`key2:${issued.id}`)).toBe(4 * 3600);
  });

  it("issues distinct keys, so one candidate's key never unlocks another's", async () => {
    const e = env();
    const headers = await signIn(e.KEYS);
    const call = () =>
      worker.fetch(req("/admin/keys", { headers, body: {} }), e).then((r) => r.json());
    const [a, b] = await Promise.all([call(), call()]);
    expect(a.token).not.toBe(b.token);
  });

  it("promises expiry no earlier than the TTL it actually stored", async () => {
    // KV clamps sub-minute TTLs up to 60s. Reporting the requested lifetime instead made
    // the page show "expired" while the Worker still minted tokens for that key.
    const e = env();
    const r = await worker.fetch(
      req("/admin/keys", { headers: await signIn(e.KEYS), body: { hours: 0.001 } }),
      e,
    );
    const issued = await r.json();
    const storedTtlMs = e.KEYS.ttls.get(`key2:${issued.id}`) * 1000;

    expect(issued.expiresAt - issued.issuedAt).toBe(storedTtlMs);
  });

  it("refuses a TTL beyond the cap", async () => {
    const e = env();
    const r = await worker.fetch(
      req("/admin/keys", { headers: await signIn(e.KEYS), body: { hours: 999 } }),
      e,
    );
    expect(r.status).toBe(400);
  });

  it("refuses a candidate key trying to mint itself more keys", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_abc": live() }) });
    const r = await worker.fetch(
      req("/admin/keys", { headers: { "x-vibe-token": "vibe_abc", "x-admin-token": "vibe_abc" } }),
      e,
    );
    expect(r.status).toBe(401);
  });

  it("refuses the bootstrap password: keys take a named person, not a shared string", async () => {
    const r = await worker.fetch(
      req("/admin/keys", { headers: { "x-admin-token": "admin-secret" } }),
      env(),
    );
    expect(r.status).toBe(401);
  });

  it("refuses admin endpoints when no ADMIN_TOKEN is configured", async () => {
    const r = await worker.fetch(
      req("/admin/people", { method: "GET", headers: { "x-admin-token": "" } }),
      env({ ADMIN_TOKEN: undefined }),
    );
    expect(r.status).toBe(401);
  });
});

describe("listing and revoking", () => {
  it("lists issued keys newest first", async () => {
    const e = env({
      KEYS: fakeKv({
        "key:vibe_old": live({ label: "old", issuedAt: 1 }),
        "key:vibe_new": live({ label: "new", issuedAt: 2 }),
      }),
    });
    const r = await worker.fetch(
      req("/admin/keys", { method: "GET", headers: await signIn(e.KEYS) }),
      e,
    );
    expect((await r.json()).keys.map((k) => k.label)).toEqual(["new", "old"]);
  });

  it("always reports an expiry, so the page cannot render NaN", async () => {
    // A record written by an older version, or by hand, has no expiresAt.
    const e = env({ KEYS: fakeKv({ "key:vibe_partial": JSON.stringify({ label: "old" }) }) });
    const r = await worker.fetch(
      req("/admin/keys", { method: "GET", headers: await signIn(e.KEYS) }),
      e,
    );

    const [key] = (await r.json()).keys.filter((k) => k.hint.startsWith("vibe_"));
    expect(Number.isFinite(key.expiresAt)).toBe(true);
    expect(Number.isFinite(key.issuedAt)).toBe(true);
  });

  it("revokes the key its id names", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_abc": live(), "key:vibe_other": live() }) });
    const r = await worker.fetch(
      req(`/admin/keys/${await sha256("vibe_abc")}`, { method: "DELETE", headers: await signIn(e.KEYS) }),
      e,
    );

    expect(r.status).toBe(200);
    expect([...e.KEYS.store.keys()].filter((k) => k.startsWith("key:"))).toEqual(["key:vibe_other"]);
  });

  it("says so when there was nothing to revoke, instead of reporting success", async () => {
    const e = env();
    const r = await worker.fetch(
      req("/admin/keys/vibe_missing", { method: "DELETE", headers: await signIn(e.KEYS) }),
      e,
    );

    expect(r.status).toBe(404);
  });

  it("revoking removes the key, and the holder immediately loses access", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_abc": live() }) });
    await worker.fetch(
      req(`/admin/keys/${await sha256("vibe_abc")}`, { method: "DELETE", headers: await signIn(e.KEYS) }),
      e,
    );

    const after = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_abc" } }), e);
    expect(after.status).toBe(401);
  });
});

describe("voice spending in the admin list", () => {
  /** What the relays would have written for this key. */
  async function recorded(e, token, ...sessions) {
    const meter = e.LLM_BUDGET.get(await sha256(token));
    for (const session of sessions) {
      await meter.fetch("https://budget/", { method: "POST", body: JSON.stringify({ op: "voice", session }) });
    }
  }

  /** ElevenLabs' conversation endpoint; `bills` by conversation id. */
  function stubConversations(bills) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const id = String(url).split("/").pop();
      if (!bills[id]) return new Response("{}", { status: 404 });
      expect(new Headers(init.headers).get("xi-api-key")).toBe("el-key");
      return new Response(JSON.stringify(bills[id]));
    });
  }

  async function listed(e) {
    const r = await worker.fetch(req("/admin/keys", { method: "GET", headers: await signIn(e.KEYS) }), e);
    return (await r.json()).keys[0];
  }

  const keyEnv = () => env({ KEYS: fakeKv({ "key:vibe_voice": live({ engine: "elevenlabs" }) }), LLM_BUDGET: fakeBudgets() });

  it("takes ElevenLabs' dollar cost and length once the conversation is over", async () => {
    const e = keyEnv();
    await recorded(e, "vibe_voice", { id: "conv_a", conversationId: "conv_a", engine: "elevenlabs", startedAt: 1, ms: 50_000 });
    stubConversations({ conv_a: { status: "done", metadata: { cost: 900, cost_fiat: 0.0912, call_duration_secs: 60 } } });
    expect(await listed(e)).toMatchObject({ voiceMinutes: 1, voiceUsd: 0.0912 });
  });

  it("turns credits into dollars at the list price when there is no dollar cost", async () => {
    const e = keyEnv();
    await recorded(e, "vibe_voice", { id: "conv_b", conversationId: "conv_b", engine: "elevenlabs", startedAt: 1, ms: 120_000 });
    stubConversations({ conv_b: { status: "done", metadata: { cost: 2000, call_duration_secs: 120 } } });
    expect((await listed(e)).voiceUsd).toBeCloseTo(2000 * ELEVENLABS_USD_PER_CREDIT, 6);
  });

  it("estimates a conversation ElevenLabs has not billed yet at the list price per minute", async () => {
    const e = keyEnv();
    await recorded(e, "vibe_voice", { id: "conv_c", conversationId: "conv_c", engine: "elevenlabs", startedAt: 1, ms: 180_000 });
    stubConversations({ conv_c: { status: "processing", metadata: {} } });
    expect(await listed(e)).toMatchObject({ voiceMinutes: 3, voiceUsd: 3 * ELEVENLABS_USD_PER_MINUTE });
  });

  it("asks ElevenLabs for a bill only once", async () => {
    const e = keyEnv();
    await recorded(e, "vibe_voice", { id: "conv_d", conversationId: "conv_d", engine: "elevenlabs", startedAt: 1, ms: 60_000 });
    const fetchSpy = stubConversations({ conv_d: { status: "done", metadata: { cost_fiat: 0.1 } } });
    await listed(e);
    await listed(e);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not ask again for a bill ElevenLabs did not give, until a while has passed", async () => {
    const e = keyEnv();
    await recorded(e, "vibe_voice", { id: "conv_f", conversationId: "conv_f", engine: "elevenlabs", startedAt: 1, ms: 60_000 });
    const fetchSpy = stubConversations({ conv_f: { status: "processing", metadata: {} } });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await listed(e);
    await listed(e);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(now + BILL_RETRY_MS + 1);
    await listed(e);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("prices Deepgram by socket time, and adds both engines up", async () => {
    const e = keyEnv();
    await recorded(e, "vibe_voice",
      { id: "dg-1", engine: "deepgram", startedAt: 1, ms: 240_000 },
      { id: "conv_e", conversationId: "conv_e", engine: "elevenlabs", startedAt: 1, ms: 60_000 });
    stubConversations({ conv_e: { status: "done", metadata: { cost_fiat: 0.1, call_duration_secs: 60 } } });
    const key = await listed(e);
    expect(key.voiceMinutes).toBe(5);
    expect(key.voiceUsd).toBeCloseTo(4 * DEEPGRAM_USD_PER_MINUTE + 0.1, 6);
    expect(key.deepgramUsd, "the ceiling counts Deepgram alone").toBeCloseTo(4 * DEEPGRAM_USD_PER_MINUTE, 6);
  });

  it("counts a conversation without an end up to the last time its relay saw it", async () => {
    const e = keyEnv();
    const startedAt = Date.now() - 10 * 3600_000;
    await recorded(e, "vibe_voice", { id: "dg-lost", engine: "deepgram", startedAt, lastSeenAt: startedAt + 60_000 });
    expect((await listed(e)).voiceMinutes).toBe(1);
  });

  it("does not ask ElevenLabs for the bill of a conversation still running", async () => {
    const e = keyEnv();
    const now = Date.now();
    await recorded(e, "vibe_voice",
      { id: "el-live", conversationId: "conv_live", engine: "elevenlabs", startedAt: now - 60_000, lastSeenAt: now });
    const fetchSpy = stubConversations({});
    expect((await listed(e)).voiceMinutes).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("says the voice usage is unavailable instead of leaving it blank", async () => {
    const e = env({
      KEYS: fakeKv({ "key:vibe_voice": live({ engine: "elevenlabs" }) }),
      LLM_BUDGET: { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("down"); } }) },
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await listed(e)).toMatchObject({ voiceUnavailable: true });
    expect(error.mock.calls.map(([l]) => l).join("\n")).toContain('[voice-meter] {"reason":"voice_meter_unreadable"');
  });

  it("says a key was never used", async () => {
    expect(await listed(keyEnv())).toMatchObject({ lastActivityAt: null, lastActivityKind: null, conversationEngine: null });
  });

  it("gives the last activity of a key, and the engine of a conversation running now", async () => {
    const e = keyEnv();
    const meter = e.LLM_BUDGET.get(await sha256("vibe_voice"));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await meter.fetch("https://budget/", { method: "POST", body: JSON.stringify({ op: "activity", activity: "llm" }) });
    expect(await listed(e)).toMatchObject({ lastActivityAt: now, lastActivityKind: "llm", conversationEngine: null });

    await recorded(e, "vibe_voice", { id: "live", engine: "elevenlabs", startedAt: now - 60_000, lastSeenAt: now });
    expect((await listed(e)).conversationEngine).toBe("elevenlabs");
  });

  it("reports zero for a key that has not talked", async () => {
    expect(await listed(keyEnv())).toMatchObject({ voiceMinutes: 0, voiceUsd: 0 });
  });

  it("lists the voice budget next to the spend, so the page can show how close a key is", async () => {
    expect((await listed(keyEnv())).voiceBudgetUsd).toBe(5);
  });
});

describe("signing in by code", () => {
  const LISTED = "admin@example.test";

  async function askFor(email, e, ctx) {
    return worker.fetch(req("/admin/signin", { body: { email } }), e, ctx);
  }

  it("answers an unlisted address exactly as it answers a listed one", async () => {
    stubSlack();
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");

    const ctx = fakeCtx();
    const listed = await askFor(LISTED, e, ctx);
    const stranger = await askFor("someone@example.com", e, ctx);

    expect(stranger.status).toBe(listed.status);
    expect(await stranger.text()).toBe(await listed.text());
    await ctx.settle(); // deferred work outlives the test otherwise, and lands in the next one
  });

  it("touches no storage before replying, so the clock cannot read the list either", async () => {
    // Identical bodies are not enough: a KV hit and a KV miss cost different amounts —
    // 39ms against 102ms, measured — so any lookup before the reply discloses membership.
    stubSlack();
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const ctx = fakeCtx();

    // Reads are given real latency: an instant double resolves in microtasks and cannot
    // show whether the reply waited for one.
    const order = [];
    const read = e.KEYS.get.bind(e.KEYS);
    e.KEYS.get = async (k) => {
      await new Promise((r) => setTimeout(r, 0));
      order.push(`read ${k}`);
      return read(k);
    };

    await askFor(LISTED, e, ctx);
    order.push("replied");

    expect(order[0]).toBe("replied");
    await ctx.settle();
    expect(order).toContain(`read admin:${LISTED}`);
  });

  it("sends the code after the answer, never before it", async () => {
    const sent = stubSlack();
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const ctx = fakeCtx();

    await askFor(LISTED, e, ctx);
    expect(sent).toEqual([]);

    await ctx.settle();
    expect(sent).toHaveLength(1);
  });

  it("sends a code long enough that guessing it is hopeless", async () => {
    const sent = stubSlack();
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const ctx = fakeCtx();

    await askFor(LISTED, e, ctx);
    await ctx.settle();

    expect(sent[0].text).toMatch(/\b\d{8}\b/);
  });

  // A preview can draw a convincing copy of the sign-in form; the DM is where the real page is named.
  it("says in the DM which page the code may be typed into", async () => {
    const sent = stubSlack();
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const ctx = fakeCtx();

    await askFor(LISTED, e, ctx);
    await ctx.settle();

    expect(sent[0].text).toContain("only at https://unimatch-hiring.github.io/voice-lab/?admin");
  });

  async function signInFor(email, e) {
    const sent = stubSlack();
    const ctx = fakeCtx();
    await askFor(email, e, ctx);
    await ctx.settle();
    const code = sent[0].text.match(/\d{8}/)[0];
    const r = await worker.fetch(req("/admin/verify", { body: { email, code } }), e);
    return { code, body: await r.json(), status: r.status };
  }

  it("trades a correct code for a session", async () => {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");

    const { body } = await signInFor(LISTED, e);
    expect(body.session).toMatch(/^[0-9a-f]{48}$/);

    const keys = await worker.fetch(
      req("/admin/keys", { method: "GET", headers: { "x-admin-session": body.session } }),
      e,
    );
    expect(keys.status).toBe(200);
  });

  it("spends the code on first use, so a second try with it fails", async () => {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const { code } = await signInFor(LISTED, e);

    const again = await worker.fetch(req("/admin/verify", { body: { email: LISTED, code } }), e);
    expect(again.status).toBe(401);
  });

  it("keeps no session token in the clear: the store is not a way in", async () => {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const { body } = await signInFor(LISTED, e);

    expect(e.KEYS.store.has(`sess:${body.session}`)).toBe(false);
    expect([...e.KEYS.store.values()]).not.toContain(body.session);
  });

  it("lets a session live four hours, not a whole day", async () => {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const { body } = await signInFor(LISTED, e);

    expect(e.KEYS.ttls.get(`sess2:${await sha256(body.session)}`)).toBe(4 * 3600);
  });

  it("burns the code after five wrong guesses", async () => {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    const sent = stubSlack();
    const ctx = fakeCtx();
    await askFor(LISTED, e, ctx);
    await ctx.settle();
    const code = sent[0].text.match(/\d{8}/)[0];

    for (let i = 0; i < 5; i++) {
      await worker.fetch(req("/admin/verify", { body: { email: LISTED, code: "00000000" } }), e);
    }

    const honest = await worker.fetch(req("/admin/verify", { body: { email: LISTED, code } }), e);
    expect(honest.status).toBe(401);
  });

  it("stops guessing when the rate limiter says to", async () => {
    const e = env({ VERIFY_LIMIT: { limit: async () => ({ success: false }) } });
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");

    const r = await worker.fetch(req("/admin/verify", { body: { email: LISTED, code: "1" } }), e);
    expect(r.status).toBe(429);
  });

  it("locks out a live session the moment the person leaves the list", async () => {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    await e.KEYS.put("admin:second@example.com", "U0SECOND");
    const { body } = await signInFor(LISTED, e);
    const headers = { "x-admin-session": body.session };

    expect((await worker.fetch(req("/admin/keys", { method: "GET", headers }), e)).status).toBe(200);

    await e.KEYS.put(`sess2:${await sha256("second-session")}`, "second@example.com");
    await worker.fetch(
      req(`/admin/people/${encodeURIComponent(LISTED)}`, {
        method: "DELETE",
        headers: { "x-admin-session": "second-session" },
      }),
      e,
    );

    expect((await worker.fetch(req("/admin/keys", { method: "GET", headers }), e)).status).toBe(401);
  });
});

describe("limits per caller address", () => {
  it("cuts off one address asking for codes across many emails", async () => {
    stubSlack();
    const e = env({ SIGNIN_IP_LIMIT: fakeLimiter(2) });
    const ask = (email, ip) => worker.fetch(req("/admin/signin", { body: { email }, ip }), e);

    expect((await ask("a@x.test", "198.51.100.1")).status).toBe(200);
    expect((await ask("b@x.test", "198.51.100.1")).status).toBe(200);
    expect((await ask("c@x.test", "198.51.100.1")).status).toBe(429);
    expect((await ask("c@x.test", "198.51.100.2")).status).toBe(200);
  });

  it("cuts off one address guessing codes across many emails", async () => {
    const e = env({ VERIFY_IP_LIMIT: fakeLimiter(2) });
    const guess = (email, ip) =>
      worker.fetch(req("/admin/verify", { body: { email, code: "00000000" }, ip }), e);

    expect((await guess("a@x.test", "198.51.100.1")).status).toBe(401);
    expect((await guess("b@x.test", "198.51.100.1")).status).toBe(401);
    expect((await guess("c@x.test", "198.51.100.1")).status).toBe(429);
    expect((await guess("c@x.test", "198.51.100.2")).status).toBe(401);
  });

  it("still limits by email when the guesses come from many addresses", async () => {
    const e = env({ VERIFY_LIMIT: fakeLimiter(1) });
    const guess = (ip) =>
      worker.fetch(req("/admin/verify", { body: { email: "a@x.test", code: "1" }, ip }), e);
    expect((await guess("198.51.100.1")).status).toBe(401);
    expect((await guess("198.51.100.2")).status).toBe(429);
  });
});

describe("limits on spending minutes", () => {
  // 23.11: six a minute per key sent a candidate into 429 mid-interview.
  it("is deployed with 20 tokens a minute per key and 30 per address", () => {
    const toml = readFileSync(`${process.cwd()}/worker/wrangler.toml`, "utf8");
    const limitOf = (name) =>
      Number(toml.match(new RegExp(`name = "${name}"[\\s\\S]*?limit = (\\d+)`))[1]);
    expect([limitOf("TOKEN_KEY_LIMIT"), limitOf("TOKEN_IP_LIMIT")]).toEqual([20, 30]);
  });

  it("stops minting for a key once its limiter runs out", async () => {
    stubElevenLabs();
    const limiter = fakeLimiter(6);
    const e = env({ TOKEN_KEY_LIMIT: limiter });
    const statuses = [];
    for (let i = 0; i < 7; i++) {
      const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_el" } }), e);
      statuses.push(r.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429]);
    expect([...limiter.counts.keys()].join(), "the limiter never sees the key itself").not.toContain("vibe_el");
  });

  it("gives each key its own budget", async () => {
    stubElevenLabs();
    const e = env({
      TOKEN_KEY_LIMIT: fakeLimiter(1),
      KEYS: fakeKv({ ...LIVE_KEYS, "key:vibe_two": live({ engine: "elevenlabs" }) }),
    });
    const mint = (token) => worker.fetch(req("/agent/token", { headers: { "x-vibe-token": token } }), e);
    expect((await mint("vibe_el")).status).toBe(200);
    expect((await mint("vibe_el")).status).toBe(429);
    expect((await mint("vibe_two")).status).toBe(200);
  });

  it("counts asking for the engine apart from minting, so the page's check does not eat the budget", async () => {
    stubElevenLabs();
    const e = env({ TOKEN_KEY_LIMIT: fakeLimiter(1) });
    const call = (path) => worker.fetch(req(path, { headers: { "x-vibe-token": "vibe_el" } }), e);
    expect((await call("/engine")).status).toBe(200);
    expect((await call("/agent/token")).status).toBe(200);
    expect((await call("/engine")).status).toBe(429);
  });

  it("limits one address before looking at its key, so guessing keys is limited too", async () => {
    const e = env({ TOKEN_IP_LIMIT: fakeLimiter(2) });
    const mint = (token) => worker.fetch(req("/agent/token", { headers: { "x-vibe-token": token } }), e);
    expect((await mint("vibe_guess1")).status).toBe(401);
    expect((await mint("vibe_guess2")).status).toBe(401);
    const reads = e.KEYS.reads.length;
    expect((await mint("vibe_guess3")).status).toBe(429);
    expect(e.KEYS.reads.length).toBe(reads);
  });
});

describe("a key reaches only its own engine", () => {
  it("will not hand a Deepgram socket to an ElevenLabs key", async () => {
    const fetchSpy = stubDeepgram();
    const e = env({ DEEPGRAM_API_KEY: "dg-secret" });
    const r = await worker.fetch(req("/deepgram-token", { headers: { "x-vibe-token": "vibe_el" } }), e);
    expect(r.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers 403, not 429, to the wrong engine even when the key's budget is spent", async () => {
    stubElevenLabs();
    const limiter = fakeLimiter(1);
    const e = env({ DEEPGRAM_API_KEY: "dg-secret", TOKEN_KEY_LIMIT: limiter });
    const call = (path) => worker.fetch(req(path, { headers: { "x-vibe-token": "vibe_el" } }), e);
    expect((await call("/agent/token")).status).toBe(200);
    expect((await call("/deepgram-token")).status).toBe(403);
    expect((await call("/deepgram-token")).status).toBe(403);
    expect([...limiter.counts.values()], "the refused requests spent nothing").toEqual([1]);
  });

  it("will not mint an ElevenLabs token for a Deepgram key", async () => {
    const fetchSpy = stubElevenLabs();
    const r = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": "vibe_dg" } }), env());
    expect(r.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("counting sign-in attempts", () => {
  const LISTED = "admin@example.test";
  const OTHER_ADMIN = "U0OTHER";

  async function listed() {
    const e = env();
    await e.KEYS.put(`admin:${LISTED}`, "U0ADMIN");
    await e.KEYS.put("admin:other@example.test", OTHER_ADMIN);
    return e;
  }

  /** Asks for a code and returns it; `sent` keeps every DM the bot was asked to send. */
  async function requestCode(e, sent) {
    const ctx = fakeCtx();
    const before = sent.length;
    await worker.fetch(req("/admin/signin", { body: { email: LISTED } }), e, ctx);
    await ctx.settle();
    const dm = sent.slice(before).find((m) => /\d{8}/.test(m.text));
    return dm?.text.match(/\d{8}/)[0];
  }

  const verify = (e, code, ctx) =>
    worker.fetch(req("/admin/verify", { body: { email: LISTED, code } }), e, ctx);

  const alerts = (sent) => sent.filter((m) => m.text.includes("wrong sign-in codes"));

  it("counts every one of twenty parallel wrong guesses and burns the code at the cap", async () => {
    const e = await listed();
    const sent = stubSlack();
    const code = await requestCode(e, sent);

    const ctx = fakeCtx();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => verify(e, code === "00000000" ? "00000001" : "00000000", ctx)),
    );
    await ctx.settle();

    expect(results.map((r) => r.status)).toEqual(Array(20).fill(401));
    const bodies = await Promise.all(results.map((r) => r.json()));
    expect(bodies.filter((b) => b.error === "wrong code")).toHaveLength(MAX_TRIES - 1);
    expect(e.GUARD.objects.get(LISTED).store.get("failures")).toHaveLength(20);
    expect((await verify(e, code)).status, "the real code is dead after the cap").toBe(401);
  });

  it("accepts a code once even when it arrives twice at the same moment", async () => {
    const e = await listed();
    const sent = stubSlack();
    const code = await requestCode(e, sent);
    const results = await Promise.all([verify(e, code), verify(e, code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("logs a warning for every failed guess", async () => {
    const e = await listed();
    const sent = stubSlack();
    await requestCode(e, sent);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) await verify(e, "12345678");
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("caps codes per address per day, not only per quarter hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const e = await listed();
      const sent = stubSlack();
      let issued = 0;
      for (let i = 0; i < CODES_PER_DAY + 2; i++) {
        vi.setSystemTime(Date.UTC(2026, 0, 1) + i * 16 * 60_000);
        if (await requestCode(e, sent)) issued++;
      }
      expect(issued).toBe(CODES_PER_DAY);

      vi.setSystemTime(Date.UTC(2026, 0, 2, 12));
      expect(await requestCode(e, sent), "the ceiling lifts after a day").toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still sends no more than three codes in a quarter hour", async () => {
    const e = await listed();
    const sent = stubSlack();
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await requestCode(e, sent));
    expect(codes.filter(Boolean)).toHaveLength(3);
  });

  it("alerts every admin once when wrong codes pile up, and not again inside the window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.UTC(2026, 0, 1));
      const e = await listed();
      const sent = stubSlack();
      await requestCode(e, sent);

      for (let i = 0; i < ALERT_THRESHOLD; i++) await verify(e, "12345678");
      expect(alerts(sent), "at the threshold, not yet").toHaveLength(0);

      for (let i = 0; i < 15; i++) await verify(e, "12345678");
      expect(alerts(sent).map((m) => m.channel).sort()).toEqual([OTHER_ADMIN, "U0ADMIN"].sort());

      vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 11));
      for (let i = 0; i <= ALERT_THRESHOLD; i++) await verify(e, "12345678");
      expect(alerts(sent), "a new window, a new alert").toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts once when one address asks for codes over and over", async () => {
    const e = await listed();
    const sent = stubSlack();
    for (let i = 0; i < ALERT_THRESHOLD + 5; i++) await requestCode(e, sent);
    const raised = sent.filter((m) => m.text.includes("sign-in code requests"));
    expect(raised).toHaveLength(2); // one DM per admin
  });

  it("does not count guesses against an address that never had a code", async () => {
    const e = env();
    for (let i = 0; i < ALERT_THRESHOLD + 2; i++) {
      await worker.fetch(req("/admin/verify", { body: { email: "nobody@x.test", code: "1" } }), e);
    }
    expect(e.GUARD.objects.get("nobody@x.test").store.get("failures")).toBeUndefined();
  });

  /** Like requestCode above, from a given address. */
  async function requestCodeFrom(ip, e, sent, email = LISTED) {
    const ctx = fakeCtx();
    const before = sent.length;
    await worker.fetch(req("/admin/signin", { body: { email }, ip }), e, ctx);
    await ctx.settle();
    return sent.slice(before).find((m) => /\d{8}/.test(m.text))?.text.match(/\d{8}/)[0];
  }

  it("lets a stranger who spends a day of codes from one IP leave the admin's own codes alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const e = await listed();
      const sent = stubSlack();
      for (let i = 0; i < CODES_PER_DAY + 2; i++) {
        vi.setSystemTime(Date.UTC(2026, 0, 1) + i * 16 * 60_000);
        await requestCodeFrom("198.51.100.9", e, sent);
      }
      expect(await requestCodeFrom("198.51.100.9", e, sent), "the stranger's IP is spent").toBeUndefined();

      expect(await requestCodeFrom("203.0.113.7", e, sent), "the admin's IP still gets one").toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still stops at a daily ceiling per address across many IPs", async () => {
    const e = await listed();
    const sent = stubSlack();
    let issued = 0;
    for (let i = 0; i < CODES_PER_DAY_PER_ADDRESS + 3; i++) {
      if (await requestCodeFrom(`198.51.100.${i + 1}`, e, sent)) issued++;
    }
    expect(issued).toBe(CODES_PER_DAY_PER_ADDRESS);
  });

  it("raises one alert per window even when several addresses are under attack", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.UTC(2026, 0, 1));
      const e = await listed();
      const sent = stubSlack();
      for (const email of [LISTED, "other@example.test"]) {
        await requestCodeFrom("203.0.113.7", e, sent, email);
        for (let i = 0; i <= ALERT_THRESHOLD; i++) {
          await worker.fetch(req("/admin/verify", { body: { email, code: "12345678" } }), e);
        }
      }
      expect(alerts(sent), "one DM per admin, not one per admin per address").toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the alert to the alert channel instead of every admin's DMs when one is set", async () => {
    const e = await listed();
    e.SLACK_ALERT_CHANNEL = "C0ALERTS";
    const sent = stubSlack();
    await requestCode(e, sent);
    for (let i = 0; i <= ALERT_THRESHOLD; i++) await verify(e, "12345678");

    expect(alerts(sent).map((m) => m.channel)).toEqual(["C0ALERTS"]);
  });

  it("names the address in its logs only by a hash", async () => {
    const e = await listed();
    const sent = stubSlack();
    await requestCode(e, sent);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await verify(e, "12345678");
    await worker.fetch(req("/admin/verify", { body: { email: "typed-by-anyone@example.test", code: "1" } }), e);

    const logged = JSON.stringify(warn.mock.calls);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(logged).not.toContain(LISTED);
    expect(logged).not.toContain("typed-by-anyone");
  });
});

describe("signing out", () => {
  const signOut = (headers, e) => worker.fetch(req("/admin/signout", { headers }), e);
  const listKeys = (headers, e) => worker.fetch(req("/admin/keys", { method: "GET", headers }), e);

  it("kills the session on the server, so a copy of the token stops working", async () => {
    const e = env();
    const headers = await signIn(e.KEYS);

    await signOut(headers, e);

    expect((await listKeys(headers, e)).status).toBe(401);
  });

  it("leaves other people's sessions alone", async () => {
    const e = env();
    const mine = await signIn(e.KEYS);
    await e.KEYS.put("admin:other@example.com", "U0OTHER");
    await e.KEYS.put(`sess2:${await sha256("other-session")}`, "other@example.com");

    await signOut(mine, e);

    expect((await listKeys({ "x-admin-session": "other-session" }, e)).status).toBe(200);
  });

  it("answers a dead or missing session without error, so the page can always clear itself", async () => {
    const r = await signOut({ "x-admin-session": "never-issued" }, env());
    expect(r.status).toBe(200);
  });

  it("does not honour sessions stored before the prefix change: a deploy signs everyone out", async () => {
    const e = env();
    await e.KEYS.put("admin:old@example.com", "U0OLD");
    await e.KEYS.put(`sess:${await sha256("old-session")}`, "old@example.com");

    expect((await listKeys({ "x-admin-session": "old-session" }, e)).status).toBe(401);
  });
});

describe("the key list never carries a usable key", () => {
  async function issueAndList() {
    const e = env({ KEYS: fakeKv() });
    const headers = await signIn(e.KEYS);
    const issued = await (await worker.fetch(req("/admin/keys", { headers, body: {} }), e)).json();
    const listed = await (await worker.fetch(req("/admin/keys", { method: "GET", headers }), e)).json();
    return { e, headers, issued, listed };
  }

  it("hands the full key out once, on issue", async () => {
    const { issued } = await issueAndList();
    expect(issued.token).toMatch(/^vibe_[0-9a-f]{48}$/);
  });

  it("lists the key without the key itself anywhere in the answer", async () => {
    const { issued, listed } = await issueAndList();
    expect(JSON.stringify(listed)).not.toContain(issued.token.slice(5));
  });

  it("shows the first and last four characters, enough to tell keys apart", async () => {
    const { issued, listed } = await issueAndList();
    const body = issued.token.slice(5);
    expect(listed.keys[0].hint).toBe(`vibe_${body.slice(0, 4)}…${body.slice(-4)}`);
  });

  it("names the issued key by the same id the list uses", async () => {
    const { issued, listed } = await issueAndList();
    expect(listed.keys[0].id).toBe(issued.id);
  });

  it("will not revoke by the full key in the path, only by its id", async () => {
    const { e, headers, issued } = await issueAndList();
    const r = await worker.fetch(
      req(`/admin/keys/${issued.token}`, { method: "DELETE", headers }),
      e,
    );
    expect(r.status).toBe(404);
  });

  it("will not switch an engine by the full key in the path, only by its id", async () => {
    const { e, headers, issued } = await issueAndList();
    const r = await worker.fetch(
      req(`/admin/keys/${issued.token}`, { method: "PATCH", headers, body: { engine: "deepgram" } }),
      e,
    );
    expect(r.status).toBe(404);
  });
});

describe("limits on issuing keys", () => {
  const issue = (headers, e) => worker.fetch(req("/admin/keys", { headers, body: {} }), e);

  it(`stops one admin after ${KEYS_PER_HOUR} keys in an hour`, async () => {
    const e = env();
    const headers = await signIn(e.KEYS);
    for (let i = 0; i < KEYS_PER_HOUR; i++) expect((await issue(headers, e)).status).toBe(200);

    expect((await issue(headers, e)).status).toBe(429);
  });

  it("stores no key when the limit refuses", async () => {
    const e = env({ KEYS: fakeKv() });
    const headers = await signIn(e.KEYS);
    for (let i = 0; i <= KEYS_PER_HOUR; i++) await issue(headers, e);

    expect([...e.KEYS.store.keys()].filter((k) => k.startsWith("key2:"))).toHaveLength(KEYS_PER_HOUR);
  });

  it("counts each admin apart", async () => {
    const e = env();
    const first = await signIn(e.KEYS, "first@example.com");
    for (let i = 0; i < KEYS_PER_HOUR; i++) await issue(first, e);
    await e.KEYS.put("admin:second@example.com", "U0SECOND");
    await e.KEYS.put(`sess2:${await sha256("second-session")}`, "second@example.com");

    expect((await issue({ "x-admin-session": "second-session" }, e)).status).toBe(200);
  });

  it("lets the count drain after an hour", async () => {
    const e = env();
    const headers = await signIn(e.KEYS);
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    for (let i = 0; i < KEYS_PER_HOUR; i++) await issue(headers, e);

    clock.mockReturnValue(t0 + 3600_000 + 1);
    expect((await issue(headers, e)).status).toBe(200);
  });
});

describe("the bootstrap password", () => {
  const BOOTSTRAP = { "x-admin-token": "admin-secret" };
  const people = (method, e, body) => worker.fetch(req("/admin/people", { method, headers: BOOTSTRAP, body }), e);

  it("seeds the allowlist while it is empty", async () => {
    const e = env();
    const r = await people("POST", e, { email: "first@example.test", slack: "U0FIRST1" });

    expect(r.status).toBe(200);
    expect(await e.KEYS.get("admin:first@example.test")).toBe("U0FIRST1");
  });

  it("cannot add anyone once the list has someone on it", async () => {
    const e = env();
    await e.KEYS.put("admin:first@example.test", "U0FIRST1");

    const r = await people("POST", e, { email: "intruder@example.test", slack: "U0INTRUDE" });

    expect(r.status).toBe(401);
    expect(await e.KEYS.get("admin:intruder@example.test")).toBeNull();
  });

  it("cannot read the list once it has someone on it", async () => {
    const e = env();
    await e.KEYS.put("admin:first@example.test", "U0FIRST1");

    expect((await people("GET", e)).status).toBe(401);
  });

  it("cannot remove anyone from the list", async () => {
    const e = env();
    await e.KEYS.put("admin:first@example.test", "U0FIRST1");
    await e.KEYS.put("admin:second@example.test", "U0SECOND");

    const r = await worker.fetch(
      req("/admin/people/second%40example.test", { method: "DELETE", headers: BOOTSTRAP }),
      e,
    );

    expect(r.status).toBe(401);
    expect(await e.KEYS.get("admin:second@example.test")).toBe("U0SECOND");
  });
});

describe("removing admins", () => {
  const remove = (email, headers, e) =>
    worker.fetch(req(`/admin/people/${encodeURIComponent(email)}`, { method: "DELETE", headers }), e);

  it("will not let an admin remove themselves", async () => {
    const e = env();
    const headers = await signIn(e.KEYS, "me@example.com");
    await e.KEYS.put("admin:other@example.com", "U0OTHER");

    expect((await remove("me@example.com", headers, e)).status).toBe(409);
  });

  it("will not remove the last admin", async () => {
    const e = env();
    const headers = await signIn(e.KEYS, "me@example.com");
    await e.KEYS.put("admin:other@example.com", "U0OTHER");
    await remove("other@example.com", headers, e);

    expect((await remove("me@example.com", headers, e)).status).toBe(409);
  });

  it("keeps the last admin on the list when refused", async () => {
    const e = env();
    await e.KEYS.put("admin:only@example.com", "U0ONLY");
    await remove("only@example.com", { "x-admin-token": "admin-secret" }, e);

    expect(e.KEYS.store.has("admin:only@example.com")).toBe(true);
  });

  it("still removes someone else while others remain", async () => {
    const e = env();
    const headers = await signIn(e.KEYS, "me@example.com");
    await e.KEYS.put("admin:other@example.com", "U0OTHER");

    expect((await remove("other@example.com", headers, e)).status).toBe(200);
  });
});

describe("the deployed origin list", () => {
  const toml = readFileSync(`${process.cwd()}/worker/wrangler.toml`, "utf8");
  const listed = (name) => toml.match(new RegExp(`^${name} = "(.*)"$`, "m"))[1];
  const deployed = (over = {}) =>
    env({ ALLOWED_ORIGINS: listed("ALLOWED_ORIGINS"), PREVIEW_ORIGINS: listed("PREVIEW_ORIGINS"), ...over });
  const LOCAL = ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4173", "http://127.0.0.1:4173"];

  it.each(LOCAL)("keeps %s away from the admin API, even with a live session", async (origin) => {
    const e = deployed();
    const r = await worker.fetch(req("/admin/keys", { method: "GET", origin, headers: await signIn(e.KEYS) }), e);
    expect(r.status).toBe(403);
  });

  it.each(LOCAL)("still lets %s ask for the agent socket with an interview key", async (origin) => {
    stubElevenLabs();
    const r = await worker.fetch(req("/agent/token", { origin, headers: { "x-vibe-token": "vibe_el" } }), deployed());
    expect(r.status).toBe(200);
  });

  it.each(["/agent/token", "/agent/ws", "/engine", "/deepgram-token", "/deepgram/ws"])(
    "confirms the preflight for a local dev server on %s",
    async (path) => {
      const r = await worker.fetch(req(path, { method: "OPTIONS", origin: "http://localhost:5173" }), deployed());
      expect(r.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    },
  );

  it("refuses a local dev server's preflight for the admin API", async () => {
    const r = await worker.fetch(req("/admin/verify", { method: "OPTIONS", origin: "http://localhost:5173" }), deployed());
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("leaves the admin API working on the published site", async () => {
    const e = deployed();
    const r = await worker.fetch(
      req("/admin/keys", { method: "GET", origin: "https://unimatch-hiring.github.io", headers: await signIn(e.KEYS) }),
      e,
    );
    expect(r.status).toBe(200);
  });
});

describe("how interview keys are stored", () => {
  const mint = async (e, body = {}) =>
    (await worker.fetch(req("/admin/keys", { headers: await signIn(e.KEYS), body }), e)).json();
  const engineFor = (token, e) => worker.fetch(req("/engine", { headers: { "x-vibe-token": token } }), e);

  it("never writes the key itself into KV, neither as a name nor in a record", async () => {
    const e = env({ KEYS: fakeKv() });
    const { token } = await mint(e);

    expect([...e.KEYS.store.keys()].some((name) => name.includes(token))).toBe(false);
    expect([...e.KEYS.store.values()].some((value) => value.includes(token))).toBe(false);
    expect((await engineFor(token, e)).status, "and the key still works").toBe(200);
  });

  it("refuses a key past its expiry while KV still holds it", async () => {
    const e = env({ KEYS: fakeKv() });
    const { token } = await mint(e);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 4 * 3600_000 + 1000);
      expect((await engineFor(token, e)).status).toBe(401);
      const socket = await worker.fetch(req("/agent/token", { headers: { "x-vibe-token": token } }), e);
      expect(socket.status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a key issued before the switch once its stored expiry has passed", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_late": live({ expiresAt: Date.now() - 1000 }) }) });
    expect((await engineFor("vibe_late", e)).status).toBe(401);
  });

  it("refuses a record that carries no expiry at all", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_forever": JSON.stringify({ engine: "elevenlabs" }) }) });
    expect((await engineFor("vibe_forever", e)).status).toBe(401);
  });

  it("keeps honouring keys issued before the switch, so no live interview breaks", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_issued_earlier": live({ engine: "deepgram" }) }) });
    expect(await (await engineFor("vibe_issued_earlier", e)).json()).toEqual({ engine: "deepgram" });
  });

  it("lists old and new keys together, each under the id the admin API names it by", async () => {
    const e = env({ KEYS: fakeKv({ "key:vibe_issued_earlier": live({ label: "old", issuedAt: 1 }) }) });
    const fresh = await mint(e, { label: "new" });

    const r = await worker.fetch(req("/admin/keys", { method: "GET", headers: await signIn(e.KEYS) }), e);
    const { keys } = await r.json();

    expect(keys.map((k) => [k.label, k.id])).toEqual([
      ["new", fresh.id],
      ["old", await sha256("vibe_issued_earlier")],
    ]);
    expect(keys[0].hint).toBe(fresh.hint);
  });

  it("revokes a new key by its id", async () => {
    const e = env({ KEYS: fakeKv() });
    const { token, id } = await mint(e);

    const r = await worker.fetch(req(`/admin/keys/${id}`, { method: "DELETE", headers: await signIn(e.KEYS) }), e);

    expect(r.status).toBe(200);
    expect((await engineFor(token, e)).status).toBe(401);
  });

  it("switches a new key's engine by its id", async () => {
    const e = env({ KEYS: fakeKv() });
    const { token, id } = await mint(e, { engine: "elevenlabs" });

    await worker.fetch(
      req(`/admin/keys/${id}`, { method: "PATCH", headers: await signIn(e.KEYS), body: { engine: "deepgram" } }),
      e,
    );

    expect(await (await engineFor(token, e)).json()).toEqual({ engine: "deepgram" });
  });
});
