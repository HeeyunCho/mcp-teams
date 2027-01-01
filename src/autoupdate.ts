// When to update (#304, ADR 0002 decision 4). A server the launcher started asks npm for the latest release
// after its good start (ADR 0002 decision 3; never before: startup never waits on the network), at most
// every 12 h, and longer after failures. A newer release is installed and switched to in the
// background and runs from the next start. How to install is updater.ts's job.
//
// Copied from mcp-newoutlook src/autoupdate.ts (commit 91ddcfb), with its fixes. Its updateStatus
// also reports the next start and the bad versions; here restartNeeded covers the next start.
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { BUILD_DIR, type Config } from "./config.js";
import { compareVersions, isBad, isValidVersion, LAUNCHER_FILE, readPointer } from "./launch.cjs";
import { acquireLock, atomicWriteAsync, findNpmCli, installVersion, latestVersion, prune, releaseOnAbandon, switchToAsync, updateAbandoned } from "./updater.js";

/** How often the registry is asked, when the last check went well. */
export const UPDATE_INTERVAL_MS = 12 * 3_600_000;

/** update/state.json: when the registry was last asked, and how that went. */
export interface UpdateState {
  lastCheckAt: number | null;
  nextCheckAt: number;
  failures: number;
  lastError: string | null;
  latest: string | null;
}

const stateFile = (home: string) => join(home, "update", "state.json");

/** The stored state; a fresh one (check now) when it is missing or unreadable. */
function readState(home: string): UpdateState {
  const fresh: UpdateState = { lastCheckAt: null, nextCheckAt: 0, failures: 0, lastError: null, latest: null };
  try {
    const s = JSON.parse(readFileSync(stateFile(home), "utf8"));
    if (typeof s !== "object" || s === null) return fresh;
    return {
      lastCheckAt: typeof s.lastCheckAt === "number" ? s.lastCheckAt : null,
      nextCheckAt: typeof s.nextCheckAt === "number" ? s.nextCheckAt : 0,
      failures: typeof s.failures === "number" ? s.failures : 0,
      lastError: typeof s.lastError === "string" ? s.lastError : null,
      latest: typeof s.latest === "string" ? s.latest : null,
    };
  } catch {
    return fresh;
  }
}

/** What of the config says whether to update; autoUpdate left out is on. */
type UpdateConfig = Partial<Pick<Config, "autoUpdate">>;

export type CheckResult = "throttled" | "locked" | "up-to-date" | "installed" | "failed" | "abandoned";

/**
 * One background check: asks npm for the latest release and, when it is newer than both this
 * server and the pointer, installs it (unless it is there already), switches to it and prunes.
 * The running server keeps its version; the next start runs the new one. Throttled by
 * update/state.json, and done by one server at a time (the lock is held around the install
 * and the switch). Never throws: a failure is counted in the state, which backs off, and
 * logged on stderr, never on stdout (the MCP channel).
 */
export async function checkForUpdate(
  home: string,
  running: string,
  deps: {
    npmCli: string;
    now?: () => number;
    latestVersion?: (npmCli: string, home: string) => Promise<string>;
    installVersion?: (home: string, v: string, deps: { npmCli: string }) => Promise<void>;
    switchTo?: (home: string, v: string) => Promise<void> | void;
    prune?: (home: string, isInUse: (v: string) => boolean) => Promise<string[]>;
    acquireLock?: typeof acquireLock;
  },
): Promise<CheckResult> {
  const now = deps.now ?? Date.now;
  let release: (() => void) | null = null;
  let state = readState(home);
  try {
    if (updateAbandoned()) return "abandoned";
    if (throttled(state, now())) return "throttled";
    release = (deps.acquireLock ?? acquireLock)(home, now());
    if (!release) return "locked";
    release = releaseOnAbandon(release);
    // Again under the lock: another server may have just finished a check, and its state is the one to keep.
    state = readState(home);
    if (throttled(state, now())) return "throttled";
    const latest = await (deps.latestVersion ?? latestVersion)(deps.npmCli, home);
    const pointer = readPointer(home)?.version;
    const newest = pointer && compareVersions(pointer, running) > 0 ? pointer : running;
    let result: CheckResult = "up-to-date";
    // A release set aside (it failed to start, or was rolled back from) waits for a newer one.
    if (compareVersions(latest, newest) > 0 && !isBad(home, latest)) {
      if (!isValidVersion(home, latest)) await (deps.installVersion ?? installVersion)(home, latest, { npmCli: deps.npmCli });
      // Not once abandoned: the lock is released, and the store may be another server's by now.
      if (updateAbandoned()) return "abandoned";
      // Clears the bad marks too, when latest is newer than all of them (as switchTo does).
      await (deps.switchTo ?? switchToAsync)(home, latest);
      if (updateAbandoned()) return "abandoned";
      // Never this server's own version: once another session has switched, it can be older than
      // both current and previous. prune also skips every version a live process was started
      // from (its start marker), so other sessions' versions are kept as well.
      const removed = await (deps.prune ?? prune)(home, (v) => v === running);
      console.error(`[mcp-teams ${running}] installed ${latest}; it runs from the next start${removed.length ? ` (removed ${removed.join(", ")})` : ""}`);
      result = "installed";
    }
    if (updateAbandoned()) return "abandoned";
    const done = now();
    await writeState(home, { lastCheckAt: done, nextCheckAt: nextCheckAfter(0, done), failures: 0, lastError: null, latest });
    return result;
  } catch (err) {
    // The server is ending and cut the check off itself (abandonUpdate): the next one asks at once.
    if (updateAbandoned()) return "abandoned";
    const message = (err as Error)?.message ?? String(err);
    console.error(`[mcp-teams ${running}] update check failed: ${message}`);
    const failures = state.failures + 1;
    const done = now();
    await writeState(home, { ...state, lastCheckAt: done, nextCheckAt: nextCheckAfter(failures, done), failures, lastError: message.slice(0, 200) }).catch(() => {});
    return "failed";
  } finally {
    release?.();
  }
}

/**
 * Whether it is too early to ask again. A nextCheckAt further ahead than the longest backoff
 * can't come from a correct clock (it was written while the clock was wrong): it is ignored,
 * rather than never checking until that date.
 */
function throttled(state: UpdateState, now: number): boolean {
  return now < state.nextCheckAt && state.nextCheckAt <= nextCheckAfter(Infinity, now);
}

const writeState = (home: string, state: UpdateState) => atomicWriteAsync(stateFile(home), JSON.stringify(state));

/** The first check waits this long after the good start, so it never competes with the session's first calls. */
export const CHECK_DELAY_MS = 5_000;

/**
 * Then the server looks again this often, so that one running for days still updates;
 * update/state.json decides whether the registry is actually asked (every 12 h, or later).
 */
const RECHECK_MS = 3_600_000;

/**
 * Starts the background checks of a server that has had its good start, unless updates are
 * off. The timers are unref'd: they never keep the process alive, and a check that is still
 * running when the session ends is cut off by abandonUpdate (an install only ever writes .tmp
 * folders until its final rename).
 */
export function scheduleUpdateCheck(
  home: string,
  running: string,
  config: UpdateConfig,
  deps: { env?: NodeJS.ProcessEnv; npmCli?: string | null; check?: (home: string, running: string, deps: { npmCli: string }) => Promise<CheckResult> } = {},
): void {
  const npmCli = deps.npmCli === undefined ? findNpmCli() : deps.npmCli;
  if (updatesDisabled(deps.env ?? process.env, config, npmCli) !== null) return;
  const check = deps.check ?? checkForUpdate;
  const next = (ms: number) =>
    setTimeout(async () => {
      await check(home, running, { npmCli: npmCli! }).catch(() => {});
      next(RECHECK_MS);
    }, ms).unref();
  next(CHECK_DELAY_MS);
}

const NOT_LAUNCHED = "not started by the launcher";
/** Setup moves the `teams` entry of the apps it knows; any other entry has to be changed by hand. */
const runSetup = (home: string, npmCli: string | null) =>
  "An AI app started this server through npx, so it doesn't update itself in the background. Run `npx -y mcp-teams@latest setup` once in a terminal, then restart the AI apps (in Claude Code: /mcp). " +
  `If setup finished without an error and this hint is still there, setup didn't change the app's npx entry: remove it if setup added a \`teams\` entry to that app, else change it by hand to the command \`node\` with the argument \`${join(home, LAUNCHER_FILE)}\`.` +
  (npmCli ? "" : " Setup needs a Node.js that comes with npm, and the one running this server doesn't seem to.");

/**
 * Whether npx started this server, whose code is in the folder dist: from npx's own cache, or (npm
 * sets npm_command=exec) from an installed copy it found. The variable alone doesn't say so: an AI
 * app that was itself started through npx hands it on, also to a clone's server. (A global install
 * started by such an app does count as npx's: rare, and setup is still good advice there.)
 */
const startedByNpx = (env: NodeJS.ProcessEnv, dist: string) =>
  dist.includes(`${sep}node_modules${sep}`) && (dist.includes(`${sep}_npx${sep}`) || env.npm_command === "exec");

/**
 * What get_version shows: whether this server updates itself or why not, and why the last check failed.
 * updatesHint: an app that still starts it through npx is moved to the launcher by setup (ADR 0002
 * decision 8). Not for a clone (decision 9), nor for a global install that something else starts,
 * which setup may not reach.
 */
export function updateStatus(
  home: string,
  env: NodeJS.ProcessEnv,
  config: UpdateConfig,
  npmCli: string | null = findNpmCli(),
  dist: string = BUILD_DIR,
): { updates: string; updatesHint?: string; lastUpdateError?: string } {
  const off = updatesDisabled(env, config, npmCli);
  if (off) return { updates: off, ...(off === NOT_LAUNCHED && startedByNpx(env, dist) ? { updatesHint: runSetup(home, npmCli) } : {}) };
  const { lastError } = readState(home);
  return { updates: "on", ...(lastError ? { lastUpdateError: lastError } : {}) };
}

/** Updates are off for this reason, or null when they are on. */
export function updatesDisabled(env: NodeJS.ProcessEnv, config: UpdateConfig, npmCli: string | null): string | null {
  const off = optedOut(env, config);
  if (off) return off;
  // npx and a clone update themselves (npx) or never (a clone): only the store is ours.
  if (!env.TEAMS_MCP_LAUNCHED) return NOT_LAUNCHED;
  if (!npmCli) return "npm not found";
  return null;
}

/** The user's own opt-out, or null: TEAMS_MCP_NO_UPDATE (anything but "" and "0"), or "autoUpdate": false. */
export function optedOut(env: NodeJS.ProcessEnv, config: UpdateConfig): string | null {
  if (env.TEAMS_MCP_NO_UPDATE && env.TEAMS_MCP_NO_UPDATE !== "0") return "TEAMS_MCP_NO_UPDATE";
  if (config.autoUpdate === false) return "config autoUpdate=false";
  return null;
}

/** When to ask again: 12 h after a good check, 12, 24, 48, then 96 h after 1, 2, 3, 4+ failures in a row. */
export function nextCheckAfter(failures: number, now: number): number {
  return now + UPDATE_INTERVAL_MS * (failures > 0 ? 2 ** Math.min(failures - 1, 3) : 1);
}
