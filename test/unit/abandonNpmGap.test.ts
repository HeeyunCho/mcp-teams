// #304: the session ends between npm's exit and its callback (abandonUpdate). A file of its own:
// once abandoned, the process stays so.
import { existsSync, readdirSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { join } from "node:path";
import { abandonUpdate, installVersion } from "../../src/updater.js";
import { fakeNpm } from "../helpers/fakeNpm.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// npm has exited but its "close" (the callback) is still to come: its stdout is held open by a
// grandchild. The session ends in that gap, and the lock is released with it.
it("#304: an install abandoned between npm's exit and its callback starts no selftest and renames nothing", async () => {
  const home = makeStore();
  const npm = fakeNpm({ lingerMs: 1_500 });
  let selftests = 0;
  const settled = installVersion(home, "0.27.0", {
    npmCli: npm.npmCli,
    selftest: async () => (selftests++, { ok: true, tools: 14 }),
  }).then(
    () => undefined,
    (err: Error) => err,
  );
  for (let i = 0; i < 300 && !existsSync(npm.exitedMarker); i++) await new Promise((r) => setTimeout(r, 10));
  expect(existsSync(npm.exitedMarker)).toBe(true);
  abandonUpdate();
  const err = await settled;
  expect(err?.message).toBe("the update was abandoned");
  expect(selftests).toBe(0);
  expect(existsSync(join(home, "versions", "0.27.0"))).toBe(false);
  // The .tmp is left as the abandon path does: the next install removes it.
  expect(readdirSync(join(home, "versions"))).toEqual(["0.27.0.tmp"]);
});
