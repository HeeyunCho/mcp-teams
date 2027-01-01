// Copied from mcp-newoutlook test/unit/autoupdate.test.ts (commit 91ddcfb), without rollback and the
// next start (later slices of #304).
// #304: when to update. A server started through the launcher checks npm after initialize,
// at most every 12 h (longer after failures), and installs and switches to a newer release in
// the background. Failures are silent: stderr and update/state.json, never stdout (the MCP channel).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { CHECK_DELAY_MS, checkForUpdate, nextCheckAfter, optedOut, scheduleUpdateCheck, updatesDisabled, updateStatus } from "../../src/autoupdate.js";
import { LAUNCHER_FILE, LAUNCHER_FORMAT, markBad, packageDir, readPointer, recordOk, recordStart, writePointer } from "../../src/launch.cjs";
import { acquireLock, prune, switchToAsync } from "../../src/updater.js";
import { DEAD_PID, fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

const H = 3_600_000;
let home: string;
beforeEach(() => {
  home = makeStore();
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTempDirs();
});

const config = (autoUpdate = true): Config => ({ port: 1, token: "t", autoSendTo: [], nativeHost: false, autoUpdate });
const launched = { TEAMS_MCP_LAUNCHED: "0.26.1" };

describe("#304: updatesDisabled", () => {
  it("names each reason updates are off", () => {
    expect(updatesDisabled({ ...launched, TEAMS_MCP_NO_UPDATE: "1" }, config(), "npm-cli.js")).toBe("TEAMS_MCP_NO_UPDATE");
    expect(updatesDisabled(launched, config(false), "npm-cli.js")).toBe("config autoUpdate=false");
    expect(updatesDisabled(launched, config(), null)).toBe("npm not found");
    expect(updatesDisabled({}, config(), "npm-cli.js")).toBe("not started by the launcher");
    // Without the launcher, npm makes no difference: that it is missing isn't the reason.
    expect(updatesDisabled({}, config(), null)).toBe("not started by the launcher");
  });

  it("optedOut names only the user's own opt-out, whoever started the server (an npx server seeds the store by it)", () => {
    expect(optedOut({ TEAMS_MCP_NO_UPDATE: "1" }, config())).toBe("TEAMS_MCP_NO_UPDATE");
    expect(optedOut({}, config(false))).toBe("config autoUpdate=false");
    expect(optedOut({ TEAMS_MCP_NO_UPDATE: "0" }, config())).toBeNull();
    expect(optedOut({}, config())).toBeNull();
  });

  it("is null when started by the launcher, with autoUpdate on and npm found", () => {
    expect(updatesDisabled(launched, config(), "npm-cli.js")).toBeNull();
    expect(updatesDisabled({ ...launched, TEAMS_MCP_NO_UPDATE: "" }, config(), "npm-cli.js")).toBeNull();
  });
});

describe("#304: checkForUpdate", () => {
  const NOW = 1_800_000_000_000;
  const stateFile = () => join(home, "update", "state.json");
  const state = () => JSON.parse(readFileSync(stateFile(), "utf8"));
  /** A release as an install leaves it: the package and its own launcher. */
  const release = (v: string) => {
    fakeVersion(home, v);
    writeFileSync(join(packageDir(home, v), "dist", LAUNCHER_FILE), `// launcher of ${v}\n`);
  };
  /** Deps that record what was called, in order; install and switch do the real thing to the store. */
  const deps = (latest: () => Promise<string>, opts: { install?: (v: string) => Promise<void> } = {}) => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        npmCli: "npm-cli.js",
        now: () => NOW,
        latestVersion: async () => {
          calls.push("latest");
          return latest();
        },
        installVersion: async (_home: string, v: string) => {
          calls.push(`install ${v}`);
          await (opts.install ?? (async () => release(v)))(v);
        },
        switchTo: async (h: string, v: string) => {
          calls.push(`switch ${v}`);
          await switchToAsync(h, v);
        },
        prune: (h: string, isInUse: (v: string) => boolean) => {
          calls.push("prune");
          return prune(h, isInUse);
        },
      },
    };
  };
  const offline = () => Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND registry.npmjs.org"), { code: "ENOTFOUND" }));
  /** The store as a server of 0.26.1 started through the launcher sees it. */
  const current = () => {
    release("0.26.1");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.26.1", previous: null });
  };

  it("asks nothing before nextCheckAt", async () => {
    mkdirSync(join(home, "update"));
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: null, nextCheckAt: NOW + 1, failures: 0, lastError: null, latest: null }));
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("throttled");
    expect(d.calls).toEqual([]);
  });

  it("a nextCheckAt more than 96 h ahead (written while the clock was wrong) is stale: it checks now", async () => {
    current();
    mkdirSync(join(home, "update"));
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: NOW + 85 * H, nextCheckAt: NOW + 97 * H, failures: 0, lastError: null, latest: null }));
    const d = deps(async () => "0.26.1");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("up-to-date");
    expect(d.calls).toEqual(["latest"]);
    expect(state()).toMatchObject({ lastCheckAt: NOW, nextCheckAt: NOW + 12 * H });
  });

  it("a nextCheckAt within the longest backoff (96 h) still throttles", async () => {
    mkdirSync(join(home, "update"));
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: NOW - H, nextCheckAt: NOW + 95 * H, failures: 4, lastError: "x", latest: null }));
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("throttled");
    expect(d.calls).toEqual([]);
  });

  it("a far-future nextCheckAt another server wrote just before the lock was taken is stale too", async () => {
    current();
    const d = deps(async () => "0.26.1");
    // The other server writes its state between this one's first look and taking the lock.
    const lock = (h: string, at?: number) => {
      mkdirSync(join(home, "update"), { recursive: true });
      writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: NOW, nextCheckAt: NOW + 97 * H, failures: 0, lastError: null, latest: null }));
      return acquireLock(h, at);
    };
    expect(await checkForUpdate(home, "0.26.1", { ...d.deps, acquireLock: lock })).toBe("up-to-date");
    expect(d.calls).toEqual(["latest"]);
  });

  it("a nextCheckAt exactly 96 h ahead (the longest backoff) still throttles", async () => {
    mkdirSync(join(home, "update"));
    writeFileSync(stateFile(), JSON.stringify({ lastCheckAt: NOW, nextCheckAt: NOW + 96 * H, failures: 4, lastError: "x", latest: null }));
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("throttled");
    expect(d.calls).toEqual([]);
  });

  it("offline: failed, silently, and asks again in 12 h, then 24 h", async () => {
    current();
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await checkForUpdate(home, "0.26.1", deps(offline).deps)).toBe("failed");
    expect(state()).toMatchObject({ failures: 1, nextCheckAt: NOW + 12 * H, lastCheckAt: NOW });
    expect(state().lastError).toContain("ENOTFOUND");
    const later = deps(offline);
    later.deps.now = () => NOW + 12 * H;
    expect(await checkForUpdate(home, "0.26.1", later.deps)).toBe("failed");
    expect(state()).toMatchObject({ failures: 2, nextCheckAt: NOW + 36 * H });
    expect(out).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("ENOTFOUND"));
  });

  it("a proxy that wants a login (E407) is a failure like offline", async () => {
    current();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps(() => Promise.reject(Object.assign(new Error("npm view failed: 407 Proxy Authentication Required"), { code: "E407" })));
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("failed");
    expect(state()).toMatchObject({ failures: 1, nextCheckAt: NOW + 12 * H });
  });

  it("a newer release is installed, switched to and pruned, in that order, for the next start", async () => {
    current();
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("installed");
    expect(d.calls).toEqual(["latest", "install 0.27.0", "switch 0.27.0", "prune"]);
    expect(state()).toMatchObject({ failures: 0, lastError: null, latest: "0.27.0", lastCheckAt: NOW, nextCheckAt: NOW + 12 * H });
    expect(readPointer(home)?.version).toBe("0.27.0");
  });

  it("a check another server finished just before the lock was taken is not repeated", async () => {
    current();
    const fresh = { lastCheckAt: NOW, nextCheckAt: NOW + 12 * H, failures: 0, lastError: null, latest: "0.26.1" };
    const d = deps(async () => "0.27.0");
    let reads = 0;
    // The other server writes its state between this one's first look and taking the lock.
    d.deps.now = () => {
      if (++reads === 2) {
        mkdirSync(join(home, "update"), { recursive: true });
        writeFileSync(stateFile(), JSON.stringify(fresh));
      }
      return NOW;
    };
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("throttled");
    expect(d.calls).toEqual([]);
    expect(state()).toEqual(fresh);
  });

  it("never prunes the running server's own version", async () => {
    // Another session has already switched to 0.27.0; this server still runs 0.26.1.
    release("0.26.1");
    release("0.27.0");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.1" });
    expect(await checkForUpdate(home, "0.26.1", deps(async () => "0.28.0").deps)).toBe("installed");
    expect(readPointer(home)).toEqual({ format: LAUNCHER_FORMAT, version: "0.28.0", previous: "0.27.0" });
    expect(existsSync(packageDir(home, "0.26.1"))).toBe(true);
  });

  it("never prunes a version another live session runs; a marker of a process that is gone protects nothing", async () => {
    release("0.25.0");
    release("0.26.0");
    release("0.26.1");
    release("0.27.0");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.1" });
    // process.ppid stands for another session's server, started from 0.25.0 and past initialize.
    recordStart(home, "0.25.0", process.ppid);
    recordOk(home, "0.25.0", process.ppid);
    // 0.26.0's session has ended without cleaning up (an AI app kills its servers).
    recordStart(home, "0.26.0", DEAD_PID);
    recordOk(home, "0.26.0", DEAD_PID);
    expect(await checkForUpdate(home, "0.27.0", deps(async () => "0.28.0").deps)).toBe("installed");
    expect(existsSync(packageDir(home, "0.25.0"))).toBe(true);
    expect(existsSync(packageDir(home, "0.26.0"))).toBe(false);
    expect(existsSync(packageDir(home, "0.26.1"))).toBe(false);
  });

  it("a release set aside (failed starts, or rolled back from) is not switched to again", async () => {
    current();
    release("0.27.0");
    markBad(home, "0.27.0");
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("up-to-date");
    expect(d.calls).toEqual(["latest"]);
    expect(readPointer(home)?.version).toBe("0.26.1");
  });

  it("a newer release already installed but not current is only switched to", async () => {
    current();
    release("0.27.0");
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("installed");
    expect(d.calls).toEqual(["latest", "switch 0.27.0", "prune"]);
    expect(readPointer(home)?.version).toBe("0.27.0");
  });

  it("the same version is up to date, with no install", async () => {
    current();
    const d = deps(async () => "0.26.1");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("up-to-date");
    expect(d.calls).toEqual(["latest"]);
    expect(state()).toMatchObject({ failures: 0, latest: "0.26.1", nextCheckAt: NOW + 12 * H });
  });

  it("a release the pointer already names (switched by another server) is up to date", async () => {
    current();
    release("0.27.0");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.1" });
    const d = deps(async () => "0.27.0");
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("up-to-date");
    expect(d.calls).toEqual(["latest"]);
  });

  it("while another server holds the lock: locked, and the state is unchanged", async () => {
    current();
    const other = acquireLock(home, NOW)!;
    try {
      const d = deps(async () => "0.27.0");
      expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("locked");
      expect(d.calls).toEqual([]);
      expect(existsSync(stateFile())).toBe(false);
    } finally {
      other();
    }
  });

  it("the lock is held while installing", async () => {
    current();
    let heldDuringInstall: boolean | null = null;
    const d = deps(async () => "0.27.0", {
      install: async (v) => {
        heldDuringInstall = acquireLock(home, NOW) === null;
        release(v);
      },
    });
    await checkForUpdate(home, "0.26.1", d.deps);
    expect(heldDuringInstall).toBe(true);
  });

  it("an install that throws: failed, the pointer unchanged, and the lock released", async () => {
    current();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps(async () => "0.27.0", { install: () => Promise.reject(new Error(`selftest failed: ${"x".repeat(500)}`)) });
    expect(await checkForUpdate(home, "0.26.1", d.deps)).toBe("failed");
    expect(readPointer(home)?.version).toBe("0.26.1");
    expect(state().failures).toBe(1);
    expect(state().lastError).toHaveLength(200);
    const lock = acquireLock(home, NOW);
    expect(lock).toBeTypeOf("function");
    lock!();
  });

  it("a corrupt state file counts as no state", async () => {
    current();
    mkdirSync(join(home, "update"));
    writeFileSync(stateFile(), '{"nextCheckAt":');
    expect(await checkForUpdate(home, "0.26.1", deps(async () => "0.26.1").deps)).toBe("up-to-date");
  });
});

describe("#304: updateStatus (get_version)", () => {
  const stateFile = (lastError: string | null) => {
    mkdirSync(join(home, "update"), { recursive: true });
    writeFileSync(join(home, "update", "state.json"), JSON.stringify({ lastCheckAt: 1, nextCheckAt: 0, failures: lastError ? 1 : 0, lastError, latest: null }));
  };

  it("says updates are on, and nothing more while checks go well", () => {
    expect(updateStatus(home, launched, config(), "npm-cli.js")).toEqual({ updates: "on" });
    stateFile(null);
    expect(updateStatus(home, launched, config(), "npm-cli.js")).toEqual({ updates: "on" });
  });

  it("shows why the last check failed", () => {
    stateFile("ENOTFOUND");
    expect(updateStatus(home, launched, config(), "npm-cli.js")).toEqual({ updates: "on", lastUpdateError: "ENOTFOUND" });
  });

  it("says why updates are off, without an old error", () => {
    stateFile("ENOTFOUND");
    expect(updateStatus(home, launched, config(false), "npm-cli.js")).toEqual({ updates: "config autoUpdate=false" });
    expect(updateStatus(home, launched, config(), null)).toEqual({ updates: "npm not found" });
    expect(updateStatus(home, {}, config(), "npm-cli.js")).toEqual({ updates: "not started by the launcher" });
  });

  describe("updatesHint: a server npx started is told to run setup (ADR 0002 decision 8)", () => {
    const dist = (...parts: string[]) => [sep + "x", ...parts, "mcp-teams", "dist", ""].join(sep);
    const inNpxCache = dist(".npm", "_npx", "0123abcd", "node_modules");
    const globalInstall = dist("lib", "node_modules");
    const clone = dist("src");
    const hint = (env: NodeJS.ProcessEnv, dir: string, c = config(), npmCli: string | null = "npm-cli.js") => updateStatus(home, env, c, npmCli, dir).updatesHint;

    it("says what to run, and that the apps must be restarted", () => {
      expect(updateStatus(home, {}, config(), "npm-cli.js", inNpxCache)).toEqual({
        updates: "not started by the launcher",
        updatesHint: expect.stringMatching(/`npx -y mcp-teams@latest setup` once.*restart/),
      });
    });

    it("names the launcher, for an app or an entry that setup doesn't change", () => {
      expect(hint({}, inNpxCache)).toContain(`\`node\` with the argument \`${join(home, LAUNCHER_FILE)}\``);
    });

    it("sends nobody to a launcher that setup didn't install, and leaves no app with two entries", () => {
      expect(hint({}, inNpxCache)).toMatch(/If setup finished without an error and this hint is still there/);
      expect(hint({}, inNpxCache)).toMatch(/remove it if setup added a `teams` entry/);
    });

    it("says that setup needs npm when this server's Node has none", () => {
      expect(hint({}, inNpxCache, config(), null)).toMatch(/needs a Node\.js that comes with npm/);
      expect(hint({}, inNpxCache)).not.toMatch(/comes with npm/);
    });

    it("also when npx runs a copy outside its cache (a global install of the same version)", () => {
      expect(hint({ npm_command: "exec" }, globalInstall)).toBeDefined();
    });

    it("not for a global install something else started: setup may not reach what starts it", () => {
      expect(hint({}, globalInstall)).toBeUndefined();
      expect(hint({ npm_command: "run-script" }, globalInstall)).toBeUndefined();
    });

    it("not for a clone, also in an app that itself was started through npx (decision 9)", () => {
      expect(hint({}, clone)).toBeUndefined();
      expect(hint({ npm_command: "exec" }, clone)).toBeUndefined();
    });

    it("not under the launcher, and not for a user who turned updates off", () => {
      expect(hint({ ...launched, npm_command: "exec" }, inNpxCache)).toBeUndefined();
      expect(hint({ ...launched, npm_command: "exec" }, inNpxCache, config(), null)).toBeUndefined();
      expect(hint({}, inNpxCache, config(false))).toBeUndefined();
      expect(hint({ TEAMS_MCP_NO_UPDATE: "1" }, inNpxCache)).toBeUndefined();
    });
  });
});

describe("#304: scheduleUpdateCheck", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks 5 s after initialize, then hourly (each check throttled by the state)", async () => {
    vi.useFakeTimers();
    const check = vi.fn(async () => "throttled" as const);
    scheduleUpdateCheck(home, "0.26.1", config(), { env: launched, npmCli: "npm-cli.js", check });
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CHECK_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(home, "0.26.1", { npmCli: "npm-cli.js" });
    await vi.advanceTimersByTimeAsync(H);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does nothing when updates are off", async () => {
    vi.useFakeTimers();
    const check = vi.fn(async () => "throttled" as const);
    scheduleUpdateCheck(home, "0.26.1", config(), { env: {}, npmCli: "npm-cli.js", check });
    scheduleUpdateCheck(home, "0.26.1", config(false), { env: launched, npmCli: "npm-cli.js", check });
    await vi.advanceTimersByTimeAsync(2 * H);
    expect(check).not.toHaveBeenCalled();
  });

  it("never keeps the process alive", () => {
    const check = vi.fn(async () => "throttled" as const);
    const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const before = timeouts();
    const spy = vi.spyOn(globalThis, "setTimeout");
    scheduleUpdateCheck(home, "0.26.1", config(), { env: launched, npmCli: "npm-cli.js", check });
    // An unref'd timer isn't listed among the resources that keep Node running.
    expect(timeouts()).toBe(before);
    clearTimeout(spy.mock.results[0].value);
  });
});

describe("#304: nextCheckAfter", () => {
  it("waits 12 h, doubling after each failure up to 96 h", () => {
    expect(nextCheckAfter(0, 0)).toBe(12 * H);
    expect(nextCheckAfter(1, 0)).toBe(12 * H);
    expect(nextCheckAfter(2, 0)).toBe(24 * H);
    expect(nextCheckAfter(4, 0)).toBe(96 * H);
    expect(nextCheckAfter(9, 0)).toBe(96 * H);
    expect(nextCheckAfter(0, 5)).toBe(5 + 12 * H);
  });
});
