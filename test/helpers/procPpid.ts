// #399: diagnostics for the Linux subreaper test in test/system/sessionGone.test.ts.
import { readFileSync } from "node:fs";
import { parentFromProcStat } from "../../src/lifecycle.js";

/** What a /proc/<pid>/stat text says about the parent: its PID, `gone` when there is no such file (null), `unparseable` otherwise. */
export function ppidText(stat: string | null): string {
  if (stat === null) return "gone";
  const ppid = parentFromProcStat(stat);
  return ppid === null ? "unparseable" : String(ppid);
}

/** The parent PID of `pid` read from /proc/<pid>/stat now, as text; never throws. */
export function procPpid(pid: number): string {
  try {
    return ppidText(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return "gone";
  }
}
