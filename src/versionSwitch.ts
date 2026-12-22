// The native host's version switch (#123, ADR 0001 decision 5): decides when a running host should
// make way for another build. dist/hub.js does the handing over (and drains, if it isn't idle).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { differs, type BuildInfo } from "./buildInfo.js";

/** Why the host hands over: another build on disk, or a newer relaying host waiting. */
export type SwitchReason = { reason: "build"; version: string; build: string } | { reason: "newer-host"; version: string };

/** The clock and timers (tests pass their own, so they don't wait real minutes). */
export interface SwitchClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export interface SwitchOptions {
  /** The build this host runs. Without a build id it never switches to another one. */
  running: BuildInfo;
  /** The folder whose build.json says what a new host would run (the host's own dist/). */
  dir: string;
  /**
   * Under the launcher (#304, ADR 0002 decision 6): what the entry would start now (launch.cts nextStart), null when the
   * store cannot say. Then the host moves when that is another version than the one it runs, and dist/build.json is not read.
   */
  nextStart?: () => string | null;
  /** The version of a newer relaying host that waits to take over; undefined: none. */
  newerHost?: () => string | undefined;
  /** Nothing in flight and no send confirmation window open. */
  idle: () => boolean;
  /** Called once. Not idle then (the limit ran out): the host drains first. */
  handOver: (why: SwitchReason) => void;
  /** How often build.json is read (decision 12). */
  checkMs?: number;
  /** How long build.json must have been unchanged, so a half-written build is never started. */
  stableMs?: number;
  /** How long after it found a reason the host waits to be idle, before it drains (decision 13). */
  idleLimitMs?: number;
  /** How often it looks for an idle moment while it waits. */
  idlePollMs?: number;
  clock?: SwitchClock;
}

const realClock: SwitchClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

/**
 * Reads build.json every checkMs, and at once on check(). The wait for it to settle goes by its
 * content as this host saw it, not by its mtime: files from an npm package carry a fixed old one.
 */
export function versionSwitch({ running, dir, nextStart, newerHost, idle, handOver, checkMs = 60_000, stableMs = 10_000, idleLimitMs = 10 * 60_000, idlePollMs = 1_000, clock = realClock }: SwitchOptions) {
  let seen: string | undefined; // build.json's content at the last check
  let since = 0; // when it was first seen like that
  let wantedSince: number | undefined; // when the host first had a reason to hand over
  let timer: unknown;
  let done = false;

  const readBuild = (): [string | undefined, { version: string; buildId: string } | undefined] => {
    if (nextStart) {
      let next: string | null = null;
      try {
        next = nextStart();
      } catch {
        // an unreadable store says nothing
      }
      return [next ?? undefined, next ? { version: next, buildId: next } : undefined];
    }
    let text: string | undefined;
    try {
      text = readFileSync(join(dir, "build.json"), "utf8");
      const info = JSON.parse(text);
      if (typeof info?.version === "string" && typeof info.buildId === "string") return [text, info];
    } catch {
      // missing or half written
    }
    return [text, undefined];
  };

  const check = () => {
    if (done) return;
    clock.clearTimeout(timer);
    const now = clock.now();
    const [text, onDisk] = readBuild();
    if (text !== seen) [seen, since] = [text, now];
    const other = (nextStart ? onDisk && onDisk.version !== running.version : running.buildId && onDisk && differs(running, onDisk)) ? onDisk : undefined;
    const settled = other && now - since >= stableMs;
    const newer = newerHost?.();
    // Back to the build it runs (and no newer host): the idle limit starts afresh next time.
    if (onDisk && !other && !newer) wantedSince = undefined;
    const why: SwitchReason | undefined = settled
      ? { reason: "build", version: other.version, build: other.buildId }
      : newer
        ? { reason: "newer-host", version: newer }
        : undefined;
    if (why) {
      wantedSince ??= now;
      if (idle() || now - wantedSince >= idleLimitMs) {
        done = true;
        return handOver(why);
      }
    }
    let wait = checkMs;
    if (why) wait = Math.min(idlePollMs, wantedSince! + idleLimitMs - now);
    else if (other) wait = since + stableMs - now;
    timer = clock.setTimeout(check, Math.min(wait, checkMs));
  };

  check();
  return {
    /** Reads build.json now (a peer of a newer version joined, or a newer relaying host). */
    check,
    stop() {
      done = true;
      clock.clearTimeout(timer);
    },
  };
}
