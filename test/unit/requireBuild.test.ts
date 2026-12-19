import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requireBuild } from "../helpers/requireBuild.js";

// #305: the system tests run the built code (dist/). Run directly on a checkout with no build,
// they should fail once, saying to build, rather than every test failing in its own way.
const dirs: string[] = [];
const checkout = (files: string[]) => {
  const root = mkdtempSync(join(tmpdir(), "mt-build-"));
  dirs.push(root);
  for (const f of files) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), "");
  }
  return root;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("#305: requireBuild", () => {
  it("#305: a checkout with no dist/ throws, naming the missing file and saying to run npm run build first", () => {
    expect(() => requireBuild(checkout([]))).toThrow(/dist\/index\.js.*missing.*run npm run build first/);
  });

  it("#305: a build missing one of its files (dist/hub.js) throws, naming that file", () => {
    expect(() => requireBuild(checkout(["dist/index.js", "dist/build.json"]))).toThrow(
      "dist/hub.js is missing: run npm run build first (the system tests run the built code)",
    );
  });

  it("#304: a build without the launcher (dist/launch.cjs) throws, naming it", () => {
    expect(() => requireBuild(checkout(["dist/index.js", "dist/hub.js", "dist/build.json"]))).toThrow("dist/launch.cjs is missing");
  });

  it("#305: a built checkout passes", () => {
    expect(() => requireBuild(checkout(["dist/index.js", "dist/hub.js", "dist/launch.cjs", "dist/build.json"]))).not.toThrow();
  });
});
