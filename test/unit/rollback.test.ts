// #304 slice 1 (ADR 0002 decision 5): `rollback [v]` takes the update lock, marks the current
// version bad and switches to v, else the pointer's previous, else the newest good version below.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, isBad, markBad, readPointer, rollback, rollbackCommand, SERVER_COMMANDS, writePointer } from "../../src/launch.cjs";
import { fakeVersion, makeStore, removeTempDirs } from "../helpers/launcherStore.js";

let home: string;
beforeEach(() => {
  home = makeStore();
});
afterEach(removeTempDirs);

const install = (...vs: string[]) => vs.forEach((v) => fakeVersion(home, v));
const point = (version: string, previous: string | null) => writePointer(home, { format: 1, version, previous });
const pointerText = () => readFileSync(join(home, "current"), "utf8");

describe("#304: rollback", () => {
  it("goes back to the previous version, marks the one it leaves bad and keeps it as previous", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    expect(rollback(home)).toEqual({ ok: true, from: "0.5.0", to: "0.4.0" });
    expect(readPointer(home)).toEqual({ format: 1, version: "0.4.0", previous: "0.5.0" });
    expect(isBad(home, "0.5.0")).toBe(true);
    expect(isBad(home, "0.4.0")).toBe(false);
  });

  it("goes to the version it is given, not to previous", () => {
    install("0.3.0", "0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    expect(rollback(home, "0.3.0")).toEqual({ ok: true, from: "0.5.0", to: "0.3.0" });
    expect(readPointer(home)?.version).toBe("0.3.0");
    expect(isBad(home, "0.5.0")).toBe(true);
  });

  it("without previous, goes to the newest good version below the current one", () => {
    install("0.3.0", "0.4.0", "0.5.0", "0.6.0");
    point("0.5.0", null);
    markBad(home, "0.4.0");
    // 0.6.0 is newer than the current one, 0.4.0 is bad: 0.3.0 is the one.
    expect(rollback(home)).toMatchObject({ ok: true, to: "0.3.0" });
  });

  it("skips a previous that is no longer installed or is bad", () => {
    install("0.3.0", "0.5.0");
    point("0.5.0", "0.4.0"); // pruned
    expect(rollback(home)).toMatchObject({ ok: true, to: "0.3.0" });

    install("0.4.0", "0.6.0");
    point("0.6.0", "0.5.0");
    markBad(home, "0.5.0");
    expect(rollback(home)).toMatchObject({ ok: true, to: "0.4.0" });
  });

  it("allows a version it is given that is marked bad, clears its mark and says so", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", null);
    markBad(home, "0.4.0");
    expect(rollback(home, "0.4.0")).toEqual({ ok: true, from: "0.5.0", to: "0.4.0", note: "0.4.0 was marked bad; the mark is cleared" });
    expect(isBad(home, "0.4.0")).toBe(false);
    expect(isBad(home, "0.5.0")).toBe(true);
  });

  it("refuses, changing nothing, when there is nothing to go back to", () => {
    install("0.5.0");
    point("0.5.0", null);
    const before = pointerText();
    const result = rollback(home);
    expect(result.ok).toBe(false);
    expect(pointerText()).toBe(before);
    expect(isBad(home, "0.5.0")).toBe(false);
  });

  it("refuses, changing nothing, a version that is not installed, malformed, or the current one", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    const before = pointerText();
    for (const v of ["0.9.9", "latest", "../0.4.0", "0.5.0"]) expect(rollback(home, v).ok, v).toBe(false);
    expect(pointerText()).toBe(before);
    expect(isBad(home, "0.5.0")).toBe(false);
  });

  it("refuses, changing nothing, while another update holds the lock, and releases the lock when it is done", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    const release = acquireLock(home);
    expect(release).not.toBeNull();
    const before = pointerText();
    expect(rollback(home).ok).toBe(false);
    expect(pointerText()).toBe(before);
    expect(isBad(home, "0.5.0")).toBe(false);
    release?.();
    expect(rollback(home).ok).toBe(true);
    expect(existsSync(join(home, "update", "lock"))).toBe(false);
  });

  it("a second rollback skips the version the first one left, which is marked bad", () => {
    install("0.3.0", "0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    expect(rollback(home)).toMatchObject({ ok: true, to: "0.4.0" });
    // previous is now 0.5.0 (bad, and newer): the next step back is 0.3.0.
    expect(rollback(home)).toMatchObject({ ok: true, from: "0.4.0", to: "0.3.0" });
  });

  it("leaves from the version that would start, when the pointer names one that is not installed", () => {
    install("0.3.0", "0.4.0");
    point("0.5.0", null); // pruned or half-installed: the launcher runs 0.4.0 instead
    expect(rollback(home)).toEqual({ ok: true, from: "0.4.0", to: "0.3.0" });
    expect(isBad(home, "0.4.0")).toBe(true);
  });

  it("does not take a previous that is newer than the version it leaves", () => {
    install("0.3.0", "0.4.0", "0.5.0");
    point("0.4.0", "0.5.0");
    expect(rollback(home)).toMatchObject({ ok: true, from: "0.4.0", to: "0.3.0" });
  });

  it("when the pointer cannot be written, refuses and leaves no mark, and releases the lock", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    // Something else is at the pointer's temp-file rename target: replace `current` by a directory.
    rmSync(join(home, "current"));
    mkdirSync(join(home, "current"));
    const result = rollback(home);
    expect(result.ok).toBe(false);
    expect(isBad(home, "0.5.0")).toBe(false);
    expect(existsSync(join(home, "update", "lock"))).toBe(false);
  });

  it("refuses when nothing is installed", () => {
    expect(rollback(home).ok).toBe(false);
  });

  it("works from the newest version when there is no pointer", () => {
    install("0.4.0", "0.5.0");
    expect(rollback(home)).toMatchObject({ ok: true, from: "0.5.0", to: "0.4.0" });
  });
});

describe("#304: rollback command", () => {
  it("prints what it did and exits 0", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    const out: string[] = [];
    expect(rollbackCommand([], home, (s) => out.push(s))).toBe(0);
    expect(out.join("")).toMatch(/rolled back 0\.5\.0 .*0\.4\.0/);
  });

  it("passes the version argument on and prints a note", () => {
    install("0.3.0", "0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    markBad(home, "0.3.0");
    const out: string[] = [];
    expect(rollbackCommand(["0.3.0"], home, (s) => out.push(s))).toBe(0);
    expect(out.join("")).toContain("0.3.0 was marked bad");
  });

  it("prints why and exits 1 when it refuses", () => {
    install("0.5.0");
    point("0.5.0", null);
    const out: string[] = [];
    expect(rollbackCommand([], home, (s) => out.push(s))).toBe(1);
    expect(out.join("")).toMatch(/nothing to roll back to/);
  });

  it("returns 1 with a message, instead of throwing, when the store cannot be written", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    rmSync(join(home, "current"));
    mkdirSync(join(home, "current"));
    const out: string[] = [];
    expect(rollbackCommand([], home, (s) => out.push(s))).toBe(1);
    expect(out.join("")).toMatch(/^mcp-teams: /);
  });

  it("refuses more than one argument", () => {
    install("0.4.0", "0.5.0");
    point("0.5.0", "0.4.0");
    const out: string[] = [];
    expect(rollbackCommand(["0.4.0", "0.3.0"], home, (s) => out.push(s))).toBe(1);
    expect(readPointer(home)?.version).toBe("0.5.0");
  });

  it("is a command that ends without serving MCP", () => {
    expect(SERVER_COMMANDS.has("rollback")).toBe(true);
  });
});
