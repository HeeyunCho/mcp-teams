// #304: the session ends while the switch is being made. A file of its own: the abandon flag is
// per process, and vitest isolates each test file in its own worker (--no-isolate would break
// this); once abandoned, the process stays so.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { checkForUpdate } from "../../src/autoupdate.js";
import { LAUNCHER_FORMAT, writePointer } from "../../src/launch.cjs";
import { abandonUpdate } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then, so another server may be at work in the store.
it("#304: a check abandoned while it switches prunes nothing and writes no state", async () => {
  const home = makeStore();
  fakeVersion(home, "0.26.1");
  fakeVersion(home, "0.27.0");
  writePointer(home, { format: LAUNCHER_FORMAT, version: "0.26.1", previous: null });
  const pruned: string[] = [];
  const result = await checkForUpdate(home, "0.26.1", {
    npmCli: "npm-cli.js",
    latestVersion: async () => "0.27.0",
    // The session ends as the switch finishes.
    switchTo: async () => abandonUpdate(),
    prune: async () => (pruned.push("called"), []),
  });
  expect(result).toBe("abandoned");
  expect(pruned).toEqual([]);
  expect(existsSync(join(home, "update", "state.json"))).toBe(false);
});
