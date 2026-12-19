// How a server ends (#234, found as mcp-newoutlook #288): a signal always exits within its bound, and a session
// that is gone (stdin closed, parent gone, stdout broken) ends the server through the #112 drain.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGNAL_EXIT_MS, parentFromProcStat, serverEnding, watchParent, watchStdout, START_PPID_ENV, takeStartPpid } from "../../src/lifecycle.js";

const never = () => new Promise<void>(() => {});

/** A serverEnding whose exits and reasons the test reads. */
function ending(over: Partial<Parameters<typeof serverEnding>[0]> = {}) {
  const exits: number[] = [];
  let reason = "unknown";
  const e = serverEnding({
    close: async () => {},
    drain: async () => {},
    drainMs: 5_000,
    exit: (code) => void exits.push(code),
    setReason: (r) => void (reason = r),
    ...over,
  });
  return { e, exits, reason: () => reason };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("#234: a signal", () => {
  it("exits with 0 within its bound even when closing the bridge never ends", async () => {
    const { e, exits, reason } = ending({ close: never });
    void e.signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(SIGNAL_EXIT_MS - 1);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([0]);
    expect(reason()).toBe("SIGTERM");
    expect(SIGNAL_EXIT_MS).toBeLessThanOrEqual(3_000);
  });
  it("ends once: a later signal or a session gone keeps its reason, closes nothing again and starts no drain", async () => {
    const close = vi.fn(async () => {});
    const drain = vi.fn(async () => {});
    const { e, exits, reason } = ending({ close, drain });
    void e.signal("SIGTERM");
    void e.sessionGone("stdin-closed");
    void e.signal("SIGINT");
    await vi.advanceTimersByTimeAsync(SIGNAL_EXIT_MS + 2_000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(drain).not.toHaveBeenCalled();
    expect(reason()).toBe("SIGTERM");
    expect(exits[0]).toBe(0);
  });
});

describe("#234: a session that is gone", () => {
  it("drains once and exits with the first reason, however often it is reported", async () => {
    const drain = vi.fn(async () => {});
    const { e, exits, reason } = ending({ drain });
    void e.sessionGone("stdout-closed");
    void e.sessionGone("stdout-closed");
    void e.sessionGone("parent-gone");
    await vi.advanceTimersByTimeAsync(0);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([0]);
    expect(reason()).toBe("stdout-closed");
  });

  it("#112: exits 2 s after the drain's bound when the drain never ends, as drain-timeout", async () => {
    const { e, exits, reason } = ending({ drain: never, drainMs: 500 });
    void e.sessionGone("parent-gone");
    await vi.advanceTimersByTimeAsync(2_499);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([0]);
    expect(reason()).toBe("drain-timeout");
  });

  it("a signal during the drain still exits within the signal's bound", async () => {
    const { e, exits, reason } = ending({ drain: never, close: never, drainMs: 5_000 });
    void e.sessionGone("stdin-closed");
    await vi.advanceTimersByTimeAsync(100);
    void e.signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(SIGNAL_EXIT_MS);
    expect(exits).toEqual([0]);
    expect(reason()).toBe("SIGTERM");
  });

  it("a signal during the drain keeps its reason when the drain's timer fires first (TEAMS_MCP_DRAIN_MS=0)", async () => {
    const { e, exits, reason } = ending({ drain: never, close: never, drainMs: 0 });
    void e.sessionGone("stdin-closed");
    await vi.advanceTimersByTimeAsync(100);
    void e.signal("SIGTERM");
    // the drain's timer (drainMs + 2 s) fires before the signal's own (SIGNAL_EXIT_MS)
    await vi.advanceTimersByTimeAsync(SIGNAL_EXIT_MS);
    expect(exits[0]).toBe(0);
    expect(reason()).toBe("SIGTERM");
  });

  it("a drain that already timed out keeps drain-timeout when a signal comes after it", async () => {
    const { e, exits, reason } = ending({ drain: never, close: never, drainMs: 0 });
    void e.sessionGone("stdin-closed");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reason()).toBe("drain-timeout");
    void e.signal("SIGTERM");
    await vi.advanceTimersByTimeAsync(SIGNAL_EXIT_MS);
    expect(exits[0]).toBe(0);
    expect(reason()).toBe("drain-timeout");
  });
});

describe("#234: watchParent", () => {
  /** A parent the test can end: as reparenting does, ppid turns to 1, or the PID stops existing. */
  const parent = (pid = 4242) => {
    const p = { ppid: pid, alive: true };
    return { p, ppid: () => p.ppid, alive: (n: number) => n === pid && p.alive };
  };

  it("reports the parent gone once, within its period, when the process is reparented", async () => {
    const { p, ppid, alive } = parent();
    const onGone = vi.fn();
    watchParent({ onGone, ppid, alive, everyMs: 1_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onGone).not.toHaveBeenCalled();
    p.ppid = 1;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onGone).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it("reports the parent gone when its PID no longer exists though ppid is unchanged (Windows doesn't reparent)", async () => {
    const { p, ppid, alive } = parent();
    const onGone = vi.fn();
    watchParent({ onGone, ppid, alive, everyMs: 1_000 });
    p.alive = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it("doesn't watch a server started under PID 1, which has no parent to lose", async () => {
    const onGone = vi.fn();
    watchParent({ onGone, ppid: () => 1, alive: () => true, everyMs: 1_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onGone).not.toHaveBeenCalled();
  });

  it("watches the parent recorded when the process started, though it was gone before watching began", async () => {
    // The AI app exited while the server was still starting: by the time the server watches, its ppid is already 1.
    const onGone = vi.fn();
    watchParent({ onGone, parent: 4242, ppid: () => 1, alive: () => false, everyMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  describe("under npx (the AI app → npm exec → this server)", () => {
    /** npm exec (4242), whose own parent, the AI app (777), the test can end: npm exec is then reparented to 1. */
    const npmExec = () => {
      const app = { pid: 777 };
      return { app, parentOf: vi.fn(async (pid: number) => (pid === 4242 ? app.pid : null)) };
    };

    it("reports the parent gone once npm exec itself is orphaned, though it still runs", async () => {
      const { app, parentOf } = npmExec();
      const onGone = vi.fn();
      watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, everyMs: 1_000, ancestorEveryMs: 3_000 });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(onGone).not.toHaveBeenCalled();
      app.pid = 1;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(onGone).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(onGone).toHaveBeenCalledTimes(1);
    });

    it("notices an orphaned npm exec within 5 s of the kill even when one lookup in between finds nothing (the default interval)", async () => {
      // Under load a `ps` call can fail or time out: that tick learns nothing, so the next one must come soon enough.
      const answers: (number | null)[] = [null];
      const parentOf = vi.fn(async () => (answers.length ? answers.shift()! : 1));
      const onGone = vi.fn();
      watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, grandparent: Promise.resolve(777), everyMs: 1_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onGone).toHaveBeenCalledTimes(1);
    });

    describe("when the startup lookup of the grandparent found nothing (#387)", () => {
      /** A lookup the test controls: null (unknown) until it is given a PID. */
      const lookup = () => {
        const answer: { pid: number | null } = { pid: null };
        return { answer, parentOf: vi.fn(async () => answer.pid) };
      };
      const watch = (parentOf: () => Promise<number | null>, onGone: () => void) =>
        watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, grandparent: Promise.resolve(null), everyMs: 1_000 });

      it("takes the first later lookup that succeeds as the start value, then notices an orphaned npm exec within 5 s (the default intervals)", async () => {
        const { answer, parentOf } = lookup();
        const onGone = vi.fn();
        watch(parentOf, onGone);
        await vi.advanceTimersByTimeAsync(3_000); // lookups find nothing
        answer.pid = 777; // a lookup finally succeeds: the AI app
        await vi.advanceTimersByTimeAsync(3_000);
        expect(onGone).not.toHaveBeenCalled();
        answer.pid = 1; // the AI app is killed, npm exec is reparented
        await vi.advanceTimersByTimeAsync(5_000);
        expect(onGone).toHaveBeenCalledTimes(1);
      });

      it("never reports the parent gone, and leaves no timer behind once stopped, if no lookup ever succeeds", async () => {
        const { parentOf } = lookup();
        const onGone = vi.fn();
        const stop = watch(parentOf, onGone);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onGone).not.toHaveBeenCalled();
        stop();
        expect(vi.getTimerCount()).toBe(0);
      });

      describe("backs off while lookups keep failing (#387: a `ps` spawn every 1.5 s for the whole life)", () => {
        /** Every lookup's fake time, in ms since the watch began; what each returns is taken from `answer`. */
        const timed = () => {
          const answer: { pid: number | null; reject: boolean } = { pid: null, reject: false };
          const at: number[] = [];
          const t0 = Date.now();
          const parentOf = vi.fn(async () => {
            at.push(Date.now() - t0);
            if (answer.reject) throw new Error("spawn failed");
            return answer.pid;
          });
          return { answer, at, parentOf };
        };
        const gaps = (at: number[]) => at.slice(1).map((t, i) => t - at[i]);

        it("looks up far less often than every 1.5 s over 5 minutes when no lookup ever succeeds", async () => {
          const { at, parentOf } = timed();
          watch(parentOf, () => {});
          await vi.advanceTimersByTimeAsync(300_000);
          expect(at.length).toBeLessThan(40); // unbacked-off: about 200
          expect(at.length).toBeGreaterThan(3); // but it never stops
        });

        it("never shortens the gap between failing lookups, and never lets it pass 30 s", async () => {
          const { at, parentOf } = timed();
          watch(parentOf, () => {});
          await vi.advanceTimersByTimeAsync(300_000);
          const g = gaps(at);
          g.slice(1).forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(g[i]));
          expect(g[0]).toBe(1_500); // the first failures keep the normal rate
          expect(g[g.length - 1]).toBeGreaterThan(g[0]); // it did lengthen
          expect(Math.max(...g)).toBeLessThanOrEqual(30_000);
        });

        it("counts a rejected lookup as a failure", async () => {
          const { answer, at, parentOf } = timed();
          answer.reject = true;
          watch(parentOf, () => {});
          await vi.advanceTimersByTimeAsync(300_000);
          expect(at.length).toBeLessThan(40);
        });

        it("goes back to the normal rate after a success, and still notices the orphan within a bounded time", async () => {
          const { answer, at, parentOf } = timed();
          const onGone = vi.fn();
          watch(parentOf, onGone);
          await vi.advanceTimersByTimeAsync(300_000); // far into the backoff
          answer.pid = 777; // a lookup succeeds, within one ceiling (30 s)
          await vi.advanceTimersByTimeAsync(30_000);
          answer.pid = 1; // the AI app is killed
          const before = at.length;
          await vi.advanceTimersByTimeAsync(1_500); // one normal interval later
          expect(onGone).toHaveBeenCalledTimes(1);
          expect(gaps(at.slice(before - 1)).every((gap) => gap === 1_500)).toBe(true);
        });

        it("also backs off when the start value is known but the lookups then fail, and recovers on a success", async () => {
          const { answer, at, parentOf } = timed();
          answer.pid = null;
          const onGone = vi.fn();
          watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, grandparent: Promise.resolve(777), everyMs: 1_000 });
          await vi.advanceTimersByTimeAsync(300_000);
          expect(at.length).toBeLessThan(40);
          answer.pid = 777; // same parent: no change, rate returns to normal
          await vi.advanceTimersByTimeAsync(30_000);
          answer.pid = 1;
          await vi.advanceTimersByTimeAsync(1_500);
          expect(onGone).toHaveBeenCalledTimes(1);
        });

        it("leaves no timer behind once stopped in the middle of the backoff", async () => {
          const { parentOf } = timed();
          const stop = watch(parentOf, () => {});
          await vi.advanceTimersByTimeAsync(120_000);
          stop();
          expect(vi.getTimerCount()).toBe(0);
        });
      });

      it("takes a first successful lookup of 1 as the start value, not as an orphaning: npm exec may already be under PID 1", async () => {
        const { answer, parentOf } = lookup();
        const onGone = vi.fn();
        watch(parentOf, onGone);
        answer.pid = 1;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(onGone).not.toHaveBeenCalled();
      });
    });

    describe("when npm exec is adopted by something other than PID 1 (#391: a subreaper, or 0 in a PID namespace)", () => {
      /** npm exec (4242) whose parent starts as `start`; the test sets `answer.pid` to what it becomes. */
      const under = (start: number | null) => {
        const answer: { pid: number | null } = { pid: start };
        const parentOf = vi.fn(async () => answer.pid);
        const onGone = vi.fn();
        watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, grandparent: Promise.resolve(start), everyMs: 1_000, ancestorEveryMs: 1_500 });
        return { answer, onGone };
      };

      it("fires within one ancestorEveryMs when the parent changes from 777 to a subreaper, 555", async () => {
        const { answer, onGone } = under(777);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(onGone).not.toHaveBeenCalled();
        answer.pid = 555;
        await vi.advanceTimersByTimeAsync(1_500);
        expect(onGone).toHaveBeenCalledTimes(1);
      });

      it("still fires when the parent changes from 777 to 1", async () => {
        const { answer, onGone } = under(777);
        answer.pid = 1;
        await vi.advanceTimersByTimeAsync(1_500);
        expect(onGone).toHaveBeenCalledTimes(1);
      });

      it("fires when the parent changes from 777 to 0 (a parent outside the PID namespace)", async () => {
        const { answer, onGone } = under(777);
        answer.pid = 0;
        await vi.advanceTimersByTimeAsync(1_500);
        expect(onGone).toHaveBeenCalledTimes(1);
      });

      it("ignores a lookup that finds nothing, and one that finds the same parent", async () => {
        const { answer, onGone } = under(777);
        answer.pid = null;
        await vi.advanceTimersByTimeAsync(10_000);
        answer.pid = 777;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(onGone).not.toHaveBeenCalled();
      });

      it("is not armed when the start value is 1 or 0: whatever follows, it never fires", async () => {
        for (const start of [1, 0]) {
          const { answer, onGone } = under(start);
          answer.pid = 555;
          await vi.advanceTimersByTimeAsync(10_000);
          answer.pid = 777;
          await vi.advanceTimersByTimeAsync(10_000);
          expect(onGone).not.toHaveBeenCalled();
        }
      });

      it("fires once only: later changes do nothing", async () => {
        const { answer, onGone } = under(777);
        answer.pid = 555;
        await vi.advanceTimersByTimeAsync(1_500);
        answer.pid = 1;
        await vi.advanceTimersByTimeAsync(10_000);
        answer.pid = 888;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(onGone).toHaveBeenCalledTimes(1);
      });
    });

    describe("the ancestor poll's debug lines (#399)", () => {
      /** Runs the poll over `answers` (a PID, null, or "reject" per lookup, the last one repeating) and returns the debug lines as "event key=value ...". */
      const run = async (answers: Array<number | null | "reject">, debug: boolean, ms = 40_000, start: number | null = 777) => {
        const lines: string[] = [];
        let i = 0;
        const parentOf = vi.fn(async () => {
          const a = answers[Math.min(i++, answers.length - 1)];
          if (a === "reject") throw new Error("ps failed");
          return a;
        });
        const onGone = vi.fn();
        watchParent({
          onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, grandparent: Promise.resolve(start),
          everyMs: 1_000, ancestorEveryMs: 1_500, ancestorFailuresBeforeBackoff: 3, ancestorMaxMs: 30_000,
          ...(debug ? { debug: (event: string, fields: Record<string, string | number | undefined>) => void lines.push(`${event} ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ")}`) } : {}),
        });
        await vi.advanceTimersByTimeAsync(ms);
        return { lines, onGone, parentOf };
      };

      it("logs the start value, a null, a rejected and a successful lookup, the delay growing, and the fire", async () => {
        const { lines, onGone } = await run([777, null, "reject", null, null, null, 777, 555], true);
        expect(lines[0]).toBe("ancestor-start start=777");
        expect(lines).toContain("ancestor-look look=777 start=777 failures=0 ms=1500");
        expect(lines).toContain("ancestor-look look=null start=777 failures=1 ms=1500");
        expect(lines).toContain("ancestor-look look=rejected start=777 failures=2 ms=1500");
        expect(lines).toContain("ancestor-look look=null start=777 failures=3 ms=3000"); // the 3rd failure in a row: backoff begins
        expect(lines).toContain("ancestor-look look=null start=777 failures=4 ms=6000");
        expect(lines).toContain("ancestor-look look=null start=777 failures=5 ms=12000");
        expect(lines.at(-1)).toBe("ancestor-fire start=777 look=555");
        expect(onGone).toHaveBeenCalledTimes(1);
      });

      it("logs the start value learned by a later lookup when the startup one found nothing", async () => {
        const { lines } = await run([null, 777], true, 10_000, null);
        expect(lines[0]).toBe("ancestor-start start=null");
        expect(lines).toContain("ancestor-start start=777");
      });

      it("a debug sink that throws changes nothing: the poll keeps looking and still fires once", async () => {
        const answers = [777, null, 777, 555];
        let i = 0;
        const parentOf = vi.fn(async () => answers[Math.min(i++, answers.length - 1)]);
        const onGone = vi.fn();
        watchParent({
          onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, grandparent: Promise.resolve(777),
          everyMs: 1_000, ancestorEveryMs: 1_500, ancestorFailuresBeforeBackoff: 3, ancestorMaxMs: 30_000,
          debug: () => { throw new Error("disk full"); },
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(parentOf.mock.calls.length).toBe(4);
        expect(onGone).toHaveBeenCalledTimes(1);
      });

      it("logs nothing without the debug sink, and the poll looks up as often as with it", async () => {
        const off = await run([777, null, "reject", 777, 555], false);
        const on = await run([777, null, "reject", 777, 555], true);
        expect(off.lines).toEqual([]);
        expect(on.lines.length).toBeGreaterThan(0);
        expect(off.parentOf.mock.calls.length).toBe(on.parentOf.mock.calls.length);
        expect(off.onGone).toHaveBeenCalledTimes(1);
      });
    });

    it("looks up the grandparent at most once per ancestorEveryMs", async () => {
      const { parentOf } = npmExec();
      watchParent({ onGone: () => {}, ppid: () => 4242, alive: () => true, parentOf, underNpx: true, everyMs: 1_000, ancestorEveryMs: 3_000 });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(parentOf.mock.calls.length).toBeLessThanOrEqual(4); // the first at start, then every 3 s
    });

    it("doesn't look up the grandparent when not started by npx: the AI app's own launcher may exit while it runs", async () => {
      const { app, parentOf } = npmExec();
      const onGone = vi.fn();
      watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf, underNpx: false, everyMs: 1_000, ancestorEveryMs: 3_000 });
      app.pid = 1;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(onGone).not.toHaveBeenCalled();
      expect(parentOf).not.toHaveBeenCalled();
    });

    it("doesn't watch the grandparent when the parent was already under PID 1 at start", async () => {
      const onGone = vi.fn();
      watchParent({ onGone, ppid: () => 4242, alive: () => true, parentOf: async () => 1, underNpx: true, everyMs: 1_000, ancestorEveryMs: 1_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onGone).not.toHaveBeenCalled();
    });
  });
});

describe("#215: watchStdout", () => {
  const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

  it("reports a closed stdout once as stdout-closed, and takes the errors after it without throwing", () => {
    const stdout = new EventEmitter();
    const onGone = vi.fn();
    watchStdout(stdout, onGone, () => {});
    for (let i = 0; i < 2_000; i++) stdout.emit("error", epipe());
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith("stdout-closed");
  });

  it("reports a destroyed stdout as stdout-closed too", () => {
    const stdout = new EventEmitter();
    const onGone = vi.fn();
    watchStdout(stdout, onGone, () => {});
    stdout.emit("error", Object.assign(new Error("destroyed"), { code: "ERR_STREAM_DESTROYED" }));
    expect(onGone).toHaveBeenCalledWith("stdout-closed");
  });

  it("passes another write error on without ending the session, as it was logged before", () => {
    const stdout = new EventEmitter();
    const onGone = vi.fn();
    const onOther = vi.fn();
    watchStdout(stdout, onGone, onOther);
    const eio = Object.assign(new Error("write EIO"), { code: "EIO" });
    stdout.emit("error", eio);
    expect(onGone).not.toHaveBeenCalled();
    expect(onOther).toHaveBeenCalledWith(eio);
  });
});

describe("#234: parentFromProcStat (Linux /proc/<pid>/stat)", () => {
  it("reads the parent PID, the field after the state letter", () => {
    expect(parentFromProcStat("4242 (node) S 777 4242 4242 0 -1 4194560 1000 0 0 0")).toBe(777);
  });

  it("reads a parent of 1 for an orphan", () => {
    expect(parentFromProcStat("4242 (node) S 1 4242 4242 0 -1 4194560")).toBe(1);
  });

  it("copes with a command name holding spaces and parentheses", () => {
    expect(parentFromProcStat("4242 (my (odd) app) R 777 4242 4242 0 -1")).toBe(777);
    expect(parentFromProcStat("4242 (a) S 9 4242) S 5 1 1")).toBe(5);
  });

  it("is null when the text is empty, truncated or not a number", () => {
    expect(parentFromProcStat("")).toBeNull();
    expect(parentFromProcStat("4242 (node")).toBeNull();
    expect(parentFromProcStat("4242 (node) S")).toBeNull();
    expect(parentFromProcStat("4242 (node) S abc 1")).toBeNull();
    expect(parentFromProcStat("4242 (node) S 7.5 1")).toBeNull();
  });
});

// Copied from mcp-newoutlook test/unit/lifecycle.test.ts (commit 91ddcfb).
describe("takeStartPpid", () => {
  it("#304, mcp-newoutlook #288: a server started by launch.cjs takes the parent pid the launcher read before loading it", () => {
    const env: NodeJS.ProcessEnv = { [START_PPID_ENV]: "4242" };
    expect(takeStartPpid(env, 1)).toBe(4242);
  });

  it("#304, mcp-newoutlook #288: the hand-off is removed, so a process the server starts never takes it as its own", () => {
    const env: NodeJS.ProcessEnv = { [START_PPID_ENV]: "4242", OTHER: "x" };
    takeStartPpid(env, 1);
    expect(env).toEqual({ OTHER: "x" });
  });

  it("#304, mcp-newoutlook #288: without a hand-off (started directly) it is the current parent", () => {
    expect(takeStartPpid({}, 777)).toBe(777);
  });

  it.each(["", "0", "-5", "1.5", "12abc", "abc", "1e3", "99999999999999999999"])("#304, mcp-newoutlook #288: a hand-off that isn't a positive whole pid (%j) is ignored", (value) => {
    const env: NodeJS.ProcessEnv = { [START_PPID_ENV]: value };
    expect(takeStartPpid(env, 777)).toBe(777);
    expect(env[START_PPID_ENV]).toBeUndefined();
  });
});
