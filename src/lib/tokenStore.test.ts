import { afterEach, describe, expect, test, vi } from "vitest";

/**
 * jsdom has no IndexedDB. The double only records that the database was asked for and then
 * refuses to open, which is all these tests need: whether the key went to disk at all.
 */
function stubIndexedDb() {
  const open = vi.fn(() => {
    const request = { error: new Error("no IndexedDB here") } as unknown as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror?.(new Event("error")));
    return request;
  });
  vi.stubGlobal("indexedDB", { open });
  return open;
}

async function freshStore() {
  vi.resetModules();
  return import("./tokenStore");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("a preview build", () => {
  test("keeps the interview key for the page without writing it to the shared origin", async () => {
    vi.stubEnv("VITE_PREVIEW", "1");
    const open = stubIndexedDb();
    const { saveToken, loadToken } = await freshStore();

    await saveToken("vibe_preview");

    expect(await loadToken()).toBe("vibe_preview");
    expect(open).not.toHaveBeenCalled();
  });

  test("never reads a key another page left in the shared database", async () => {
    vi.stubEnv("VITE_PREVIEW", "1");
    const open = stubIndexedDb();
    const { loadToken } = await freshStore();

    expect(await loadToken()).toBe("");
    expect(open).not.toHaveBeenCalled();
  });

  test("forgets the key once it is cleared", async () => {
    vi.stubEnv("VITE_PREVIEW", "1");
    stubIndexedDb();
    const { saveToken, loadToken, clearToken } = await freshStore();

    await saveToken("vibe_preview");
    await clearToken();

    expect(await loadToken()).toBe("");
  });
});

describe("the published build", () => {
  test("keeps the key in IndexedDB, so it survives a reload", async () => {
    vi.stubEnv("VITE_PREVIEW", "");
    const open = stubIndexedDb();
    const { loadToken } = await freshStore();

    await loadToken();

    expect(open).toHaveBeenCalled();
  });
});
