// #304: the session ends mid-operation. A file of its own: the abandon flag is per process, and vitest
// isolates each test file in its own worker (--no-isolate would break this); once abandoned, the process stays so.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { abandonUpdate, atomicWriteAsync } from "../../src/updater.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterAll(removeTempDirs);

// The lock is released by then, so the file may be another server's: no retry may land on it.
it("#304: a write abandoned while its rename waits to retry renames no more and removes its temp file", async () => {
  const home = makeStore();
  const target = join(home, "current");
  let calls = 0;
  const busy = (async () => {
    calls++;
    abandonUpdate();
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  }) as never;
  await expect(atomicWriteAsync(target, "{}", { rename: busy })).rejects.toThrow("the update was abandoned");
  expect(calls).toBe(1);
  expect(existsSync(target)).toBe(false);
  expect(readdirSync(home)).toEqual([]);
});
