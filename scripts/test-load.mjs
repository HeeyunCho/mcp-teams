#!/usr/bin/env node
// Load loop (#185): runs test files again and again, several copies at once and optionally
// beside busy loops that keep CPU cores full, and reports how often each file failed. It
// shows whether a test is stable when the machine is busy. Run by hand, not by `npm test`;
// see docs/testing.md ("Load loop").
//
//   npm run test:load -- [--parallel 4] [--rounds 5] [--busy 0] <test files...>
//
//   --parallel N  copies of vitest that run the files at the same time, per round
//   --rounds M    rounds, one after the other (N × M runs in all)
//   --busy B      `for(;;){}` processes kept running for the whole loop (CPU load)
//
// Every copy is `vitest run <files>` under the Node that runs this script (so
// `npx -y -p node@20 -c 'node scripts/test-load.mjs ...'` loops on Node 20), and the
// script prints that Node's version. A failed run's output is saved to a temporary folder,
// whose path is printed (removed when every run passed). Exits 1 if any run failed.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const vitest = join(root, "node_modules/vitest/vitest.mjs");

/** Parses `--name value` options (whole numbers, at least `min`) and the files after them. */
export function parseArgs(argv) {
  const opts = { parallel: 4, rounds: 5, busy: 0 };
  const min = { parallel: 1, rounds: 1, busy: 0 };
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    if (!a.startsWith("--")) {
      files.push(a);
      continue;
    }
    const name = a.slice(2);
    if (!(name in opts)) throw new Error(`unknown option ${a} (use --parallel, --rounds or --busy)`);
    const value = argv[++i];
    if (value === undefined || !/^\d+$/.test(value) || Number(value) < min[name]) {
      throw new Error(`${a} needs a whole number of at least ${min[name]}, got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
    }
    opts[name] = Number(value);
  }
  if (!files.length) throw new Error("name at least one test file");
  return { ...opts, files };
}

/** The vitest copies running now, so a signal can end them before the script exits. */
const copies = new Set();

/** One `vitest run` of the files: per file passed or failed, and its output. */
function runOnce(files, report) {
  return new Promise((done) => {
    const c = spawn(process.execPath, [vitest, "run", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`, ...files], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    copies.add(c);
    c.on("exit", () => copies.delete(c));
    let output = "";
    c.stdout.on("data", (d) => (output += d));
    c.stderr.on("data", (d) => (output += d));
    c.on("close", (code) => {
      const results = new Map();
      try {
        for (const r of JSON.parse(readFileSync(report, "utf8")).testResults) results.set(relative(root, r.name), r.status === "passed");
      } catch {
        // No report (vitest itself failed): every file counts as failed below.
      }
      done({ code, output, results });
    });
  });
}

async function main() {
  const { parallel, rounds, busy, files } = parseArgs(process.argv.slice(2));
  const names = files.map((f) => relative(root, resolve(f)));
  const out = mkdtempSync(join(tmpdir(), "mcp-teams-load-"));
  const busyLoops = Array.from({ length: busy }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
  const stopBusy = () => busyLoops.forEach((b) => b.kill());
  // On a signal, end the busy loops and the vitest copies (SIGKILL after 5 s), wait for the
  // copies to exit, then exit as the signal would have: 128 + its number (130, 143).
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      stopBusy();
      const running = [...copies];
      const ended = running.map((c) => new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", r))));
      running.forEach((c) => c.kill(sig));
      const force = setTimeout(() => running.forEach((c) => c.kill("SIGKILL")), 5_000);
      await Promise.all(ended);
      clearTimeout(force);
      process.exit(128 + constants.signals[sig]);
    });
  }

  console.log(`node ${process.version}; ${parallel} in parallel × ${rounds} rounds, ${busy} busy loops; ${names.join(", ")}`);
  const failures = new Map(names.map((n) => [n, 0]));
  let failedRuns = 0;
  const t0 = Date.now();
  try {
    for (let round = 1; round <= rounds; round++) {
      const runs = await Promise.all(Array.from({ length: parallel }, (_, k) => runOnce(names, join(out, `r${round}-${k + 1}.json`))));
      const bad = [];
      runs.forEach((r, k) => {
        let failed = r.code !== 0;
        for (const n of names) {
          if (r.results.get(n) !== true) {
            failures.set(n, failures.get(n) + 1);
            failed = true;
          }
        }
        if (failed) {
          failedRuns++;
          const log = join(out, `r${round}-${k + 1}.log`);
          writeFileSync(log, r.output);
          bad.push(log);
        }
      });
      console.log(`round ${round}/${rounds}: ${parallel - bad.length}/${parallel} passed${bad.map((l) => `\n  failed: ${l}`).join("")}`);
    }
  } finally {
    stopBusy();
  }

  const total = parallel * rounds;
  console.log(`\n${total - failedRuns}/${total} runs passed in ${Math.round((Date.now() - t0) / 1000)} s; node ${process.version}`);
  for (const [n, f] of failures) console.log(`  ${n}: ${f} failed of ${total}`);
  if (failedRuns) console.log(`logs: ${out}`);
  else rmSync(out, { recursive: true, force: true });
  process.exit(failedRuns ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`test-load: ${err.message}`);
    process.exit(2);
  });
}
