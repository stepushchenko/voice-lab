import { describe, expect, it, vi } from "vitest";
import {
  AdminUnauthorized,
  createAdminClient,
  describeActivity,
  elevenLabsUsd,
  formatIssued,
  formatRemaining,
  meter,
  runningOut,
  unusedEngine,
  requestCode,
  verifyCode,
  withPending,
  NO_PENDING,
  type InterviewKey,
} from "./adminKeys";

const URL_BASE = "https://worker.test";

function okJson(body: unknown) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));
}

describe("admin client", () => {
  it("sends the session, never the candidate token header", async () => {
    const fetchImpl = okJson({ keys: [] });
    await createAdminClient(URL_BASE, "session-1", fetchImpl).list();

    const headers = fetchImpl.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers["x-admin-session"]).toBe("session-1");
    expect(headers["x-vibe-token"]).toBeUndefined();
  });

  it("reports a dead session distinctly from a broken worker", async () => {
    const unauthorized = vi.fn<typeof fetch>(async () => new Response("{}", { status: 401 }));
    await expect(createAdminClient(URL_BASE, "bad", unauthorized).list()).rejects.toBeInstanceOf(
      AdminUnauthorized,
    );

    const broken = vi.fn<typeof fetch>(async () => new Response("{}", { status: 500 }));
    await expect(createAdminClient(URL_BASE, "ok", broken).list()).rejects.not.toBeInstanceOf(
      AdminUnauthorized,
    );
  });

  it("switches a key's engine with a PATCH on that key", async () => {
    const fetchImpl = okJson({ token: "vibe_a", engine: "deepgram" });
    await createAdminClient(URL_BASE, "secret", fetchImpl).setEngine("vibe_a", "deepgram");

    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${URL_BASE}/admin/keys/vibe_a`);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ engine: "deepgram" });
  });

  it("issues a key on the chosen engine", async () => {
    const fetchImpl = okJson({ token: "vibe_a", engine: "deepgram" });
    await createAdminClient(URL_BASE, "secret", fetchImpl).issue(4, "c", "deepgram");

    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body)).engine).toBe("deepgram");
  });

  it("signs out on the Worker with the session it holds", async () => {
    const fetchImpl = okJson({ ok: true });
    await createAdminClient(URL_BASE, "session-1", fetchImpl).signOut();

    const [url, init] = fetchImpl.mock.calls[0];
    expect([String(url), init?.method]).toEqual([`${URL_BASE}/admin/signout`, "POST"]);
    expect((init?.headers as Record<string, string>)["x-admin-session"]).toBe("session-1");
  });

  it("escapes the token in the revoke path, so a stray character cannot reshape the URL", async () => {
    const fetchImpl = okJson({ revoked: "x" });
    await createAdminClient(URL_BASE, "secret", fetchImpl).revoke("vibe_a/../b");

    expect(fetchImpl.mock.calls[0][0]).toBe(`${URL_BASE}/admin/keys/vibe_a%2F..%2Fb`);
  });
});

describe("sign-in by code", () => {
  it("asks for the code by email, so nothing has to be typed from another screen", async () => {
    const fetchImpl = okJson({ ok: true });
    await requestCode(URL_BASE, "someone@example.test", fetchImpl);

    expect(fetchImpl.mock.calls[0][0]).toBe(`${URL_BASE}/admin/signin`);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      email: "someone@example.test",
    });
  });

  it("returns the session the worker minted", async () => {
    const fetchImpl = okJson({ session: "sess-1", email: "someone@example.test" });
    await expect(verifyCode(URL_BASE, "someone@example.test", "123456", fetchImpl)).resolves.toBe(
      "sess-1",
    );
  });

  it("tells a wrong code apart from a broken worker", async () => {
    const rejected = vi.fn<typeof fetch>(async () => new Response("{}", { status: 401 }));
    await expect(
      verifyCode(URL_BASE, "someone@example.test", "000000", rejected),
    ).rejects.toBeInstanceOf(AdminUnauthorized);

    const broken = vi.fn<typeof fetch>(async () => new Response("{}", { status: 500 }));
    await expect(
      verifyCode(URL_BASE, "someone@example.test", "000000", broken),
    ).rejects.not.toBeInstanceOf(AdminUnauthorized);
  });
});

describe("remaining time", () => {
  const now = 1_000_000;

  it("counts down in hours and minutes", () => {
    expect(formatRemaining(now + 3 * 3600_000 + 4 * 60_000, now)).toBe("3h 04m");
  });

  it("drops the hour once under one", () => {
    expect(formatRemaining(now + 25 * 60_000, now)).toBe("25m");
  });

  it("says expired rather than counting negative", () => {
    expect(formatRemaining(now - 60_000, now)).toBe("expired");
  });

  it("marks the last half hour", () => {
    expect([runningOut(now + 31 * 60_000, now), runningOut(now + 29 * 60_000, now)]).toEqual([false, true]);
  });
});

describe("when a key was issued", () => {
  it("shows the local time and the length of the key", () => {
    const issuedAt = new Date(2026, 0, 5, 9, 5).getTime();
    expect(formatIssued({
      id: "k", hint: "", label: "", engine: "elevenlabs", issuedAt, expiresAt: issuedAt + 4 * 3600_000,
    })).toBe("issued 09:05 · 4h");
  });
});

describe("spending against a ceiling", () => {
  it("shows cents spent against the whole-dollar budget", () => {
    expect(meter(0.4213, 5)).toMatchObject({ spent: "$0.42", budget: "$5", level: "ok" });
  });

  it("shows nothing for a Worker that predates budgets or could not count", () => {
    expect([meter(undefined, 5), meter(1, undefined)]).toEqual([null, null]);
  });

  it("warns at four fifths of the budget and alarms near the end", () => {
    expect([meter(3.99, 5)?.level, meter(4, 5)?.level, meter(4.75, 5)?.level]).toEqual(["ok", "warn", "bad"]);
  });

  it("does not draw the bar past full", () => {
    expect(meter(7, 5)?.share).toBe(1);
  });
});

describe("voice spending per engine", () => {
  const key = { id: "k", hint: "vibe_…", label: "", engine: "elevenlabs" as const, issuedAt: 0, expiresAt: 0 };

  it("takes ElevenLabs as the voice spend that is not Deepgram", () => {
    expect(elevenLabsUsd({ ...key, voiceUsd: 0.9, deepgramUsd: 0.3 })).toBeCloseTo(0.6);
    expect(elevenLabsUsd(key)).toBeUndefined();
  });

  it("puts a dash only for an engine the key is not on and never used", () => {
    expect(unusedEngine(key, "deepgram", 0)).toBe(true);
    expect(unusedEngine(key, "deepgram", 0.3)).toBe(false);
    expect(unusedEngine(key, "elevenlabs", 0)).toBe(false);
  });
});

describe("last activity of a key", () => {
  const key = { id: "k", hint: "vibe_…", label: "", engine: "elevenlabs" as const, issuedAt: 0, expiresAt: 0 };
  const never = { lastActivityAt: null, lastActivityKind: null, conversationEngine: null };
  const now = 1_000_000_000;

  it("says how long ago the key was used, and for what", () => {
    expect(describeActivity({ ...key, lastActivityAt: now - 3 * 60_000, lastActivityKind: "llm" }, now))
      .toEqual({ state: "recent", text: "3 min ago", detail: "LLM" });
    expect(describeActivity({ ...key, lastActivityAt: now - 95 * 60_000, lastActivityKind: "deepgram" }, now))
      .toEqual({ state: "recent", text: "1h 35m ago", detail: "Deepgram" });
    expect(describeActivity({ ...key, lastActivityAt: now - 10_000, lastActivityKind: "elevenlabs" }, now))
      .toEqual({ state: "recent", text: "just now", detail: "ElevenLabs" });
  });

  it("shows a conversation running now ahead of the last activity", () => {
    expect(describeActivity({
      ...key, lastActivityAt: now - 20_000, lastActivityKind: "llm", conversationEngine: "elevenlabs",
    }, now)).toEqual({ state: "live", text: "In conversation", detail: "ElevenLabs" });
  });

  it("says a key was never used only while it has spent nothing", () => {
    expect(describeActivity({ ...key, ...never, spentUsd: 0, voiceUsd: 0 }, now)?.text).toBe("Not used yet");
  });

  it("says a key that spent money with nothing on record was used before tracking", () => {
    expect(describeActivity({ ...key, ...never, spentUsd: 2, voiceUsd: 0 }, now)?.text)
      .toBe("Used before activity tracking");
    expect(describeActivity({ ...key, ...never, spentUsd: 0, voiceUsd: 0.4 }, now)?.text)
      .toBe("Used before activity tracking");
  });

  it("shows nothing for a Worker that does not report activity", () => {
    expect(describeActivity(key, now)).toBeNull();
  });
});

describe("the list with this admin's own changes", () => {
  const now = 1_000_000;
  const row = (id: string, issuedAt = 1): InterviewKey => ({
    id, hint: `${id}…`, label: id, engine: "elevenlabs", issuedAt, expiresAt: now + 3600_000,
  });
  const old = row("old");
  const fresh = row("fresh", 2);

  it("shows an issued key the list does not have yet", () => {
    const { keys, pending } = withPending([old], { ...NO_PENDING, issued: [fresh] }, now);

    expect(keys.map((k) => k.id)).toEqual(["fresh", "old"]);
    expect(pending.issued).toEqual([fresh]);
  });

  it("shows it once when the list catches up, and stops waiting for it", () => {
    const { keys, pending } = withPending([fresh, old], { ...NO_PENDING, issued: [fresh] }, now);

    expect(keys.map((k) => k.id)).toEqual(["fresh", "old"]);
    expect(pending.issued).toEqual([]);
  });

  it("does not bring back an issued key that has expired", () => {
    const expired = { ...fresh, expiresAt: now - 1 };
    const { keys, pending } = withPending([old], { ...NO_PENDING, issued: [expired] }, now);

    expect(keys.map((k) => k.id)).toEqual(["old"]);
    expect(pending.issued).toEqual([]);
  });

  it("hides a revoked key the list still returns", () => {
    const { keys } = withPending([fresh, old], { ...NO_PENDING, revoked: ["fresh"] }, now);

    expect(keys.map((k) => k.id)).toEqual(["old"]);
  });

  it("keeps hiding a revoked key when the list catches up with its issue only afterwards", () => {
    const first = withPending([old], { issued: [fresh], revoked: ["fresh"] }, now);
    const later = withPending([fresh, old], first.pending, now);

    expect(later.keys.map((k) => k.id)).toEqual(["old"]);
  });

  it("does not show a key issued and revoked before the list ever had it", () => {
    const { keys } = withPending([old], { issued: [fresh], revoked: ["fresh"] }, now);

    expect(keys.map((k) => k.id)).toEqual(["old"]);
  });
});
