// #305: the system tests run the built code (dist/), which `npm test` and `npm run test:system`
// build first. A file run directly (`npx vitest run test/system/<file>`) on a checkout with no
// build calls this at its top level, so the file fails once, saying to build, instead of every
// test failing in its own way. It never builds: that could run stale or unexpected code.
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The files `npm run build` writes that the system tests start or read. "dist/hub.js" is
 * nativeHost.ts's HUB_JS, written out here because importing that helper would load the bridge
 * (src/bridge.ts, ws) and the fake extension's harness just to check that a file exists.
 */
const BUILT = ["dist/index.js", "dist/hub.js", "dist/launch.cjs", "dist/build.json"];

/**
 * Throws, naming the first missing file, unless `root` (default: the working directory) is built.
 * The default is the working directory because the tests start "dist/index.js" relative to it.
 */
export function requireBuild(root = process.cwd()): void {
  const missing = BUILT.find((f) => !existsSync(join(root, f)));
  if (missing) throw new Error(`${missing} is missing: run npm run build first (the system tests run the built code)`);
}
