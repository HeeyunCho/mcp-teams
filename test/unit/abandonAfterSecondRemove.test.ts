// #304: the session ended while stageVersion deleted an incomplete versions/<v> it had renamed to .tmp (the
// second removeTree). A file of its own: the abandon flag is per process, and vitest isolates each test file
// in its own worker (--no-isolate would break this); once abandoned, the process stays so.
//
// This guards the check after the second removeTree in stageVersion only together with the first line of
// installVersion's fill function, which also throws "the update was abandoned" before any npm call: remove
// both and this test goes red, remove one alone and it stays green (defense in depth; stageVersion is not
// exported, so the two cannot be told apart). The check after the first removeTree has its own test.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { abandonUpdate, installVersion } from "../../src/updater.js";
import { fakeNpm } from "../helpers/fakeNpm.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

// The session ends the instant the second delete of a .tmp folder returns: the first is the stale-.tmp
// delete (nothing there), the second the one of the renamed-away incomplete versions/<v>.
let tmpDeletes = 0;
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      await real.rm(...args);
      if (String(args[0]).endsWith(".tmp") && ++tmpDeletes === 2) abandonUpdate();
    },
  };
});

afterAll(removeTempDirs);

it("#304: an install abandoned while it deletes an incomplete versions/<v> starts no npm and creates no .tmp", async () => {
  const home = makeStore();
  const dir = join(home, "versions", "0.27.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "marker"), "stale");
  const npm = fakeNpm();
  await expect(installVersion(home, "0.27.0", { npmCli: npm.npmCli, selftest: async () => ({ ok: true, tools: 14 }) })).rejects.toThrow("the update was abandoned");
  expect(tmpDeletes).toBe(2);
  expect(npm.calls()).toEqual([]);
  expect(existsSync(join(home, "versions", "0.27.0.tmp"))).toBe(false);
  expect(existsSync(dir)).toBe(false);
});
