// #304: the session ends mid-operation. A file of its own: the abandon flag is per process, and vitest
// isolates each test file in its own worker (--no-isolate would break this); once abandoned, the process stays so.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { LAUNCHER_FORMAT, writePointer } from "../../src/launch.cjs";
import { abandonUpdate, prune } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then, so versions/<v> may be another server's.
it("#304: a prune abandoned while it waits to rename a version leaves that version alone", async () => {
  const home = makeStore();
  for (const v of ["0.25.0", "0.26.0", "0.27.0"]) fakeVersion(home, v);
  writePointer(home, { format: LAUNCHER_FORMAT, version: "0.27.0", previous: "0.26.0" });
  let asked = 0;
  // The second ask for 0.25.0 comes right before its rename; the session ends there.
  const isInUse = () => (++asked === 2 && abandonUpdate(), false);
  await expect(prune(home, isInUse)).rejects.toThrow("the update was abandoned");
  expect(existsSync(join(home, "versions", "0.25.0"))).toBe(true);
  expect(existsSync(join(home, "versions", "0.25.0.tmp"))).toBe(false);
});
