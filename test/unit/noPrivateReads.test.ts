// #35 (#186): tests never read the bridge's private fields or call its private methods
// (docs/testing.md, "Writing a test"). What a test needs to see gets a read-only getter, marked
// "for tests" (`queued`, `running`, `peerCount`...), and what it needs to cause goes through
// public API or the bridge's real inputs (a socket, a listener's error). This scan is a backstop,
// not a guarantee: it catches the usual casts that reach past TypeScript's `private`
// (`(hub as any).peers`, `?.peers`, `["peers"]`, and each key of an `as unknown as { ... }` type)
// to a name ExtensionBridge keeps private, but not, say, a value cast once and read later.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The names ExtensionBridge declares private (fields, methods, getters, constructor parameters). */
function privateNames(): Set<string> {
  const source = readFileSync(join(ROOT, "src", "bridge.ts"), "utf8");
  const start = source.indexOf("export class ExtensionBridge");
  expect(start, "src/bridge.ts declares ExtensionBridge").toBeGreaterThan(-1);
  const names = new Set<string>();
  for (const m of source.slice(start).matchAll(/^\s+private (?:(?:readonly|async|get|static) )*(\w+)/gm)) names.add(m[1]);
  return names;
}

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? testFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

/** The keys at the top level of the object type that starts at `text[open]` (a `{`). */
function topLevelKeys(text: string, open: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === ">" && text[i - 1] === "=") continue; // an arrow, not a closing bracket
    if (c === "{" || c === "(" || c === "[" || c === "<") depth++;
    else if (c === "}" || c === ")" || c === "]" || c === ">") {
      if (--depth === 0) break;
    } else if (depth === 1) {
      const key = /^(\w+)\??\s*[:(]/.exec(text.slice(i));
      if (key && /[{;,\s]/.test(text[i - 1])) {
        keys.push(key[1]);
        i += key[1].length - 1;
      }
    }
  }
  return keys;
}

/**
 * Every place in a test file that reaches a member through a cast: `(x as any).name`,
 * `(x as any)?.name`, `(x as any)["name"]`, and each key of `(x as unknown as { name: ... })`.
 */
function castReads(text: string): { name: string; line: number }[] {
  const found: { name: string; line: number }[] = [];
  const lineOf = (index: number) => text.slice(0, index).split("\n").length;
  for (const m of text.matchAll(/ as any\)(?:\?\.|\.|\[\s*["'`])(\w+)/g)) found.push({ name: m[1], line: lineOf(m.index!) });
  for (const m of text.matchAll(/ as unknown as \{/g)) {
    const open = m.index! + m[0].length - 1;
    for (const name of topLevelKeys(text, open)) found.push({ name, line: lineOf(m.index!) });
  }
  return found;
}

describe("#35: tests read no private state of the bridge", () => {
  it("the scan knows ExtensionBridge's private names (it would pass vacuously otherwise)", () => {
    const names = privateNames();
    for (const name of ["peers", "turns", "hub", "sockets", "restartHub", "closeSlowPeer"]) expect(names, name).toContain(name);
  });

  it("the scan finds each form of cast: .name, ?.name, [\"name\"], and every key of an `as unknown as` type", () => {
    const sample = [
      "(hub as any).peers.size;",
      "(hub as any)?.turns;",
      '(hub as any)["sockets"];',
      "(hub as any)['handshaking'];",
      "(peer as unknown as { hub: { send: (d: string) => void }; restartHub(): void; closed?: boolean }).hub;",
    ].join("\n");
    expect(castReads(sample).map((r) => r.name)).toEqual(["peers", "turns", "sockets", "handshaking", "hub", "restartHub", "closed"]);
  });

  it("no test reaches a private field or method of ExtensionBridge through a cast", () => {
    const names = privateNames();
    const self = fileURLToPath(import.meta.url);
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
