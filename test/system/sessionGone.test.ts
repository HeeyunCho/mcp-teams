// #234 (found as mcp-newoutlook #288), with the built server (dist/): a server whose session is gone ends within
// 5 s however it went (its parent exited, its stdin closed, its stdout broke, a signal), and
// server.log says which. Before, orphans kept running under PID 1 and ignored SIGTERM.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parentFromProcStat, processExists } from "../../src/lifecycle.js";
import { procPpid } from "../helpers/procPpid.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { until } from "../helpers/timing.js";

requireBuild(); // #305: says to build first when dist/ is missing

/** As in drain.test.ts: a cold start can take about 5 s on a busy Windows box. */
const LISTEN_MS = 15_000;
const LISTENING = /bridge listening on ws:\/\/127\.0\.0\.1:\d+/;
/** How long the holder of a server's stdin runs: past a test's timeout, so it never outlives a run by much. */
const HOLDER_MS = 40_000;

const dirs: string[] = [];
const procs: ChildProcess[] = [];
const pids: number[] = [];
/** Files a server's PID is written to, read at cleanup: a test that fails early still ends it. */
const pidFiles: string[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("SIGKILL");
  for (const f of pidFiles.splice(0)) if (existsSync(f)) pids.push(Number(readFileSync(f, "utf8")));
  for (const pid of pids.splice(0)) if (pid > 0 && processExists(pid)) process.kill(pid, "SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A config folder whose port is 0, and its server.log's exit line once there is one. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), "mt-gone-"));
  dirs.push(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ token: "tok", port: 0, nativeHost: false }));
  const log = join(dir, "server.log");
  const exit = () => (existsSync(log) ? (readFileSync(log, "utf8").split("\n").find((l) => / exit /.test(l)) ?? null) : null);
  // Not under npx unless a test says so: running the tests through npx or npm sets npm_command.
  const { npm_command: _, ...env } = process.env;
  return { env: { ...env, TEAMS_MCP_HOME: dir } as Record<string, string>, exit };
}

/**
 * The server, with its stdin, stdout and stderr piped to this test, once it answers a ping: it then
 * takes MCP calls and has its signal handlers.
 */
async function startServer(env: Record<string, string>) {
  const p = spawn(process.execPath, ["dist/index.js"], { env, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  let stderr = "";
  let stdout = "";
  p.stderr!.on("data", (d) => (stderr += d));
  p.stdout!.on("data", (d) => (stdout += d));
  await until(() => LISTENING.test(stderr), LISTEN_MS, "the server to listen");
  p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }) + "\n");
  await until(() => /"id":0/.test(stdout), 5_000, "the server to answer a ping");
  return { p, stderr: () => stderr };
}

/**
 * A stand-in for the AI app (the client, which the test kills): it starts the server, directly or
 * through a stand-in for `npm exec` (which sets npm_command=exec, as npx does) that ends when its
 * child does. A second child of the client, the holder, holds the write end of the server's stdin,
 * so the server never sees EOF there (not on Windows, where that handle isn't kept). The holder ends
 * by itself after HOLDER_MS, and every PID is recorded as soon as it is known, so a failed test
 * leaves nothing running. The server's stderr goes to a file: the client's pipe breaks when it is
 * killed. With `underSubreaper` (Linux, #391) the client is started by a Python helper that has made itself
 * a child subreaper (PR_SET_CHILD_SUBREAPER), so what the client leaves behind is adopted by the helper
 * and not by PID 1; `helper` and `clientPid` are then their PIDs.
 */
async function underClient(env: Record<string, string>, throughNpmExec: boolean, underSubreaper = false) {
  const dir = mkdtempSync(join(tmpdir(), "mt-gone-chain-"));
  dirs.push(dir);
  const errFile = join(dir, "stderr.txt");
  const pidFile = join(dir, "server.pid");
  const server = JSON.stringify(resolve("dist/index.js"));
  const wrapper = `
    const c = require("node:child_process").spawn(process.execPath, [${server}], { stdio: "inherit", env: { ...process.env, npm_command: "exec" } });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    c.on("exit", (code) => process.exit(code ?? 1));
  `;
  const client = `
    const { spawn } = require("node:child_process");
    const errFd = require("node:fs").openSync(${JSON.stringify(errFile)}, "a");
    const c = spawn(process.execPath, ${throughNpmExec ? `["-e", ${JSON.stringify(wrapper)}]` : `[${server}]`}, { stdio: ["pipe", "ignore", errFd] });
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${HOLDER_MS})"], { stdio: ["ignore", "ignore", "ignore", c.stdin] });
    process.stderr.write("child=" + c.pid + " holder=" + holder.pid + "\\n");
  `;
  pidFiles.push(pidFile);
  const p = underSubreaper
    ? spawn("python3", ["-c", SUBREAPER_HELPER, process.execPath, client], { env, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(process.execPath, ["-e", client], { env, stdio: ["ignore", "ignore", "pipe"] });
  procs.push(p);
  let stderr = "";
  let helperStdout = ""; // #399: the helper's stdout, kept from the start for a timeout's message
  p.stdout?.on("data", (d) => (helperStdout += d));
  p.stderr!.on("data", (d) => {
    stderr += d;
    const known = /child=(\d+) holder=(\d+)/.exec(stderr);
    if (known && !pids.includes(Number(known[2]))) pids.push(Number(known[1]), Number(known[2]));
    const who = /helper=(\d+) client=(\d+)/.exec(stderr);
    if (who && !pids.includes(Number(who[2]))) pids.push(Number(who[2]));
  });
  const serverErr = () => (existsSync(errFile) ? readFileSync(errFile, "utf8") : "");
  await until(() => LISTENING.test(serverErr()) && /holder=\d+/.test(stderr) && (!underSubreaper || /helper=\d+/.test(stderr)), LISTEN_MS, "the server to listen");
  const [, child, holder] = /child=(\d+) holder=(\d+)/.exec(stderr)!.map(Number);
  const serverPid = throughNpmExec ? Number(readFileSync(pidFile, "utf8")) : child;
  const [, helper, clientPid] = /helper=(\d+) client=(\d+)/.exec(stderr)?.map(Number) ?? [];
  return { client: p, server: serverPid, holder, wrapper: throughNpmExec ? child : undefined, serverErr, helper, clientPid, helperOutput: () => `stdout: ${helperStdout || "(empty)"}\nstderr: ${stderr || "(empty)"}` };
}

/**
 * Linux, #391: makes itself a child subreaper (prctl PR_SET_CHILD_SUBREAPER = 36), starts the client (argv:
 * node, then the client's code) as its child, reports `helper=<pid> client=<pid>` on stderr and stays for
 * HOLDER_MS, so an orphan of the client is adopted by it and not by PID 1. If prctl fails it says so and exits 3.
 */
const SUBREAPER_HELPER = `
import ctypes, os, subprocess, sys, time
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:
    sys.stderr.write("prctl-failed errno=%d\\n" % ctypes.get_errno()); sys.exit(3)
p = subprocess.Popen([sys.argv[1], "-e", sys.argv[2]])
sys.stderr.write("helper=%d client=%d\\n" % (os.getpid(), p.pid)); sys.stderr.flush()
time.sleep(${HOLDER_MS / 1000})
`;

/** Whether python3 can set PR_SET_CHILD_SUBREAPER here: an assumption nobody had run when this test was written. */
function subreaperSupport(): string | null {
  if (process.platform !== "linux") return "not Linux";
  const r = spawnSync("python3", ["-c", "import ctypes,sys; sys.exit(0 if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0 else 3)"], { encoding: "utf8" });
  if (r.error) return `python3 is not available (${r.error.message})`;
  return r.status === 0 ? null : `prctl(PR_SET_CHILD_SUBREAPER) failed here (exit ${r.status}) ${r.stderr ?? ""}`.trim();
}

/**
 * Runs an until() and, when it times out, adds what shows why: the processes' state (`ps`), the
 * server's stderr and the tail of its server.log, which a bare timeout message doesn't have.
 */
async function untilWithContext(cond: () => boolean, ms: number, what: string, pids: number[], serverErr: () => string, home: string, extra: () => string = () => "") {
  try {
    await until(cond, ms, what);
  } catch (e) {
    const ps = spawnSync("ps", ["-o", "pid,ppid,stat,args", "-p", pids.join(",")], { encoding: "utf8" });
    const log = join(home, "server.log");
    const tail = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-30).join("\n") : "(no server.log)";
    const more = `\n--- ps -o pid,ppid,stat,args -p ${pids.join(",")}\n${ps.stdout ?? ""}${ps.stderr ?? ""}\n--- server stderr\n${serverErr()}\n--- server.log tail\n${tail}${extra()}`;
    throw Object.assign(new Error(`${(e as Error).message}${more}`), { cause: e });
  }
}

/** #399: waits until server.log says the ancestor poll has this start value (needs TEAMS_MCP_DEBUG_ANCESTOR=1). */
async function untilStartLearned(home: string, start: number, pids: number[], serverErr: () => string) {
  const log = join(home, "server.log");
  const learned = new RegExp(`ancestor-start .*start=${start}\\b`);
  await untilWithContext(() => existsSync(log) && learned.test(readFileSync(log, "utf8")), 5_000, "the server to learn its start value", pids, serverErr, home);
}

const exited = (p: ChildProcess) =>
  new Promise<{ code: number | null; signal: string | null }>((r) =>
    p.exitCode !== null || p.signalCode !== null ? r({ code: p.exitCode, signal: p.signalCode }) : p.once("exit", (code, signal) => r({ code, signal })),
  );

describe("#234: a server whose session is gone", { timeout: LISTEN_MS + 15_000 }, () => {
  it("is gone within 5 s once its parent exits, though its stdin stays open", async () => {
    const { env, exit } = home();
    const { client, server, holder } = await underClient(env, false);
    const t0 = Date.now();
    client.kill("SIGKILL");
    await until(() => !processExists(server), 5_000, "the orphaned server to exit");
    expect(Date.now() - t0).toBeLessThan(5_000);
    // On Windows libuv puts a child in a job object that is killed with its parent, so the server
    // ends with the client (no orphan, and no exit line of its own): that it is gone is the check.
    if (process.platform === "win32") return;
    expect(processExists(holder)).toBe(true); // its stdin never closed
    await until(() => exit() !== null, 2_000, "the exit in server.log");
    expect(exit()).toMatch(/ reason=parent-gone code=0$/);
  });

  // Under `npx -y mcp-teams@latest`, npm exec sits between the AI app and the server, and outlives
  // a killed AI app under PID 1 with the server still under it. (Windows doesn't reparent: there the
  // parent's PID going away is what counts.)
  it.skipIf(process.platform === "win32")("is gone within 5 s once the AI app above npm exec is killed, though npm exec still runs", async () => {
    const { env: baseEnv, exit } = home();
    const env: Record<string, string> = { ...baseEnv, TEAMS_MCP_DEBUG_ANCESTOR: "1" };
    const { client, server, holder, wrapper, serverErr } = await underClient(env, true);
    // #399: kill the client only once the server has learned its start value (the client's PID). Killed
    // earlier, the server's startup lookup can already see PID 1 as npm exec's parent, which arms nothing.
    await untilStartLearned(env.TEAMS_MCP_HOME, client.pid!, [server, wrapper!], serverErr);
    const t0 = Date.now();
    client.kill("SIGKILL");
    await untilWithContext(() => !processExists(server), 5_000, "the server under the orphaned npm exec to exit", [server, wrapper!], serverErr, env.TEAMS_MCP_HOME);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(processExists(holder)).toBe(true); // its stdin never closed
    await until(() => exit() !== null, 2_000, "the exit in server.log");
    expect(exit()).toMatch(/ reason=parent-gone code=0$/);
    await until(() => !processExists(wrapper!), 2_000, "npm exec to exit after its child");
  });

  // #391: the orphaned npm exec is adopted by a subreaper (systemd --user, tini that isn't PID 1), whose PID is
  // above 1, not by PID 1. The helper process stands in for it.
  it.skipIf(process.platform !== "linux")("is gone within 5 s once npm exec is adopted by a subreaper instead of PID 1 (#391)", async (ctx) => {
    const why = subreaperSupport();
    if (why) ctx.skip(`cannot make a child subreaper: ${why}`);
    const { env: baseEnv, exit } = home();
    // #399: asks the server for the ancestor poll's debug lines, so a timeout's server.log tail shows them.
    const env: Record<string, string> = { ...baseEnv, TEAMS_MCP_DEBUG_ANCESTOR: "1" };
    const { server, holder, wrapper, serverErr, helper, clientPid, helperOutput } = await underClient(env, true, true);
    const ppidOf = (pid: number) => parentFromProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    expect(ppidOf(wrapper!)).toBe(clientPid);
    const ppidAtKill = procPpid(wrapper!); // #399: for the failure message
    // #399: kill the client only once the server has learned its start value (the client's PID, logged as
    // `ancestor-start start=<pid>` with the debug flag). Killed earlier, the server's startup lookup can
    // already see the helper as npm exec's parent: that start value is the subreaper itself, an orphan the
    // poll accepts missing (#387, #391), and the run then times out (CI, 2026-12-15, Node 20: 5209 ms).
    await untilStartLearned(env.TEAMS_MCP_HOME, clientPid, [server, wrapper!, helper], serverErr);
    const t0 = Date.now();
    process.kill(clientPid, "SIGKILL");
    // npm exec is adopted by the helper, not by PID 1: that is what this test is for.
    let adopter: number | null = null;
    await until(() => ((adopter = ppidOf(wrapper!)) !== clientPid), 2_000, "npm exec to be reparented");
    expect(adopter).toBe(helper);
    expect(adopter).not.toBe(1);
    await untilWithContext(() => !processExists(server), 5_000, "the server under the subreaped npm exec to exit", [server, wrapper!, helper], serverErr, env.TEAMS_MCP_HOME, () =>
      `\n--- subreaper helper pid=${helper} client pid=${clientPid}; its output\n${helperOutput()}\n--- wrapper ${wrapper} ppid from /proc: at the kill ${ppidAtKill}, now ${procPpid(wrapper!)}`,
    );
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(processExists(holder)).toBe(true); // its stdin never closed
    await until(() => exit() !== null, 2_000, "the exit in server.log");
    expect(exit()).toMatch(/ reason=parent-gone code=0$/);
  });

  it("is gone within 5 s once its stdin closes", async () => {
    const { env, exit } = home();
    const { p } = await startServer(env);
    const t0 = Date.now();
    p.stdin!.end();
    expect((await exited(p)).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(exit()).toMatch(/ reason=stdin-closed code=0$/);
  });

  it("exits once its stdout breaks, instead of logging every failed write as an uncaught exception", async () => {
    const { env, exit } = home();
    const { p, stderr } = await startServer(env);
    p.stdout!.destroy();
    // A request the server answers on stdout, which now fails with EPIPE.
    const t0 = Date.now();
    for (let id = 1; id <= 20; id++) p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n");
    expect((await exited(p)).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(stderr()).not.toMatch(/uncaught exception/);
    expect(exit()).toMatch(/ reason=stdout-closed code=0$/);
  });
});

// Windows has no SIGTERM or SIGHUP to catch: kill() there ends the process outright.
describe.skipIf(process.platform === "win32")("#234: a signal", { timeout: LISTEN_MS + 15_000 }, () => {
  it.each(["SIGTERM", "SIGHUP", "SIGINT"] as const)("%s exits with 0 within 5 s and says so in server.log", async (signal) => {
    const { env, exit } = home();
    const { p } = await startServer(env);
    const t0 = Date.now();
    p.kill(signal);
    expect(await exited(p)).toEqual({ code: 0, signal: null });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(exit()).toMatch(new RegExp(` reason=${signal} code=0$`));
  });
});
