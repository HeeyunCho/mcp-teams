// #304: the session ended while stageVersion deleted a stale .tmp folder (the first removeTree). A file of
// its own: the abandon flag is per process, and vitest isolates each test file in its own worker
// (--no-isolate would break this); once abandoned, the process stays so.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { abandonUpdate, installVersion } from "../../src/updater.js";
import { fakeNpm } from "../helpers/fakeNpm.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

// The session ends the instant the delete of the .tmp folder returns (fs.rm can't be aborted).
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      await real.rm(...args);
      if (String(args[0]).endsWith(".tmp")) abandonUpdate();
    },
  };
});

afterAll(removeTempDirs);

// The lock is released by then: versions/<v> may be another server's install, just renamed into place.
it("#304: an install abandoned while it deletes a stale .tmp leaves versions/<v> where it is and runs no npm", async () => {
  const home = makeStore();
  const dir = join(home, "versions", "0.27.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "marker"), "kept");
  const npm = fakeNpm();
  await expect(installVersion(home, "0.27.0", { npmCli: npm.npmCli, selftest: async () => ({ ok: true, tools: 14 }) })).rejects.toThrow("the update was abandoned");
  expect(readdirSync(join(home, "versions"))).toEqual(["0.27.0"]);
  expect(existsSync(join(dir, "marker"))).toBe(true);
  expect(npm.calls()).toEqual([]);
});
