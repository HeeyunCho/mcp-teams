// Copied from mcp-newoutlook test/integration/updater.test.ts (commit 91ddcfb), without
// seedFromRunningCopy (left out: setup fills the store through npm). The installer against a fake npm: installVersion runs
// npm-cli.js with this Node into versions/<v>.tmp, checks what it got, and only then renames it into
// place. Nothing here reaches the registry: the fake npm writes a fake package and records how it
// was started.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative as relativePath } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidVersion, LAUNCHER_FILE, packageDir } from "../../src/launch.cjs";
import { findNpmCli, installVersion, latestVersion, prune, switchTo } from "../../src/updater.js";
import { fakeNpm, passes } from "../helpers/fakeNpm.js";
import { fakeVersion, makeStore, removeTempDirs, tempDir } from "../helpers/launcherStore.js";

/** What is in the store's versions/ folder (installs and .tmp folders alike). */
const versionFolders = () => (existsSync(join(home, "versions")) ? readdirSync(join(home, "versions")) : []);

let home: string;
beforeEach(() => {
  home = makeStore();
});
afterEach(removeTempDirs);

describe("#304: installVersion", { timeout: 20_000 }, () => {
  it("runs npm-cli.js with this Node and exactly the planned arguments, without a shell", async () => {
    const npm = fakeNpm();
    await installVersion(home, "0.27.0", { npmCli: npm.npmCli, selftest: passes });
    const [call, ...more] = npm.calls();
    expect(more).toEqual([]);
    expect(call.execPath).toBe(process.execPath);
    expect(call.args).toEqual(["install", "--prefix", join(home, "versions", "0.27.0.tmp"), "mcp-teams@0.27.0", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"]);
    // Started directly by this process: a shell (cmd.exe, sh) would sit in between.
    expect(call.ppid).toBe(process.pid);
  });

  // npx before npm 11.20, and of 12.0.0, hands the allow-scripts of .npmrc to what it runs, as an environment variable,
  // and npm 11.16 and later refuses it there for an install with --prefix (EALLOWSCRIPTS): setup through npx failed.
  // npm reads the name in any case, and with "-" for "_".
  it.each(["npm_config_allow_scripts", "NPM_CONFIG_ALLOW_SCRIPTS", "npm_config_allow-scripts"])("does not hand %s on to npm, but the other npm settings", async (name) => {
    vi.stubEnv(name, "esbuild");
    vi.stubEnv("npm_config_fetch_retries", "1");
    try {
      const npm = fakeNpm({ latest: "0.27.0" });
      await installVersion(home, "0.27.0", { npmCli: npm.npmCli, selftest: passes });
      await latestVersion(npm.npmCli, home);
      expect(npm.calls().map((c) => c.args[0])).toEqual(["install", "view"]);
      for (const call of npm.calls()) {
        const names = call.npmEnv.map((k) => k.toLowerCase());
        expect(names.filter((k) => /allow.scripts/.test(k))).toEqual([]);
        expect(names).toContain("npm_config_fetch_retries");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // TEAMS_MCP_HOME may be relative; npm runs with the store as its cwd, so a relative --prefix would land inside it.
  it("installs into the store when its path is relative to the working directory", async (ctx) => {
    const relative = relativePath(process.cwd(), home);
    // On Windows a store on another drive than the working directory has no relative path.
    if (isAbsolute(relative)) ctx.skip("the store has no path relative to the working directory");
    const npm = fakeNpm();
    await installVersion(relative, "0.27.0", { npmCli: npm.npmCli, selftest: passes });
    expect(isValidVersion(home, "0.27.0")).toBe(true);
    expect(npm.calls()[0].args).toContain(join(home, "versions", "0.27.0.tmp"));
  });

  it("leaves a valid versions/<v> and no .tmp folder", async () => {
    await installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: passes });
    expect(isValidVersion(home, "0.27.0")).toBe(true);
    expect(existsSync(join(home, "versions", "0.27.0.tmp"))).toBe(false);
  });

  it("selftests the installed package in the .tmp folder, before it is renamed", async () => {
    let tested = "";
    await installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: async (dir) => ((tested = dir), { ok: true, tools: 30 }) });
    expect(tested).toBe(join(home, "versions", "0.27.0.tmp", "node_modules", "mcp-teams"));
  });

  it("a failed selftest rejects, and installs nothing", async () => {
    const failing = async () => ({ ok: false as const, error: "initialize timed out" });
    await expect(installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: failing })).rejects.toThrow("initialize timed out");
    expect(versionFolders()).toEqual([]);
    expect(existsSync(join(home, "current"))).toBe(false);
  });

  it("rejects a package of another version than the one asked for", async () => {
    await expect(installVersion(home, "0.27.0", { npmCli: fakeNpm({ installs: "0.27.1" }).npmCli, selftest: passes })).rejects.toThrow("version mismatch");
    expect(versionFolders()).toEqual([]);
  });

  it("rejects a release that needs a newer Node", async () => {
    await expect(installVersion(home, "0.27.0", { npmCli: fakeNpm({ engines: { node: ">=99" } }).npmCli, selftest: passes })).rejects.toThrow("needs Node");
    expect(versionFolders()).toEqual([]);
  });

  it("rejects when npm fails, with what npm said", async () => {
    await expect(installVersion(home, "0.27.0", { npmCli: fakeNpm({ fail: "npm ERR! code E404" }).npmCli, selftest: passes })).rejects.toThrow("E404");
    expect(versionFolders()).toEqual([]);
  });

  it("replaces a stale .tmp folder left by an interrupted install", async () => {
    const stale = join(packageDir(home, "0.27.0.tmp"), "dist");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "junk.js"), "half a file");
    await installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: passes });
    expect(isValidVersion(home, "0.27.0")).toBe(true);
    expect(existsSync(join(packageDir(home, "0.27.0"), "dist", "junk.js"))).toBe(false);
    expect(readFileSync(join(packageDir(home, "0.27.0"), "dist", LAUNCHER_FILE), "utf8")).toBe("// launcher of 0.27.0\n");
  });

  it("removes a stale .tmp folder without holding up the server: the call returns before it is gone", async () => {
    const stale = join(packageDir(home, "0.27.0.tmp"), "dist");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "junk.js"), "half a file");
    const installing = installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: passes });
    // A blocking delete would already have removed it before the first await.
    expect(existsSync(join(stale, "junk.js"))).toBe(true);
    await installing;
    expect(isValidVersion(home, "0.27.0")).toBe(true);
    expect(versionFolders()).toEqual(["0.27.0"]);
  });

  it("replaces an incomplete versions/<v> (an interrupted install, a half-copied seed)", async () => {
    fakeVersion(home, "0.27.0", { broken: true });
    await installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: passes });
    expect(isValidVersion(home, "0.27.0")).toBe(true);
    expect(versionFolders()).toEqual(["0.27.0"]);
  });

  it("never overwrites an installed version: npm isn't run", async () => {
    fakeVersion(home, "0.27.0", { indexJs: "// the one servers run\n" });
    const npm = fakeNpm();
    await installVersion(home, "0.27.0", { npmCli: npm.npmCli, selftest: passes });
    expect(npm.calls()).toEqual([]);
    expect(readFileSync(join(packageDir(home, "0.27.0"), "dist", "index.js"), "utf8")).toBe("// the one servers run\n");
  });
});

describe("#304: latestVersion", { timeout: 20_000 }, () => {
  it("asks npm for the latest dist-tag", async () => {
    const npm = fakeNpm({ latest: "0.27.0" });
    expect(await latestVersion(npm.npmCli, home)).toBe("0.27.0");
    const { args } = npm.calls()[0];
    expect(args.slice(0, 4)).toEqual(["view", "mcp-teams", "dist-tags.latest", "--json"]);
    expect(args.slice(4)).toEqual(["--prefix", join(home, "versions")]);
  });

  // A store inside a project (TEAMS_MCP_HOME) must not let npm walk up into the project's .npmrc,
  // while the user's own ~/.npmrc still applies. What the fake npm was given is replayed on the real
  // npm's `config get registry` (reads configuration only, no registry call), in the folder it ran in.
  it("does not read the .npmrc of a project around the store, but the user's", async (ctx) => {
    const realNpm = findNpmCli();
    if (!realNpm) ctx.skip("no npm beside this Node");
    const project = tempDir("mt-proj-");
    writeFileSync(join(project, "package.json"), "{}");
    writeFileSync(join(project, ".npmrc"), "registry=https://project.example/\n");
    const store = join(project, "store");
    mkdirSync(store);
    const userHome = tempDir("mt-user-");
    writeFileSync(join(userHome, ".npmrc"), "registry=https://user.example/\n");
    const npm = fakeNpm({ latest: "0.27.0" });
    await latestVersion(npm.npmCli, store);
    const { args, cwd } = npm.calls()[0];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_/i.test(k)));
    const registry = execFileSync(process.execPath, [realNpm!, "config", "get", "registry", ...args.slice(4)], { cwd, env: { ...env, HOME: userHome, USERPROFILE: userHome }, encoding: "utf8" });
    expect(registry.trim()).toBe("https://user.example/");
  });

  it("asks with an absolute --prefix when the store path is relative", async (ctx) => {
    const relative = relativePath(process.cwd(), home);
    if (isAbsolute(relative)) ctx.skip("the store has no path relative to the working directory");
    const npm = fakeNpm({ latest: "0.27.0" });
    await latestVersion(npm.npmCli, relative);
    expect(npm.calls()[0].args.slice(4)).toEqual(["--prefix", join(home, "versions")]);
  });

  // npm reads the .npmrc of the project around its working folder; the install (--prefix) reads none.
  it("asks from the store, not from the folder this process started in", async () => {
    const npm = fakeNpm({ latest: "0.27.0" });
    await latestVersion(npm.npmCli, home);
    expect(npm.calls()[0].cwd).toBe(realpathSync(home));
  });

  it("rejects an answer that isn't an x.y.z version", async () => {
    await expect(latestVersion(fakeNpm({ latest: "0.27.0-beta.1" }).npmCli, home)).rejects.toThrow();
    await expect(latestVersion(fakeNpm({ latest: { latest: "0.27.0" } }).npmCli, home)).rejects.toThrow();
  });

  it("rejects when npm fails (offline, proxy)", async () => {
    await expect(latestVersion(fakeNpm({ fail: "npm ERR! code ENOTFOUND" }).npmCli, home)).rejects.toThrow("ENOTFOUND");
  });
});

// ADR 0002 decision 7: only a running version updates the extension folder.
describe("#304: the updater never touches the extension folder", { timeout: 20_000 }, () => {
  it("install, switch and prune leave <home>/extension as it was", async () => {
    const manifest = join(home, "extension", "manifest.json");
    mkdirSync(join(home, "extension"));
    writeFileSync(manifest, JSON.stringify({ version: "0.0.1" }));
    const before = { text: readFileSync(manifest, "utf8"), mtime: statSync(manifest).mtimeMs, files: readdirSync(join(home, "extension")) };
    for (const v of ["0.25.0", "0.26.0", "0.27.0"]) {
      await installVersion(home, v, { npmCli: fakeNpm().npmCli, selftest: passes });
      switchTo(home, v);
    }
    expect(await prune(home)).toEqual(["0.25.0"]);
    expect({ text: readFileSync(manifest, "utf8"), mtime: statSync(manifest).mtimeMs, files: readdirSync(join(home, "extension")) }).toEqual(before);
  });
});
