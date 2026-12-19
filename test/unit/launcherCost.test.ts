// Copied from mcp-newoutlook test/unit/launchercost.test.ts (commit 91ddcfb).
// The launcher-cost rule (mcp-newoutlook #259): the system test samples spawn → initialize directly and through
// launch.cjs, and this judges the samples. Under load every start is slow; only the launcher's
// extra cost over a direct start counts.
import { describe, expect, it } from "vitest";
import { judgeLauncherCost } from "../helpers/launcherCost.js";

const CEILING_MS = 30_000;

describe("#304: judging the launcher's cost from spawn → initialize samples", () => {
  it("passes on a quiet machine when the launcher adds a little", () => {
    const verdict = judgeLauncherCost({ directMs: [310, 290, 300, 305, 295], launchedMs: [380, 360, 370, 400, 365], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(true);
    expect(verdict.directMedian).toBe(300);
    expect(verdict.launchedMedian).toBe(370);
  });

  it("passes on a loaded machine where every sample is slow but the launcher adds little", () => {
    const verdict = judgeLauncherCost({ directMs: [2_400, 2_600, 3_900, 2_500, 2_700], launchedMs: [2_900, 3_100, 3_300, 4_800, 2_800], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(true);
  });

  it("allows half the direct median when that is more than 1 s: a machine slow enough to take 4 s may add 2 s", () => {
    const verdict = judgeLauncherCost({ directMs: [4_000, 4_000, 4_000], launchedMs: [5_900, 5_900, 5_900], ceilingMs: CEILING_MS });
    expect(verdict.allowedMs).toBe(2_000);
    expect(verdict.ok).toBe(true);
  });

  it("ignores one slow outlier on either side: medians, not single samples", () => {
    const verdict = judgeLauncherCost({ directMs: [300, 300, 300, 300, 300], launchedMs: [350, 350, 9_000, 350, 350], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(true);
  });

  it("fails when the launcher adds 3 s to a quiet start, and says by how much", () => {
    const verdict = judgeLauncherCost({ directMs: [300, 310, 290], launchedMs: [3_300, 3_310, 3_290], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("3000 ms");
    expect(verdict.message).toContain("1000 ms");
  });

  it("fails when the launcher adds 3 s to a loaded start of 2.5 s", () => {
    const verdict = judgeLauncherCost({ directMs: [2_500, 2_500, 2_500], launchedMs: [5_500, 5_500, 5_500], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(false);
  });

  it("fails when a start hits the ceiling, naming the hang rather than a cost", () => {
    const verdict = judgeLauncherCost({ directMs: [300, 300, 300], launchedMs: [350, Infinity, 350], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toMatch(/through launch\.cjs.*no initialize answer within the 30000 ms ceiling/);
  });

  it("fails when a direct start hits the ceiling: nothing to compare the launcher with", () => {
    const verdict = judgeLauncherCost({ directMs: [300, Infinity, 300], launchedMs: [350, 350, 350], ceilingMs: CEILING_MS });
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toMatch(/direct.*no initialize answer within the 30000 ms ceiling/);
  });

  it("takes the mean of the middle two for an even sample count", () => {
    const verdict = judgeLauncherCost({ directMs: [100, 400, 200, 300], launchedMs: [500, 600, 700, 800], ceilingMs: CEILING_MS });
    expect(verdict.directMedian).toBe(250);
    expect(verdict.launchedMedian).toBe(650);
  });
});
