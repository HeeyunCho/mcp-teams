// #304: the session ends while the rename waits to retry (Windows: antivirus holds a file). A file
// of its own: once abandoned, the process stays so (the flag is per process, and vitest isolates each
// test file in its own worker; --no-isolate would break this).
import { expect, it } from "vitest";
import { abandonUpdate, renameWithRetry } from "../../src/updater.js";

// The lock is released by then, so another server may be rebuilding the .tmp this would move.
it("#304: a rename waiting to retry gives up once the update is abandoned", async () => {
  let calls = 0;
  const busy = (() => {
    calls++;
    // The session ends while the first attempt has failed and its retry is pending.
    if (calls === 1) setTimeout(abandonUpdate, 0);
    throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
  }) as never;
  await expect(renameWithRetry("from", "to", { delayMs: 20, rename: busy })).rejects.toThrow("the update was abandoned");
  expect(calls).toBe(1);
});
