import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Admin } from "./Admin";

// jsdom has no IndexedDB, so the store is faked; a saved session puts the page straight in.
const cleared = vi.fn();
vi.mock("./lib/tokenStore", () => ({
  loadAdminToken: () => Promise.resolve("session-1"),
  saveAdminToken: () => Promise.resolve(),
  clearAdminToken: () => {
    cleared();
    return Promise.resolve();
  },
}));

const FULL_KEY = "vibe_0123456789abcdef0123456789abcdef0123456789abcdef";
const LISTED = {
  id: "a".repeat(64),
  hint: "vibe_0123…cdef",
  label: "Ivan Testov",
  engine: "elevenlabs",
  issuedAt: 1,
  expiresAt: Date.now() + 3600_000,
};

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

function worker(route: Route = () => Response.json({ keys: [LISTED] })) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => route(String(url), init));
}

const calls = (spy: ReturnType<typeof worker>) =>
  spy.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);

beforeEach(() => cleared.mockClear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("signing out of the admin page", () => {
  it("ends the session on the Worker, not only in this browser", async () => {
    const spy = worker((url) =>
      url.endsWith("/admin/signout") ? Response.json({ ok: true }) : Response.json({ keys: [] }),
    );
    render(<Admin />);

    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    await waitFor(() => expect(calls(spy)).toContain("POST /admin/signout"));
  });

  it("still forgets the session here when the Worker cannot be reached", async () => {
    worker((url) => {
      if (url.endsWith("/admin/signout")) throw new TypeError("Failed to fetch");
      return Response.json({ keys: [] });
    });
    render(<Admin />);

    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    expect(await screen.findByLabelText(/work email/i)).toBeTruthy();
    expect(cleared).toHaveBeenCalled();
  });
});

describe("the key list", () => {
  it("is a table with a header for every column", async () => {
    worker();
    render(<Admin />);
    await screen.findByText(LISTED.hint);

    expect(screen.getAllByRole("columnheader").map((th) => th.textContent)).toEqual([
      "Candidate", "Key", "Left", "Last activity", "LLM", "Deepgram", "ElevenLabs", "Engine", "Actions",
    ]);
  });

  it("does not call a key that has spent money unused when no activity is on record", async () => {
    worker(() => Response.json({
      keys: [{ ...LISTED, spentUsd: 2, budgetUsd: 5, lastActivityAt: null, lastActivityKind: null, conversationEngine: null }],
    }));
    render(<Admin />);

    expect(await screen.findByText("Used before activity tracking")).toBeTruthy();
    expect(screen.queryByText(/not used yet/i)).toBeNull();
  });

  it("is fetched again every minute, so a conversation that ended stops showing as running", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let talking = true;
      worker(() => Response.json({
        keys: [talking
          ? { ...LISTED, lastActivityAt: Date.now(), lastActivityKind: "elevenlabs", conversationEngine: "elevenlabs" }
          : { ...LISTED, lastActivityAt: Date.now() - 150_000, lastActivityKind: "elevenlabs", conversationEngine: null }],
      }));
      render(<Admin />);
      expect(await screen.findByText("In conversation")).toBeTruthy();

      talking = false;
      vi.advanceTimersByTime(60_000);
      expect(await screen.findByText("2 min ago")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a background fetch that answers late", () => {
    const NEW = { ...LISTED, id: "b".repeat(64), hint: "vibe_newk…0001", label: "Second Testov" };

    /** The first list answers at once; every later GET waits until `answer` is called. */
    function slowWorker(onPost: () => Response = () => Response.json({ ok: true })) {
      const pending: ((keys: unknown[]) => void)[] = [];
      let first = true;
      const spy = worker((url, init) => {
        if ((init?.method ?? "GET") !== "GET") return onPost();
        if (!url.endsWith("/admin/keys")) return Response.json({ ok: true });
        if (first) {
          first = false;
          return Response.json({ keys: [LISTED] });
        }
        return new Promise((resolve) => pending.push((keys) => resolve(Response.json({ keys }))));
      });
      return { spy, pending };
    }

    beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
    afterEach(() => vi.useRealTimers());

    it("brings nothing back after signing out", async () => {
      const { pending } = slowWorker();
      render(<Admin />);
      await screen.findByText(LISTED.hint);

      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(pending).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
      expect(await screen.findByLabelText(/work email/i)).toBeTruthy();

      pending[0]([LISTED]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText(LISTED.hint)).toBeNull();
      expect(screen.getByLabelText(/work email/i)).toBeTruthy();
    });

    it("does not wipe a key issued while it was on its way", async () => {
      const { pending } = slowWorker(() => Response.json({ ...NEW, token: FULL_KEY }));
      render(<Admin />);
      await screen.findByText(LISTED.hint);

      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(pending).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: /issue key/i }));
      await waitFor(() => expect(pending).toHaveLength(2));
      pending[1]([LISTED, NEW]);
      expect(await screen.findByText(NEW.hint)).toBeTruthy();

      pending[0]([LISTED]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByText(NEW.hint), "the older answer does not replace the newer list").toBeTruthy();
    });

    it("asks once while an answer is still on its way, however many minutes pass", async () => {
      const { spy, pending } = slowWorker();
      render(<Admin />);
      await screen.findByText(LISTED.hint);

      vi.advanceTimersByTime(60_000);
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(pending).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls(spy).filter((c) => c === "GET /admin/keys")).toHaveLength(2);
    });
  });

  it("shows the masked key the Worker sends", async () => {
    worker();
    render(<Admin />);

    expect(await screen.findByText(LISTED.hint)).toBeTruthy();
  });

  it("revokes a listed key by its id", async () => {
    const spy = worker();
    render(<Admin />);

    fireEvent.click(await screen.findByRole("button", { name: /revoke/i }));

    await waitFor(() => expect(calls(spy)).toContain(`DELETE /admin/keys/${LISTED.id}`));
  });

  it("switches a listed key's engine by its id", async () => {
    const spy = worker();
    render(<Admin />);

    fireEvent.click(await screen.findByRole("button", { name: /switch to/i }));

    await waitFor(() => expect(calls(spy)).toContain(`PATCH /admin/keys/${LISTED.id}`));
  });

  describe("while the Worker's list lags behind its writes", () => {
    const NEW = { ...LISTED, id: "c".repeat(64), hint: "vibe_lagk…0002", label: "Third Testov", issuedAt: 2 };

    it("shows a key just issued even though the list does not have it yet", async () => {
      worker((_url, init) =>
        init?.method === "POST" ? Response.json({ ...NEW, token: FULL_KEY }) : Response.json({ keys: [LISTED] }),
      );
      render(<Admin />);

      fireEvent.click(await screen.findByRole("button", { name: /issue key/i }));

      expect(await screen.findByRole("button", { name: `Revoke key for ${NEW.label}` })).toBeTruthy();
      expect(screen.getByText(NEW.hint)).toBeTruthy();
      expect(screen.getAllByText("Not used yet")).toHaveLength(1);
    });

    it("switches the engine of a key the list does not have yet, and shows the new one", async () => {
      const spy = worker((_url, init) =>
        init?.method === "POST" ? Response.json({ ...NEW, token: FULL_KEY }) : Response.json({ keys: [LISTED] }),
      );
      render(<Admin />);
      fireEvent.click(await screen.findByRole("button", { name: /issue key/i }));
      const row = () => screen.getByRole("button", { name: `Revoke key for ${NEW.label}` }).closest("tr")!;
      await waitFor(() => expect(row()).toBeTruthy());

      fireEvent.click(within(row()).getByRole("button", { name: "Switch to Deepgram" }));
      await waitFor(() => expect(within(row()).getByRole("button", { name: "Switch to ElevenLabs" })).toBeTruthy());

      fireEvent.click(within(row()).getByRole("button", { name: "Switch to ElevenLabs" }));
      await waitFor(() => expect(spy.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(2));
      const engines = spy.mock.calls
        .filter(([, init]) => init?.method === "PATCH")
        .map(([, init]) => JSON.parse(String(init?.body)).engine);
      expect(engines).toEqual(["deepgram", "elevenlabs"]);
    });

    it("drops a revoked key even though the list still returns it", async () => {
      const spy = worker();
      render(<Admin />);

      fireEvent.click(await screen.findByRole("button", { name: `Revoke key for ${LISTED.label}` }));

      await waitFor(() => expect(calls(spy).filter((c) => c === "GET /admin/keys")).toHaveLength(2));
      await waitFor(() => expect(screen.queryByText(LISTED.hint)).toBeNull());
      expect(screen.getByText("No active keys")).toBeTruthy();
    });
  });

  it("still shows a freshly issued key in full, so it can be handed to the candidate", async () => {
    worker((_url, init) =>
      init?.method === "POST"
        ? Response.json({ ...LISTED, token: FULL_KEY })
        : Response.json({ keys: [LISTED] }),
    );
    render(<Admin />);

    fireEvent.click(await screen.findByRole("button", { name: /issue key/i }));

    expect(await screen.findByText(FULL_KEY)).toBeTruthy();
  });
});
