import { describe, expect, it } from "vitest";
import { ACTIVITY_EVERY_MS, recordActivity } from "./activity.js";

const storage = () => {
  const data = new Map();
  return { data, get: (k) => data.get(k), put: (k, v) => void data.set(k, v) };
};

describe("recording a key's activity", () => {
  it("writes at most once every 30 seconds, whatever the kind", () => {
    const kv = storage();
    expect(recordActivity(kv, "llm", 1_000)).toBe(true);
    expect(recordActivity(kv, "deepgram", 1_000 + ACTIVITY_EVERY_MS - 1)).toBe(false);
    expect(kv.data.get("activity")).toEqual({ at: 1_000, kind: "llm" });
    expect(recordActivity(kv, "deepgram", 1_000 + ACTIVITY_EVERY_MS)).toBe(true);
    expect(kv.data.get("activity")).toEqual({ at: 1_000 + ACTIVITY_EVERY_MS, kind: "deepgram" });
  });

  it("takes only the kinds it knows", () => {
    const kv = storage();
    expect(recordActivity(kv, "openai", 1_000)).toBe(false);
    expect(kv.data.size).toBe(0);
  });
});
