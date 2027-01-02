// The installer (#304, ADR 0002): puts a release into the launcher's store. npm installs it into
// versions/<v>.tmp, an isolated selftest checks it, and only then is it renamed to versions/<v>
// and made current, so a start never sees a half-installed version. It never touches the extension
// folder (ADR 0002 decision 7). When to update is autoupdate.ts's job; this file only knows how.
//
// Copied from mcp-newoutlook src/updater.ts (commit 91ddcfb), with its fixes. The selftest speaks
// MCP itself: the SDK's client is not a dependency of the published package. Outlook's
// seedFromRunningCopy is left out: setup fills the store through npm (ADR 0002 decision 8).
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from "node:fs";
import { readFile, rename as renameAsync, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix, resolve, win32 } from "node:path";
import type { SELFTEST_ENV } from "./config.js";
import {
  atomicWrite,
  badVersions,
  clearBad,
  compareVersions,
  installedVersions,
  isValidVersion,
  LAUNCHER_FILE,
  LAUNCHER_FORMAT,
  liveStarts,
  packageDir,
  type Pointer,
  readPointer,
  RETRIED,
  START_PPID_ENV,
  writePointer,
} from "./launch.cjs";

// The update lock lives in the launcher, whose rollback takes it too.
export { acquireLock, LOCK_STALE_MS } from "./launch.cjs";

/** This process's npm and selftest children, and the update/lock it holds: what abandonUpdate cleans up. */
const children = new Set<ChildProcess>();
const locks = new Set<() => void>();
let abandoned = false;
const ABANDONED = "the update was abandoned";

/** Whether abandonUpdate was called: nothing more is started, and what was cut off didn't fail. */
export const updateAbandoned = () => abandoned;

function track(child: ChildProcess): void {
  children.add(child);
  const gone = () => void children.delete(child);
  child.once("exit", gone).once("error", gone);
}

/** Has abandonUpdate release this lock too. Returns the release to call instead of it. */
export function releaseOnAbandon(release: () => void): () => void {
  locks.add(release);
  return () => {
    if (locks.delete(release)) release();
  };
}

/**
 * For a server that is ending: kills the npm (or selftest) it is running, then releases
 * update/lock. Left alone, npm would outlive the server, without the timeout that was the
 * server's, and the lock would keep every other server from checking until it went stale.
 * Synchronous, so it also works as a process "exit" handler. It can't run when the process is
 * killed outright or dies without "exit": SIGKILL, TerminateProcess, a signal with no handler, a
 * native crash or an out-of-memory kill.
 */
export function abandonUpdate(): void {
  abandoned = true;
  for (const child of children) child.kill("SIGKILL");
  children.clear();
  for (const release of locks) release();
  locks.clear();
}

process.on("exit", abandonUpdate);

/**
 * npm's own script, run with this Node (never npm.cmd: Windows refuses to spawn a .cmd without
 * a shell, and an AI app started from the GUI has no PATH). Next to node.exe on Windows, in
 * ../lib/node_modules on macOS and Linux. Homebrew's node is <prefix>/Cellar/<formula>/<v>/bin/node
 * (execPath is never the link in <prefix>/bin) and its npm is in <prefix>/lib/node_modules, the one
 * the user's own `npm` runs, with the builtin npmrc that names the prefix. Null when npm isn't
 * there: updates are then off.
 */
export function findNpmCli(execPath: string = process.execPath, exists: (path: string) => boolean = existsSync): string | null {
  // By the path's own shape, so that both cases can be checked on any platform.
  const path = execPath.includes("\\") ? win32 : posix;
  const dir = path.dirname(execPath);
  const candidates = [path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")];
  if (path.basename(path.resolve(dir, "../../..")) === "Cellar") candidates.push(path.join(dir, "../../../..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  return candidates.find((p) => exists(p)) ?? null;
}

/**
 * Whether this Node meets a release's engines.node. Only `>=X[.Y[.Z]]` is understood (what this
 * package has always declared); anything else counts as met, rather than pulling in semver.
 */
export function satisfiesEngines(range: string | undefined, nodeVersion: string = process.versions.node): boolean {
  const m = range?.trim().match(/^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!m) return true;
  return compareVersions(nodeVersion, [m[1], m[2] ?? "0", m[3] ?? "0"].join(".")) >= 0;
}

/** Throws the error an abandoned update ends with, for work that must not start once the lock is released. */
function throwIfAbandoned(): void {
  if (abandoned) throw new Error(ABANDONED);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Renames the finished install into place. Windows refuses while antivirus (or the search
 * indexer) has a file in the new folder open, so that is retried: 8 tries, waiting 250 ms
 * doubling up to 2 s (about 10 s in all). If it still fails, the caller leaves the .tmp folder
 * for the next attempt, which removes it and starts again.
 */
export async function renameWithRetry(from: string, to: string, opts: { tries?: number; delayMs?: number; rename?: typeof renameSync } = {}): Promise<void> {
  const { tries = 8, delayMs = 250, rename = renameSync } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (attempt >= tries || !RETRIED.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await sleep(Math.min(delayMs * 2 ** (attempt - 1), 2_000));
      // The session may have ended during the wait: the lock is released, so no more renames.
      throwIfAbandoned();
    }
  }
}

export type SelftestResult = { ok: true; tools: number } | { ok: false; error: string };

/** How long a selftested server gets to exit once its stdin closed, before it is killed. */
const SELFTEST_EXIT_MS = 2_000;

/**
 * Starts `node <args> ` and asks it for initialize and tools/list, one JSON-RPC message a line.
 * Resolves with the number of tools. The process is gone when this settles.
 */
async function askForTools(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<number> {
  const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  track(child);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()).once("error", () => resolve()));
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-500)));
  // A server that is gone already: its close says so.
  child.stdin.on("error", () => {});
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<number>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      child.on("error", reject);
      child.on("close", (code) => reject(new Error(`the server exited (code ${code}) before it answered`)));
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        const lines = (out + d).split("\n");
        out = lines.pop()!;
        for (const line of lines) {
          let reply: { id?: unknown; result?: { tools?: unknown }; error?: { message?: string } };
          try {
            reply = JSON.parse(line);
          } catch {
            continue;
          }
          if (reply.id !== 1 && reply.id !== 2) continue;
          if (!reply.result) reject(new Error(reply.error?.message ?? "an answer without a result"));
          else if (reply.id === 1) {
            send({ method: "notifications/initialized" });
            send({ id: 2, method: "tools/list", params: {} });
          } else if (Array.isArray(reply.result.tools)) resolve(reply.result.tools.length);
          else reject(new Error("tools/list answered without tools"));
        }
      });
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-teams-updater", version: "0" } } });
    });
  } catch (err) {
    throw new Error(`${(err as Error).message}${stderr.trim() ? `; stderr: ${stderr.trim()}` : ""}`);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), SELFTEST_EXIT_MS);
    await exited;
    clearTimeout(kill);
  }
}

/**
 * Checks a freshly installed package before anything can start it: `index.js selftest` must
 * answer initialize and tools/list. It runs isolated (SELFTEST_ENV in config.ts): a temporary
 * home, port 0 and an unused hub socket, so that even a version without the selftest command,
 * which starts its bridge instead, can't reach the user's hub or extension folder.
 * Never throws.
 */
export async function runSelftest(pkgDir: string, opts: { timeoutMs?: number; rm?: typeof rm } = {}): Promise<SelftestResult> {
  const { timeoutMs = 20_000 } = opts;
  // Short: a Unix socket path is limited to about 100 bytes.
  const home = mkdtempSync(join(tmpdir(), "mt-st-"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\${basename(home)}` : join(home, "hub.sock");
  // Without what says who started this server: the checked one was started by nobody's launcher.
  const { TEAMS_MCP_LAUNCHED: _, [START_PPID_ENV]: __, npm_command: ___, ...inherited } = process.env;
  const isolated: Record<(typeof SELFTEST_ENV)[number], string> = { TEAMS_MCP_HOME: home, TEAMS_MCP_PORT: "0", TEAMS_MCP_HUB_SOCKET: socket, TEAMS_MCP_NO_UPDATE: "1" };
  try {
    return { ok: true, tools: await askForTools([join(pkgDir, "dist", "index.js"), "selftest"], { ...inherited, ...isolated }, timeoutMs) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    // Retried on timers (the exiting child may still hold it); if still held (antivirus), a few KB are left in the temp folder.
    await (opts.rm ?? rm)(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

/**
 * Runs npm's own script with this Node, never through a shell. Rejects with the end of its stderr.
 * It runs in the store, never in the folder the server was started in: npm reads the .npmrc of the
 * project around its working folder, and a project's registry must not decide where this package
 * comes from. The store holds no package.json, node_modules or .npmrc of its own, so the user's
 * ~/.npmrc (registry, proxy) applies as before. A store inside a project still has that project
 * around it: latestVersion gives npm a --prefix inside the store, as the install has.
 * It gets this process's environment, without allow-scripts: npx before npm 11.20, and of 12.0.0, exports the one in
 * .npmrc, and npm 11.16 and later refuses it in the environment of an install with --prefix (EALLOWSCRIPTS). Nothing
 * is lost: the install has --ignore-scripts. npm reads the name in any case, and with "-" for "_".
 */
function npm(npmCli: string, args: string[], home: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (abandoned) return reject(new Error(ABANDONED));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_allow[-_]scripts$/i.test(k)));
    const child = execFile(process.execPath, [npmCli, ...args], { cwd: home, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`npm ${args[0]} failed: ${(String(stderr).trim() || err.message).slice(-500)}`));
      else resolve(String(stdout));
    });
    track(child);
  });
}

/** How long `npm view` may take before latestVersion gives up on it. */
export const LATEST_VERSION_TIMEOUT_MS = 30_000;

/**
 * The release npm's `latest` dist-tag names. Asked through npm, not fetch, so the user's .npmrc
 * registry and proxy apply, as they do to the install that follows.
 */
export async function latestVersion(npmCli: string, home: string, opts: { timeoutMs?: number } = {}): Promise<string> {
  // --prefix puts npm's project folder in <store>/versions (absolute: npm runs with the store as its cwd), so it never
  // walks up from the store into the .npmrc of a project the store may sit in (TEAMS_MCP_HOME). No --userconfig: the
  // prefix leaves the user's ~/.npmrc (or NPM_CONFIG_USERCONFIG) as npm itself resolves it, which is what must apply.
  const out = await npm(npmCli, ["view", "mcp-teams", "dist-tags.latest", "--json", "--prefix", join(resolve(home), "versions")], home, opts.timeoutMs ?? LATEST_VERSION_TIMEOUT_MS);
  let v: unknown;
  try {
    v = JSON.parse(out);
  } catch {
    v = undefined;
  }
  if (typeof v !== "string" || !/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`npm view: not a version: ${out.trim().slice(0, 100)}`);
  return v;
}

/** How long one npm install may take (a slow proxy, a cold cache). */
const INSTALL_TIMEOUT_MS = 5 * 60_000;

/**
 * The steps every way into the store shares: fill versions/<v>.tmp, check what is there, rename
 * it to versions/<v>. Leftovers of an interrupted attempt go first: a stale .tmp, and an
 * incomplete versions/<v> (never started, since it isn't valid), renamed to the .tmp name and
 * removed as prune does. On any failure it throws, and there is no versions/<v>; a rename that
 * still fails after its retries leaves the .tmp folder for the next attempt. The deletes don't
 * block (removeTree): this runs inside a server that keeps answering.
 */
async function stageVersion(home: string, v: string, fill: (tmp: string) => Promise<void> | void, selftest: typeof runSelftest): Promise<void> {
  const dest = join(home, "versions", v);
  const tmp = `${dest}.tmp`;
  // Nothing below may touch the store once the session ended: the lock is released, so these folders may be another server's.
  throwIfAbandoned();
  // An abandon during a removeTree below can't stop that delete (accepted, see removeTree): the check after it stops what follows.
  await removeTree(tmp);
  throwIfAbandoned();
  if (existsSync(dest)) {
    await renameWithRetry(dest, tmp);
    await removeTree(tmp);
    throwIfAbandoned();
  }
  try {
    await fill(tmp);
    // npm may have exited just before the session ended, its callback still to come: the lock is gone.
    throwIfAbandoned();
    await checkCandidate(join(tmp, "node_modules", "mcp-teams"), v, selftest);
  } catch (err) {
    // Not once abandoned: the lock is released, and another server may be filling this .tmp by now.
    if (!abandoned) await removeTree(tmp);
    throw err;
  }
  // The session may have ended during the selftest (which abandonUpdate cuts off, or which had just passed).
  throwIfAbandoned();
  await renameWithRetry(tmp, dest);
}

/**
 * Installs release v into versions/<v> through npm, into versions/<v>.tmp first, then the
 * check, the isolated selftest and the rename (stageVersion). An installed version is never
 * overwritten: servers may be running from it. It doesn't switch the pointer (switchTo) and
 * doesn't take the lock: the caller holds acquireLock around it.
 */
export async function installVersion(home: string, v: string, deps: { npmCli: string; selftest?: typeof runSelftest; npmArgs?: string[] }): Promise<void> {
  if (isValidVersion(home, v)) return;
  await stageVersion(
    home,
    v,
    async (tmp) => {
      throwIfAbandoned();
      mkdirSync(tmp, { recursive: true });
      await npm(deps.npmCli, ["install", "--prefix", resolve(tmp), `mcp-teams@${v}`, "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", ...(deps.npmArgs ?? [])], home, INSTALL_TIMEOUT_MS);
    },
    deps.selftest ?? runSelftest,
  );
}

interface PackageJson {
  version?: string;
  engines?: { node?: string };
}

const readPackageJson = (dir: string): PackageJson => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

/** Throws unless dir holds a complete package of version v that runs on this Node and passes the selftest. */
async function checkCandidate(dir: string, v: string, selftest: typeof runSelftest): Promise<void> {
  let pkg: PackageJson;
  try {
    pkg = readPackageJson(dir);
  } catch {
    throw new Error(`mcp-teams ${v}: no package.json in ${dir}`);
  }
  if (pkg.version !== v) throw new Error(`mcp-teams ${v}: version mismatch, got ${pkg.version}`);
  if (!existsSync(join(dir, "dist", "index.js"))) throw new Error(`mcp-teams ${v}: dist/index.js is missing`);
  if (!satisfiesEngines(pkg.engines?.node)) throw new Error(`mcp-teams ${v} needs Node ${pkg.engines?.node}, this is ${process.versions.node}`);
  const result = await selftest(dir);
  if (!result.ok) throw new Error(`mcp-teams ${v}: selftest failed: ${result.error}`);
}

/**
 * Makes installed version v the one the next start runs. Its launcher is installed first, so a
 * pointer in a newer format is never read by an older launcher; then the pointer, with the
 * version it replaces as previous (the rollback target). Both are atomic writes. Then the bad
 * marks go when v is newer than every bad version (switched).
 * Blocking (for the launcher, setup and rollback); a running server uses switchToAsync.
 */
export function switchTo(home: string, v: string): void {
  if (!isValidVersion(home, v)) throw new Error(notInstalled(home, v));
  atomicWrite(join(home, LAUNCHER_FILE), readFileSync(join(packageDir(home, v), "dist", LAUNCHER_FILE), "utf8"));
  writePointer(home, nextPointer(home, v));
  switched(home, v);
}

/** switchTo for a running server: the same writes, with the retries waiting on timers so MCP calls aren't held up. */
export async function switchToAsync(home: string, v: string): Promise<void> {
  if (!isValidVersion(home, v)) throw new Error(notInstalled(home, v));
  // Nothing is written once the session ended (abandonUpdate): the lock is released, so the store may be another server's.
  const launcher = await readFile(join(packageDir(home, v), "dist", LAUNCHER_FILE), "utf8");
  throwIfAbandoned();
  await atomicWriteAsync(join(home, LAUNCHER_FILE), launcher);
  throwIfAbandoned();
  await atomicWriteAsync(join(home, "current"), JSON.stringify(nextPointer(home, v)));
  // The pointer names v now, so its marks are settled even if the session ended just after the write.
  switched(home, v);
  throwIfAbandoned();
}

const notInstalled = (home: string, v: string) => `mcp-teams ${v} is not installed in ${join(home, "versions")}`;

/** The pointer to version v, with the version it replaces as previous; switching to the current one keeps previous. */
function nextPointer(home: string, v: string): Pointer {
  const old = readPointer(home);
  return { format: LAUNCHER_FORMAT, version: v, previous: old && old.version !== v ? old.version : (old?.previous ?? null) };
}

/**
 * What both switches do once the pointer names v: a release newer than every bad version
 * replaces them, so their marks (and failed starts) are cleared, and each gets three new tries
 * should it ever be the fallback again. Only after the pointer is written: cleared before, a
 * start in between could pick a bad version the pointer still names.
 */
function switched(home: string, v: string): void {
  const bad = badVersions(home);
  if (bad.length > 0 && compareVersions(v, bad[0]) > 0) clearBad(home);
}

/**
 * launch.cjs's atomicWrite for a running server: a temp file next to path, then a rename,
 * retried (up to 5 times) while Windows refuses it, with the waits on timers so that the
 * server keeps answering in between.
 */
export async function atomicWriteAsync(path: string, text: string, deps: { rename?: typeof renameAsync } = {}): Promise<void> {
  const rename = deps.rename ?? renameAsync;
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  for (let attempt = 0; ; attempt++) {
    try {
      // In the try, so a write cut short (e.g. a full disk) also removes its temp file.
      if (attempt === 0) await writeFile(tmp, text);
      // Before every rename, a retry's too: once the session ended the lock is released and path may be another server's.
      throwIfAbandoned();
      await rename(tmp, path);
      return;
    } catch (err) {
      if (attempt >= 5 || !RETRIED.has((err as NodeJS.ErrnoException).code ?? "")) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
      await sleep(50 * (attempt + 1));
    }
  }
}

/**
 * Removes the installed versions older than both the current one and the previous one (the
 * rollback target), and returns them. Never the current or previous version, nor one a live
 * process was started from (liveStarts: its marker, still starting or past initialize), nor one
 * isInUse names; a marker whose process is gone protects nothing. Without a pointer, or without
 * a previous version, nothing is removed. Each folder is first renamed to <v>.tmp, which no start ever picks, so a
 * start never sees one half-deleted; a folder that can't be renamed (in use) is kept. The
 * deletes don't block (removeTree), so a running server keeps answering meanwhile.
 */
export async function prune(home: string, isInUse: (v: string) => boolean = () => false): Promise<string[]> {
  const pointer = readPointer(home);
  if (!pointer?.previous) return [];
  const floor = compareVersions(pointer.previous, pointer.version) < 0 ? pointer.previous : pointer.version;
  const removed: string[] = [];
  const kept = (v: string) => compareVersions(v, floor) >= 0 || isInUse(v) || liveStarts(home, v);
  for (const v of installedVersions(home)) {
    // Nothing is looked at or renamed once the session ended: the lock is released, so the store may be another server's.
    throwIfAbandoned();
    if (kept(v)) continue;
    const dir = join(home, "versions", v);
    const doomed = `${dir}.tmp`;
    try {
      await removeTree(doomed, 0);
      // Again right before the rename, in the same tick: a start of v may have begun during the await.
      if (kept(v)) continue;
      throwIfAbandoned();
      renameSync(dir, doomed);
    } catch {
      // The check's own throw ends the prune; any other failure keeps just this version.
      throwIfAbandoned();
      continue;
    }
    removed.push(v);
    // Accepted (#304): no throwIfAbandoned from here on, though the lock may be released by now. v is already
    // renamed out of versions/, so no start can pick it, and it is below the pointer's floor, so the background
    // update (the only caller of installVersion, and only for a release newer than the pointer and the running
    // version, autoupdate.ts) cannot claim its <v>.tmp or its health folders. What is left is deleting what is
    // already v's own. Stopping here would only leave a .tmp and dead markers behind.
    // Its health goes with it: get_version would list it as bad, and its dead markers would pile up.
    for (const kind of ["bad", "ok", "starting", "running"]) await removeTree(join(home, "health", kind, v), 0).catch(() => {});
    try {
      await removeTree(doomed);
    } catch {
      // left as <v>.tmp: never started, and removed by the next install of v
    }
  }
  return removed;
}

/**
 * Deletes a folder tree, if there is one, without blocking: fs/promises' rm, whose retries
 * (while Windows reports a file busy) wait on timers. A link inside, a junction too, is
 * removed, never followed.
 */
// Accepted (#304): fs.rm has no abort signal. A delete that is running when the session ends (abandonUpdate)
// runs on through the drain window, and may remove files another server, holding the lock now, just wrote into
// the same .tmp. That server's own checks (checkCandidate, selftest) then fail its install, which is retried
// later: in practice a failed install, not a bad one. A half-deleted .tmp is removed again at the start of the
// next install. stageVersion checks throwIfAbandoned right after the two removeTrees before the fill (the
// catch cleanup has none: it rethrows right after).
const removeTree = (path: string, maxRetries = 3) => rm(path, { recursive: true, force: true, maxRetries });
