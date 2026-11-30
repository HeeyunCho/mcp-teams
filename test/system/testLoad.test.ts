import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { alive, childrenOf } from "../helpers/processes.js";
import { until } from "../helpers/timing.js";

// #185, #186: scripts/test-load.mjs stopped by a signal (a killed terminal job, a CI cancel)
// leaves none of its vitest copies running, and exits as a signal would (128 + its number).
describe("#186: test-load stopped by a signal", () => {
  it.skipIf(process.platform === "win32").each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)("on %s ends its vitest copies before it exits, with %i", async (signal, code) => {
    // Many rounds of a quick file: a copy of vitest runs whenever the signal comes.
    const script = spawn(process.execPath, ["scripts/test-load.mjs", "--parallel", "2", "--rounds", "1000", "test/unit/chunks.test.ts"], { stdio: "ignore" });
    const exited = new Promise<number | null>((r) => script.once("exit", (c) => r(c)));
    let copies: number[] = [];
    try {
      await until(() => (copies = childrenOf(script.pid!)).length >= 2, 20_000, "two vitest copies to start");
      // The copies running as the signal goes out: without one, the check below would pass
      // whether or not the script ended any.
      copies = childrenOf(script.pid!).filter(alive);
      expect(copies.length, "vitest copies running when the signal is sent").toBeGreaterThan(0);
      script.kill(signal);
      expect(await exited).toBe(code);
      // Checked as it exits: a copy left to end by itself would still run here.
      expect(copies.filter(alive), "vitest copies still running after the script exited").toEqual([]);
    } finally {
      script.kill("SIGKILL");
      for (const pid of copies.filter(alive)) process.kill(pid, "SIGKILL");
    }
  }, 40_000);
});
