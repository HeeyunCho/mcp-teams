// #195: the extension's Reassembler (extension/chunks.js) joins the slices of a message the native
// host split ({type:"chunk", id, seq, last, data}, src/native.ts toExtensionFrames). A set that
// arrives out of order, repeats a slice, grows past its limit or doesn't finish in time is dropped;
// and only so many sets may be in progress at once.
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS module without types
import { MAX_CHUNK_SETS, Reassembler } from "../../extension/chunks.js";
import { toExtensionFrames } from "../../src/native.js";

afterEach(() => {
  vi.useRealTimers();
});

const chunk = (id: string | number, seq: number, data: string, last = false) => ({ type: "chunk", id, seq, last, data });

/** The slices of `text` of at most `size` characters, as chunks of set `id`. */
const slices = (id: string, text: string, size: number) => {
  const parts: ReturnType<typeof chunk>[] = [];
  for (let i = 0; i < text.length; i += size) parts.push(chunk(id, parts.length, text.slice(i, i + size), i + size >= text.length));
  return parts;
};

describe("#195: Reassembler", () => {
  it("joins a set that comes in order, and returns the text only with its last slice", () => {
    const r = new Reassembler();
    const text = JSON.stringify({ type: "request", id: "r1", params: { text: "Hallo Sam, 안녕하세요!" } });
    const parts = slices("s1", text, 7);
    const results = parts.map((p) => r.add(p));
    expect(results.slice(0, -1).every((x) => x === null)).toBe(true);
    expect(results.at(-1)).toBe(text);
  });

  it("joins what the native host splits (toExtensionFrames)", () => {
    const r = new Reassembler();
    const text = JSON.stringify({ type: "request", id: "big", params: { text: "Hallo Sam, 안녕하세요! ".repeat(80_000) } });
    const frames = toExtensionFrames(text).map((b) => JSON.parse(b.subarray(4).toString("utf8")));
    expect(frames.length).toBeGreaterThan(1);
    const joined = frames.map((f) => r.add(f)).filter((x) => x !== null);
    expect(joined).toEqual([text]);
  });

  it("drops a set whose slices come out of order, and ignores the rest of it", () => {
    const r = new Reassembler();
    expect(r.add(chunk("s1", 0, "ab"))).toBeNull();
    expect(r.add(chunk("s1", 2, "ef"))).toBeNull(); // seq 1 is missing
    expect(r.add(chunk("s1", 1, "cd"))).toBeNull();
    expect(r.add(chunk("s1", 3, "gh", true))).toBeNull();
    // Its last slice freed the id: a new set of the same id is joined.
    r.add(chunk("s1", 0, "x"));
    expect(r.add(chunk("s1", 1, "y", true))).toBe("xy");
  });

  it("drops a set that repeats a slice", () => {
    const r = new Reassembler();
    r.add(chunk("s1", 0, "ab"));
    r.add(chunk("s1", 1, "cd"));
    expect(r.add(chunk("s1", 1, "cd"))).toBeNull();
    expect(r.add(chunk("s1", 2, "ef", true))).toBeNull();
  });

  it("ignores a set whose first slice it never saw (dropped earlier, or forgotten)", () => {
    const r = new Reassembler();
    expect(r.add(chunk("s1", 1, "cd"))).toBeNull();
    expect(r.add(chunk("s1", 2, "ef", true))).toBeNull();
  });

  it("ignores what isn't a chunk", () => {
    const r = new Reassembler();
    for (const bad of [null, undefined, {}, chunk("s1", -1, "a"), chunk("s1", 0.5, "a"), { id: {}, seq: 0, data: "a" }, { id: "s1", seq: 0, data: 1 }]) {
      expect(r.add(bad)).toBeNull();
    }
  });

  it("keeps sets of different ids apart, interleaved", () => {
    const r = new Reassembler();
    r.add(chunk("a", 0, "a1"));
    r.add(chunk(2, 0, "b1"));
    expect(r.add(chunk(2, 1, "b2", true))).toBe("b1b2");
    expect(r.add(chunk("a", 1, "a2", true))).toBe("a1a2");
  });

  it("drops a set that grows past its limit, and joins the next one", () => {
    const r = new Reassembler({ maxChars: 5 });
    r.add(chunk("s1", 0, "abc"));
    expect(r.add(chunk("s1", 1, "def", true))).toBeNull();
    r.add(chunk("s2", 0, "abc"));
    expect(r.add(chunk("s2", 1, "de", true))).toBe("abcde");
  });

  it("forgets a set that doesn't finish within its time", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = new Reassembler({ ttlMs: 1_000 });
    r.add(chunk("s1", 0, "ab"));
    vi.advanceTimersByTime(999);
    r.add(chunk("s2", 0, "x"));
    vi.advanceTimersByTime(1);
    // s1 is gone: its next slice has no start; s2 still runs.
    expect(r.add(chunk("s1", 1, "cd", true))).toBeNull();
    expect(r.add(chunk("s2", 1, "y", true))).toBe("xy");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clear() drops every set and its timer", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = new Reassembler();
    r.add(chunk("s1", 0, "ab"));
    r.add(chunk("s2", 0, "cd"));
    r.clear();
    expect(vi.getTimerCount()).toBe(0);
    expect(r.add(chunk("s1", 1, "ef", true))).toBeNull();
  });

  it("holds at most MAX_CHUNK_SETS sets in progress: a new one drops the oldest", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(MAX_CHUNK_SETS).toBeGreaterThanOrEqual(2);
    const r = new Reassembler();
    for (let i = 0; i <= MAX_CHUNK_SETS; i++) r.add(chunk(`s${i}`, 0, `${i}:`));
    expect(vi.getTimerCount()).toBe(MAX_CHUNK_SETS);
    // s0, the oldest, was dropped; the newest and the one after s0 are still joined.
    expect(r.add(chunk("s0", 1, "end", true))).toBeNull();
    expect(r.add(chunk("s1", 1, "end", true))).toBe("1:end");
    expect(r.add(chunk(`s${MAX_CHUNK_SETS}`, 1, "end", true))).toBe(`${MAX_CHUNK_SETS}:end`);
  });

  it("the cap is a constructor option too", () => {
    const r = new Reassembler({ maxSets: 1 });
    r.add(chunk("a", 0, "a"));
    r.add(chunk("b", 0, "b"));
    expect(r.add(chunk("a", 1, "a", true))).toBeNull();
    expect(r.add(chunk("b", 1, "b", true))).toBe("bb");
  });

  it("a cap of 0 or less counts as 1 (it doesn't throw on an empty map)", () => {
    const r = new Reassembler({ maxSets: 0 });
    r.add(chunk("a", 0, "a"));
    r.add(chunk("b", 0, "b"));
    expect(r.add(chunk("b", 1, "b", true))).toBe("bb");
  });
});
