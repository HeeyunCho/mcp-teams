// #304: the session ends while the selftest runs (abandonUpdate). A file of its own: once
// abandoned, the process stays so.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { abandonUpdate, installVersion } from "../../src/updater.js";
import { fakeNpm } from "../helpers/fakeNpm.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then, so another server may be rebuilding this very .tmp.
it("#304: an install abandoned during its selftest does not rename the .tmp into place", async () => {
  const home = makeStore();
  const result = installVersion(home, "0.27.0", {
    npmCli: fakeNpm().npmCli,
    selftest: async () => (abandonUpdate(), { ok: true, tools: 14 }),
  });
  await expect(result).rejects.toThrow("the update was abandoned");
  expect(existsSync(join(home, "versions", "0.27.0"))).toBe(false);
  expect(readdirSync(join(home, "versions"))).toEqual(["0.27.0.tmp"]);
});
