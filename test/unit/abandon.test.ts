// #304: a server that is ending abandons its update check (abandonUpdate). A file of its own:
// once abandoned, the process stays so.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { checkForUpdate } from "../../src/autoupdate.js";
import { LAUNCHER_FORMAT, readPointer, writePointer } from "../../src/launch.cjs";
import { abandonUpdate } from "../../src/updater.js";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then, so another server may be at work in the store.
it("#304: a check abandoned while it installs switches nothing and counts no failure", async () => {
  const home = makeStore();
  fakeVersion(home, "0.26.1");
  writePointer(home, { format: LAUNCHER_FORMAT, version: "0.26.1", previous: null });
  const switched: string[] = [];
  const result = await checkForUpdate(home, "0.26.1", {
    npmCli: "npm-cli.js",
    latestVersion: async () => "0.27.0",
    // The session ends once npm is done, before its result is read.
    installVersion: async () => abandonUpdate(),
    switchTo: (_, v) => void switched.push(v),
  });
  expect(result).toBe("abandoned");
  expect(switched).toEqual([]);
  expect(readPointer(home)?.version).toBe("0.26.1");
  expect(existsSync(join(home, "update", "state.json"))).toBe(false);
});
