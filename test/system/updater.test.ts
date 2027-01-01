// New for Teams (Outlook has no such test).
// #304: the background update, end to end. The built launch.cjs starts the repository as the
// current version; after its good start the server asks npm (a fake, see helpers/fakeNpmPreload.mjs),
// installs the newer "release" (a copy of the build under another version), selftests it for real,
// and switches the pointer. Every home is temporary; nothing reaches a registry.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { acquireLock, LAUNCHER_FILE, LAUNCHER_FORMAT, packageDir, pidAlive, readPointer, writePointer } from "../../src/launch.cjs";
import { makeStore, removeTempDirs, seedRealVersion, tempDir } from "../helpers/launcherStore.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { until } from "../helpers/timing.js";

requireBuild(); // #305

const RELEASE = "999.0.0";
/** How long the check (5 s after the good start), the fake install and the real selftest may take. */
const UPDATE_MS = 90_000;

/**
 * The fake npm: `view` answers RELEASE; `install --prefix <p> mcp-teams@<v>` copies the built
 * package there as version <v>, with the repository's node_modules linked in. Calls go to calls.json.
 */
const FAKE_NPM = `
const { appendFileSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "calls.json"), JSON.stringify(args) + "\\n");
if (process.env.MT_FAKE_NPM_HANG === args[0]) { if (args[0] === "install") mkdirSync(args[args.indexOf("--prefix") + 1], { recursive: true }); writeFileSync(join(__dirname, "hung-pid"), String(process.pid)); setInterval(() => {}, 1000); return; }
if (args[0] === "view") { writeFileSync(join(__dirname, "view-cwd"), process.cwd()); console.log(JSON.stringify(${JSON.stringify(RELEASE)})); process.exit(0); }
const prefix = args[args.indexOf("--prefix") + 1];
const v = args.find((a) => a.startsWith("mcp-teams@")).slice("mcp-teams@".length);
const root = process.env.MT_FAKE_NPM_ROOT;
const dir = join(prefix, "node_modules", "mcp-teams");
for (const entry of ["package.json", "dist", "extension", "skills"]) cpSync(join(root, entry), join(dir, entry), { recursive: true });
for (const file of ["package.json", join("dist", "build.json")]) {
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: v }));
}
symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
`;

let clients: Client[] = [];
const servers: ChildProcess[] = [];
const sockets: WebSocket[] = [];
let links: string[] = [];
/** Fake npms that hang: killed after each test, should the server have left one behind. */
const hungPids = new Set<number>();
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) server.kill("SIGKILL");
  for (const c of clients) await c.close().catch(() => {});
  clients = [];
  for (const pid of hungPids) if (pidAlive(pid)) process.kill(pid, "SIGKILL");
  hungPids.clear();
  // The links into the repository first: each link itself, never what it points to.
  for (const link of links.splice(0)) {
    if (!existsSync(link)) continue;
    if (process.platform === "win32") rmdirSync(link);
    else unlinkSync(link);
  }
  removeTempDirs();
});

function setup() {
  const home = makeStore();
  const running = seedRealVersion(home);
  writePointer(home, { format: LAUNCHER_FORMAT, version: running, previous: null });
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: "tok", port: 0, nativeHost: false }));
  const npm = tempDir("mt-npm-");
  writeFileSync(join(npm, "npm-cli.cjs"), FAKE_NPM);
  writeFileSync(join(npm, "calls.json"), "");
  links.push(join(packageDir(home, RELEASE), "node_modules"), join(packageDir(home, `${RELEASE}.tmp`), "node_modules"));
  const { npm_command: _, TEAMS_MCP_NO_UPDATE: __, TEAMS_MCP_LAUNCHED: ___, ...inherited } = process.env;
  const env = {
    ...inherited,
    TEAMS_MCP_HOME: home,
    TEAMS_MCP_HUB_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\${home.replace(/[^A-Za-z0-9]/g, "-")}` : join(home, "hub.sock"),
    MT_FAKE_NPM: join(npm, "npm-cli.cjs"),
    MT_FAKE_NPM_ROOT: resolve("."),
    // Should the fake ever be bypassed, the real npm has nowhere to go.
    npm_config_registry: "http://127.0.0.1:9/",
  } as Record<string, string>;
  const calls = () => readFileSync(join(npm, "calls.json"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
    // Where an AI app starts a server: a project with its own registry, which the check must not read.
  const project = tempDir("mt-project-");
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(project, ".npmrc"), "registry=http://project.invalid/\n");
  const viewCwd = () => readFileSync(join(npm, "view-cwd"), "utf8");
    /** The pid of the fake npm that hangs (MT_FAKE_NPM_HANG), or null before it began. */
  const hung = () => {
    const file = join(npm, "hung-pid");
    const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    if (pid) hungPids.add(pid);
    return pid || null;
  };
  return { home, running, env, calls, project, viewCwd, hung };
}

async function connect(launcher: string, env: Record<string, string>, cwd?: string) {
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  const preload = pathToFileURL(resolve("test/helpers/fakeNpmPreload.mjs")).href;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", preload, launcher], env, cwd, stderr: "ignore" }), { timeout: 30_000 });
  return client;
}

const version = async (client: Client) => {
  const r = (await client.callTool({ name: "get_version", arguments: {} })) as { content: { text: string }[] };
  return JSON.parse(r.content[0].text);
};

describe("#304: the background update", { timeout: 150_000 }, () => {
  it("#304: a launcher-started server installs a newer release, which the next start runs", async () => {
    const { home, running, env, calls, project, viewCwd } = setup();
    const client = await connect(resolve("dist/launch.cjs"), env, project);
    expect((await version(client)).updates).toBe("on");
    await until(() => readPointer(home)?.version === RELEASE, UPDATE_MS, "the pointer to name the release");
    expect(readPointer(home)?.previous).toBe(running);
    expect(calls().map((c) => c[0])).toEqual(["view", "install"]);
    expect(viewCwd()).toBe(realpathSync(home));
    expect(calls()[1]).toEqual(["install", "--prefix", join(home, "versions", `${RELEASE}.tmp`), `mcp-teams@${RELEASE}`, "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"]);
    expect(existsSync(join(home, "versions", `${RELEASE}.tmp`))).toBe(false);
    // Neither the check nor the selftest made an extension folder (ADR 0002 decision 7).
    expect(existsSync(join(home, "extension"))).toBe(false);
    // The running server keeps its version; the launcher the release brought starts the new one.
    expect((await version(client)).server).toBe(running);
    expect(statSync(join(home, LAUNCHER_FILE)).isFile()).toBe(true);
    const next = await connect(join(home, LAUNCHER_FILE), { ...env, TEAMS_MCP_NO_UPDATE: "1" });
    expect(next.getServerVersion()?.version).toBe(RELEASE);
    expect((await version(next)).updates).toBe("TEAMS_MCP_NO_UPDATE");
  });
});

// A server that exits takes its npm along: left alone, npm would run on without its timeout, and
// update/lock would keep every other server from checking until it went stale.
describe("#304: a server that exits during an update", { timeout: 90_000 }, () => {
  /** A launcher-started server whose npm hangs in `step`, with update/lock held. */
  async function hangingIn(step: "view" | "install") {
    const s = setup();
    const client = await connect(resolve("dist/launch.cjs"), { ...s.env, MT_FAKE_NPM_HANG: step });
    await version(client);
    await until(() => s.hung() !== null, 30_000, `npm ${step} to start`);
    expect(existsSync(join(s.home, "update", "lock"))).toBe(true);
    const server = (client.transport as StdioClientTransport).pid!;
    return { ...s, client, server, npmPid: s.hung()! };
  }

  /** Neither npm nor the lock is left, and the cut-off check doesn't count as a failed one. */
  async function nothingLeft({ home, server, npmPid }: { home: string; server: number; npmPid: number }) {
    await until(() => !pidAlive(server), 15_000, "the server to exit");
    await until(() => !pidAlive(npmPid), 5_000, "npm to be gone");
    expect(existsSync(join(home, "update", "lock"))).toBe(false);
    expect(existsSync(join(home, "update", "state.json"))).toBe(false);
  }

  it.each(["view", "install"] as const)("the session ends during npm %s", async (step) => {
    const s = await hangingIn(step);
    await s.client.close();
    await nothingLeft(s);
  });

  // The hub stays for other sessions' running calls (#112), and may be killed outright before it is
  // done: npm and the lock go when the session does, not only at exit.
  it("the session ends while the hub still runs another session's call", async () => {
    const { home, running, env, hung } = setup();
    const hubEnv = { ...env, TEAMS_MCP_DRAIN_MS: "20000", MT_FAKE_NPM_HANG: "install" };
    const preload = pathToFileURL(resolve("test/helpers/fakeNpmPreload.mjs")).href;
    const hub = spawn(process.execPath, ["--import", preload, resolve("dist/launch.cjs")], { env: hubEnv, stdio: ["pipe", "pipe", "pipe"] });
    servers.push(hub);
    let log = "";
    hub.stderr.on("data", (d) => (log += d));
    hub.stdout.resume();
    const send = (message: object) => hub.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    send({ method: "notifications/initialized" });
    await until(() => /bridge listening on ws:\/\/127\.0\.0\.1:\d+/.test(log), 30_000, "the hub to listen");
    const port = /bridge listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(log)![1];

    // An extension that never answers the read, so the peer's call stays in flight.
    let reading = false;
    const ext = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "chrome-extension://fake" });
    sockets.push(ext);
    ext.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "challenge") ext.send(JSON.stringify({ type: "hello", token: "tok", version: running, browser: "Chrome" }));
      if (msg.method === "status") ext.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { extensionVersion: running, teamsTabs: 1 } }));
      if (msg.method === "readMessages") reading = true;
    });
    const peer = await connect(resolve("dist/launch.cjs"), { ...env, TEAMS_MCP_PORT: port, TEAMS_MCP_NO_UPDATE: "1" });
    await until(async () => (await version(peer)).role === "peer", 15_000, "the peer to join the hub");
    await until(() => hung() !== null, 30_000, "npm install to start");
    void peer.callTool({ name: "read_messages", arguments: { conversation: "19:contoso-launch@thread.v2" } }).catch(() => {});
    await until(() => reading, 15_000, "the call to reach the extension");

    hub.stdin.end();
    await until(() => !pidAlive(hung()!), 5_000, "npm to be gone");
    await until(() => !existsSync(join(home, "update", "lock")), 5_000, "the lock to be released");
    expect(hub.exitCode).toBeNull();
    // The cut-off check counts no failure, and leaves its .tmp: another server may be filling it by now.
    await new Promise((r) => setTimeout(r, 500));
    expect(existsSync(join(home, "update", "state.json"))).toBe(false);
    expect(existsSync(join(home, "versions", `${RELEASE}.tmp`))).toBe(true);
  });

  // Windows has no SIGTERM to send: there it is the hard kill below.
  it.skipIf(process.platform === "win32")("SIGTERM during npm install", async () => {
    const s = await hangingIn("install");
    process.kill(s.server, "SIGTERM");
    await nothingLeft(s);
  });

  // TerminateProcess runs no handler. Windows ends the child with its parent (libuv's job object),
  // and the lock of a dead owner is taken over at once.
  it.runIf(process.platform === "win32")("the server is killed during npm install (Windows)", async () => {
    const { home, server, npmPid } = await hangingIn("install");
    process.kill(server, "SIGKILL");
    await until(() => !pidAlive(npmPid), 5_000, "npm to be gone");
    const release = acquireLock(home);
    expect(release).toBeTypeOf("function");
    release!();
  });
});
