import { describe, expect, it, vi } from "vitest";
import {
  AdminUnauthorized,
  createAdminClient,
  formatActivity,
  formatRemaining,
  formatSpend,
  formatUsage,
  formatVoice,
  nearAnyBudget,
  nearBudget,
  requestCode,
  verifyCode,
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
    expect(formatRemaining(now + 3 * 3600_000 + 40 * 60_000, now)).toBe("3h 40m left");
  });

  it("drops the hour once under one", () => {
    expect(formatRemaining(now + 25 * 60_000, now)).toBe("25m left");
  });

  it("says expired rather than counting negative", () => {
    expect(formatRemaining(now - 60_000, now)).toBe("expired");
  });
});

describe("LLM spending", () => {
  it("shows cents spent against the whole-dollar budget", () => {
    expect(formatSpend(0.4213, 5)).toBe("LLM $0.42 / $5");
  });

  it("shows nothing for a Worker that predates budgets", () => {
    expect(formatSpend(undefined, undefined)).toBe("");
  });

  it("flags a key at four fifths of its budget, not before", () => {
    expect([nearBudget(3.99, 5), nearBudget(4, 5)]).toEqual([false, true]);
  });
});

describe("voice spending", () => {
  const key = { id: "k", hint: "vibe_…", label: "", engine: "elevenlabs" as const, issuedAt: 0, expiresAt: 0 };

  it("puts voice minutes and dollars before the LLM budget", () => {
    expect(formatUsage({ ...key, voiceMinutes: 12.4, voiceUsd: 0.9921, spentUsd: 0.42, budgetUsd: 5 }))
      .toBe("Voice 12.4 min ≈ $0.99 · LLM $0.42 / $5");
  });

  it("shows the ceiling against Deepgram alone, since ElevenLabs has none", () => {
    expect(formatUsage({
      ...key, voiceMinutes: 12, voiceUsd: 0.9, deepgramUsd: 0.3, voiceBudgetUsd: 5, spentUsd: 0.42, budgetUsd: 5,
    })).toBe("Voice 12 min ≈ $0.90 · Deepgram $0.30 / $5 · LLM $0.42 / $5");
  });

  it("flags a key near its Deepgram budget even when its LLM spend is low", () => {
    expect(nearAnyBudget({ ...key, deepgramUsd: 4, voiceBudgetUsd: 5, spentUsd: 0, budgetUsd: 5 })).toBe(true);
    expect(nearAnyBudget({ ...key, deepgramUsd: 3.9, voiceBudgetUsd: 5, spentUsd: 0, budgetUsd: 5 })).toBe(false);
  });

  it("does not flag a key for ElevenLabs spend, which has no ceiling", () => {
    expect(nearAnyBudget({ ...key, voiceUsd: 40, deepgramUsd: 0, voiceBudgetUsd: 5, spentUsd: 0, budgetUsd: 5 }))
      .toBe(false);
  });

  it("says when the Worker could not read the voice meter", () => {
    expect(formatUsage({ ...key, voiceUnavailable: true, voiceBudgetUsd: 5, spentUsd: 0, budgetUsd: 5 }))
      .toBe("Voice usage unavailable · LLM $0 / $5");
  });

  it("shows whole minutes without a decimal", () => {
    expect(formatVoice(3, 0.24)).toBe("Voice 3 min ≈ $0.24");
  });

  it("leaves voice out for a Worker that does not count it", () => {
    expect(formatUsage({ ...key, spentUsd: 0, budgetUsd: 5 })).toBe("LLM $0 / $5");
  });
});

describe("last activity of a key", () => {
  const key = { id: "k", hint: "vibe_…", label: "", engine: "elevenlabs" as const, issuedAt: 0, expiresAt: 0 };
  const now = 1_000_000_000;

  it("says how long ago the key was used, and for what", () => {
    expect(formatActivity({ ...key, lastActivityAt: now - 3 * 60_000, lastActivityKind: "llm" }, now))
      .toBe("active 3 min ago · LLM");
    expect(formatActivity({ ...key, lastActivityAt: now - 95 * 60_000, lastActivityKind: "deepgram" }, now))
      .toBe("active 1h 35m ago · Deepgram");
    expect(formatActivity({ ...key, lastActivityAt: now - 10_000, lastActivityKind: "elevenlabs" }, now))
      .toBe("active just now · ElevenLabs");
  });

  it("shows a conversation running now ahead of the last activity", () => {
    expect(formatActivity({
      ...key, lastActivityAt: now - 20_000, lastActivityKind: "llm", conversationEngine: "elevenlabs",
    }, now)).toBe("in a conversation now · ElevenLabs");
  });

  it("says a key was never used", () => {
    expect(formatActivity({ ...key, lastActivityAt: null, lastActivityKind: null, conversationEngine: null }, now))
      .toBe("not used yet");
  });

  it("shows nothing for a Worker that does not report activity", () => {
    expect(formatActivity(key, now)).toBe("");
  });
});
