// Copied from mcp-newoutlook test/system/selftest.test.ts and the runSelftest tests of its
// test/integration/updater.test.ts (commit 91ddcfb). #304: `index.js selftest` is the check the
// updater runs on a freshly installed version. It must answer MCP without touching the bridge (it
// could become the hub, or make the live hub step down as a newer peer) or the installed extension
// folder. Runs the built files.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SELFTEST_ENV } from "../../src/config.js";
import { packageDir, START_PPID_ENV } from "../../src/launch.cjs";
import { runSelftest } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs, tempDir } from "../helpers/launcherStore.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { until } from "../helpers/timing.js";

requireBuild(); // #305

const VERSION: string = JSON.parse(readFileSync("package.json", "utf8")).version;
const TOOLS: string[] = Object.keys(JSON.parse(readFileSync("test/system/__snapshots__/tools.json", "utf8")));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let sentinels: Server[] = [];
let children: ChildProcess[] = [];
let strayFds: number[] = [];
let strayPids: number[] = []; // selftests the tests started themselves, killed even when a test fails
afterEach(async () => {
  for (const pid of strayPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  strayPids = [];
  for (const fd of strayFds) closeSync(fd);
  strayFds = [];
  await Promise.all(
    children.map((p) => {
      if (p.exitCode !== null || p.signalCode !== null) return;
      const exited = new Promise((r) => p.once("exit", r));
      p.kill("SIGKILL");
      return exited;
    }),
  );
  children = [];
  for (const s of sentinels) await new Promise((r) => s.close(r));
  sentinels = [];
  vi.unstubAllEnvs();
  removeTempDirs();
});

/** A server that only counts the connections it gets. */
async function sentinel(listen: (s: Server, ready: () => void) => void) {
  const counter = { connections: 0, port: 0 };
  const s = createServer((socket) => (counter.connections++, socket.destroy()));
  sentinels.push(s);
  await new Promise<void>((ready) => listen(s, ready));
  const address = s.address();
  if (address && typeof address === "object") counter.port = (address as AddressInfo).port;
  return counter;
}

/**
 * A temporary home whose config.json leaves the native host on (the default), and a bridge port and
 * hub socket with a server listening on each, so a selftest that tried them would show.
 */
async function live() {
  const home = tempDir("mt-live-");
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\${basename(home)}` : join(home, "hub.sock");
  const tcp = await sentinel((s, ready) => s.listen(0, "127.0.0.1", ready));
  const hub = await sentinel((s, ready) => s.listen(socket, ready));
  const env = { ...process.env, TEAMS_MCP_HOME: home, TEAMS_MCP_PORT: String(tcp.port), TEAMS_MCP_HUB_SOCKET: socket, TEAMS_MCP_NO_UPDATE: "1" } as Record<string, string>;
  return { home, socket, tcp, hub, env };
}

/** An installed extension folder older than the built package's, which a normal start would update. */
function oldExtension(home: string) {
  const manifest = join(home, "extension", "manifest.json");
  mkdirSync(join(home, "extension"), { recursive: true });
  writeFileSync(manifest, JSON.stringify({ version: "0.0.1" }));
  const read = () => ({ text: readFileSync(manifest, "utf8"), mtime: statSync(manifest).mtimeMs });
  const before = read();
  return () => expect(read()).toEqual(before);
}

/** The built server's `selftest`, spoken to line by line. */
function selftest(env: Record<string, string>) {
  const p = spawn(process.execPath, ["dist/index.js", "selftest"], { env, stdio: ["pipe", "pipe", "ignore"] });
  children.push(p);
  let out = "";
  p.stdout!.on("data", (d) => (out += d));
  let id = 0;
  const write = (message: object) => p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const call = async (method: string, params: object = {}) => {
    const mine = ++id;
    write({ id: mine, method, params });
    const reply = () => out.split("\n").slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === mine);
    await until(() => reply() !== undefined, 20_000, `the answer to ${method}`);
    return reply().result;
  };
  const initialize = async () => {
    const result = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    write({ method: "notifications/initialized" });
    return result;
  };
  return { p, call, initialize };
}

describe("#304: selftest", { timeout: 60_000 }, () => {
  // A bridge that started would find the port taken and connect to its holder, so no connection means no bridge.
  it("#304: selftest answers initialize and tools/list, without the bridge or the extension folder", async () => {
    const { env, home, tcp, hub } = await live();
    const unchanged = oldExtension(home);
    const server = selftest(env);
    expect((await server.initialize()).serverInfo).toMatchObject({ name: "mcp-teams", version: VERSION });
    const names = (await server.call("tools/list")).tools.map((t: { name: string }) => t.name);
    expect(names.sort()).toEqual([...TOOLS].sort());
    await sleep(1_500);
    expect(tcp.connections).toBe(0);
    expect(hub.connections).toBe(0);
    unchanged();
  });

  it("#304: selftest exits 0 within 2 s of stdin closing", async () => {
    const { env } = await live();
    const server = selftest(env);
    await server.initialize();
    const exited = new Promise<number | null>((done) => server.p.once("exit", (code) => done(code)));
    const closedAt = Date.now();
    server.p.stdin!.end();
    expect(await Promise.race([exited, sleep(10_000).then(() => "still running" as const)])).toBe(0);
    expect(Date.now() - closedAt).toBeLessThan(2_000);
  });

  // Node cannot catch these signals on Windows: kill() there is TerminateProcess, so there is no handler to test.
  // On the unchanged code Node's default action ends the process (code null, signal "SIGTERM"): the handled,
  // clean exit is what the test asserts, as a server that closes its connections first.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it.skipIf(process.platform === "win32")(`#410: selftest exits 0, handled, within 3.5 s of ${signal}`, async () => {
      const { env } = await live();
      const server = selftest(env);
      await server.initialize();
      await server.call("tools/list"); // it is serving
      const exited = new Promise<[number | null, NodeJS.Signals | null]>((done) => server.p.once("exit", (code, sig) => done([code, sig])));
      const sentAt = Date.now();
      server.p.kill(signal);
      expect(await Promise.race([exited, sleep(10_000).then(() => "still running" as const)])).toEqual([0, null]);
      expect(Date.now() - sentAt).toBeLessThan(3_500);
    });
  }

  // The wrapper is the selftest's parent. Its stdin is a FIFO this test holds open (read and write) and the
  // selftest inherits it, so killing the wrapper does not close the selftest's stdin: only the parent watch can
  // end it. (A stdio "pipe" would not do: Node closes the test's end of it when the child exits.) No FIFOs on Windows.
  it.skipIf(process.platform === "win32")("#410: selftest exits when its parent is gone, with stdin still open", async () => {
    const { env } = await live();
    // As under an AI app, not under npx (then the grandparent is watched), and not handed a start parent.
    delete env.npm_command;
    delete env[START_PPID_ENV];
    const script = join(tempDir("mt-wrapper-"), "wrapper.cjs");
    writeFileSync(
      script,
      `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, [process.argv[2], "selftest"], { stdio: ["inherit", "pipe", "ignore"] });
console.log(child.pid);
child.stdout.pipe(process.stdout); // its answers, so the test sees when it serves
setInterval(() => {}, 1000);
`,
    );
    const fifo = join(dirname(script), "stdin");
    execFileSync("mkfifo", [fifo]);
    const held = openSync(fifo, "r+");
    strayFds.push(held);
    const wrapper = spawn(process.execPath, [script, resolve("dist/index.js")], { env, stdio: [held, "pipe", "ignore"] });
    children.push(wrapper);
    let out = "";
    wrapper.stdout!.on("data", (d) => (out += d));
    await until(() => out.includes("\n"), 10_000, "the selftest's pid");
    const pid = Number(out.trim());
    strayPids.push(pid);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until(alive, 5_000, "the selftest to be running");
    // Once it answers it is serving and its parent watch is armed (a wrapper killed before the selftest recorded
    // its parent would leave it under PID 1, with nothing to watch).
    writeSync(held, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } }) + "\n");
    await until(() => out.includes('"id":1'), 20_000, "the selftest's answer");
    const killed = new Promise((done) => wrapper.once("exit", done));
    wrapper.kill("SIGKILL");
    await killed;
    // The watch polls every 1.5 s.
    await until(() => !alive(), 6_000, "the selftest to end after its parent");
  });

  it("#304: launch.cjs selftest writes no health marker (it is not a server start)", async () => {
    const { env, home } = await live();
    const dir = packageDir(home, "0.26.1");
    fakeVersion(home, "0.26.1", { indexJs: "process.exit(0);\n" });
    const p = spawn(process.execPath, [resolve("dist/launch.cjs"), "selftest"], { env, stdio: "ignore" });
    children.push(p);
    expect(await new Promise((done) => p.once("exit", done))).toBe(0);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(home, "health"))).toBe(false);
  });
});

describe("#304: runSelftest", { timeout: 60_000 }, () => {
  /** This test process plays a live server: a selftest that inherited its env would show. */
  async function asLiveServer() {
    const l = await live();
    for (const k of SELFTEST_ENV) vi.stubEnv(k, l.env[k]);
    vi.stubEnv("TEAMS_MCP_NO_UPDATE", "");
    return l;
  }

  it("#304: runSelftest of the built package passes and touches no live bridge or folder", async () => {
    const { home, tcp, hub } = await asLiveServer();
    const unchanged = oldExtension(home);
    expect(await runSelftest(resolve("."))).toEqual({ ok: true, tools: TOOLS.length });
    expect(tcp.connections).toBe(0);
    expect(hub.connections).toBe(0);
    expect(existsSync(join(home, "config.json"))).toBe(false);
    unchanged();
  });

  it("#304: runSelftest isolates even a version without the selftest command", async () => {
    const { home, socket, tcp, hub } = await asLiveServer();
    // An older index.js: no selftest command, it starts its bridge with what it is given.
    const store = makeStore();
    fakeVersion(store, "0.20.0", {
      indexJs: `
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { TEAMS_MCP_HOME: home, TEAMS_MCP_PORT: port, TEAMS_MCP_HUB_SOCKET: socket, TEAMS_MCP_NO_UPDATE: noUpdate, TEAMS_MCP_LAUNCHED: launched } = process.env;
writeFileSync(join(__dirname, "seen.json"), JSON.stringify({ home, port, socket, noUpdate, launched }));
process.exit(0);
`,
    });
    vi.stubEnv("TEAMS_MCP_LAUNCHED", "0.19.0");
    const dir = packageDir(store, "0.20.0");
    expect((await runSelftest(dir, { timeoutMs: 20_000 })).ok).toBe(false);
    const seen = JSON.parse(readFileSync(join(dir, "dist", "seen.json"), "utf8"));
    // Port 0: a bridge started anyway takes a free port of its own.
    expect(seen.port).toBe("0");
    expect(seen.socket).not.toBe(socket);
    expect(seen.home).not.toBe(home);
    expect(seen.home.startsWith(tmpdir())).toBe(true);
    expect(seen.noUpdate).toBe("1");
    expect(seen.launched).toBeUndefined();
    expect(tcp.connections).toBe(0);
    expect(hub.connections).toBe(0);
    // The temporary home is removed afterwards.
    expect(existsSync(seen.home)).toBe(false);
  });

  it("#304: runSelftest gives up on a version that never answers, and reports its stderr", async () => {
    const store = makeStore();
    fakeVersion(store, "0.20.0", { indexJs: "process.stderr.write('stuck here'); setInterval(() => {}, 1000);\n" });
    const result = await runSelftest(packageDir(store, "0.20.0"), { timeoutMs: 3_000 });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("no answer within 3000 ms") });
    expect(!result.ok && result.error).toContain("stuck here");
  });

  it("#304: runSelftest never throws, even when its temporary home can't be removed (EBUSY)", async () => {
    const store = makeStore();
    fakeVersion(store, "0.20.0", { indexJs: "process.exit(0);\n" });
    const asked: string[] = [];
    const rm = (async (path: Parameters<typeof rmAsync>[0]) => {
      asked.push(String(path));
      throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    }) as typeof rmAsync;
    await expect(runSelftest(packageDir(store, "0.20.0"), { rm })).resolves.toMatchObject({ ok: false });
    expect(asked).toHaveLength(1);
    for (const home of asked) await rmAsync(home, { recursive: true, force: true });
  });

  it("#304: runSelftest removes its temporary home without blocking, and waits until it is gone", async () => {
    const store = makeStore();
    fakeVersion(store, "0.20.0", { indexJs: "process.exit(0);\n" });
    let removed = false;
    const rm = (async (...args: Parameters<typeof rmAsync>) => {
      await new Promise((r) => setImmediate(r));
      await rmAsync(...args);
      removed = true;
    }) as typeof rmAsync;
    await runSelftest(packageDir(store, "0.20.0"), { rm });
    expect(removed).toBe(true);
  });
});
