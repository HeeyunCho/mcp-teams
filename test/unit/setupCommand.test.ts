// The native host runs dist/hub.js from the copy setup ran from (#123). npx keeps a folder per spec
// as typed, so `npx mcp-teams setup` would register another copy than the `mcp-teams@latest` the
// AI apps run, one that never updates, and the version switch would never fire. So users are told
// to run setup as `npx -y mcp-teams@latest setup`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Every file under `dir`. */
const filesUnder = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));

describe("#123: how users are told to run setup", () => {
  // Left out: the README's images and their descriptions (scripts/readme-images renders them), and
  // extension/, which ships on its own line.
  it("#123: the server's messages, the README and the skills name mcp-teams@latest", () => {
    const stale = ["README.md", ...filesUnder("src"), ...filesUnder("skills")].flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) => (/(npx mcp-teams|`mcp-teams) setup/.test(line) && !/!\[|<img/.test(line) ? [`${file}:${i + 1}`] : [])),
    );
    expect(stale).toEqual([]);
  });
});
