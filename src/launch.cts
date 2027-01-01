// The launcher (#304, ADR 0002). `<node> <home>/launch.cjs` (a copy of dist/launch.cjs) starts the
// version the `current` pointer names, from versions/<v>/node_modules/mcp-teams, without touching
// the network.
//
// Copied from mcp-newoutlook src/launch.cts (commit 91ddcfb), with its fixes: clock skew for locks
// and health markers, dead starts dated ahead, and the parent pid read before the server loads.
// rollback (ADR 0002 decision 5) is here too: `launch.cjs rollback [v]`.
//
// CommonJS with Node built-ins only: it sits alone in the store and must run on Node 20. The
// .cjs name keeps it CommonJS even when a parent folder's package.json says "type": "module"
// (Node looks that up in every parent, and a home folder can have one). The server imports the
// store functions from here too.
//
// It runs the version in this same process (import(), not spawn): an AI app on Windows ends a
// server by killing its pid, which would orphan a child still holding the stdio handles and,
// as the hub, the bridge port.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** The layout of the store and the pointer this launcher understands. */
export const LAUNCHER_FORMAT = 1;

/** The launcher's file name in the store, the one registered in the AI apps. */
export const LAUNCHER_FILE = "launch.cjs";

/** The `current` file: the version to start and the one before it (for rollback). */
export interface Pointer {
  format: number;
  version: string;
  previous: string | null;
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;

/** Where version v of the package is installed. */
export function packageDir(home: string, v: string): string {
  return join(home, "versions", v, "node_modules", "mcp-teams");
}

/** True when v is an x.y.z version whose install is complete (its package.json agrees, dist/index.js exists). */
export function isValidVersion(home: string, v: string): boolean {
  if (!VERSION_RE.test(v)) return false;
  const dir = packageDir(home, v);
  try {
    if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version !== v) return false;
  } catch {
    return false;
  }
  return existsSync(join(dir, "dist", "index.js"));
}

/** Compares x.y.z versions: negative when a is older than b, 0 when equal, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The complete installed versions, newest first. An install in progress (<v>.tmp) is never one. */
export function installedVersions(home: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(home, "versions"));
  } catch {
    return [];
  }
  return names.filter((v) => !v.endsWith(".tmp") && isValidVersion(home, v)).sort((a, b) => compareVersions(b, a));
}

/**
 * The `current` pointer, or null when it is missing or unusable (e.g. cut short), or written by
 * a newer launcher in a format this one doesn't know.
 */
export function readPointer(home: string): Pointer | null {
  try {
    const p = JSON.parse(readFileSync(join(home, "current"), "utf8"));
    if (typeof p !== "object" || p === null || typeof p.version !== "string") return null;
    if (!(Number(p.format) <= LAUNCHER_FORMAT)) return null;
    return { format: Number(p.format), version: p.version, previous: typeof p.previous === "string" ? p.previous : null };
  } catch {
    return null;
  }
}

/** The rename errors worth retrying on Windows: the file or folder is open elsewhere for a moment. */
export const RETRIED = new Set(["EPERM", "EBUSY", "EACCES"]);
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Replaces path with text so that a reader sees either the old file or the new one, never a
 * part: a temp file next to it, then a rename. Windows refuses the rename while antivirus or
 * another start has the file open, so that is retried (up to 5 times).
 * The waits between tries block (up to 750 ms in all): fine for the launcher, setup or a
 * rollback, not for a running server, which uses atomicWriteAsync (updater.ts).
 */
export function atomicWrite(path: string, text: string, deps: { rename?: typeof renameSync } = {}): void {
  const rename = deps.rename ?? renameSync;
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  for (let attempt = 0; ; attempt++) {
    try {
      // In the try, so a write cut short (e.g. a full disk) also removes its temp file.
      if (attempt === 0) writeFileSync(tmp, text);
      rename(tmp, path);
      return;
    } catch (err) {
      if (attempt >= 5 || !RETRIED.has((err as NodeJS.ErrnoException).code ?? "")) {
        try {
          unlinkSync(tmp);
        } catch {
          // already gone
        }
        throw err;
      }
      sleepSync(50 * (attempt + 1));
    }
  }
}

export function writePointer(home: string, p: Pointer): void {
  atomicWrite(join(home, "current"), JSON.stringify(p));
}

// Health (#304). A version that never records a good start is set aside. A client that sends
// initialize counts once it sends notifications/initialized; a 2026-07-28 client, which sends no
// initialize, on the first successful reply other than the server/discover one (a session that only
// got that probe and ends cleanly forgets its starting marker). ADR 0002 decision 3; src/index.ts.
// The server can't report that itself (it swallows uncaught errors and stays alive), so the
// launcher writes health/starting/<v>/<pid> before it imports v, and the server, in this same
// process, moves it to health/running/<v>/<pid> and writes health/ok/<v> at the good start. A
// starting marker whose process is gone is a failed start.

/** After this many failed starts in a row, a version is set aside (health/bad/<v>) while another one is left. */
export const MAX_FAILED_STARTS = 3;

/**
 * A start younger than this is never counted as failed, even when its process is gone: the
 * copies an AI app spawns together must not count against each other while one is switching.
 * The env is for tests only (0 or unset means 120 s).
 */
export const START_GRACE_MS = Number(process.env.TEAMS_MCP_START_GRACE_MS) || 120_000;

const healthDir = (home: string, kind: "starting" | "running" | "ok" | "bad") => join(home, "health", kind);

/** True while a process with this pid exists (EPERM: it does, but isn't ours to signal). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The markers in health/<kind>/<v>, as pid and file. */
function markers(home: string, kind: "starting" | "running", v: string): { pid: number; file: string }[] {
  const dir = join(healthDir(home, kind), v);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => /^\d+$/.test(n)).map((n) => ({ pid: Number(n), file: join(dir, n) }));
}

/**
 * When a marker was written: the first number in it, or its age on disk when that isn't a time.
 * Now when it is gone (removed while being read): never a start old enough to count as failed.
 */
function markerTime(file: string): number {
  try {
    const time = Number(readFileSync(file, "utf8").split(/\s+/)[0]);
    return Number.isFinite(time) && time > 0 ? time : statSync(file).mtimeMs;
  } catch {
    return Date.now();
  }
}

/** A marker left by a process of another pid namespace, or by a build that wrote none, is judged by its age. */
export const FOREIGN_MARKER_MAX_AGE_MS = 24 * 3600 * 1000;

/** The pid namespace a marker names: all of its text after the time (a host name may hold spaces), or null in the old format (a plain time) or when it is gone. */
function markerNamespace(file: string): string | null {
  try {
    const ns = readFileSync(file, "utf8").trim().replace(/^\S+\s*/, "").trim();
    return ns === "" ? null : ns;
  } catch {
    return null;
  }
}

/**
 * Whether the process of a health marker still runs. Its pid means something only in the pid
 * namespace that wrote it: from the same one it is asked of alive; from another (WSL and Windows
 * may share one home), or from a build that wrote none, nobody here can tell, so it counts as
 * alive until it is older than FOREIGN_MARKER_MAX_AGE_MS. A marker dated more than that ahead
 * can't come from a clock that is merely a little off (a WSL clock after a sleep): it was written
 * under a wrong clock, and waiting until the date plus a day would keep a failed start from
 * counting, so it counts as gone. A marker up to a day ahead stays trusted, the safe direction.
 */
function markerAlive(m: { pid: number; file: string }, alive: (pid: number) => boolean, namespace: string, now: number): boolean {
  if (markerNamespace(m.file) === namespace) return alive(m.pid);
  const age = now - markerTime(m.file);
  return age < FOREIGN_MARKER_MAX_AGE_MS && age > -FOREIGN_MARKER_MAX_AGE_MS;
}

/** When v last recorded a good start (health/ok/<v>), or 0 when it never has. */
function okTime(home: string, v: string): number {
  const file = join(healthDir(home, "ok"), v);
  return existsSync(file) ? markerTime(file) : 0;
}

/** What a starting or running marker holds: the time and the pid namespace of the process that writes it. */
const markerText = (): string => `${Date.now()} ${pidNamespace()}`;

/** Notes that this process is starting version v. */
export function recordStart(home: string, v: string, pid: number = process.pid): void {
  const dir = join(healthDir(home, "starting"), v);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, String(pid)), markerText());
}

/** Takes back this process's starting marker: its start says nothing about v, neither good nor failed. */
export function forgetStart(home: string, v: string, pid: number = process.pid): void {
  rmSync(join(healthDir(home, "starting"), v, String(pid)), { force: true });
}

/**
 * Notes a good start of this process, started from version v: health/ok/<v>, and
 * its starting marker becomes a running one (which keeps prune away from v while it runs). The
 * failed starts of v before it are forgotten, and so are the running markers of processes that
 * are gone, of any version.
 */
export function recordOk(
  home: string,
  v: string,
  pid: number = process.pid,
  alive: (pid: number) => boolean = pidAlive,
  namespace: string = pidNamespace(),
  now: number = Date.now(),
): void {
  mkdirSync(healthDir(home, "ok"), { recursive: true });
  writeFileSync(join(healthDir(home, "ok"), v), String(Date.now()));
  const running = join(healthDir(home, "running"), v);
  mkdirSync(running, { recursive: true });
  try {
    renameSync(join(healthDir(home, "starting"), v, String(pid)), join(running, String(pid)));
  } catch {
    writeFileSync(join(running, String(pid)), markerText());
  }
  const gone = markers(home, "starting", v);
  let versions: string[];
  try {
    versions = readdirSync(healthDir(home, "running"));
  } catch {
    versions = [];
  }
  for (const r of versions) gone.push(...markers(home, "running", r));
  for (const m of gone) if (m.pid !== pid && !markerAlive(m, alive, namespace, now)) rmSync(m.file, { force: true });
}

/**
 * Notes that this process runs version v, without a start to judge: the native host, which never
 * records a good start. It keeps prune away from v while the host runs. keepRunningFresh writes the
 * marker again with it, for the host and for a server past its good start.
 */
export function recordRunning(home: string, v: string, pid: number = process.pid): void {
  const dir = join(healthDir(home, "running"), v);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, String(pid)), markerText());
}

/**
 * How often a running process rewrites its running marker (#432): far more often than
 * FOREIGN_MARKER_MAX_AGE_MS, and often enough that after a sleep, when every marker looks old, it
 * is soon right again. The env is for tests only (0 or unset means 10 minutes).
 */
export const MARKER_REFRESH_MS = Number(process.env.TEAMS_MCP_MARKER_REFRESH_MS) || 10 * 60_000;

/**
 * Keeps this process's running marker of version v fresh, now and every MARKER_REFRESH_MS, so
 * that another pid namespace, which can judge it only by its age, doesn't take this process for
 * gone while it runs (#432). The server calls it at its good start, the native host as it starts.
 * A starting marker is left alone: its time is when the start began, which failedStarts compares
 * with the last good start. Writes nothing once v is no longer installed. The timer never keeps the
 * process alive.
 */
export function keepRunningFresh(home: string, v: string): NodeJS.Timeout {
  const refresh = () => {
    try {
      if (existsSync(packageDir(home, v))) recordRunning(home, v);
    } catch {
      // read-only or full store: the next one tries again
    }
  };
  refresh();
  return setInterval(refresh, MARKER_REFRESH_MS).unref();
}

/** True while a process started from version v runs (starting, or past its good start). */
export function liveStarts(
  home: string,
  v: string,
  alive: (pid: number) => boolean = pidAlive,
  namespace: string = pidNamespace(),
  now: number = Date.now(),
): boolean {
  return [...markers(home, "starting", v), ...markers(home, "running", v)].some((m) => markerAlive(m, alive, namespace, now));
}

/**
 * The starts of v that failed: their process is gone, they began more than START_GRACE_MS
 * ago (or are dated further than that ahead), and after v last recorded a good start. The copies
 * an AI app spawned together with one that answered, and then killed while they were still
 * starting, were never failures of v.
 */
export function failedStarts(
  home: string,
  v: string,
  now: number = Date.now(),
  alive: (pid: number) => boolean = pidAlive,
  namespace: string = pidNamespace(),
): number {
  const ok = okTime(home, v);
  return markers(home, "starting", v).filter((m) => {
    if (markerAlive(m, alive, namespace, now)) return false;
    const time = markerTime(m.file);
    return afterOk(time, ok, now) && !justBegun(time, now);
  }).length;
}

/**
 * Whether a start at time came after v's last good start, at ok. By the times, except
 * when ok is dated more than START_GRACE_MS ahead (written while the clock was wrong): a start
 * dated before that, under the clock as it is now, was written since the clock was put right,
 * so after ok; otherwise no failure would count until the clock reached ok. A start dated far
 * ahead too was written under the same wrong clock, and is ordered by the times as usual.
 */
function afterOk(time: number, ok: number, now: number): boolean {
  if (ok - now > START_GRACE_MS && time - now <= START_GRACE_MS) return true;
  return time > ok;
}

/**
 * Whether a start that began at time may still be one that just began: within START_GRACE_MS
 * of now, either way. A few seconds ahead is a copy that began after now was read; further
 * ahead can't come from a correct clock (it was written while the clock was wrong, or before
 * it was set back), so a dead start dated there failed rather than waiting until that date.
 */
function justBegun(time: number, now: number): boolean {
  return Math.abs(now - time) <= START_GRACE_MS;
}

/** True when version v has been set aside (health/bad/<v>). */
export function isBad(home: string, v: string): boolean {
  return existsSync(join(healthDir(home, "bad"), v));
}

/** The versions set aside, newest first. */
export function badVersions(home: string): string[] {
  try {
    return readdirSync(healthDir(home, "bad"))
      .filter((v) => VERSION_RE.test(v))
      .sort((a, b) => compareVersions(b, a));
  } catch {
    return [];
  }
}

export function markBad(home: string, v: string): void {
  mkdirSync(healthDir(home, "bad"), { recursive: true });
  writeFileSync(join(healthDir(home, "bad"), v), String(Date.now()));
}

/**
 * Takes version v (or every version) off the bad list, and forgets its failed starts, so it
 * gets three new tries rather than being set aside again at its next start.
 */
export function clearBad(
  home: string,
  v?: string,
  alive: (pid: number) => boolean = pidAlive,
  namespace: string = pidNamespace(),
  now: number = Date.now(),
): void {
  for (const b of v === undefined ? badVersions(home) : [v]) {
    rmSync(join(healthDir(home, "bad"), b), { force: true });
    for (const m of markers(home, "starting", b)) if (!markerAlive(m, alive, namespace, now)) rmSync(m.file, { force: true });
  }
}

export type RollbackResult = { ok: true; from: string; to: string; note?: string } | { ok: false; error: string };

/**
 * Rollback (ADR 0002 decision 5). Under the update lock, marks the current version bad and points
 * `current` at v, else the pointer's previous, else the newest good version below the current one.
 * Changes nothing when there is no such version, v is not installed or is the current one, or
 * another update holds the lock. A v that is marked bad is allowed (it was named on purpose): its
 * mark is cleared, or the launcher would skip it, and the result carries a note. The launcher file
 * itself is not rewritten: the running one is the newest and the format does not change.
 * Order: the pointer first, then the target's mark is cleared and the old version marked bad (as
 * switched in updater.ts). Never throws: a store that cannot be written comes back as a refusal.
 */
export function rollback(home: string, requested?: string): RollbackResult {
  let release: (() => void) | null;
  try {
    release = acquireLock(home);
  } catch (err) {
    return { ok: false, error: `cannot take the update lock: ${(err as Error).message}` };
  }
  if (!release) return { ok: false, error: "another update or rollback is in progress; try again in a moment" };
  try {
    // The version that would start now: the pointer's, or the one the launcher falls back to.
    const from = chooseVersion(home)?.version;
    if (!from) return { ok: false, error: `nothing installed in ${join(home, "versions")}` };
    let target: string | undefined;
    if (requested !== undefined) {
      if (!isValidVersion(home, requested)) return { ok: false, error: `${requested} is not an installed version (installed: ${installedVersions(home).join(", ") || "none"})` };
      if (requested === from) return { ok: false, error: `${requested} is already the current version` };
      target = requested;
    } else {
      const previous = readPointer(home)?.previous;
      if (previous && compareVersions(previous, from) < 0 && isValidVersion(home, previous) && !isBad(home, previous)) target = previous;
      else target = installedVersions(home).find((v) => compareVersions(v, from) < 0 && !isBad(home, v));
      if (!target) return { ok: false, error: `nothing to roll back to from ${from}: no previous or older good version is installed` };
    }
    const wasBad = isBad(home, target);
    // The pointer first (as switched in updater.ts): a failed write leaves no mark behind.
    writePointer(home, { format: LAUNCHER_FORMAT, version: target, previous: from });
    const notes: string[] = [];
    if (wasBad) {
      clearBad(home, target);
      notes.push(`${target} was marked bad; the mark is cleared`);
    }
    try {
      markBad(home, from);
    } catch (err) {
      notes.push(`could not mark ${from} bad: ${(err as Error).message}`);
    }
    return { ok: true, from, to: target, ...(notes.length ? { note: notes.join("; ") } : {}) };
  } catch (err) {
    return { ok: false, error: `could not roll back, nothing was changed or only part: ${(err as Error).message}` };
  } finally {
    release();
  }
}

/** The rollback command: prints the outcome with out, returns the exit code (0 done, 1 refused). */
export function rollbackCommand(args: string[], home: string, out: (text: string) => void): number {
  if (args.length > 1) {
    out("mcp-teams: usage: rollback [version]\n");
    return 1;
  }
  const result = rollback(home, args[0]);
  if (!result.ok) {
    out(`mcp-teams: ${result.error}\n`);
    return 1;
  }
  const marked = result.note?.includes("could not mark") ? "" : ` (${result.from} is marked bad)`;
  out(`mcp-teams: rolled back ${result.from} -> ${result.to}${marked}${result.note ? `; ${result.note}` : ""}\n`);
  return 0;
}

type Resolved = { version: string; source: "current" | "fallback" };

/**
 * What resolveVersion picks, without writing anything: the version, and the ones it sets aside
 * on the way. In order, the pointer's version, then the others newest first; a bad one is
 * skipped, and one with MAX_FAILED_STARTS failed starts becomes bad while another good one is
 * left. When every version is bad, the newest runs anyway.
 */
export function chooseVersion(home: string): (Resolved & { setAside: string[] }) | null {
  const installed = installedVersions(home);
  if (installed.length === 0) return null;
  const pointer = readPointer(home)?.version;
  const order = pointer && installed.includes(pointer) ? [pointer, ...installed.filter((v) => v !== pointer)] : installed;
  const good = order.filter((v) => !isBad(home, v));
  const setAside: string[] = [];
  for (const v of good) {
    const others = good.filter((o) => o !== v && !setAside.includes(o));
    if (others.length > 0 && failedStarts(home, v) >= MAX_FAILED_STARTS) {
      setAside.push(v);
      continue;
    }
    return { version: v, source: v === pointer ? "current" : "fallback", setAside };
  }
  return { version: installed[0], source: installed[0] === pointer ? "current" : "fallback", setAside };
}

/**
 * What this home's entry would start now (ADR 0002 decision 6), without writing anything; null when
 * nothing is installed. The one answer behind get_version's restartNeeded, the tool-error hint and,
 * with a later slice, the native host's version switch.
 */
export function nextStart(home: string): string | null {
  return chooseVersion(home)?.version ?? null;
}

/**
 * The version to start: the pointer's when it is installed, complete and not bad, else the
 * newest one that is. A version that failed to start MAX_FAILED_STARTS times in a row is marked
 * bad here, unless it is the last good one. The pointer itself is left alone.
 */
export function resolveVersion(home: string): Resolved | null {
  const chosen = chooseVersion(home);
  if (!chosen) return null;
  for (const v of chosen.setAside) {
    try {
      markBad(home, v);
    } catch {
      // read-only store: the next start counts again
    }
    process.stderr.write(`mcp-teams: ${v} failed to start ${MAX_FAILED_STARTS} times in a row; starting ${chosen.version} instead\n`);
  }
  return { version: chosen.version, source: chosen.source };
}

/** A lock this old belongs to a process that died while installing: it is broken. */
export const LOCK_STALE_MS = 10 * 60_000;

/**
 * Takes update/lock, so that of the servers that reach the update check at the same moment
 * exactly one installs. Returns the function that releases it, or null when another process
 * holds it. A lock older than LOCK_STALE_MS, or dated more than that ahead (by the time in it,
 * or by its age on disk when it can't be read), is broken. So is, on Windows, one whose owner is
 * gone: a killed server runs no handler to release it, and Windows ended its npm with it (libuv
 * puts a child in a job object that closes with its parent). On macOS and Linux such an npm runs
 * on, maybe still writing versions/<v>.tmp, so there only age breaks the lock.
 *
 * The lock text is {pid, time, ns}. ns names the pid namespace of the owner (pidNamespace()): Windows
 * and WSL may share one home, and a pid from the other side means nothing here. "Owner gone" is
 * judged only for a lock whose ns equals ours; one with another ns, or none (written before ns
 * existed), is foreign, and only age breaks it. opts.namespace overrides ours, for tests.
 *
 * Several servers may find the same stale lock. If each deleted it, a late one would delete the
 * fresh lock an earlier one had just made. Moving the lock aside to look at it has the same
 * gap: while a fresh lock is away, a third server can create its own. So breaking is itself
 * exclusive (lock.break, created with "wx"): the one breaker reads the lock again and replaces
 * it only if it still holds the stale text it saw. The others give up for this round.
 */
export function acquireLock(home: string, now: number = Date.now(), opts: { childrenEndWithOwner?: boolean; namespace?: string } = {}): (() => void) | null {
  const { childrenEndWithOwner = process.platform === "win32", namespace = pidNamespace() } = opts;
  const file = join(home, "update", "lock");
  mkdirSync(dirname(file), { recursive: true });
  const text = JSON.stringify({ pid: process.pid, time: now, ns: namespace });
  const release = () => {
    // Only our own: after ours was broken as stale, the file may be someone else's.
    try {
      if (readFileSync(file, "utf8") === text) unlinkSync(file);
    } catch {
      // already gone
    }
  };
  if (createLock(file, text)) return release;
  const seen = readLock(file);
  if (seen === null || !(lockStale(seen.time, now) || (childrenEndWithOwner && ownerGone(seen.text, namespace)))) return null;
  const breaker = `${file}.break`;
  if (!createLock(breaker, text)) {
    // Left by a server that died while breaking (it takes microseconds): removed for the next round.
    // Also when dated far ahead (written while the clock was wrong), or it would block breaking
    // until then. Only past LOCK_STALE_MS ahead: a breaker a little ahead (a clock set back during
    // a break, a file server's clock) may be at work, and a second breaker would race it.
    const age = Date.now() - statMtime(breaker);
    if (age > BREAK_STALE_MS || -age > LOCK_STALE_MS) rmSync(breaker, { force: true });
    return null;
  }
  try {
    const current = readLock(file);
    if (current && current.text !== seen.text) return null; // someone else's fresh lock
    rmSync(file, { force: true });
    return createLock(file, text) ? release : null;
  } finally {
    rmSync(breaker, { force: true });
  }
}

/**
 * Whether a lock taken at time is broken: older than LOCK_STALE_MS, or dated more than
 * LOCK_STALE_MS ahead. A lock lives seconds to minutes, so a time further ahead than the
 * longest a live lock is trusted can't come from a correct clock (it was written while the
 * clock was wrong, or before it was set back): it is broken rather than waited on until that
 * date. The allowance is the same 10 minutes, not more: a clock set back by more than that is
 * as likely to have outlived its owner as an old lock is.
 */
function lockStale(time: number, now: number): boolean {
  return Math.abs(now - time) > LOCK_STALE_MS;
}

/**
 * Whether the lock's text names a process of this pid namespace that no longer exists; false when
 * it names none, and when it was written from another namespace (or by a version that wrote none):
 * its pid means nothing here.
 */
function ownerGone(text: string, namespace: string): boolean {
  try {
    const { pid, ns } = JSON.parse(text);
    return ns === namespace && Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
  } catch {
    return false;
  }
}

let ownNamespace: string | undefined;

/**
 * Names the pid namespace this process lives in, computed once: the platform plus, on Linux, the
 * link of /proc/self/ns/pid (WSL and a container differ from the host there), else the host name.
 * Two processes that share a home but not this value (Windows and WSL on one home) cannot tell
 * whether the other's pid is alive.
 */
export function pidNamespace(): string {
  if (ownNamespace === undefined) {
    let id: string;
    try {
      id = readlinkSync("/proc/self/ns/pid");
    } catch {
      id = hostname();
    }
    ownNamespace = `${process.platform}:${id}`;
  }
  return ownNamespace;
}

/** A lock.break older than this was left by a server that died while breaking a stale lock. */
const BREAK_STALE_MS = 10_000;

/** When file was last written; now when it is gone. */
const statMtime = (file: string) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return Date.now();
  }
};

/** Creates the lock file holding text; false when one exists. */
function createLock(file: string, text: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** A lock file's text and time (its age on disk when the time can't be read), or null when it is gone. */
function readLock(file: string): { text: string; time: number } | null {
  try {
    const text = readFileSync(file, "utf8");
    let time: unknown;
    try {
      time = JSON.parse(text).time;
    } catch {
      time = undefined;
    }
    return { text, time: typeof time === "number" ? time : statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * The commands of dist/index.js that end without serving MCP; anything else starts the server.
 * src/index.ts handles exactly these (a unit test holds the two together).
 */
export const SERVER_COMMANDS = new Set(["token", "version", "--version", "setup", "reload-extension", "selftest", "rollback"]);

/**
 * The env var that hands the server the parent's pid as this launcher read it, before loading
 * the server (mcp-newoutlook #288): a parent that dies while the import() below is still loading the
 * server's module graph would otherwise leave the server with PID 1 as its parent, never noticed as
 * gone. The server takes it out of its env (lifecycle.ts, takeStartPpid).
 */
export const START_PPID_ENV = "TEAMS_MCP_START_PPID";

/**
 * Starts the resolved version: `hub <args>` runs its dist/hub.js (the native-messaging host),
 * anything else its dist/index.js with all of argv. Both read process.argv[2] when they load,
 * so argv is rewritten to look as if that file had been started directly.
 */
export async function main(argv: string[], home: string = process.env.TEAMS_MCP_HOME ?? __dirname): Promise<void> {
  // First thing, before any await: see START_PPID_ENV.
  const startPpid = process.ppid;
  // Before resolving: the version to leave may be the one that cannot start.
  if (argv[0] === "rollback") process.exit(rollbackCommand(argv.slice(1), home, (text) => process.stdout.write(text)));
  const found = resolveVersion(home);
  if (!found) {
    process.stderr.write(`mcp-teams: nothing installed in ${join(home, "versions")}. Run: npx -y mcp-teams@latest setup\n`);
    process.exit(1);
  }
  const hub = argv[0] === "hub";
  const entry = join(packageDir(home, found.version), "dist", hub ? "hub.js" : "index.js");
  // Only a server start can fail as one: the host and the commands never record a good start.
  try {
    if (hub) recordRunning(home, found.version);
    else if (!SERVER_COMMANDS.has(argv[0] ?? "")) recordStart(home, found.version);
  } catch {
    // read-only store: the start goes on without a health check
  }
  process.env.TEAMS_MCP_LAUNCHED = found.version;
  // The server's CONFIG_DIR is this store too, so its health markers land where this launcher reads them.
  process.env.TEAMS_MCP_HOME ??= home;
  if (!hub) process.env[START_PPID_ENV] = String(startPpid);
  process.argv = [process.execPath, entry, ...(hub ? argv.slice(1) : argv)];
  await import(pathToFileURL(entry).href);
}

// Only when run as the launcher; the server imports this file for the store functions. The
// typeof check is for tests, where vitest loads this file as ESM and there is no require.
if (typeof require !== "undefined" && require.main === module) {
  main(process.argv.slice(2), process.env.TEAMS_MCP_HOME ?? __dirname).catch((err) => {
    process.stderr.write(`mcp-teams: could not start: ${(err as Error)?.stack ?? err}\n`);
    process.exit(1);
  });
}
