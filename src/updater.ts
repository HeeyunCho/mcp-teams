// The store's writes for a release (#304, ADR 0002): switching the `current` pointer, together with
// its launcher. Installing, the selftest and prune come with a later slice; when to update is that
// slice's autoupdate.ts.
//
// Copied from mcp-newoutlook src/updater.ts (commit 91ddcfb).
import { readFileSync } from "node:fs";
import { readFile, rename as renameAsync, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWrite,
  badVersions,
  clearBad,
  compareVersions,
  isValidVersion,
  LAUNCHER_FILE,
  LAUNCHER_FORMAT,
  packageDir,
  type Pointer,
  readPointer,
  RETRIED,
  writePointer,
} from "./launch.cjs";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Makes installed version v the one the next start runs. Its launcher is installed first, so a
 * pointer in a newer format is never read by an older launcher; then the pointer, with the
 * version it replaces as previous (the rollback target). Both are atomic writes. Then the bad
 * marks go when v is newer than every bad version (switched).
 * Blocking (for the launcher, setup and rollback); a running server uses switchToAsync.
 */
export function switchTo(home: string, v: string): void {
  if (!isValidVersion(home, v)) throw new Error(notInstalled(home, v));
  atomicWrite(join(home, LAUNCHER_FILE), readFileSync(join(packageDir(home, v), "dist", LAUNCHER_FILE), "utf8"));
  writePointer(home, nextPointer(home, v));
  switched(home, v);
}

/** switchTo for a running server: the same writes, with the retries waiting on timers so MCP calls aren't held up. */
export async function switchToAsync(home: string, v: string): Promise<void> {
  if (!isValidVersion(home, v)) throw new Error(notInstalled(home, v));
  await atomicWriteAsync(join(home, LAUNCHER_FILE), await readFile(join(packageDir(home, v), "dist", LAUNCHER_FILE), "utf8"));
  await atomicWriteAsync(join(home, "current"), JSON.stringify(nextPointer(home, v)));
  switched(home, v);
}

const notInstalled = (home: string, v: string) => `mcp-teams ${v} is not installed in ${join(home, "versions")}`;

/** The pointer to version v, with the version it replaces as previous; switching to the current one keeps previous. */
function nextPointer(home: string, v: string): Pointer {
  const old = readPointer(home);
  return { format: LAUNCHER_FORMAT, version: v, previous: old && old.version !== v ? old.version : (old?.previous ?? null) };
}

/**
 * What both switches do once the pointer names v: a release newer than every bad version
 * replaces them, so their marks (and failed starts) are cleared, and each gets three new tries
 * should it ever be the fallback again. Only after the pointer is written: cleared before, a
 * start in between could pick a bad version the pointer still names.
 */
function switched(home: string, v: string): void {
  const bad = badVersions(home);
  if (bad.length > 0 && compareVersions(v, bad[0]) > 0) clearBad(home);
}

/**
 * launch.cjs's atomicWrite for a running server: a temp file next to path, then a rename,
 * retried (up to 5 times) while Windows refuses it, with the waits on timers so that the
 * server keeps answering in between.
 */
export async function atomicWriteAsync(path: string, text: string, deps: { rename?: typeof renameAsync } = {}): Promise<void> {
  const rename = deps.rename ?? renameAsync;
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  for (let attempt = 0; ; attempt++) {
    try {
      // In the try, so a write cut short (e.g. a full disk) also removes its temp file.
      if (attempt === 0) await writeFile(tmp, text);
      await rename(tmp, path);
      return;
    } catch (err) {
      if (attempt >= 5 || !RETRIED.has((err as NodeJS.ErrnoException).code ?? "")) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
      await sleep(50 * (attempt + 1));
    }
  }
}
