// Copied from mcp-newoutlook test/helpers/launcherCost.ts (commit 91ddcfb).
// The launcher-cost rule (#259): how much later a server started through launch.cjs may answer
// initialize than one started directly. Cold starts swing by seconds on a loaded machine, so the
// rule compares medians of interleaved samples, and the margin grows with how slow the machine is.

/** The launcher may add this much to the direct median, or LAUNCHER_COST_RELATIVE of it if more. */
export const LAUNCHER_COST_FLOOR_MS = 1_000;
/** On a machine slow enough that a direct start takes over 2 s, the margin is half of it. */
export const LAUNCHER_COST_RELATIVE = 0.5;

export interface LauncherCostSamples {
  /** Milliseconds from spawn to initialize's answer starting dist/index.js; Infinity for a start that hit the ceiling. */
  directMs: number[];
  /** The same through launch.cjs. */
  launchedMs: number[];
  /** The per-sample ceiling, for the message about a hang. */
  ceilingMs: number;
}

export interface LauncherCostVerdict {
  ok: boolean;
  directMedian: number;
  launchedMedian: number;
  /** How much the launched median may exceed the direct median. */
  allowedMs: number;
  message: string;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Judges the launcher's cost: any start at the ceiling is a hang and fails; otherwise the launched
 * median may exceed the direct median by max(LAUNCHER_COST_FLOOR_MS, LAUNCHER_COST_RELATIVE × direct median).
 */
export function judgeLauncherCost({ directMs, launchedMs, ceilingMs }: LauncherCostSamples): LauncherCostVerdict {
  const directMedian = median(directMs);
  const launchedMedian = median(launchedMs);
  const allowedMs = Math.max(LAUNCHER_COST_FLOOR_MS, Math.round(LAUNCHER_COST_RELATIVE * directMedian));
  const samples = `through launch.cjs [${launchedMs.join(", ")}] ms, direct [${directMs.join(", ")}] ms`;
  const hung = (label: string, ms: number[]) => ms.some((t) => !Number.isFinite(t) || t >= ceilingMs) ? `a start ${label} had no initialize answer within the ${ceilingMs} ms ceiling (a hang): ${samples}` : null;
  const hang = hung("through launch.cjs", launchedMs) ?? hung("direct", directMs);
  if (hang) return { ok: false, directMedian, launchedMedian, allowedMs, message: hang };
  const extra = launchedMedian - directMedian;
  const ok = extra <= allowedMs;
  const message = `median spawn → initialize: ${launchedMedian} ms through launch.cjs, ${directMedian} ms direct; the launcher adds ${extra} ms, ${ok ? "within" : "more than"} the ${allowedMs} ms allowed (${samples})`;
  return { ok, directMedian, launchedMedian, allowedMs, message };
}
