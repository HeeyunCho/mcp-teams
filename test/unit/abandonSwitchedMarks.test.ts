// #304: the session ends mid-operation. A file of its own: the abandon flag is per process, and vitest
// isolates each test file in its own worker (--no-isolate would break this); once abandoned, the process stays so.
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { badVersions, LAUNCHER_FILE, markBad, packageDir } from "../../src/launch.cjs";
import { abandonUpdate, switchToAsync } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

// The session ends the instant the pointer file has been renamed into place.
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      await real.rename(from, to);
      if (basename(String(to)) === "current") abandonUpdate();
    },
  };
});

afterAll(removeTempDirs);

// The pointer already names the new release, so the marks of the versions it replaces must go: a start
// would otherwise skip a release the pointer names for good, or set the old ones aside for ever.
it("#304: a switch abandoned right after the pointer write still clears the bad marks it replaces", async () => {
  const home = makeStore();
  fakeVersion(home, "0.27.0");
  writeFileSync(join(packageDir(home, "0.27.0"), "dist", LAUNCHER_FILE), "// launcher\n");
  markBad(home, "0.26.1");
  await expect(switchToAsync(home, "0.27.0")).rejects.toThrow("the update was abandoned");
  expect(badVersions(home)).toEqual([]);
});
