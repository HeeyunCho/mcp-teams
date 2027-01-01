// #304 slice 1: `rollback` through the real entry points, as a user runs it:
// `node ~/.mcp-teams/launch.cjs rollback [v]` and `npx mcp-teams rollback [v]` (dist/index.js).
import { spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isBad, readPointer, writePointer } from "../../src/launch.cjs";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

let home: string;
beforeEach(() => {
  home = makeStore();
  // The version to leave cannot start at all: rollback must not need it.
  fakeVersion(home, "0.5.0", { indexJs: "throw new Error('broken release');\n" });
  fakeVersion(home, "0.4.0");
  writePointer(home, { format: 1, version: "0.5.0", previous: "0.4.0" });
  copyFileSync(join("dist", "launch.cjs"), join(home, "launch.cjs"));
});
afterEach(removeTempDirs);

const run = (script: string, args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { env: { ...process.env, TEAMS_MCP_HOME: home }, encoding: "utf8", timeout: 20_000 });

describe("#304: rollback entry points", () => {
  it("launch.cjs rollback works while the current version cannot start", () => {
    const r = run(join(home, "launch.cjs"), ["rollback"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/rolled back 0\.5\.0 -> 0\.4\.0/);
    expect(readPointer(home)?.version).toBe("0.4.0");
    expect(isBad(home, "0.5.0")).toBe(true);
  });

  it("launch.cjs rollback exits 1 and changes nothing for a version that is not installed", () => {
    const r = run(join(home, "launch.cjs"), ["rollback", "0.1.0"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/not an installed version/);
    expect(readPointer(home)?.version).toBe("0.5.0");
  });

  it("npx mcp-teams rollback (dist/index.js) does the same", () => {
    const r = run(join("dist", "index.js"), ["rollback", "0.4.0"]);
    expect(r.status, r.stderr).toBe(0);
    expect(readPointer(home)).toEqual({ format: 1, version: "0.4.0", previous: "0.5.0" });
  });
});
