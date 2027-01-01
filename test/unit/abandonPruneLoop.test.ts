// #304: the session ends mid-operation. A file of its own: the abandon flag is per process, and vitest
// isolates each test file in its own worker (--no-isolate would break this); once abandoned, the process stays so.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { LAUNCHER_FORMAT, writePointer } from "../../src/launch.cjs";
import { abandonUpdate, prune } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then, so the versions still to come may be another server's.
it("#304: a prune abandoned between two versions looks at no further version", async () => {
  const home = makeStore();
  for (const v of ["0.24.0", "0.25.0", "0.26.0", "0.27.0"]) fakeVersion(home, v);
  writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.0" });
  const asked: string[] = [];
  // The first version (newest of the old ones) is asked about twice; at the second ask the session
  // ends and the version counts as in use, so the loop goes on to the next one.
  const isInUse = (v: string) => {
    asked.push(v);
    if (asked.length === 2) {
      abandonUpdate();
      return true;
    }
    return false;
  };
  await expect(prune(home, isInUse)).rejects.toThrow("the update was abandoned");
  expect(asked).toHaveLength(2);
  expect(existsSync(join(home, "versions", asked[0]))).toBe(true);
  for (const v of ["0.24.0", "0.25.0"]) expect(existsSync(join(home, "versions", v))).toBe(true);
});
