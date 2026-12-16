/**
 * How a server ends (#234, found as mcp-newoutlook #288; the same held here): servers whose AI session
 * had exited kept running under PID 1 and ignored SIGTERM, because closing the bridge could hang
 * while a socket lingered and nothing else ended them.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { START_PPID_ENV } from "./launch.cjs";

export { START_PPID_ENV };

/** How long a signal waits for the bridge to close before the process exits anyway. */
export const SIGNAL_EXIT_MS = 3_000;

export interface EndingOptions {
  /** Closes the bridge at once (a signal). */
  close: () => Promise<void>;
  /** Stops taking MCP calls and lets other sessions' running calls finish (#112). */
  drain: () => Promise<void>;
  /** The drain's bound; the process exits 2 s after it at the latest. */
  drainMs: number;
  exit: (code: number) => void;
  /** Records why the process ends (server.log's exit reason). */
  setReason: (reason: string) => void;
}

export function serverEnding(o: EndingOptions) {
  let gone = false;
  let signalled = false;
  let timedOut = false;
  return {
    /**
     * The session is gone (stdin closed, parent gone, stdout broken): the #112 drain, once, whichever
     * reports it first.
     */
    async sessionGone(reason: string): Promise<void> {
      if (gone || signalled) return;
      gone = true;
      o.setReason(reason);
      // the process exits soon after the bound even if a connection is slow to close; a signal that
      // came during the drain keeps its reason, though this fires first with TEAMS_MCP_DRAIN_MS=0
      setTimeout(() => {
        if (!signalled) {
          timedOut = true;
          o.setReason("drain-timeout");
        }
        o.exit(0);
      }, o.drainMs + 2_000).unref();
      await o.drain();
      o.exit(0);
    },
    /**
     * SIGINT, SIGTERM, SIGHUP: close at once, and exit within SIGNAL_EXIT_MS whatever the bridge does.
     * The first signal counts (#234): a later one, or the session going with it (stdin closes as the
     * AI app ends), keeps its reason and closes nothing again. A signal during a drain still ends it;
     * one after the drain timed out leaves drain-timeout as the reason.
     */
    async signal(name: string): Promise<void> {
      if (signalled) return;
      signalled = true;
      if (!timedOut) o.setReason(name);
      setTimeout(() => o.exit(0), SIGNAL_EXIT_MS).unref();
      await o.close();
      o.exit(0);
    },
  };
}

export interface ParentWatch {
  /** Called once when the parent that started this process is gone. */
  onGone: () => void;
  /**
   * The parent PID recorded when the process started (default: ppid() now). Recorded early, an AI
   * app that exits while the server is still starting is still noticed.
   */
  parent?: number;
  /**
   * Whether npx started this server (npm sets npm_command=exec): only then is the parent npm exec,
   * whose own parent is watched. Otherwise the parent is the AI app, and its parent (a launcher that
   * may exit while the app runs) says nothing about the session.
   */
  underNpx?: boolean;
  /** The parent's own parent PID, looked up when the process started (default under npx: parentOf(parent) now); null when that found nothing, then the first later lookup that succeeds is the start value. */
  grandparent?: Promise<number | null>;
  ppid?: () => number;
  /** Whether a process with this PID exists. */
  alive?: (pid: number) => boolean;
  /** A process's parent PID, or null when unknown (no such process, or no way to tell). */
  parentOf?: (pid: number) => Promise<number | null>;
  everyMs?: number;
  /**
   * How often the parent's own parent is looked up. The first look after the AI app is killed lands
   * up to this long after it, and one missed look costs a whole interval more: the 5 s budget (#234)
   * needs two looks inside it.
   */
  ancestorEveryMs?: number;
  /**
   * After this many failed lookups in a row (null or rejected) the ancestor poll backs off: each further
   * failure doubles the wait, up to ancestorMaxMs (#387: on macOS every lookup is a `ps` spawn). A success
   * returns to ancestorEveryMs at once.
   */
  ancestorFailuresBeforeBackoff?: number;
  /** The longest wait between ancestor lookups while they keep failing; it also bounds how late an orphan is noticed then. */
  ancestorMaxMs?: number;
  /**
   * Debug lines from the ancestor poll (#399), for server.log: ancestor-start (the start value, when
   * known or learned), ancestor-look (each lookup: a PID, null or rejected, the failure count and the
   * next wait in ms) and ancestor-fire. Unset (the default; index.ts sets it only under
   * TEAMS_MCP_DEBUG_ANCESTOR=1): nothing is built or written, and the poll is the same.
   */
  debug?: (event: string, fields: Record<string, string | number>) => void;
}

/**
 * Watches the parent that started this server so an orphan ends even when its stdin never reaches
 * EOF: gone once this process is reparented (ppid changes, often to 1), the parent's PID no longer
 * exists, or the parent is itself orphaned. Under npx the parent is `npm exec`, which outlives a
 * killed AI app and keeps this server with it, so its parent is watched too: gone once it changes
 * from its start value to any other PID (1, a subreaper such as `systemd --user` or tini, or 0 in a PID
 * namespace; #391). A process's parent changes only when that parent exits, so PID reuse can't cause a
 * false fire. The start value is the startup lookup, or the first later lookup that succeeds when that
 * found nothing; a start value of 1 or less arms nothing. While those lookups keep failing the poll backs
 * off (#387, ancestorFailuresBeforeBackoff, ancestorMaxMs) and returns to the normal rate on a success.
 * Returns a stop function.
 */
export function watchParent({
  onGone,
  ppid = () => process.ppid,
  parent = ppid(),
  alive = processExists,
  parentOf = parentOfProcess,
  underNpx = process.env.npm_command === "exec",
  grandparent = underNpx ? parentOf(parent) : Promise.resolve(null),
  everyMs = 1_500,
  ancestorEveryMs = 1_500,
  ancestorFailuresBeforeBackoff = 3,
  ancestorMaxMs = 30_000,
  debug,
}: ParentWatch): () => void {
  // Started under PID 1 (a container's init, launchd): there is no parent to lose.
  if (parent <= 1) return () => {};
  let done = false;
  let watcher: NodeJS.Timeout | undefined;
  let ancestor: NodeJS.Timeout | undefined;
  const stop = () => (clearInterval(watcher), clearTimeout(ancestor));
  const gone = () => {
    if (done) return;
    done = true;
    stop();
    onGone();
  };
  watcher = setInterval(() => {
    if (ppid() !== parent || !alive(parent)) gone();
  }, everyMs);
  // The start value of the parent's parent: the startup lookup, or when that found nothing (null: a
  // failed or slow `ps`, an unreadable /proc) the first later lookup that succeeds. Started under PID 1
  // (or first seen there) it is "already orphaned or under init": nothing more to notice, so a start
  // value of 1 or less never fires. A later change to any other value (1, a subreaper, 0), after a start
  // value above 1, means npm exec was orphaned: its parent changes only when that parent exits.
  void grandparent.catch(() => null).then((first) => {
    if (done || !underNpx || (first !== null && first <= 1)) return;
    let start = first;
    let failures = 0;
    // The debug sink must never change the poll's timing or decisions: it runs after a timer is armed
    // (the fire line, which precedes the stop, is the one exception) and a throw from it is ignored.
    const note: NonNullable<typeof debug> = (event, fields) => {
      try {
        debug?.(event, fields);
      } catch {
        // diagnostics only
      }
    };
    // One lookup at a time: the next is armed only after the last one settled (so lookups never overlap),
    // after ancestorEveryMs, or longer once ancestorFailuresBeforeBackoff failed in a row: doubled per
    // further failure up to ancestorMaxMs. A success resets both. An orphan is noticed late only while
    // lookups fail, and then by at most ancestorMaxMs.
    const look = async () => {
      let rejected = false;
      let learned = false;
      const now = await parentOf(parent).catch(() => ((rejected = true), null));
      if (done) return;
      if (now === null) failures++;
      else {
        failures = 0;
        if (start === null) {
          start = now;
          if (now <= 1) return note("ancestor-start", { start: now });
          learned = true;
        } else if (now !== start) {
          note("ancestor-fire", { start, look: now });
          return gone();
        }
      }
      const over = failures - ancestorFailuresBeforeBackoff;
      const wait = over < 0 ? ancestorEveryMs : Math.min(ancestorMaxMs, ancestorEveryMs * 2 ** Math.min(over + 1, 30));
      ancestor = setTimeout(look, wait);
      ancestor.unref();
      if (learned) note("ancestor-start", { start: now! });
      note("ancestor-look", { look: rejected ? "rejected" : (now ?? "null"), start: start ?? "null", failures, ms: wait });
    };
    ancestor = setTimeout(look, ancestorEveryMs);
    ancestor.unref();
    note("ancestor-start", { start: start ?? "null" });
  });
  watcher.unref();
  return () => ((done = true), stop());
}

/**
 * The parent PID in the text of Linux's /proc/<pid>/stat ("pid (comm) state ppid ..."), or null when
 * it isn't there. comm may hold spaces and parentheses, so the fields are read after the last ")".
 */
export function parentFromProcStat(text: string): number | null {
  const rest = text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/);
  const field = rest[1]; // rest[0] is the state letter
  return field !== undefined && /^\d+$/.test(field) ? Number(field) : null;
}

/**
 * A process's parent PID, or null when there is no such process. On Linux from /proc (no process
 * is started, so a loaded machine can't make it slow); on macOS through `ps`. Null on Windows, which
 * doesn't reparent: there a gone parent shows as its PID no longer existing.
 */
export function parentOfProcess(pid: number): Promise<number | null> {
  if (process.platform === "win32") return Promise.resolve(null);
  if (process.platform === "linux") return readFile(`/proc/${pid}/stat`, "utf8").then(parentFromProcStat, () => null);
  return new Promise((resolve) => {
    execFile("ps", ["-o", "ppid=", "-p", String(pid)], { timeout: 2_000 }, (err, stdout) => {
      const n = Number(String(stdout).trim());
      resolve(err || !Number.isInteger(n) || String(stdout).trim() === "" ? null : n);
    });
  });
}

/**
 * stdout is the MCP channel: once a write to it fails because it is closed (EPIPE, or a destroyed
 * stream: #215), nobody reads this server any more. Without a listener each failed write reached
 * uncaughtException, which logged and carried on (about 2,000 EPIPEs in 8 s). Reports the session
 * gone once, as stdout-closed; the listener stays to take the rest. Any other write error is passed
 * to onOther (logged as before) and doesn't end the session.
 */
export function watchStdout(
  stdout: { on(event: "error", fn: (err: Error) => void): unknown },
  onGone: (reason: "stdout-closed") => void,
  onOther: (err: Error) => void,
): void {
  let reported = false;
  stdout.on("error", (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPIPE" && code !== "ERR_STREAM_DESTROYED") return onOther(err);
    if (reported) return;
    reported = true;
    onGone("stdout-closed");
  });
}

/** Whether a process with this PID exists: signal 0 checks without sending; EPERM means it exists. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The parent's pid when this server started: the one launch.cjs read before it began loading the
 * server (env[START_PPID_ENV]), else ppid. Under the launcher the server's own code runs only once
 * its whole module graph has loaded, and a parent that died meanwhile would leave ppid as PID 1.
 * The hand-off is removed from env, so a process the server starts never takes it as its own;
 * one that isn't a positive whole pid is ignored. From mcp-newoutlook src/lifecycle.ts (commit
 * 91ddcfb, its #288).
 */
export function takeStartPpid(env: NodeJS.ProcessEnv, ppid: number): number {
  const handed = env[START_PPID_ENV];
  delete env[START_PPID_ENV];
  const pid = /^[1-9]\d*$/.test(handed ?? "") ? Number(handed) : NaN;
  return Number.isSafeInteger(pid) ? pid : ppid;
}
