// #304: the session ends while switchToAsync waits on its file reads and writes. A file of its own:
// the abandon flag is per process, and vitest isolates each test file in its own worker
// (--no-isolate would break this); once abandoned, the process stays so.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { LAUNCHER_FILE, packageDir } from "../../src/launch.cjs";
import { abandonUpdate, switchToAsync } from "../../src/updater.js";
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
