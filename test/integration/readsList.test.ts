// #183 item 2: dispatch adds the account-unsure note (#77) to the answers of the handlers in READS.
// Every handler is named in READS or NOT_READS, so a new handler fails here until someone decides
// whether its answer reads Teams for the AI. The note itself is tested in
// test/integration/accountUnsure.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeChrome, loadWorker, stopWorkers } from "../helpers/fakeChrome.js";

afterEach(() => {
  stopWorkers();
  vi.unstubAllGlobals();
});

describe("#183: READS and NOT_READS", () => {
  it("name every handler exactly once, and nothing else", async () => {
    const worker = (await loadWorker(createFakeChrome())) as unknown as {
      handlers: Record<string, unknown>;
      READS: Set<string>;
      NOT_READS: Set<string>;
    };
    const reads = [...worker.READS];
    const notReads = [...worker.NOT_READS];
    const handlers = Object.keys(worker.handlers);

    expect(reads.filter((m) => notReads.includes(m))).toEqual([]);
    expect(handlers.filter((m) => !reads.includes(m) && !notReads.includes(m))).toEqual([]);
    expect([...reads, ...notReads].filter((m) => !handlers.includes(m))).toEqual([]);
  });

  it("put probe with the reads, and status, apiTraffic, reload and the two sends outside them", async () => {
    const worker = (await loadWorker(createFakeChrome())) as unknown as { READS: Set<string>; NOT_READS: Set<string> };
    expect(worker.READS.has("probe")).toBe(true);
    expect([...worker.NOT_READS].sort()).toEqual(["apiTraffic", "reload", "requestSend", "sendToSelf", "status"]);
  });
});
