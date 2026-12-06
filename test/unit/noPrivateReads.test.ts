// #35 (#186): tests never read the bridge's private fields or call its private methods
// (docs/testing.md, "Writing a test"). What a test needs to see gets a read-only getter, marked
// "for tests" (`queued`, `running`, `peerCount`...), and what it needs to cause goes through
// public API or the bridge's real inputs (a socket, a listener's error). This scan keeps it so: a
// cast that reaches past TypeScript's `private` (`(hub as any).peers`,
// `(peer as unknown as { hub: ... }).hub`) to a name ExtensionBridge keeps private fails here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url).pathname;

/** The names ExtensionBridge declares private (fields, methods, getters, constructor parameters). */
function privateNames(): Set<string> {
  const source = readFileSync(join(ROOT, "src/bridge.ts"), "utf8");
  const start = source.indexOf("export class ExtensionBridge");
  expect(start, "src/bridge.ts declares ExtensionBridge").toBeGreaterThan(-1);
  const names = new Set<string>();
  for (const m of source.slice(start).matchAll(/^\s+private (?:(?:readonly|async|get|static) )*(\w+)/gm)) names.add(m[1]);
  return names;
}

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? testFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

/** Every place in a test file that reaches a member through a cast: `(x as any).name` or `(x as unknown as { name: ... }).name`. */
function castReads(text: string): { name: string; line: number }[] {
  const found: { name: string; line: number }[] = [];
  const lineOf = (index: number) => text.slice(0, index).split("\n").length;
  for (const m of text.matchAll(/ as any\)\.(\w+)/g)) found.push({ name: m[1], line: lineOf(m.index!) });
  for (const m of text.matchAll(/ as unknown as \{\s*(\w+)\??:/g)) found.push({ name: m[1], line: lineOf(m.index!) });
  return found;
}

describe("#35: tests read no private state of the bridge", () => {
  it("the scan knows ExtensionBridge's private names (it would pass vacuously otherwise)", () => {
    const names = privateNames();
    for (const name of ["peers", "turns", "hub", "sockets", "restartHub", "closeSlowPeer"]) expect(names, name).toContain(name);
  });

  it("no test reaches a private field or method of ExtensionBridge through a cast", () => {
    const names = privateNames();
    const self = new URL(import.meta.url).pathname;
    const offenders = testFiles(join(ROOT, "test"))
      .filter((file) => file !== self)
      .flatMap((file) =>
        castReads(readFileSync(file, "utf8"))
          .filter((r) => names.has(r.name))
          .map((r) => `${file.slice(ROOT.length)}:${r.line} .${r.name}`),
      );
    expect(offenders).toEqual([]);
  });
});
