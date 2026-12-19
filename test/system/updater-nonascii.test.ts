// Copied from mcp-newoutlook test/system/updater-nonascii.test.ts (commit 91ddcfb).
// #304: the whole update path under a store and a temp folder whose names aren't ASCII, as
// on a Windows account named in Hangul (C:\Users\<Hangul name>\.mcp-teams). Note that
// os.tmpdir() there is often the 8.3 short name (C:\Users\ABCD~1\...), so the other launcher and
// updater tests never see a Hangul character in a path; this one puts them in on purpose.
//
// The real code runs end to end: the lock, installVersion into versions/<v>.tmp (npm is a fake
// that links the repository in, as seedRealVersion does), the real isolated selftest of the
// built server, the rename, switchTo (installs launch.cjs, writes `current`), prune, and then
// the installed launch.cjs answering MCP from that store.
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SELFTEST_ENV } from "../../src/config.js";
import { installedVersions, isValidVersion, LAUNCHER_FILE, LAUNCHER_FORMAT, packageDir, readPointer, resolveVersion, writePointer } from "../../src/launch.cjs";
import { acquireLock, installVersion, prune, runSelftest, switchTo } from "../../src/updater.js";
import { fakeVersion, removeTempDirs, tempDir } from "../helpers/launcherStore.js";
import { requireBuild } from "../helpers/requireBuild.js";

requireBuild(); // #305

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const VERSION: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
/** Hangul, an accented Latin letter and a space: what a real Windows account name can hold. */
const NAME = "한글 Zoë";
const TOOLS = Object.keys(JSON.parse(readFileSync(join(ROOT, "test/system/__snapshots__/tools.json"), "utf8"))).length;

/**
 * A fake npm-cli.js: `install --prefix <p> mcp-teams@<v>` links the repository (its built
 * dist/ and its node_modules) in as <p>/node_modules/mcp-teams. Nothing reaches the registry.
 */
const FAKE_NPM = `
const { mkdirSync, symlinkSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
mkdirSync(join(prefix, "node_modules"), { recursive: true });
symlinkSync(process.env.MT_FAKE_NPM_ROOT, join(prefix, "node_modules", "mcp-teams"), "junction");
`;

const TEMP_VARS = ["TEMP", "TMP", "TMPDIR"] as const;
let saved: Record<string, string | undefined>;
let parent: string;
let clients: Client[] = [];

beforeEach(() => {
  saved = Object.fromEntries([...SELFTEST_ENV, ...TEMP_VARS, "MT_FAKE_NPM_ROOT"].map((k) => [k, process.env[k]]));
  parent = mkdtempSync(join(tmpdir(), "mt-nonascii-"));
  // The temp folder too: runSelftest makes its isolated home with mkdtemp(tmpdir()).
  const temp = join(parent, NAME, "AppData", "Local", "Temp");
  mkdirSync(temp, { recursive: true });
  for (const k of TEMP_VARS) process.env[k] = temp;
  process.env.MT_FAKE_NPM_ROOT = ROOT;
});

afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
  clients = [];
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // The store holds junctions to the repository: remove each link itself (never what it points
  // to), and only then the folder. If a link can't be removed, the folder is left in temp.
  const versions = join(parent, NAME, ".mcp-teams", "versions");
  let linksGone = true;
  for (const v of safeReaddir(versions)) {
    const link = join(versions, v, "node_modules", "mcp-teams");
    try {
      if (!lstatSync(link).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    try {
      if (process.platform === "win32") rmdirSync(link);
      else unlinkSync(link);
    } catch {
      linksGone = false;
    }
  }
  if (linksGone) rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
  // The fake npm's and the fake versions' folders.
  removeTempDirs();
});

const safeReaddir = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

describe("#304: a store and temp folder with non-ASCII names", { timeout: 60_000 }, () => {
  it("#304: lock, install into .tmp, selftest, rename, switch, prune and launch.js all work under a Hangul path", async () => {
    const home = join(parent, NAME, ".mcp-teams");
    mkdirSync(home, { recursive: true });
    expect(tmpdir()).toContain(NAME);

    // Two older versions: one to keep as the rollback target, one for prune to remove.
    fakeVersion(home, "0.1.0");
    fakeVersion(home, "0.2.0");
    writePointer(home, { format: LAUNCHER_FORMAT, version: "0.2.0", previous: "0.1.0" });

    const release = acquireLock(home);
    expect(release).not.toBeNull();
    const npmDir = tempDir("mt-npm-");
    writeFileSync(join(npmDir, "npm-cli.cjs"), FAKE_NPM);

    // The real selftest, recording which folder it was given and what it answered.
    let tested = "";
    let answer: Awaited<ReturnType<typeof runSelftest>> | undefined;
    await installVersion(home, VERSION, {
      npmCli: join(npmDir, "npm-cli.cjs"),
      selftest: async (dir) => ((tested = dir), (answer = await runSelftest(dir))),
    });
    release!();

    expect(tested).toBe(join(home, "versions", `${VERSION}.tmp`, "node_modules", "mcp-teams"));
    expect(answer).toMatchObject({ ok: true });
    expect(answer!.ok && answer!.tools).toBe(TOOLS);
    expect(isValidVersion(home, VERSION)).toBe(true);
    expect(safeReaddir(join(home, "versions")).filter((v) => v.endsWith(".tmp"))).toEqual([]);
    // The selftest's own temporary home (under the Hangul temp folder) is removed afterwards.
    expect(safeReaddir(tmpdir()).filter((f) => f.startsWith("mt-st-"))).toEqual([]);

    switchTo(home, VERSION);
    expect(readPointer(home)).toEqual({ format: LAUNCHER_FORMAT, version: VERSION, previous: "0.2.0" });
    expect(resolveVersion(home)).toEqual({ version: VERSION, source: "current" });
    expect(readFileSync(join(home, LAUNCHER_FILE), "utf8")).toBe(readFileSync(join(packageDir(home, VERSION), "dist", LAUNCHER_FILE), "utf8"));

    expect(await prune(home)).toEqual(["0.1.0"]);
    expect(installedVersions(home)).toEqual([VERSION, "0.2.0"]);

    // The installed launcher, as an AI app starts it: <node> <home>/launch.cjs, isolated.
    writeFileSync(join(home, "config.json"), JSON.stringify({ token: "tok", nativeHost: false }));
    const socket = process.platform === "win32" ? `\\\\.\\pipe\\mt-nonascii-${basename(parent)}` : join(parent, "hub.sock");
    const env = { ...process.env, TEAMS_MCP_HOME: home, TEAMS_MCP_PORT: "0", TEAMS_MCP_HUB_SOCKET: socket, TEAMS_MCP_NO_UPDATE: "1" } as Record<string, string>;
    delete env.TEAMS_MCP_LAUNCHED;
    const client = new Client({ name: "test", version: "0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(home, LAUNCHER_FILE), "selftest"], env, stderr: "ignore" }));
    expect(client.getServerVersion()).toMatchObject({ name: "mcp-teams", version: VERSION });
    expect((await client.listTools()).tools.length).toBe(answer!.ok ? answer!.tools : -1);
  });
});
