// Copied from mcp-newoutlook test/helpers/launcherStore.ts (commit 91ddcfb), with tempDir here.
// A temporary launcher store (#304): versions/<v>/node_modules/mcp-teams folders
// that are either fakes (print what they were started with) or the repository itself.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packageDir } from "../../src/launch.cjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The ceiling for spawn → initialize through the launcher. On Windows it is 8 s: Node starts
 * slowly there and cold starts vary by seconds on a busy machine. Elsewhere it is 3 s.
 * TEAMS_MCP_LAUNCH_BUDGET_MS overrides both.
 */
export const TEAMS_MCP_LAUNCH_BUDGET_MS = Number(process.env.TEAMS_MCP_LAUNCH_BUDGET_MS) || (process.platform === "win32" ? 8_000 : 3_000);

/** A pid no process has: above every pid Windows, Linux or macOS hands out. */
export const DEAD_PID = 2 ** 30;

const folders: string[] = [];

/** A new temporary folder, removed by removeTempDirs. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

/**
 * Removes the folders tempDir made. A store may hold a junction to the repository
 * (seedRealVersion): the link itself is removed first, never what it points to. A folder that
 * can't be removed stays in temp.
 */
export function removeTempDirs(): void {
  for (const dir of folders.splice(0)) {
    try {
      for (const home of [dir, join(dir, ".mcp-teams")]) {
        for (const v of existsSync(join(home, "versions")) ? readdirSync(join(home, "versions")) : []) {
          const link = packageDir(home, v);
          if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
          if (process.platform === "win32") rmdirSync(link);
          else unlinkSync(link);
        }
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Left in temp.
    }
  }
}

/** A fresh, empty store home. */
export function makeStore(): string {
  return tempDir("mt-store-");
}

/** Prints the version, the arguments after the entry, and what the launcher set. */
const printer = (v: string) =>
  `console.log(JSON.stringify({ v: ${JSON.stringify(v)}, argv: process.argv.slice(2), launched: process.env.TEAMS_MCP_LAUNCHED }));\n`;

/**
 * Installs a fake version v: a package.json and dist/index.js and dist/hub.js that print
 * { v, argv, launched } to stdout. broken leaves dist/index.js out (a half-copied install).
 * module marks the package "type": "module", so its files load as ES modules (top-level await).
 */
export function fakeVersion(
  home: string,
  v: string,
  opts: { indexJs?: string; hubJs?: string; broken?: boolean; module?: boolean } = {},
): void {
  const dir = packageDir(home, v);
  mkdirSync(join(dir, "dist"), { recursive: true });
  const pkg = { name: "mcp-teams", version: v, ...(opts.module ? { type: "module" } : {}) };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  if (!opts.broken) writeFileSync(join(dir, "dist", "index.js"), opts.indexJs ?? printer(v));
  writeFileSync(join(dir, "dist", "hub.js"), opts.hubJs ?? printer(v));
}

/** Installs the repository itself (its built dist/) as the version in its package.json. */
export function seedRealVersion(home: string): string {
  const v: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const dir = packageDir(home, v);
  mkdirSync(dirname(dir), { recursive: true });
  symlinkSync(ROOT, dir, "junction");
  return v;
}
