// #304 slice 3 (ADR 0002 decision 8): before setup moves any AI app to `node <home>/launch.cjs`, it fills the
// store through npm (installVersion: selftest included), points `current` at the running release unless a newer
// one is current already, and proves the launcher answers (`launch.cjs version`). Anything that fails stops it,
// with the apps untouched.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, packageDir, readPointer, writePointer } from "../../src/launch.cjs";
import { entriesFor, prepareStore } from "../../src/setup.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

let home: string;
beforeEach(() => {
  home = makeStore();
});
afterEach(removeTempDirs);

/** A version as npm leaves it: fakeVersion plus the launcher file every release ships in dist/. */
const publish = (v: string) => {
  fakeVersion(home, v);
  writeFileSync(join(packageDir(home, v), "dist", "launch.cjs"), `// launcher of ${v}\n`);
};

/** The store functions with npm replaced; `calls` records what was installed. */
function deps(overrides: Partial<Parameters<typeof prepareStore>[2]> = {}) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      npmCli: "/fake/npm-cli.js",
      install: async (h: string, v: string) => {
        calls.push(v);
        publish(v);
      },
      verify: (launcher: string) => (readFileSync(launcher, "utf8").includes("launcher of") ? readPointer(home)!.version : "broken"),
      ...overrides,
    },
  };
}

const installed = (script = join("x", "node_modules", "mcp-teams", "dist", "index.js")) => ({ script, version: "0.5.0" });

describe("#304: prepareStore", () => {
  it("fills the store, points current at the running release and returns the launcher entry", async () => {
    const d = deps();
    const r = await prepareStore(home, installed(), d.deps);
    expect(r).toEqual({ ok: true, command: { command: process.execPath, args: [join(home, "launch.cjs")] } });
    expect(d.calls).toEqual(["0.5.0"]);
    expect(readPointer(home)?.version).toBe("0.5.0");
    expect(readFileSync(join(home, "launch.cjs"), "utf8")).toBe("// launcher of 0.5.0\n");
  });

  it("does not run npm for a release that is installed, and keeps a newer current", async () => {
    publish("0.5.0");
    publish("0.5.1");
    writePointer(home, { format: 1, version: "0.5.1", previous: "0.5.0" });
    writeFileSync(join(home, "launch.cjs"), "// launcher of 0.5.1\n");
    const d = deps();
    expect((await prepareStore(home, installed(), d.deps)).ok).toBe(true);
    expect(d.calls).toEqual([]);
    expect(readPointer(home)?.version).toBe("0.5.1");
  });

  it("is not for a clone (a developer copy): nothing is installed, the app entry stays node + this copy", async () => {
    const d = deps();
    expect(await prepareStore(home, installed(join("work", "mcp-teams", "dist", "index.js")), d.deps)).toEqual({ ok: true, command: null });
    expect(d.calls).toEqual([]);
    expect(existsSync(join(home, "current"))).toBe(false);
  });

  it("stops, changing no pointer, when npm is not found", async () => {
    const r = await prepareStore(home, installed(), deps({ npmCli: null }).deps);
    expect(r.ok).toBe(false);
    expect(existsSync(join(home, "current"))).toBe(false);
  });

  it("stops with the reason when the install or its selftest fails", async () => {
    const r = await prepareStore(home, installed(), deps({ install: async () => { throw new Error("selftest failed: boom"); } }).deps);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("selftest failed: boom") });
    expect(existsSync(join(home, "current"))).toBe(false);
  });

  it("stops when the launcher does not answer with the version the store would start", async () => {
    const r = await prepareStore(home, installed(), deps({ verify: () => "garbage" }).deps);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("launch.cjs") });
  });

  it("with no pointer, never points current at an older version than one installed", async () => {
    publish("0.5.1"); // installed, no pointer (damaged or deleted)
    const d = deps();
    expect((await prepareStore(home, installed(), d.deps)).ok).toBe(true);
    expect(d.calls).toEqual(["0.5.0"]);
    expect(readPointer(home)?.version).toBe("0.5.1");
  });

  it("stops when another update holds the lock, and releases the lock when it is done", async () => {
    const release = acquireLock(home)!;
    expect((await prepareStore(home, installed(), deps().deps)).ok).toBe(false);
    release();
    expect((await prepareStore(home, installed(), deps().deps)).ok).toBe(true);
    expect(existsSync(join(home, "update", "lock"))).toBe(false);
  });
});

describe("#304: entriesFor", () => {
  it("moves the apps and the host to the launcher once the store is ready", () => {
    const command = { command: "/usr/bin/node", args: ["/h/launch.cjs"] };
    expect(entriesFor({ ok: true, command })).toEqual({ app: command, host: { hubScript: "/h/launch.cjs", hubArgs: ["hub"] }, failed: false, register: true });
  });
  it("leaves a clone as it is", () => {
    expect(entriesFor({ ok: true, command: null })).toEqual({ app: undefined, host: {}, failed: false, register: true });
  });
  it("registers nothing when the store failed (an app already on the launcher must never go back to npx), and reports the failure", () => {
    expect(entriesFor({ ok: false, error: "x" })).toEqual({ app: undefined, host: {}, failed: true, register: false });
  });
});
