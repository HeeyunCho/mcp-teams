// #123 decisions 12 and 13: when the native host moves to another build. On a fake clock, with a
// real build.json in a temporary folder.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { versionSwitch, type SwitchReason } from "../../src/versionSwitch.js";

const RUNNING = { version: "0.4.0", buildId: "aaaaaaaaaaaa" };
const SEC = 1_000;
const MIN = 60 * SEC;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** A clock the test moves: timers fire in order as it passes them. */
function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => (timers.set(++next, { at: now + Math.max(0, ms), fn }), next),
    clearTimeout: (id: unknown) => void timers.delete(id as number),
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
  };
}

function setup(running: { version: string; buildId: string | null } = RUNNING) {
  const dir = mkdtempSync(join(tmpdir(), "mt-switch-"));
  const clock = fakeClock();
  const write = (buildId: string, version = RUNNING.version) => writeFileSync(join(dir, "build.json"), JSON.stringify({ version, buildId }));
  write(RUNNING.buildId);
  const state = { idle: true, newerHost: undefined as string | undefined };
  const handOvers: { at: number; why: SwitchReason }[] = [];
  const sw = versionSwitch({ running, dir, clock, idle: () => state.idle, newerHost: () => state.newerHost, handOver: (why) => handOvers.push({ at: clock.now(), why }) });
  cleanups.push(() => (sw.stop(), rmSync(dir, { recursive: true, force: true })));
  return { clock, write, sw, state, handOvers, dir };
}

describe("#123: the version switch", () => {
  it("#123: the same build is never handed over", () => {
    const { clock, handOvers, write } = setup();
    clock.advance(5 * MIN);
    write(RUNNING.buildId); // a rebuild that changes nothing
    clock.advance(20 * MIN);
    expect(handOvers).toEqual([]);
  });

  it("#123 decision 12: a new build id is handed over once build.json has been unchanged for 10 s, found within 60 s", () => {
    const { clock, handOvers, write } = setup();
    clock.advance(30 * SEC);
    write("bbbbbbbbbbbb");
    clock.advance(30 * SEC + 9_999); // seen at the 60 s check
    expect(handOvers).toEqual([]);
    clock.advance(1);
    expect(handOvers).toEqual([{ at: 70 * SEC, why: { reason: "build", version: "0.4.0", build: "bbbbbbbbbbbb" } }]);
    clock.advance(20 * MIN);
    expect(handOvers).toHaveLength(1);
  });

  it("#123 decision 12: a rollback counts, and so does another version with the same id", () => {
    const older = setup();
    older.write("000000000000", "0.3.0");
    older.clock.advance(70 * SEC);
    expect(older.handOvers.map((h) => "build" in h.why && h.why.build)).toEqual(["000000000000"]);
    const same = setup();
    same.write(RUNNING.buildId, "0.4.1");
    same.clock.advance(70 * SEC);
    expect(same.handOvers.map((h) => h.why.version)).toEqual(["0.4.1"]);
  });

  it("#123 decision 12: a build.json that changes again restarts the 10 s wait", () => {
    const { clock, handOvers, write, sw } = setup();
    write("bbbbbbbbbbbb");
    sw.check();
    clock.advance(8 * SEC);
    write("cccccccccccc");
    clock.advance(2 * SEC); // the first one's 10 s: the check finds the next one instead
    expect(handOvers).toEqual([]);
    clock.advance(10 * SEC);
    expect(handOvers.map((h) => "build" in h.why && h.why.build)).toEqual(["cccccccccccc"]);
  });

  it("#123: a half-written or missing build.json is never handed over to", () => {
    const { clock, handOvers, dir } = setup();
    writeFileSync(join(dir, "build.json"), '{"version": "0.4.0", "bui');
    clock.advance(5 * MIN);
    rmSync(join(dir, "build.json"));
    clock.advance(5 * MIN);
    expect(handOvers).toEqual([]);
  });

  it("#123: a host that knows no build id of its own never switches", () => {
    const { clock, handOvers, write } = setup({ version: "0.4.0", buildId: null });
    write("bbbbbbbbbbbb");
    clock.advance(20 * MIN);
    expect(handOvers).toEqual([]);
  });

  it("#123 decision 13: a busy host hands over as soon as it is idle", () => {
    const { clock, handOvers, write, state, sw } = setup();
    state.idle = false;
    write("bbbbbbbbbbbb");
    sw.check();
    clock.advance(3 * MIN);
    expect(handOvers).toEqual([]);
    state.idle = true;
    clock.advance(SEC);
    expect(handOvers).toHaveLength(1);
  });

  it("#123 decision 13: after 10 minutes never idle it hands over anyway (the drain)", () => {
    const { clock, handOvers, write, state, sw } = setup();
    state.idle = false;
    write("bbbbbbbbbbbb");
    sw.check();
    clock.advance(10 * SEC + 10 * MIN - 1);
    expect(handOvers).toEqual([]);
    clock.advance(1);
    expect(handOvers.map((h) => h.at)).toEqual([10 * SEC + 10 * MIN]);
  });

  it("#123 decision 13: builds that keep coming don't put the 10 minutes off; going back to the running build ends them", () => {
    const rebuilt = setup();
    rebuilt.state.idle = false;
    rebuilt.write("bbbbbbbbbbbb");
    rebuilt.sw.check();
    rebuilt.clock.advance(9 * MIN);
    rebuilt.write("cccccccccccc");
    rebuilt.clock.advance(90 * SEC);
    expect(rebuilt.handOvers.map((h) => "build" in h.why && h.why.build)).toEqual(["cccccccccccc"]);

    const reverted = setup();
    reverted.state.idle = false;
    reverted.write("bbbbbbbbbbbb");
    reverted.sw.check();
    reverted.clock.advance(9 * MIN);
    reverted.write(RUNNING.buildId);
    reverted.clock.advance(5 * MIN);
    reverted.write("dddddddddddd");
    reverted.clock.advance(5 * MIN); // well past 10 minutes since the first build
    expect(reverted.handOvers).toEqual([]);
    reverted.clock.advance(7 * MIN);
    expect(reverted.handOvers).toHaveLength(1);
  });

  it("#123 decision 5: a newer relaying host is handed over to, under the same idle rule", () => {
    const { clock, handOvers, state, sw } = setup();
    state.idle = false;
    state.newerHost = "0.5.0";
    sw.check();
    clock.advance(MIN);
    expect(handOvers).toEqual([]);
    state.idle = true;
    clock.advance(SEC);
    expect(handOvers.map((h) => h.why)).toEqual([{ reason: "newer-host", version: "0.5.0" }]);
  });
});

// #304 (ADR 0002 decision 6): under the launcher the host moves when the entry would start another version.
describe("#304: the version switch under the launcher", () => {
  function launched() {
    const clock = fakeClock();
    const state = { next: "0.4.0" as string | null, idle: true };
    const handOvers: { at: number; why: SwitchReason }[] = [];
    // A build.json that differs from the running build: under the launcher it must not matter.
    const dir = mkdtempSync(join(tmpdir(), "mt-switch-"));
    writeFileSync(join(dir, "build.json"), JSON.stringify({ version: "0.9.9", buildId: "zzzzzzzzzzzz" }));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sw = versionSwitch({
      running: RUNNING,
      dir,
      nextStart: () => state.next,
      clock,
      idle: () => state.idle,
      handOver: (why) => handOvers.push({ at: clock.now(), why }),
    });
    cleanups.push(() => sw.stop());
    return { clock, state, handOvers, sw };
  }

  it("never hands over while the entry starts the running version, whatever dist/build.json says", () => {
    const { clock, handOvers } = launched();
    clock.advance(30 * MIN);
    expect(handOvers).toEqual([]);
  });

  it("hands over once the entry would start another version and that has held for 10 s, found within 60 s", () => {
    const { clock, state, handOvers } = launched();
    clock.advance(30 * SEC);
    state.next = "0.4.1";
    clock.advance(30 * SEC + 9_999);
    expect(handOvers).toEqual([]);
    clock.advance(1);
    expect(handOvers).toEqual([{ at: 70 * SEC, why: { reason: "build", version: "0.4.1", build: "0.4.1" } }]);
  });

  it("counts a rollback (an older version) and ignores a store that cannot say", () => {
    const { clock, state, handOvers } = launched();
    state.next = null;
    clock.advance(5 * MIN);
    expect(handOvers).toEqual([]);
    state.next = "0.3.0";
    clock.advance(2 * MIN);
    expect(handOvers).toHaveLength(1);
  });

  it("forgets a switch that was undone before it settled", () => {
    const { clock, state, handOvers } = launched();
    state.next = "0.4.1";
    clock.advance(60 * SEC);
    state.next = "0.4.0";
    clock.advance(10 * MIN);
    expect(handOvers).toEqual([]);
  });
});
