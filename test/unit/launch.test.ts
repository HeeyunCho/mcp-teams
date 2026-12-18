// Copied from mcp-newoutlook test/unit/launch.test.ts (commit 91ddcfb), without rollback (a later
// slice of #304); the acquireLock tests are from its test/unit/updater.test.ts.
// #304: the launcher's version store. versions/<v>/node_modules/mcp-teams holds each installed
// release, and the `current` pointer names the one to start. Several servers may start while
// another switches versions, so a start must never see a half-written pointer, and must fall back
// to an installed version when the pointer is unusable.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireLock,
  atomicWrite,
  clearBad,
  failedStarts,
  installedVersions,
  isBad,
  isValidVersion,
  LAUNCHER_FORMAT,
  liveStarts,
  markBad,
  packageDir,
  readPointer,
  recordOk,
  recordStart,
  resolveVersion,
  SERVER_COMMANDS,
  writePointer,
} from "../../src/launch.cjs";
import { DEAD_PID, fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

let home: string;
beforeEach(() => {
  home = makeStore();
});
afterEach(removeTempDirs);

const pointerFile = () => join(home, "current");

describe("#304: version store", () => {
  it("installedVersions lists valid versions newest first, without .tmp or incomplete folders", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    fakeVersion(home, "0.28.0.tmp");
    fakeVersion(home, "0.29.0", { broken: true });
    expect(installedVersions(home)).toEqual(["0.27.0", "0.26.1"]);
  });

  it("installedVersions of a store without versions/ is empty", () => {
    expect(installedVersions(home)).toEqual([]);
  });

  it("isValidVersion is false when package.json names another version, or the name is not x.y.z", () => {
    fakeVersion(home, "0.26.1");
    expect(isValidVersion(home, "0.26.1")).toBe(true);
    writeFileSync(join(packageDir(home, "0.26.1"), "package.json"), JSON.stringify({ version: "0.26.2" }));
    expect(isValidVersion(home, "0.26.1")).toBe(false);
    expect(isValidVersion(home, "../x")).toBe(false);
  });
});

describe("#304: current pointer", () => {
  it("readPointer is null for a missing, truncated or non-object pointer", () => {
    expect(readPointer(home)).toBeNull();
    writeFileSync(pointerFile(), '{"format":1,"vers');
    expect(readPointer(home)).toBeNull();
    writeFileSync(pointerFile(), "[]");
    expect(readPointer(home)).toBeNull();
  });

  it("writePointer then readPointer round-trips and leaves no temp file", () => {
    const p = { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.1" };
    writePointer(home, p);
    expect(readPointer(home)).toEqual({ format: 1, version: "0.27.0", previous: "0.26.1" });
    expect(readdirSync(home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("atomicWrite retries a rename that antivirus or another reader blocks", () => {
    const file = join(home, "current");
    writeFileSync(file, "old");
    let calls = 0;
    const rename: typeof renameSync = (from, to) => {
      if (++calls <= 2) throw Object.assign(new Error("busy"), { code: "EPERM" });
      renameSync(from, to);
    };
    atomicWrite(file, "new", { rename });
    expect(calls).toBe(3);
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("atomicWrite gives up on other errors at once and removes its temp file", () => {
    const file = join(home, "current");
    let calls = 0;
    const rename: typeof renameSync = () => {
      calls++;
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };
    expect(() => atomicWrite(file, "new", { rename })).toThrow("gone");
    expect(calls).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("#304: resolveVersion", () => {
  it("takes the pointer's version when it is valid", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.26.1", previous: null });
    expect(resolveVersion(home)).toEqual({ version: "0.26.1", source: "current" });
  });

  it("falls back to the newest valid version when the pointer's version is incomplete", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    rmSync(join(packageDir(home, "0.27.0"), "dist", "index.js"));
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.1" });
    expect(resolveVersion(home)).toEqual({ version: "0.26.1", source: "fallback" });
  });

  it("does not trust a pointer written in a newer format than this launcher understands", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    writePointer(home, { format: LAUNCHER_FORMAT + 1, version: "0.26.1", previous: null });
    expect(readPointer(home)).toBeNull();
    expect(resolveVersion(home)).toEqual({ version: "0.27.0", source: "fallback" });
  });

  it("takes the newest version when there is no pointer", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    expect(resolveVersion(home)).toEqual({ version: "0.27.0", source: "fallback" });
  });

  it("is null for an empty store", () => {
    mkdirSync(join(home, "versions"));
    expect(resolveVersion(home)).toBeNull();
  });
});

describe("#304: health markers", () => {
  const SEC = 1_000;
  const dead = () => false;
  /** A start of v by pid that began at time. */
  const started = (v: string, pid: number, time: number) => {
    mkdirSync(join(home, "health", "starting", v), { recursive: true });
    writeFileSync(join(home, "health", "starting", v, String(pid)), String(time));
  };

  it("failedStarts counts dead starts older than the grace period, and never a live or recent one", () => {
    const now = Date.now();
    started("0.27.0", 101, now - 200 * SEC);
    started("0.27.0", 102, now - 300 * SEC);
    started("0.27.0", 103, now - 400 * SEC);
    expect(failedStarts(home, "0.27.0", now, dead)).toBe(3);
    expect(failedStarts(home, "0.26.1", now, dead)).toBe(0);
    // Still starting (Desktop spawns 2-3 copies at once): never a failure, however long it takes.
    recordStart(home, "0.28.0");
    expect(failedStarts(home, "0.28.0", now + 300 * SEC)).toBe(0);
    // Dead, but only 10 s ago: within the grace period.
    started("0.29.0", 104, now - 10 * SEC);
    expect(failedStarts(home, "0.29.0", now, dead)).toBe(0);
  });

  it("failedStarts never counts the copies started before v's last good start (killed after a sibling answered)", () => {
    const now = Date.now();
    // An AI app spawned 4 copies; one answered initialize, the other 3 were killed while still starting.
    for (let i = 0; i < 3; i++) started("0.27.0", DEAD_PID + i, now - 300 * SEC);
    mkdirSync(join(home, "health", "ok"), { recursive: true });
    writeFileSync(join(home, "health", "ok", "0.27.0"), String(now - 299 * SEC));
    expect(failedStarts(home, "0.27.0", now, dead)).toBe(0);
    // Starts after it count again.
    started("0.27.0", DEAD_PID + 9, now - 200 * SEC);
    expect(failedStarts(home, "0.27.0", now, dead)).toBe(1);
  });

  it("failedStarts counts a dead start dated more than the grace period ahead (written while the clock was wrong), and not one a little ahead", () => {
    const now = Date.now();
    started("0.27.0", DEAD_PID, now + 24 * 3600 * SEC);
    started("0.27.0", DEAD_PID + 1, now + 10 * 60 * SEC);
    expect(failedStarts(home, "0.27.0", now, dead)).toBe(2);
    // A few seconds ahead (a sibling that began just after now was read): a just-begun start.
    started("0.28.0", DEAD_PID, now + 5 * SEC);
    expect(failedStarts(home, "0.28.0", now, dead)).toBe(0);
    // Ahead but still running: never a failure.
    recordStart(home, "0.29.0");
    expect(failedStarts(home, "0.29.0", now - 24 * 3600 * SEC)).toBe(0);
  });

  it("failedStarts counts the failures since an ok dated far ahead (written while the clock was wrong), not its siblings from then", () => {
    const now = Date.now();
    const DAY = 24 * 3600 * SEC;
    mkdirSync(join(home, "health", "ok"), { recursive: true });
    writeFileSync(join(home, "health", "ok", "0.27.0"), String(now + DAY));
    // The copies spawned with it, under the same wrong clock, and killed after it answered.
    for (let i = 0; i < 3; i++) started("0.27.0", DEAD_PID + i, now + DAY - 1 * SEC);
    expect(failedStarts(home, "0.27.0", now, dead)).toBe(0);
    // Since the clock was put right, v broke: those starts count.
    started("0.27.0", DEAD_PID + 10, now - 300 * SEC);
    started("0.27.0", DEAD_PID + 11, now - 200 * SEC);
    expect(failedStarts(home, "0.27.0", now, dead)).toBe(2);
  });

  it("recordOk marks v ok, and clears the failed starts before it (the count is of failures in a row)", () => {
    const now = Date.now();
    started("0.27.0", DEAD_PID, now - 200 * SEC);
    started("0.27.0", DEAD_PID + 1, now - 200 * SEC);
    recordStart(home, "0.27.0");
    recordOk(home, "0.27.0");
    expect(existsSync(join(home, "health", "ok", "0.27.0"))).toBe(true);
    expect(readdirSync(join(home, "health", "starting", "0.27.0"))).toEqual([]);
    expect(failedStarts(home, "0.27.0", now + 300 * SEC)).toBe(0);
  });

  it("liveStarts is true while a process started from v runs, also after initialize, and never for a dead one", () => {
    started("0.26.1", DEAD_PID, Date.now() - 200 * SEC);
    expect(liveStarts(home, "0.26.1")).toBe(false);
    recordStart(home, "0.27.0");
    expect(liveStarts(home, "0.27.0")).toBe(true);
    recordOk(home, "0.27.0");
    expect(liveStarts(home, "0.27.0")).toBe(true);
    expect(liveStarts(home, "0.27.0", () => false)).toBe(false);
  });

  /** n starts of v whose process died 200 s ago without answering initialize. */
  const failed = (v: string, n: number) => {
    for (let i = 0; i < n; i++) started(v, DEAD_PID + i, Date.now() - 200 * SEC);
  };
  const current = (v: string, previous: string | null = null) => writePointer(home, { format: LAUNCHER_FORMAT, version: v, previous });

  it("resolveVersion sets aside a version after 3 failed starts and starts another", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    current("0.27.0", "0.26.1");
    failed("0.27.0", 3);
    expect(resolveVersion(home)).toEqual({ version: "0.26.1", source: "fallback" });
    expect(isBad(home, "0.27.0")).toBe(true);
    // From then on without counting again.
    expect(resolveVersion(home)).toEqual({ version: "0.26.1", source: "fallback" });
  });

  it("resolveVersion keeps the version after 2 failed starts", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    current("0.27.0", "0.26.1");
    failed("0.27.0", 2);
    expect(resolveVersion(home)).toEqual({ version: "0.27.0", source: "current" });
    expect(isBad(home, "0.27.0")).toBe(false);
  });

  it("resolveVersion never sets aside the only version left", () => {
    fakeVersion(home, "0.27.0");
    current("0.27.0");
    failed("0.27.0", 5);
    expect(resolveVersion(home)).toEqual({ version: "0.27.0", source: "current" });
    expect(isBad(home, "0.27.0")).toBe(false);
  });

  it("resolveVersion starts the newest version when every one is bad", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    current("0.26.1");
    markBad(home, "0.26.1");
    markBad(home, "0.27.0");
    expect(resolveVersion(home)).toEqual({ version: "0.27.0", source: "fallback" });
  });

  it("clearBad forgets the bad marks and the failed starts behind them", () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    current("0.27.0", "0.26.1");
    failed("0.27.0", 3);
    resolveVersion(home);
    clearBad(home);
    expect(isBad(home, "0.27.0")).toBe(false);
    expect(failedStarts(home, "0.27.0")).toBe(0);
    expect(resolveVersion(home)).toEqual({ version: "0.27.0", source: "current" });
  });
});

const MIN = 60_000;
/** A lock left by another process at that time. */
function lockFile(text: string, mtime?: number) {
  const file = join(home, "update", "lock");
  mkdirSync(join(home, "update"), { recursive: true });
  writeFileSync(file, text);
  if (mtime !== undefined) utimesSync(file, mtime / 1000, mtime / 1000);
}

describe("#304: acquireLock", () => {
  it("lets only one caller in until it releases", () => {
    const release = acquireLock(home);
    expect(release).toBeTypeOf("function");
    expect(acquireLock(home)).toBeNull();
    release!();
    const again = acquireLock(home);
    expect(again).toBeTypeOf("function");
    again!();
  });

  // Windows ends a server's npm with the server, so a killed server's lock protects nothing. On macOS
  // and Linux npm may run on after a killed server, and only age breaks the lock.
  it("breaks a young lock whose owner is gone only where its npm went with it", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: DEAD_PID, time: now, ns: "win32:this-host" }));
    expect(acquireLock(home, now, { childrenEndWithOwner: false, namespace: "win32:this-host" })).toBeNull();
    expect(acquireLock(home, now, { childrenEndWithOwner: true, namespace: "win32:this-host" })).toBeTypeOf("function");
  });

  // WSL and Windows may share one home, and a pid written from the other pid namespace means nothing here.
  it("keeps a young lock written from another pid namespace, though its pid looks dead here", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: DEAD_PID, time: now, ns: "win32:other-host" }));
    expect(acquireLock(home, now, { childrenEndWithOwner: true, namespace: "win32:this-host" })).toBeNull();
  });

  // A lock from before the namespace was written says nothing about where its pid lives.
  it("keeps a young lock without a namespace though its pid looks dead, and breaks it once older than 10 minutes", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: DEAD_PID, time: now }));
    expect(acquireLock(home, now, { childrenEndWithOwner: true, namespace: "win32:this-host" })).toBeNull();
    lockFile(JSON.stringify({ pid: DEAD_PID, time: now - 11 * MIN }));
    expect(acquireLock(home, now, { childrenEndWithOwner: true, namespace: "win32:this-host" })).toBeTypeOf("function");
  });

  // The real default pidNamespace(), no override: it is written, and it is stable, so a dead owner's lock from this process's namespace is taken over.
  it("writes the default pid namespace, and takes over a dead owner's lock written under it", () => {
    const first = acquireLock(home);
    expect(first).toBeTypeOf("function");
    const { ns } = JSON.parse(readFileSync(join(home, "update", "lock"), "utf8"));
    expect(ns).toBeTypeOf("string");
    expect(ns.length).toBeGreaterThan(0);
    first!();
    const now = Date.now();
    lockFile(JSON.stringify({ pid: DEAD_PID, time: now, ns }));
    const second = acquireLock(home, now, { childrenEndWithOwner: true });
    expect(second).toBeTypeOf("function");
    second!();
  });

  it("keeps a young lock whose owner is alive, also where its npm would go with it", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: process.pid, time: now }));
    expect(acquireLock(home, now, { childrenEndWithOwner: true })).toBeNull();
  });

  it("breaks a lock older than 10 minutes, and keeps a younger one", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: process.pid, time: now - 9 * MIN }));
    expect(acquireLock(home, now)).toBeNull();
    lockFile(JSON.stringify({ pid: 999_999, time: now - 11 * MIN }));
    expect(acquireLock(home, now)).toBeTypeOf("function");
  });

  it("breaks a lock dated more than 10 minutes ahead (written while the clock was wrong), and keeps one a little ahead", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: process.pid, time: now + 9 * MIN }));
    expect(acquireLock(home, now)).toBeNull();
    lockFile(JSON.stringify({ pid: 999_999, time: now + 24 * 60 * MIN }));
    expect(acquireLock(home, now)).toBeTypeOf("function");
  });

  it("breaks an unreadable lock dated ahead on disk", () => {
    const now = Date.now();
    lockFile("garbage", now + 60 * MIN);
    expect(acquireLock(home, now)).toBeTypeOf("function");
  });

  it("breaks an unreadable lock by its age on disk", () => {
    const now = Date.now();
    lockFile("garbage", now - 11 * MIN);
    expect(acquireLock(home, now)).toBeTypeOf("function");
  });

  it("keeps an unreadable lock that is new (its owner may still be writing it)", () => {
    const now = Date.now();
    lockFile("", now - 1_000);
    expect(acquireLock(home, now)).toBeNull();
  });

  it("a lock.break left by a server that died while breaking blocks one round, not forever", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: 999_999, time: now - 11 * MIN }));
    const breaker = join(home, "update", "lock.break");
    writeFileSync(breaker, "");
    utimesSync(breaker, (now - MIN) / 1000, (now - MIN) / 1000);
    expect(acquireLock(home, now)).toBeNull();
    expect(acquireLock(home, now)).toBeTypeOf("function");
  });

  it("a lock.break dated ahead (written while the clock was wrong) blocks one round, not forever", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: 999_999, time: now - 11 * MIN }));
    const breaker = join(home, "update", "lock.break");
    writeFileSync(breaker, "");
    utimesSync(breaker, (now + 60 * MIN) / 1000, (now + 60 * MIN) / 1000);
    expect(acquireLock(home, now)).toBeNull();
    expect(acquireLock(home, now)).toBeTypeOf("function");
  });

  it("a lock.break a little ahead (a clock or file server slightly ahead) is left to its breaker", () => {
    const now = Date.now();
    lockFile(JSON.stringify({ pid: 999_999, time: now - 11 * MIN }));
    const breaker = join(home, "update", "lock.break");
    writeFileSync(breaker, "");
    utimesSync(breaker, (now + 30_000) / 1000, (now + 30_000) / 1000);
    expect(acquireLock(home, now)).toBeNull();
    expect(existsSync(breaker)).toBe(true);
    expect(acquireLock(home, now)).toBeNull();
  });

  it("releasing a lock that was broken as stale leaves the new owner's lock alone", () => {
    const now = Date.now();
    const old = acquireLock(home, now - 11 * MIN);
    expect(acquireLock(home, now)).toBeTypeOf("function");
    old!();
    expect(acquireLock(home, now)).toBeNull();
  });
});


it("#304: launch.cjs uses only node: built-ins", () => {
  // It is copied alone to ~/.mcp-teams/launch.cjs: no package or sibling file is next to it.
  const source = readFileSync("src/launch.cts", "utf8");
  const specifiers = [...source.matchAll(/(?:require\(\s*|import\s*\(\s*|\bfrom\s+)["']([^"']+)["']/g)].map((m) => m[1]);
  expect(specifiers.length).toBeGreaterThan(0);
  for (const s of specifiers) expect(s, s).toMatch(/^node:/);
  expect(source).not.toMatch(/^\s*import\s+["']/m);
});

it("#304: SERVER_COMMANDS are exactly the commands src/index.ts handles before serving MCP", () => {
  // The launcher writes no start marker for these (they never answer initialize).
  const handled = [...readFileSync("src/index.ts", "utf8").matchAll(/(?<!\w)command === "([^"]+)"/g)].map((m) => m[1]);
  expect(new Set(handled)).toEqual(new Set(SERVER_COMMANDS));
});

