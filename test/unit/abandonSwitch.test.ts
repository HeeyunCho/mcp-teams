// #304: the session ends while switchToAsync waits on its file reads and writes. A file of its own:
// the abandon flag is per process, and vitest isolates each test file in its own worker
// (--no-isolate would break this); once abandoned, the process stays so.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { LAUNCHER_FILE, packageDir } from "../../src/launch.cjs";
import { abandonUpdate, atomicWriteAsync, switchToAsync } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then: another server may have installed and switched to a newer release.
it("#304: a switch cut off by the session ending writes no launcher and no pointer", async () => {
  const home = makeStore();
  fakeVersion(home, "0.27.0");
  writeFileSync(join(packageDir(home, "0.27.0"), "dist", LAUNCHER_FILE), "// launcher\n");
  // switchToAsync runs up to its first await before returning, so this lands inside it.
  const switching = switchToAsync(home, "0.27.0");
  abandonUpdate();
  await expect(switching).rejects.toThrow("the update was abandoned");
  expect(existsSync(join(home, "current"))).toBe(false);
  expect(existsSync(join(home, LAUNCHER_FILE))).toBe(false);
});

// The session ended while the temp file was being written: the file's rename would replace one that may be another server's.
it("#304: a write that finds the update abandoned after its temp file is written renames nothing and removes it", async () => {
  const home = makeStore();
  const target = join(home, "current");
  let renamed = 0;
  abandonUpdate(); // idempotent: this test must not lean on the first test having abandoned the process
  const rename = (async () => void renamed++) as never;
  await expect(atomicWriteAsync(target, "{}", { rename })).rejects.toThrow("the update was abandoned");
  expect(renamed).toBe(0);
  expect(readdirSync(home)).toEqual([]);
});
