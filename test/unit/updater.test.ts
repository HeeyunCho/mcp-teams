// Copied from the switchTo tests of mcp-newoutlook test/unit/updater.test.ts (commit 91ddcfb); the
// installer and prune come with a later slice of #304.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rename as renameAsync } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isBad, LAUNCHER_FILE, markBad, packageDir, readPointer } from "../../src/launch.cjs";
import { atomicWriteAsync, switchTo, switchToAsync } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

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
