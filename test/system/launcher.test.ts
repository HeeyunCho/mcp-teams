// Copied from mcp-newoutlook test/system/launcher.test.ts (commit 91ddcfb), without get_version's
// launcher field, rollback and the background update check (they have their own test files).
// #304: launch.cjs (the built dist/launch.cjs) starts the version the store's `current` pointer
// names, in its own process, and an AI app gets the server's answer to initialize with no network
// on the way. Every home here is a temporary one with port 0 and nativeHost off.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { SIDELOADED_ORIGIN } from "../../src/extension.js";
import { LAUNCHER_FILE, LAUNCHER_FORMAT, packageDir, writePointer } from "../../src/launch.cjs";
import { readVersion } from "../helpers/getVersion.js";
import { judgeLauncherCost } from "../helpers/launcherCost.js";
import { DEAD_PID, fakeVersion, TEAMS_MCP_LAUNCH_BUDGET_MS, makeStore, removeTempDirs, seedRealVersion, tempDir } from "../helpers/launcherStore.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { until } from "../helpers/timing.js";

requireBuild(); // #305

const LAUNCH = "dist/launch.cjs";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * How many starts of each kind the launcher-cost test takes: single cold starts swing by ±2 s on
 * a busy machine, more than the cost being measured, so the test compares medians.
 */
const LAUNCHER_COST_SAMPLES = 5;
/** When one launcher-cost sample gives up on initialize: only a hang, never a loaded machine. */
const LAUNCHER_COST_CEILING_MS = 30_000;
/** When a start that doesn't measure start-up time gives up on initialize: only a hang should fail it. */
const SLOW_START_MS = 5 * TEAMS_MCP_LAUNCH_BUDGET_MS;
/** A process that runs launch.cjs on a store of fakes and exits. */
const RUN_MS = 20_000;

let clients: Client[] = [];
let children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const p of children) if (p.exitCode === null) p.kill("SIGKILL");
  clients = [];
  children = [];
  removeTempDirs();
});

const point = (home: string, version: string, previous: string | null = null) => writePointer(home, { format: LAUNCHER_FORMAT, version, previous });

/** The test's env without what would reach outside the temporary home (or look like npx). */
function cleanEnv(): Record<string, string> {
  const { npm_command: _, TEAMS_MCP_HOME: __, TEAMS_MCP_PORT: ___, TEAMS_MCP_LAUNCHED: ____, ...env } = process.env;
  return env as Record<string, string>;
}

/** The env of a real server: a store with a bridge port of 0 and a hub socket nobody else uses. */
function serverEnv(home: string): Record<string, string> {
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: "tok", port: 0, nativeHost: false }));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\${home.replace(/[^A-Za-z0-9]/g, "-")}` : join(home, "hub.sock");
  // Updates off: a server started through the launcher would otherwise ask the real npm registry.
  return { ...cleanEnv(), TEAMS_MCP_HOME: home, TEAMS_MCP_HUB_SOCKET: socket, TEAMS_MCP_NO_UPDATE: "1" };
}

/** Runs launch.cjs on a store whose versions are fakes that print what they were started with. */
function launch(home: string, args: string[]) {
  const r = spawnSync(process.execPath, [LAUNCH, ...args], { env: { ...cleanEnv(), TEAMS_MCP_HOME: home }, encoding: "utf8", timeout: RUN_MS });
  return { code: r.status, stderr: r.stderr, out: r.status === 0 ? JSON.parse(r.stdout) : null };
}

/** An MCP client on `entry`, connected; `pin` picks the 2026-07-28 protocol, which has no initialize. */
async function connect(entry: string, env: Record<string, string>, pin?: "2026-07-28", timeout = SLOW_START_MS) {
  const client = new Client({ name: "test", version: "0" }, pin ? { versionNegotiation: { mode: { pin } } } : undefined);
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "ignore" }), { timeout });
  return client;
}

const health = (home: string, ...parts: string[]) => join(home, "health", ...parts);

describe("#304: launch.cjs", { timeout: 60_000 }, () => {
  it("#304: starts the pointer's version with all the arguments", () => {
    const home = makeStore();
    fakeVersion(home, "0.26.1");
    point(home, "0.26.1");
    expect(launch(home, ["token"]).out).toEqual({ v: "0.26.1", argv: ["token"], launched: "0.26.1" });
  });

  it("#304: hub runs the version's dist/hub.js with the rest of the arguments", () => {
    const home = makeStore();
    fakeVersion(home, "0.26.1", { hubJs: `console.log(JSON.stringify({ hub: true, argv: process.argv.slice(2) }));` });
    point(home, "0.26.1");
    expect(launch(home, ["hub", "chrome-extension://x/", "--parent-window=0"]).out).toEqual({ hub: true, argv: ["chrome-extension://x/", "--parent-window=0"] });
  });

  it("#304: falls back to an installed version when the pointer's version is incomplete", () => {
    const home = makeStore();
    fakeVersion(home, "0.26.1");
    fakeVersion(home, "0.27.0");
    rmSync(join(packageDir(home, "0.27.0"), "package.json"));
    point(home, "0.27.0", "0.26.1");
    expect(launch(home, []).out).toMatchObject({ v: "0.26.1", launched: "0.26.1" });
  });

  it("#304: runs from a store under a Hangul folder name", () => {
    const home = join(tempDir("mt-"), "홍길동", ".mcp-teams");
    mkdirSync(home, { recursive: true });
    fakeVersion(home, "0.26.1");
    point(home, "0.26.1");
    expect(launch(home, ["token"]).out).toEqual({ v: "0.26.1", argv: ["token"], launched: "0.26.1" });
  });

  it("#304: the installed launcher runs under a parent folder whose package.json says type: module", () => {
    // Node takes a .js file's module type from the nearest package.json in any parent folder,
    // and a home folder can have one: the installed name must be CommonJS on its own.
    const parent = tempDir("mt-esm-");
    writeFileSync(join(parent, "package.json"), JSON.stringify({ type: "module" }));
    const home = join(parent, ".mcp-teams");
    mkdirSync(home);
    copyFileSync(LAUNCH, join(home, LAUNCHER_FILE));
    fakeVersion(home, "0.26.1");
    point(home, "0.26.1");
    const r = spawnSync(process.execPath, [join(home, LAUNCHER_FILE), "token"], { env: cleanEnv(), encoding: "utf8", timeout: RUN_MS });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ v: "0.26.1", argv: ["token"], launched: "0.26.1" });
  });

  it("#304: an empty store exits 1 and says how to install", () => {
    const r = launch(makeStore(), []);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("npx -y mcp-teams@latest setup");
  });

  it("#304: the installed launcher gives the server its own store as TEAMS_MCP_HOME", () => {
    // Registered as <node> <home>/launch.cjs with no env: the server must record health in that same store.
    // Real path: Node resolves symlinks in the launcher's __dirname, and macOS's temp folder is under one.
    const home = join(realpathSync(tempDir("mt-")), ".mcp-teams");
    mkdirSync(home);
    copyFileSync(LAUNCH, join(home, LAUNCHER_FILE));
    fakeVersion(home, "0.26.1", { indexJs: "console.log(JSON.stringify(process.env.TEAMS_MCP_HOME));\n" });
    point(home, "0.26.1");
    const r = spawnSync(process.execPath, [join(home, LAUNCHER_FILE)], { env: cleanEnv(), encoding: "utf8", timeout: RUN_MS });
    expect(JSON.parse(r.stdout)).toBe(home);
  });

  it("#304: the launcher hands the server the parent pid it read before loading it", () => {
    const home = makeStore();
    fakeVersion(home, "0.26.1", { indexJs: "console.log(JSON.stringify(process.env.TEAMS_MCP_START_PPID ?? null));\n" });
    point(home, "0.26.1");
    expect(launch(home, []).out).toBe(String(process.pid));
  });

  it("#304: the server watches the parent pid the launcher handed it", async () => {
    // A parent that was gone before the server's code ran: only the hand-off can show it.
    const home = makeStore();
    const env = { ...serverEnv(home), TEAMS_MCP_START_PPID: String(DEAD_PID) };
    const p = spawn(process.execPath, ["dist/index.js"], { env, stdio: ["pipe", "pipe", "ignore"] });
    children.push(p);
    const code = await Promise.race([new Promise<number | null>((resolve) => p.once("exit", resolve)), sleep(30_000).then(() => "still running" as const)]);
    expect(code).toBe(0);
    expect(readFileSync(join(home, "server.log"), "utf8")).toContain("parent-gone");
  });

  it("#304: spawn → initialize through launch.cjs costs little more than starting the server directly (median of each)", async () => {
    const home = makeStore();
    point(home, seedRealVersion(home));
    const env = serverEnv(home);
    /** Milliseconds from spawn to initialize's answer, or Infinity when none came within the ceiling. */
    const start = async (entry: string) => {
      const t0 = Date.now();
      let client: Client;
      try {
        client = await connect(entry, env, undefined, LAUNCHER_COST_CEILING_MS);
      } catch (e) {
        console.log(`[launcher] ${entry}: no initialize answer within the ${LAUNCHER_COST_CEILING_MS} ms ceiling (${e instanceof Error ? e.message : e})`);
        return Infinity;
      }
      const took = Date.now() - t0;
      expect(client.getServerVersion()?.name).toBe("mcp-teams");
      await client.close();
      return took;
    };
    await start("dist/index.js"); // warm-up: file cache, antivirus scan
    const directMs: number[] = [];
    const launchedMs: number[] = [];
    for (let i = 0; i < LAUNCHER_COST_SAMPLES; i++) {
      // Each pair runs back to back, in turns first, so a load that rises or falls during the
      // test weighs on both kinds of start alike.
      if (i % 2 === 0) directMs.push(await start("dist/index.js"));
      launchedMs.push(await start(LAUNCH));
      if (i % 2 === 1) directMs.push(await start("dist/index.js"));
    }
    const verdict = judgeLauncherCost({ directMs, launchedMs, ceilingMs: LAUNCHER_COST_CEILING_MS });
    console.log(`[launcher] ${verdict.message}`);
    expect(verdict.ok, verdict.message).toBe(true);
  }, (1 + 2 * LAUNCHER_COST_SAMPLES) * (LAUNCHER_COST_CEILING_MS + 2_000) + 5_000);

  it("#304: the server's stdin closing ends the launcher process", async () => {
    const home = makeStore();
    point(home, seedRealVersion(home));
    const p = spawn(process.execPath, [LAUNCH], { env: serverEnv(home), stdio: ["pipe", "pipe", "ignore"] });
    children.push(p);
    let out = "";
    p.stdout!.on("data", (d) => (out += d));
    const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } };
    p.stdin!.write(JSON.stringify(request) + "\n");
    await until(() => out.includes('"id":1'), SLOW_START_MS, "initialize's answer");
    const exited = new Promise<number | null>((resolve) => p.once("exit", resolve));
    p.stdin!.end();
    expect(await Promise.race([exited, sleep(20_000).then(() => "still running" as const)])).toBe(0);
  });
});

describe("#304: health through the launcher", { timeout: 90_000 }, () => {
  /** How long a marker may take to move from starting/ to running/ after ok/ is written. */
  const MARKER_MOVE_MS = 10_000;

  it("#304: a version that fails to start 3 times is set aside, and the 4th start runs a good one", async () => {
    const home = makeStore();
    const good = seedRealVersion(home);
    // Never answers initialize, and is gone after 200 ms.
    fakeVersion(home, "999.0.0", { indexJs: "setTimeout(() => process.exit(1), 200);\n" });
    point(home, "999.0.0", good);
    // The grace period for a start whose process is gone, shortened (test only).
    const env = { ...serverEnv(home), TEAMS_MCP_START_GRACE_MS: "1" };
    for (let i = 0; i < 3; i++) {
      const r = spawnSync(process.execPath, [LAUNCH], { env, encoding: "utf8", timeout: RUN_MS });
      expect(r.status).toBe(1);
      expect(existsSync(health(home, "bad", "999.0.0"))).toBe(false);
    }
    const client = await connect(LAUNCH, env);
    expect(client.getServerVersion()?.version).toBe(good);
    expect(existsSync(health(home, "bad", "999.0.0"))).toBe(true);
    await until(() => existsSync(health(home, "ok", good)), MARKER_MOVE_MS, "health/ok");
  });

  // A 2026-07-28 client sends no initialize: its first answered request counts instead.
  it.each([undefined, "2026-07-28" as const])("#304: a start through the launcher writes health/ok/<v> once it has answered, and leaves no starting marker (%s)", async (pin) => {
    const home = makeStore();
    const v = seedRealVersion(home);
    point(home, v);
    const client = await connect(LAUNCH, serverEnv(home), pin);
    await client.listTools();
    await until(() => existsSync(health(home, "ok", v)), MARKER_MOVE_MS, "health/ok");
    // The marker moves to running/ just after ok/ is written, not with it.
    const starting = health(home, "starting", v);
    await until(() => readdirSync(starting).length === 0, MARKER_MOVE_MS, "the starting marker to move");
    // A pinned client's probe starts a sibling server first: its dead marker is removed just after ours moves.
    await until(() => readdirSync(health(home, "running", v)).length === 1, MARKER_MOVE_MS, "the probe's dead marker to be removed");
  });

  /**
   * The launcher on the real build, spoken to line by line: `call` sends a request and returns its
   * reply, so a test decides what a client says and leaves out.
   */
  function rawClient(home: string) {
    const p = spawn(process.execPath, [LAUNCH], { env: serverEnv(home), stdio: ["pipe", "pipe", "ignore"] });
    children.push(p);
    let out = "";
    p.stdout!.on("data", (d) => (out += d));
    const write = (message: object) => p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    let id = 0;
    const call = async (method: string, params?: object) => {
      const mine = ++id;
      write({ id: mine, method, params });
      const reply = () => out.split("\n").slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === mine);
      await until(() => reply() !== undefined, SLOW_START_MS, `the answer to ${method}`);
      return reply();
    };
    const end = async () => {
      const exited = new Promise((resolve) => p.once("exit", resolve));
      p.stdin!.end();
      await exited;
    };
    const kill = async () => {
      const exited = new Promise((resolve) => p.once("exit", resolve));
      p.kill("SIGKILL");
      await exited;
    };
    return { call, notify: (method: string) => write({ method }), end, kill };
  }

  const INITIALIZE = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } };
  const DISCOVER = {
    _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} },
  };

  // An app that rejects a release's initialize result never sends notifications/initialized.
  it.each([false, true])("#304: a client that sends initialize records a good start only on notifications/initialized (after a server/discover probe: %s)", async (probe) => {
    const home = makeStore();
    const v = seedRealVersion(home);
    point(home, v);
    const client = rawClient(home);
    if (probe) expect((await client.call("server/discover", DISCOVER)).result.supportedVersions).toContain("2026-07-28");
    expect((await client.call("initialize", INITIALIZE)).result).toBeDefined();
    expect((await client.call("ping")).result).toBeDefined(); // the server is past sending initialize's reply
    expect(existsSync(health(home, "ok", v))).toBe(false);
    client.notify("notifications/initialized");
    await until(() => existsSync(health(home, "ok", v)), MARKER_MOVE_MS, "health/ok");
    await client.end();
  });

  // A probe says nothing about the real session, so it is neither a good start nor a failed one.
  it("#304: a session that only asked server/discover records neither a good start nor a failed one", async () => {
    const home = makeStore();
    const v = seedRealVersion(home);
    point(home, v);
    const client = rawClient(home);
    expect((await client.call("server/discover", DISCOVER)).result).toBeDefined();
    expect(readdirSync(health(home, "starting", v))).toHaveLength(1);
    await client.end();
    expect(existsSync(health(home, "ok", v))).toBe(false);
    expect(readdirSync(health(home, "starting", v))).toHaveLength(0);
  });

  // A client may probe and go on with the same server: from its next request on it is no probe.
  it("#304: a session that asked more than server/discover and got no good answer keeps its starting marker", async () => {
    const home = makeStore();
    const v = seedRealVersion(home);
    point(home, v);
    const client = rawClient(home);
    await client.call("server/discover", DISCOVER);
    expect((await client.call("no/such-method", DISCOVER)).error).toBeDefined();
    await client.end();
    expect(existsSync(health(home, "ok", v))).toBe(false);
    expect(readdirSync(health(home, "starting", v))).toHaveLength(1);
  });

  // A pinned or auto-negotiating 2026-07-28 client probes with one server and then starts the real one.
  it("#304: a release that answers the probe and dies in the real session is set aside after 3 tries", async () => {
    const home = makeStore();
    const v = seedRealVersion(home);
    fakeVersion(home, "0.0.1");
    point(home, v);
    for (let i = 0; i < 3; i++) {
      const probe = rawClient(home);
      await probe.call("server/discover", DISCOVER);
      await probe.end();
      const real = rawClient(home);
      await real.call("server/discover", DISCOVER);
      await real.kill();
    }
    // The grace period for a start whose process is gone, shortened (test only).
    spawnSync(process.execPath, [LAUNCH], { env: { ...serverEnv(home), TEAMS_MCP_START_GRACE_MS: "1" }, encoding: "utf8", timeout: RUN_MS });
    expect(existsSync(health(home, "bad", v))).toBe(true);
  });

  it.each([undefined, "2026-07-28" as const])("#304: a version whose server factory throws is left unrecorded (%s)", async (pin) => {
    const home = makeStore();
    // A copy of the build, not the link seedRealVersion makes: its tools.js is broken.
    const v: string = JSON.parse(readFileSync("package.json", "utf8")).version;
    const dir = packageDir(home, v);
    for (const entry of ["package.json", "dist", "extension", "skills"]) cpSync(entry, join(dir, entry), { recursive: true });
    const tools = join(dir, "dist", "tools.js");
    const source = readFileSync(tools, "utf8");
    const broken = source.replace(/export function registerTools\([^\n]*\{\n/, (start) => `${start}    throw new Error("broken release");\n`);
    expect(broken).not.toBe(source);
    writeFileSync(tools, broken);
    const modules = join(dir, "node_modules");
    symlinkSync(resolve("node_modules"), modules, "junction");
    try {
      point(home, v);
      await expect(connect(LAUNCH, serverEnv(home), pin)).rejects.toThrow();
      await clients.pop()!.close().catch(() => {});
      expect(existsSync(health(home, "ok", v))).toBe(false);
      expect(readdirSync(health(home, "starting", v))).toHaveLength(1);
    } finally {
      // The link itself, never what it points to.
      if (process.platform === "win32") rmdirSync(modules);
      else unlinkSync(modules);
    }
  });

  it("#304: commands and the native host leave no starting marker (they never answer initialize)", () => {
    const home = makeStore();
    fakeVersion(home, "0.26.1");
    point(home, "0.26.1");
    expect(launch(home, ["token"]).code).toBe(0);
    expect(launch(home, ["hub", "chrome-extension://x/"]).code).toBe(0);
    expect(existsSync(health(home, "starting"))).toBe(false);
    // The host does leave a running marker, so the updater's prune keeps the version it runs from.
    expect(readdirSync(health(home, "running", "0.26.1"))).toHaveLength(1);
    expect(launch(home, []).code).toBe(0);
    expect(readdirSync(health(home, "starting", "0.26.1"))).toHaveLength(1);
  });

  // The timers are wired in the server and in the host; what a refresh does is in test/unit/launch.test.ts.
  /** Waits for the running marker of v, dates it back to 1970, and waits for the process to refresh it. */
  const refreshed = async (home: string, v: string) => {
    const dir = health(home, "running", v);
    await until(() => existsSync(dir) && readdirSync(dir).length === 1, SLOW_START_MS, "the running marker");
    const file = join(dir, readdirSync(dir)[0]);
    const ns = readFileSync(file, "utf8").replace(/^\S+ /, "");
    const time = () => Number(readFileSync(file, "utf8").split(" ")[0]);
    for (let round = 0; round < 2; round++) {
      writeFileSync(file, `1 ${ns}`);
      await until(() => time() > 1, SLOW_START_MS, `refresh ${round + 1}`);
    }
  };
  const REFRESH = { TEAMS_MCP_MARKER_REFRESH_MS: "100" };

  it("#432: a server started through the launcher keeps its running marker fresh", async () => {
    const home = makeStore();
    const v = seedRealVersion(home);
    point(home, v);
    await connect(LAUNCH, { ...serverEnv(home), ...REFRESH });
    await refreshed(home, v);
  });

  it("#432: the native host started through the launcher keeps its running marker fresh", async () => {
    const home = makeStore();
    const v = seedRealVersion(home);
    point(home, v);
    const env = { ...serverEnv(home), ...REFRESH };
    writeFileSync(join(home, "config.json"), JSON.stringify({ token: "tok", port: 0 })); // the host is on
    children.push(spawn(process.execPath, [LAUNCH, "hub", `${SIDELOADED_ORIGIN}/`], { env, stdio: ["pipe", "ignore", "ignore"] }));
    await refreshed(home, v);
  });

  it("#304: get_version tells a server in npx's cache to run setup, and not one in a clone", async () => {
    const home = makeStore();
    // A copy of the build where npx keeps it: a link would resolve to this checkout.
    const dir = join(tempDir("mcp-teams-npx-"), "_npx", "0123abcd", "node_modules", "mcp-teams");
    for (const entry of ["package.json", "dist", "extension", "skills"]) cpSync(entry, join(dir, entry), { recursive: true });
    const modules = join(dir, "node_modules");
    symlinkSync(resolve("node_modules"), modules, "junction");
    const { TEAMS_MCP_NO_UPDATE: _, ...env } = serverEnv(home); // without the opt-out, which hides the hint; without the launcher nothing asks npm
    const version = async (script: string) => readVersion(await connect(script, env));
    try {
      expect(await version(join(dir, "dist", "index.js"))).toMatchObject({ updates: "not started by the launcher", updatesHint: expect.stringContaining("npx -y mcp-teams@latest setup") });
      expect(await version("dist/index.js")).not.toHaveProperty("updatesHint");
    } finally {
      for (const c of clients.splice(0)) await c.close().catch(() => {});
      // The link itself, never what it points to.
      if (process.platform === "win32") rmdirSync(modules);
      else unlinkSync(modules);
    }
  });

  it("#304: a clone's server, started directly, writes nothing into the store (ADR 0002 decision 9)", async () => {
    const home = makeStore();
    const client = await connect("dist/index.js", serverEnv(home));
    await client.listTools();
    for (const entry of ["health", "current", "versions", "update", LAUNCHER_FILE]) expect(existsSync(join(home, entry)), entry).toBe(false);
  });

  it("#304: a server told the launcher started another version records no good start", async () => {
    const home = makeStore();
    const client = await connect("dist/index.js", { ...serverEnv(home), TEAMS_MCP_LAUNCHED: "0.0.1" });
    await client.listTools();
    expect(existsSync(join(home, "health"))).toBe(false);
  });
});

// From mcp-newoutlook test/system/updater.test.ts (commit 91ddcfb).
/**
 * One server reaching the update check: once loaded it prints R and waits for a time on
 * stdin (sent when all of them are ready, so that all of them call at the same moment however
 * long each took to start), takes the lock of the built launcher, prints 1 if it got it, and
 * stays until the test ends it: on Windows a lock whose owner has exited is free again, so the
 * winner must still be there when the others call, however late a loaded machine lets them.
 */
const LOCK_TAKER = `
const [launcher, home] = process.argv.slice(2);
const { acquireLock } = await import(launcher);
process.stdout.write("R");
let go = "";
for await (const d of process.stdin) go += d;
while (Date.now() < Number(go)) {}
process.stdout.write(acquireLock(home) ? "1" : "0");
setInterval(() => {}, 1_000);
`;

// 8 rounds of 3 node starts: seconds each on a loaded machine, over 2 min seen at 100% CPU (mcp-newoutlook #159).
describe("#304: acquireLock across processes", { timeout: 300_000 }, () => {
  it("#304: of three servers that find the same stale lock, exactly one takes it", async () => {
    const script = join(tempDir("mt-lock-"), "take.mjs");
    writeFileSync(script, LOCK_TAKER);
    const launcher = pathToFileURL(resolve("dist/launch.cjs")).href;
    const holders: number[] = [];
    for (let round = 0; round < 8; round++) {
      const home = makeStore();
      mkdirSync(join(home, "update"));
      writeFileSync(join(home, "update", "lock"), JSON.stringify({ pid: 1, time: Date.now() - 11 * 60_000 }));
      const takers = [0, 1, 2].map(() => {
        const p = spawn(process.execPath, [script, launcher, home], { stdio: ["pipe", "pipe", "inherit"] });
        let out = "";
        // A process that dies before it loads fails the test at once rather than leaving it to
        // wait out the timeout (once it has signalled, this reject does nothing).
        const ready = new Promise<void>((resolve, reject) => {
          p.stdout.on("data", (d) => (out += d).startsWith("R") && resolve());
          p.on("exit", (code) => reject(new Error(`lock taker exited (code ${code}) before it loaded`)));
        });
        // R and the answer; a taker that exits without one answers with nothing.
        const result = new Promise<string>((resolve) => {
          p.stdout.on("data", () => out.length > 1 && resolve(out.slice(1)));
          p.on("exit", () => resolve(out.slice(1)));
        });
        return { p, ready, result };
      });
      // A loaded machine can take seconds to start them; they are told when to go only once
      // all three are waiting (mcp-newoutlook #159), so they still call at the same moment.
      await Promise.all(takers.map((t) => t.ready)).catch((e) => {
        for (const t of takers) t.p.kill();
        throw e;
      });
      const go = String(Date.now() + 500);
      for (const t of takers) t.p.stdin.end(go);
      const outs = await Promise.all(takers.map((t) => t.result));
      for (const t of takers) t.p.kill();
      holders.push(outs.filter((o) => o === "1").length);
    }
    expect(holders).toEqual(Array(8).fill(1));
  });
});
