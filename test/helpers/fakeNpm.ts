// Copied from mcp-newoutlook test/helpers/fakeNpm.ts (commit 91ddcfb), without the npx tree (setup
// doesn't copy from it here). A fake npm for the installer's tests. Nothing here reaches
// the registry: the fake npm writes a fake package and records how it was started.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./launcherStore.js";

/**
 * A fake npm-cli.js. `install --prefix <p> mcp-teams@<v>` writes a package into
 * <p>/node_modules/mcp-teams; `view` prints `latest`. What it does is set in npm.json next
 * to it (installs: another version, engines; fail), and every call is recorded in calls.json.
 */
const FAKE_NPM = `
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const opts = JSON.parse(readFileSync(join(__dirname, "npm.json"), "utf8"));
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "calls.json"), JSON.stringify({ execPath: process.argv[0], args, ppid: process.ppid, cwd: process.cwd(), npmEnv: Object.keys(process.env).filter((k) => /^npm_config_/i.test(k)) }) + "\\n");
if (opts.fail) { process.stderr.write(opts.fail); process.exit(1); }
if (args[0] === "view") { console.log(JSON.stringify(opts.latest)); process.exit(0); }
const prefix = args[args.indexOf("--prefix") + 1];
const asked = args.find((a) => a.startsWith("mcp-teams@")).slice("mcp-teams@".length);
const v = opts.installs ?? asked;
const dir = join(prefix, "node_modules", "mcp-teams");
mkdirSync(join(dir, "dist"), { recursive: true });
writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mcp-teams", version: v, engines: opts.engines }));
writeFileSync(join(dir, "dist", "index.js"), "");
writeFileSync(join(dir, "dist", "launch.cjs"), "// launcher of " + v + "\\n");
if (opts.lingerMs) {
  // A grandchild keeps npm's stdout pipe open after npm itself is gone: the caller sees npm's
  // "exit" but not its "close" until then. It writes npm-exited once npm is really gone.
  const code = "const { writeFileSync } = require('node:fs');" +
    "const ppid = " + process.pid + ";" +
    "const alive = () => { try { process.kill(ppid, 0); return true; } catch { return false; } };" +
    "const t = setInterval(() => { if (alive()) return; clearInterval(t); writeFileSync(" + JSON.stringify(join(__dirname, "npm-exited")) + ", ''); setTimeout(() => {}, " + opts.lingerMs + "); }, 10);";
  require("node:child_process").spawn(process.execPath, ["-e", code], { detached: true, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] }).unref();
}
`;

export interface FakeNpmOptions {
  installs?: string;
  engines?: { node: string };
  latest?: unknown;
  fail?: string;
  /** The fake npm exits at once, but its stdout stays open this long (so its "close" comes late). */
  lingerMs?: number;
}

export function fakeNpm(opts: FakeNpmOptions = {}) {
  const dir = tempDir("mt-npm-");
  writeFileSync(join(dir, "npm-cli.cjs"), FAKE_NPM);
  writeFileSync(join(dir, "npm.json"), JSON.stringify(opts));
  writeFileSync(join(dir, "calls.json"), "");
  const calls = () =>
    readFileSync(join(dir, "calls.json"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { execPath: string; args: string[]; ppid: number; cwd: string; npmEnv: string[] });
  return { npmCli: join(dir, "npm-cli.cjs"), calls, exitedMarker: join(dir, "npm-exited") };
}

/** A selftest that always passes. */
export const passes = async () => ({ ok: true as const, tools: 14 });
