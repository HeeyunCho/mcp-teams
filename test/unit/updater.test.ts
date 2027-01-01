// Copied from mcp-newoutlook test/unit/updater.test.ts (commit 91ddcfb): the switch, npm's script,
// engines, the rename retries and prune (#304). The lock's tests are in launch.test.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { rename as renameAsync } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { badVersions, installedVersions, isBad, LAUNCHER_FILE, LAUNCHER_FORMAT, markBad, packageDir, readPointer, recordOk, recordStart, writePointer } from "../../src/launch.cjs";
import { atomicWriteAsync, findNpmCli, prune, renameWithRetry, satisfiesEngines, switchTo, switchToAsync } from "../../src/updater.js";
import { DEAD_PID, fakeVersion, makeStore, removeTempDirs, tempDir } from "../helpers/launcherStore.js";

let home: string;
beforeEach(() => {
  home = makeStore();
});
afterEach(removeTempDirs);

describe("#304: switchTo", () => {
  /** A version that ships its own launcher, as every release from this one on does. */
  const withLauncher = (v: string) => {
    fakeVersion(home, v);
    writeFileSync(join(packageDir(home, v), "dist", LAUNCHER_FILE), `// launcher of ${v}\n`);
  };

  it("installs the version's launcher, then points at it with the old version as previous", () => {
    withLauncher("0.26.1");
    withLauncher("0.27.0");
    switchTo(home, "0.26.1");
    switchTo(home, "0.27.0");
    expect(readPointer(home)).toEqual({ format: 1, version: "0.27.0", previous: "0.26.1" });
    expect(readFileSync(join(home, LAUNCHER_FILE), "utf8")).toBe("// launcher of 0.27.0\n");
  });

  it("starts with no previous version in an empty store", () => {
    withLauncher("0.27.0");
    switchTo(home, "0.27.0");
    expect(readPointer(home)).toEqual({ format: 1, version: "0.27.0", previous: null });
  });

  it("switching to the current version again keeps the previous one", () => {
    withLauncher("0.26.1");
    withLauncher("0.27.0");
    switchTo(home, "0.26.1");
    switchTo(home, "0.27.0");
    switchTo(home, "0.27.0");
    expect(readPointer(home)).toEqual({ format: 1, version: "0.27.0", previous: "0.26.1" });
  });

  it("a switch to a version newer than every bad one clears the bad marks", () => {
    withLauncher("0.26.1");
    withLauncher("0.27.0");
    withLauncher("0.28.0");
    switchTo(home, "0.27.0");
    markBad(home, "0.27.0");
    switchTo(home, "0.26.1");
    expect(isBad(home, "0.27.0")).toBe(true);
    switchTo(home, "0.28.0");
    expect(isBad(home, "0.27.0")).toBe(false);
  });

  it("refuses a version that isn't installed, and changes nothing", () => {
    withLauncher("0.26.1");
    switchTo(home, "0.26.1");
    fakeVersion(home, "0.27.0", { broken: true });
    expect(() => switchTo(home, "0.27.0")).toThrow("0.27.0");
    expect(readPointer(home)?.version).toBe("0.26.1");
    expect(readFileSync(join(home, LAUNCHER_FILE), "utf8")).toBe("// launcher of 0.26.1\n");
  });
});

describe("#304: switchToAsync (inside a running server)", () => {
  const withLauncher = (v: string) => {
    fakeVersion(home, v);
    writeFileSync(join(packageDir(home, v), "dist", LAUNCHER_FILE), `// launcher of ${v}\n`);
  };

  it("switches like switchTo", async () => {
    withLauncher("0.26.1");
    withLauncher("0.27.0");
    await switchToAsync(home, "0.26.1");
    await switchToAsync(home, "0.27.0");
    expect(readPointer(home)).toEqual({ format: 1, version: "0.27.0", previous: "0.26.1" });
    expect(readFileSync(join(home, LAUNCHER_FILE), "utf8")).toBe("// launcher of 0.27.0\n");
    expect(readdirSync(home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("clears the bad marks like switchTo", async () => {
    withLauncher("0.26.1");
    withLauncher("0.27.0");
    withLauncher("0.28.0");
    await switchToAsync(home, "0.27.0");
    markBad(home, "0.27.0");
    await switchToAsync(home, "0.26.1");
    expect(isBad(home, "0.27.0")).toBe(true);
    await switchToAsync(home, "0.28.0");
    expect(isBad(home, "0.27.0")).toBe(false);
  });

  it("refuses a version that isn't installed", async () => {
    fakeVersion(home, "0.27.0", { broken: true });
    await expect(switchToAsync(home, "0.27.0")).rejects.toThrow("0.27.0");
    expect(readPointer(home)).toBeNull();
  });

  it("atomicWriteAsync retries a blocked rename without blocking the event loop", async () => {
    const file = join(home, "current");
    writeFileSync(file, "old");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const seen: number[] = [];
    const rename: typeof renameAsync = async (from, to) => {
      seen.push(ticks);
      if (seen.length <= 2) throw Object.assign(new Error("busy"), { code: "EPERM" });
      await renameAsync(from, to);
    };
    try {
      await atomicWriteAsync(file, "new", { rename });
    } finally {
      clearInterval(timer);
    }
    expect(seen).toHaveLength(3);
    // Timers ran during the waits between tries.
    expect(seen[2]).toBeGreaterThan(seen[0]);
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("atomicWriteAsync gives up on other errors at once and removes its temp file", async () => {
    const file = join(home, "current");
    const rename: typeof renameAsync = async () => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };
    await expect(atomicWriteAsync(file, "new", { rename })).rejects.toThrow("gone");
    expect(readdirSync(home)).toEqual([]);
  });
});

/** An exists() that knows only these files, written with forward slashes. */
const only = (...files: string[]) => (p: string) => files.includes(p.replace(/\\/g, "/"));

describe("#304: findNpmCli", () => {
  it("finds npm next to node.exe on Windows", () => {
    expect(findNpmCli("C:\\nodejs\\node.exe", only("C:/nodejs/node_modules/npm/bin/npm-cli.js"))?.replace(/\\/g, "/")).toBe("C:/nodejs/node_modules/npm/bin/npm-cli.js");
  });

  it("finds npm in ../lib/node_modules on macOS and Linux", () => {
    expect(findNpmCli("/usr/local/bin/node", only("/usr/local/lib/node_modules/npm/bin/npm-cli.js"))).toBe("/usr/local/lib/node_modules/npm/bin/npm-cli.js");
  });

  // The layout of Homebrew's node formula, under /usr/local (Intel) and /opt/homebrew (Apple Silicon):
  // Node reports its Cellar path as execPath, and the keg's own lib/node_modules has no npm.
  it.each(["usr/local", "opt/homebrew"])("finds npm in Homebrew's prefix (%s), from the node in the Cellar", (at) => {
    const prefix = join(tempDir("mt-brew-"), at);
    const keg = join(prefix, "Cellar", "node", "24.5.0");
    const npmCli = join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
    for (const dir of [join(keg, "bin"), join(keg, "lib", "node_modules", "corepack"), join(npmCli, "..")]) mkdirSync(dir, { recursive: true });
    writeFileSync(npmCli, "");
    expect(findNpmCli(join(keg, "bin", "node"))).toBe(npmCli);
  });

  it("is null when npm is in neither place", () => {
    expect(findNpmCli("/usr/local/bin/node", only())).toBeNull();
    expect(findNpmCli("C:\\nodejs\\node.exe", only())).toBeNull();
  });
});

describe("#304: satisfiesEngines", () => {
  it("compares a >=X[.Y[.Z]] range with the running Node", () => {
    expect(satisfiesEngines(">=20", "20.11.0")).toBe(true);
    expect(satisfiesEngines(">=22.1", "20.11.0")).toBe(false);
    expect(satisfiesEngines(">=20.11.1", "20.11.0")).toBe(false);
  });

  it("counts a missing or unknown range as satisfied", () => {
    expect(satisfiesEngines(undefined, "20.11.0")).toBe(true);
    expect(satisfiesEngines("^20 || ^22", "20.11.0")).toBe(true);
  });
});

describe("#304: renameWithRetry", () => {
  /** A rename that throws these codes in turn, then succeeds. */
  const failing = (...codes: string[]) => {
    const calls: string[] = [];
    const rename = ((from: string) => {
      calls.push(from);
      const code = codes[calls.length - 1];
      if (code) throw Object.assign(new Error(code), { code });
    }) as typeof renameSync;
    return { rename, calls };
  };

  it("retries while antivirus holds the folder (EBUSY, EPERM), then succeeds", async () => {
    const { rename, calls } = failing("EBUSY", "EPERM");
    await renameWithRetry("a.tmp", "a", { rename, delayMs: 1 });
    expect(calls).toHaveLength(3);
  });

  it("gives up at once on any other error", async () => {
    const { rename, calls } = failing("ENOENT");
    await expect(renameWithRetry("a.tmp", "a", { rename, delayMs: 1 })).rejects.toMatchObject({ code: "ENOENT" });
    expect(calls).toHaveLength(1);
  });

  it("gives up after 8 tries", async () => {
    const { rename, calls } = failing(...Array<string>(8).fill("EPERM"));
    await expect(renameWithRetry("a.tmp", "a", { rename, delayMs: 1 })).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toHaveLength(8);
  });
});

describe("#304: prune", () => {
  const store = (...versions: string[]) => {
    for (const v of versions) fakeVersion(home, v);
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.1" });
  };

  it("removes the versions older than both current and previous, and keeps a newer one", async () => {
    store("0.25.0", "0.26.0", "0.26.1", "0.27.0", "0.28.0");
    expect(await prune(home)).toEqual(["0.26.0", "0.25.0"]);
    expect(installedVersions(home)).toEqual(["0.28.0", "0.27.0", "0.26.1"]);
    expect(readdirSync(join(home, "versions")).sort()).toEqual(["0.26.1", "0.27.0", "0.28.0"]);
  });

  it("keeps a version that is in use", async () => {
    store("0.25.0", "0.26.0", "0.26.1", "0.27.0");
    expect(await prune(home, (v) => v === "0.25.0")).toEqual(["0.26.0"]);
    expect(installedVersions(home)).toEqual(["0.27.0", "0.26.1", "0.25.0"]);
  });

  it("keeps everything older than current when there is no previous", async () => {
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: null });
    expect(await prune(home)).toEqual([]);
    expect(installedVersions(home)).toEqual(["0.27.0", "0.26.1"]);
  });

  it("removes nothing without a pointer", async () => {
    fakeVersion(home, "0.25.0");
    fakeVersion(home, "0.27.0");
    expect(await prune(home)).toEqual([]);
    expect(installedVersions(home)).toEqual(["0.27.0", "0.25.0"]);
  });

  it("keeps the versions other live sessions run, starting or past initialize", async () => {
    store("0.24.0", "0.25.0", "0.26.0", "0.26.1", "0.27.0");
    // process.ppid stands for another session's server: a live process that isn't this one.
    recordStart(home, "0.25.0", process.ppid);
    recordStart(home, "0.26.0", process.ppid);
    recordOk(home, "0.26.0", process.ppid);
    expect(await prune(home)).toEqual(["0.24.0"]);
    expect(installedVersions(home)).toEqual(["0.27.0", "0.26.1", "0.26.0", "0.25.0"]);
  });

  it("removes the health entries of the versions it removes, and only theirs", async () => {
    store("0.25.0", "0.26.1", "0.27.0");
    for (const v of ["0.25.0", "0.26.1"]) {
      recordStart(home, v, DEAD_PID);
      recordOk(home, v, DEAD_PID + 1);
      recordStart(home, v, DEAD_PID + 2);
      markBad(home, v);
    }
    expect(await prune(home)).toEqual(["0.25.0"]);
    for (const kind of ["bad", "ok", "starting", "running"]) expect(existsSync(join(home, "health", kind, "0.25.0")), kind).toBe(false);
    expect(badVersions(home)).toEqual(["0.26.1"]);
    expect(existsSync(join(home, "health", "ok", "0.26.1"))).toBe(true);
    expect(existsSync(join(home, "health", "starting", "0.26.1", String(DEAD_PID + 2)))).toBe(true);
  });

  it("deletes without holding up the server: timers still fire while a version is removed", async () => {
    store("0.25.0", "0.26.1", "0.27.0");
    // Enough files that removing them takes many trips through the event loop.
    const dist = join(packageDir(home, "0.25.0"), "dist");
    for (let i = 0; i < 20; i++) {
      mkdirSync(join(dist, `d${i}`));
      for (let j = 0; j < 20; j++) writeFileSync(join(dist, `d${i}`, `f${j}.js`), "x");
    }
    let fired = false;
    setImmediate(() => (fired = true));
    const removing = prune(home);
    expect(fired).toBe(false);
    expect(await removing).toEqual(["0.25.0"]);
    expect(fired).toBe(true);
    expect(readdirSync(join(home, "versions")).sort()).toEqual(["0.26.1", "0.27.0"]);
  });

  it("removes a link inside a version, never what it points to", async () => {
    store("0.25.0", "0.26.1", "0.27.0");
    const outside = makeStore();
    writeFileSync(join(outside, "keep.txt"), "not the store's");
    symlinkSync(outside, join(packageDir(home, "0.25.0"), "linked"), "junction");
    expect(await prune(home)).toEqual(["0.25.0"]);
    expect(existsSync(join(home, "versions", "0.25.0.tmp"))).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("not the store's");
  });

  it("a marker left by a process that is gone protects nothing", async () => {
    store("0.25.0", "0.26.1", "0.27.0");
    recordStart(home, "0.25.0", DEAD_PID);
    recordOk(home, "0.25.0", DEAD_PID + 1);
    expect(await prune(home)).toEqual(["0.25.0"]);
  });
});
