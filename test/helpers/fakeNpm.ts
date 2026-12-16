// Copied from mcp-newoutlook test/helpers/fakeNpm.ts (commit 91ddcfb), without the npx tree (setup,
// a later slice of #304). A fake npm for the installer's tests. Nothing here reaches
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
appendFileSync(join(__dirname, "calls.json"), JSON.stringify({ execPath: process.argv[0], args, ppid: process.ppid, cwd: process.cwd() }) + "\\n");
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
`;

export interface FakeNpmOptions {
  installs?: string;
  engines?: { node: string };
  latest?: unknown;
  fail?: string;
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
      .map((l) => JSON.parse(l) as { execPath: string; args: string[]; ppid: number; cwd: string });
  return { npmCli: join(dir, "npm-cli.cjs"), calls };
}

/** A selftest that always passes. */
export const passes = async () => ({ ok: true as const, tools: 14 });
