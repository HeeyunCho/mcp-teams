// Joins the slices of a message the native host split (#123, src/native.ts toExtensionFrames):
// Chrome passes at most 1 MB per message from a host, so the host sends a larger one as
// {type:"chunk", id, seq, last, data}, `data` being a slice of the message's JSON text and `seq`
// counting from 0. A set that is incomplete after CHUNK_TTL_MS, arrives out of order or grows
// past CHUNK_MAX_CHARS is dropped, as is the oldest set when MAX_CHUNK_SETS are already in progress.
//
// Ported from mcp-newoutlook extension/chunks.js (Reassembler; commit df54b52). The limit is the
// largest message this extension takes (its hello's maxMessageBytes).

/** Chrome's limit for one message from the extension to its native host (64 MiB). */
export const NATIVE_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * The largest message the extension takes (#169): the server's MAX_MESSAGE_BYTES (src/bridge.ts,
 * which says why 64 MiB), declared in hello (features.js).
 */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** The largest message joined (the JSON text's length, which is never more than its UTF-8 bytes). */
export const CHUNK_MAX_CHARS = MAX_MESSAGE_BYTES;
/** How long a set may take to arrive completely. */
export const CHUNK_TTL_MS = 60_000;
/**
 * The most sets in progress at once (#195). The host sends one message's slices one after the
 * other, so one set at a time is the rule; a set started beyond this drops the oldest, which
 * would otherwise hold its slices (up to CHUNK_MAX_CHARS each) until its CHUNK_TTL_MS ends.
 */
export const MAX_CHUNK_SETS = 8;

export class Reassembler {
  /** id -> { parts, next, size, timer, dropped }, oldest first */
  #sets = new Map();
  #maxChars;
  #ttlMs;
  #maxSets;

  constructor({ maxChars = CHUNK_MAX_CHARS, ttlMs = CHUNK_TTL_MS, maxSets = MAX_CHUNK_SETS } = {}) {
    this.#maxChars = maxChars;
    this.#ttlMs = ttlMs;
    this.#maxSets = Math.max(1, maxSets);
  }

  /** Adds one chunk; returns the whole message's text when this slice completes it, else null. */
  add(chunk) {
    const { id, seq, last, data } = chunk ?? {};
    if ((typeof id !== "string" && typeof id !== "number") || !Number.isInteger(seq) || seq < 0 || typeof data !== "string") return null;
    let set = this.#sets.get(id);
    if (!set) {
      if (seq !== 0) return null; // the start of this set is missing (or it was dropped and forgotten)
      // At the cap: the oldest set goes (Map keeps insertion order), and its later slices are ignored.
      while (this.#sets.size >= this.#maxSets) {
        const [oldId, oldSet] = this.#sets.entries().next().value;
        this.#forget(oldId, oldSet);
      }
      set = { parts: [], next: 0, size: 0, dropped: false, timer: setTimeout(() => this.#forget(id, set), this.#ttlMs) };
      this.#sets.set(id, set);
    }
    if (set.dropped) {
      // The rest of a dropped set is ignored, until its last slice frees the id.
      if (last) this.#forget(id, set);
      return null;
    }
    if (seq !== set.next || set.size + data.length > this.#maxChars) {
      set.parts = [];
      set.dropped = true;
      if (last) this.#forget(id, set);
      return null;
    }
    set.parts.push(data);
    set.next++;
    set.size += data.length;
    if (!last) return null;
    this.#forget(id, set);
    return set.parts.join("");
  }

  /** Drops every set (the connection closed). */
  clear() {
    for (const s of this.#sets.values()) clearTimeout(s.timer);
    this.#sets.clear();
  }

  #forget(id, set) {
    clearTimeout(set.timer);
    if (this.#sets.get(id) === set) this.#sets.delete(id);
  }
}
