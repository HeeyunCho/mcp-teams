import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// 3.5: scripts/measure-memory.mjs is run by hand (`npm run measure-memory`), not in CI. This
// runs it with small sizes, so it stays quick, and checks that it does the reads and prints
// one table row per scenario and process, with numbers.
const run = (args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ["scripts/measure-memory.mjs", ...args], { env, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

// The temporary homes the runs get as HOME, removed after each test (#190).
const homes: string[] = [];
const tempHome = () => {
  const home = mkdtempSync(join(tmpdir(), "mcp-teams-measure-"));
  homes.push(home);
  return home;
};
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** The pids of `pid`'s child processes (pgrep -P; Unix only). */
const childrenOf = (pid: number): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits 1 when there are none
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("3.5: measure-memory script", () => {
  it("3.5: reads a long transcript and a paged history through hub, peer and extension processes and prints their peaks", async () => {
    const home = tempHome();
    const r = await run(["--lines", "2000", "--messages", "200", "--page", "50"], { ...process.env, HOME: home, USERPROFILE: home });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);

    // The reads it measured, done in full.
    expect(r.stdout).toMatch(/^transcript: 2000 lines in \d+ pages\b/m);
    expect(r.stdout).toMatch(/^history: 200 messages in 4 pages\b/m);

    // | scenario | process | peak RSS (MB) | peak heapUsed (MB) |
    const rows = [...r.stdout.matchAll(/^\| (transcript|history) \| (hub|peer|extension) \| ([\d.]+) \| ([\d.]+) \|$/gm)];
    const seen = rows.map((m) => `${m[1]}/${m[2]}`).sort();
    expect(seen).toEqual(["history/extension", "history/hub", "history/peer", "transcript/extension", "transcript/hub", "transcript/peer"]);
    for (const m of rows) {
      const [rss, heap] = [Number(m[3]), Number(m[4])];
      expect(rss).toBeGreaterThan(0);
      expect(heap).toBeGreaterThan(0);
      expect(heap).toBeLessThan(rss);
    }

    // The run used its own token and port: nothing under the user's home.
    expect(existsSync(join(home, ".mcp-teams"))).toBe(false);
  }, 70_000);

  // #190: a flag without a number used to become NaN, and the run went on with it.
  it.each([["--lines"], ["--lines", "many"], ["--messages", "-5"], ["--page", "0"]].map((args) => ({ args, flags: args.join(" ") })))("rejects $flags with a clear error, before starting anything", async ({ args }) => {
    const home = tempHome();
    const r = await run(args, { ...process.env, HOME: home, USERPROFILE: home });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(new RegExp(`^measure-memory: ${args[0]} needs a whole number`, "m"));
    expect(r.stdout).toBe("");
  });

  // #190: its hub, peer and extension processes used to outlive a killed script.
  it.skipIf(process.platform === "win32")("leaves no child process behind when the script itself is killed", async () => {
    const home = tempHome();
    const script = spawn(process.execPath, ["scripts/measure-memory.mjs"], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: "ignore" });
    const exited = new Promise((r) => script.once("exit", r));
    let kids: number[] = [];
    for (const t0 = Date.now(); kids.length < 2 && Date.now() - t0 < 20_000; ) {
      await new Promise((r) => setTimeout(r, 50));
      kids = childrenOf(script.pid!);
    }
    expect(kids.length).toBeGreaterThanOrEqual(2); // the hub and the extension, at least
    script.kill("SIGKILL"); // no handler of its own runs: the children must notice by themselves
    await exited;
    for (const t0 = Date.now(); kids.some(alive) && Date.now() - t0 < 5_000; ) await new Promise((r) => setTimeout(r, 50));
    const left = kids.filter(alive);
    for (const pid of left) process.kill(pid, "SIGKILL");
    expect(left).toEqual([]);
  }, 40_000);
});
