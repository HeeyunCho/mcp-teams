// #304: the session ended before an install got to fill its .tmp folder. A file of its own: once
// abandoned, the process stays so (the flag is per process, and vitest isolates each test file in
// its own worker; --no-isolate would break this).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { abandonUpdate, installVersion } from "../../src/updater.js";
import { fakeNpm } from "../helpers/fakeNpm.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

it("#304: an install that starts abandoned creates no .tmp folder and runs no npm", async () => {
  const home = makeStore();
  const npm = fakeNpm();
  abandonUpdate();
  await expect(installVersion(home, "0.27.0", { npmCli: npm.npmCli, selftest: async () => ({ ok: true, tools: 14 }) })).rejects.toThrow("the update was abandoned");
  expect(npm.calls()).toEqual([]);
  expect(existsSync(join(home, "versions")) ? readdirSync(join(home, "versions")) : []).toEqual([]);
});

// The lock is released by then: that folder may be another server's install, just renamed into place.
it("#304: an install that starts abandoned leaves an incomplete versions/<v> where it is", async () => {
  const home = makeStore();
  const dir = join(home, "versions", "0.27.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "marker"), "kept");
  abandonUpdate();
  await expect(installVersion(home, "0.27.0", { npmCli: fakeNpm().npmCli, selftest: async () => ({ ok: true, tools: 14 }) })).rejects.toThrow("the update was abandoned");
  expect(readdirSync(join(home, "versions"))).toEqual(["0.27.0"]);
  expect(existsSync(join(dir, "marker"))).toBe(true);
});
