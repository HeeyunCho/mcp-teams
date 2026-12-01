import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JS script without types
import * as bump from "../../scripts/bump-version.mjs";
import { git, gitEnv } from "../helpers/gitRepo.js";

// The release steps of .github/workflows/version.yml, run from the YAML itself on temporary repositories: a bare
// "origin" and clones of it. Nothing here reaches the real repository, its tags or its version files.

const VERSION_SAMPLES: Readonly<Record<string, (version: string) => string>> = bump.VERSION_SAMPLES;

/** A spawn of bash, git and node per step; a busy machine can make these slow. */
const TIMEOUT_MS = 60_000;

/** The `run: |` block of a step in version.yml, without its indentation. */
function stepScript(name: string) {
  const lines = readFileSync(".github/workflows/version.yml", "utf8").split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  const run = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  if (start < 0 || run < 0) throw new Error(`version.yml has no step "${name}" with a run block`);
  const indent = lines[run].search(/\S/);
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    body.push(line.slice(indent + 2));
  }
  return body.join("\n");
}

/** Runs a step as the runner does (`bash -e`), in `cwd`, with `node` being the Node that runs this test. */
function runStep(name: string, cwd: string, env: Record<string, string>) {
  const PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`;
  return execFileSync("bash", ["-e", "-c", stepScript(name)], { cwd, env: { ...gitEnv(), PATH, ...env }, encoding: "utf8", stdio: "pipe" });
}

let root: string;
let origin: string;
/** The commit on origin's main that every clone starts from. */
let seed: string;

/** A new folder under the temporary root with the bump script and the version files at 0.2.16, not in any repository. */
function project(name: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync("scripts/bump-version.mjs", join(dir, "scripts", "bump-version.mjs"));
  for (const [file, sample] of Object.entries(VERSION_SAMPLES)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), sample("0.2.16"));
  }
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-teams-release-"));
  origin = join(root, "origin.git");
  mkdirSync(origin);
  git(origin, "init", "-q", "--bare", "-b", "main");

  const first = project("first");
  git(first, "init", "-q", "-b", "main");
  git(first, "add", ".");
  git(first, "commit", "-q", "-m", "chore: first");
  git(first, "push", "-q", origin, "main");
  seed = git(first, "rev-parse", "HEAD");
}, TIMEOUT_MS);

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function clone(name: string) {
  const dir = join(root, name);
  git(root, "clone", "-q", origin, dir);
  return dir;
}

/** A commit on top of the clone's HEAD, pushed to origin's main. Returns its id. */
function merge(dir: string, message: string) {
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
  git(dir, "push", "-q", "origin", "HEAD:main");
  return git(dir, "rev-parse", "HEAD");
}

/** What the bump step leaves in a clone: the version files changed, nothing committed. */
function bumpVersionFiles(dir: string, version: string) {
  for (const [file, sample] of Object.entries(VERSION_SAMPLES)) writeFileSync(join(dir, file), sample(version));
}

const originMain = () => git(origin, "rev-parse", "main");
const originTags = () => git(origin, "tag", "--list").split("\n").filter(Boolean);

// The steps run under bash, as on the workflow's ubuntu-latest; the Windows CI job doesn't run the workflow.
describe.skipIf(process.platform === "win32")("version.yml Commit and tag", { timeout: TIMEOUT_MS }, () => {
  it("pushes the release commit to main and the tag together", () => {
    const work = clone("work");
    bumpVersionFiles(work, "0.2.17");
    runStep("Commit and tag", work, { VERSION: "0.2.17" });

    expect(originMain()).toBe(git(work, "rev-parse", "HEAD"));
    expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.2.17");
    expect(git(origin, "rev-parse", "v0.2.17")).toBe(originMain());
  });

  // 2026-10-31: main moved during the run; main was refused, but the tag landed and blocked every later release.
  it("leaves no tag on origin when main moved on and the push is refused", () => {
    const work = clone("work");
    const moved = merge(clone("other"), "fix: merged during the run");

    bumpVersionFiles(work, "0.2.17");
    expect(() => runStep("Commit and tag", work, { VERSION: "0.2.17" })).toThrow();

    expect(originMain()).toBe(moved);
    expect(originTags()).toEqual([]);
  });

  it("leaves main alone when the tag appeared on origin after the checkout", () => {
    const work = clone("work");
    const other = clone("other");
    git(other, "tag", "v0.2.17");
    git(other, "push", "-q", "origin", "v0.2.17");

    bumpVersionFiles(work, "0.2.17");
    expect(() => runStep("Commit and tag", work, { VERSION: "0.2.17" })).toThrow();

    expect(originMain()).toBe(seed);
    expect(git(origin, "rev-parse", "v0.2.17")).toBe(seed);
  });
});

describe.skipIf(process.platform === "win32")("version.yml Bump version, then Commit and tag", { timeout: TIMEOUT_MS }, () => {
  // The state 2026-10-31 left: a tag for the next version on a commit that isn't on main. The clone sees it as
  // the workflow's checkout does (fetch-depth: 0 fetches every tag, on main or not).
  it("releases the next free version past a stray tag and leaves that tag where it is", () => {
    const other = clone("other");
    git(other, "commit", "-q", "--allow-empty", "-m", "chore(release): v0.2.17");
    git(other, "tag", "v0.2.17");
    git(other, "push", "-q", "origin", "v0.2.17");
    const stray = git(other, "rev-parse", "v0.2.17");
    git(other, "reset", "-q", "--hard", seed);
    merge(other, "fix: y");

    const work = clone("work");
    const output = join(root, "github-output");
    writeFileSync(output, "");
    runStep("Bump version", work, { LEVEL: "auto", GITHUB_OUTPUT: output });
    expect(readFileSync(output, "utf8")).toBe("release=true\nversion=0.2.18\nextension=0.2.16\n"); // the extension has no ext-v tag yet: released as it is (#219)

    runStep("Commit and tag", work, { VERSION: "0.2.18" });
    expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.2.18");
    expect(git(origin, "rev-parse", "v0.2.18")).toBe(originMain());
    expect(JSON.parse(git(origin, "show", "main:package.json")).version).toBe("0.2.18");
    expect(git(origin, "rev-parse", "v0.2.17")).toBe(stray);
  });
});

// #219: the extension has its own version line and tags (ext-vX.Y.Z). It moves only when extension/ changed.
describe.skipIf(process.platform === "win32")("#219: version.yml and the extension's own line", { timeout: TIMEOUT_MS }, () => {
  /** origin's main with the extension's current version (0.2.16, the seed's) tagged ext-v0.2.16, as after a release. */
  function tagExtension() {
    const work = clone("tagger");
    git(work, "tag", "ext-v0.2.16");
    git(work, "push", "-q", "origin", "ext-v0.2.16");
  }

  /** A commit on origin's main that writes `file` (relative to the root), and the step output of Bump version over it. */
  function mergeAndBump(file: string, text: string, message: string) {
    const other = clone("other");
    mkdirSync(dirname(join(other, file)), { recursive: true });
    writeFileSync(join(other, file), text);
    git(other, "add", ".");
    merge(other, message);
    const work = clone("work");
    const output = join(root, "github-output");
    writeFileSync(output, "");
    runStep("Bump version", work, { LEVEL: "auto", GITHUB_OUTPUT: output });
    return { work, output: readFileSync(output, "utf8") };
  }

  it("Commit and tag names both versions and pushes both tags with main when the extension moved", () => {
    const work = clone("work");
    bumpVersionFiles(work, "0.2.17");
    runStep("Commit and tag", work, { VERSION: "0.2.17", EXTENSION: "1.0.1" });

    expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.2.17 (extension 1.0.1)");
    expect(git(origin, "rev-parse", "v0.2.17")).toBe(originMain());
    expect(git(origin, "rev-parse", "ext-v1.0.1")).toBe(originMain());
  });

  it("leaves neither tag on origin when main moved on and the push is refused", () => {
    const work = clone("work");
    const moved = merge(clone("other"), "fix: merged during the run");
    bumpVersionFiles(work, "0.2.17");
    expect(() => runStep("Commit and tag", work, { VERSION: "0.2.17", EXTENSION: "1.0.1" })).toThrow();

    expect(originMain()).toBe(moved);
    expect(originTags()).toEqual([]);
  });

  it("a release that touches only src/ leaves extension/manifest.json alone and tags the package only", () => {
    tagExtension();
    const { work, output } = mergeAndBump("src/index.ts", "export {};\n", "fix: server only");
    expect(output).toBe("release=true\nversion=0.2.17\nextension=\n");
    expect(git(work, "status", "--porcelain", "--", "extension")).toBe("");

    runStep("Commit and tag", work, { VERSION: "0.2.17", EXTENSION: "" });
    expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.2.17");
    expect(originTags().sort()).toEqual(["ext-v0.2.16", "v0.2.17"]);
    expect(JSON.parse(git(origin, "show", "main:extension/manifest.json")).version).toBe("0.2.16");
  });

  it("a release that changes a file under extension/ bumps the extension by that change's commits and tags it", () => {
    tagExtension();
    const { work, output } = mergeAndBump("extension/popup.js", "// new\n", "fix(extension): popup");
    expect(output).toBe("release=true\nversion=0.2.17\nextension=0.2.17\n");

    runStep("Commit and tag", work, { VERSION: "0.2.17", EXTENSION: "0.2.17" });
    expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.2.17 (extension 0.2.17)");
    expect(git(origin, "rev-parse", "ext-v0.2.17")).toBe(originMain());
    expect(JSON.parse(git(origin, "show", "main:extension/manifest.json")).version).toBe("0.2.17");
  });

  it("a change to the manifest's version fields alone doesn't move the extension", () => {
    tagExtension();
    const manifest = JSON.stringify({ version: "0.2.16", version_name: "0.2.16-local" }, null, 2);
    const { output } = mergeAndBump("extension/manifest.json", manifest, "chore: version name by hand");
    expect(output).toBe("release=true\nversion=0.2.17\nextension=\n");
  });
});

// #317: a release is cut by hand, from the commits since the last vX.Y.Z tag, at the level asked for.
describe.skipIf(process.platform === "win32")("#317: version.yml releases on demand", { timeout: TIMEOUT_MS }, () => {
  /** Runs Bump version in a fresh clone of origin with `level`; returns the clone and the step's output. */
  function bumpAt(level: string) {
    const work = clone("work");
    const output = join(root, "github-output");
    writeFileSync(output, "");
    runStep("Bump version", work, { LEVEL: level, GITHUB_OUTPUT: output });
    return { work, output: readFileSync(output, "utf8") };
  }

  /** Tags origin's main as it is now with `tags` (e.g. the package's v0.2.16 and the extension's ext-v0.2.16). */
  let releases = 0;
  function release(...tags: string[]) {
    const tagger = clone(`tagger-${++releases}`);
    for (const tag of tags) git(tagger, "tag", tag);
    git(tagger, "push", "-q", "origin", ...tags);
  }

  it("bumps by the commits since the last v tag only", () => {
    const other = clone("other");
    merge(other, "feat!: before the last release");
    release("v0.2.16", "ext-v0.2.16");
    merge(other, "fix: after it");

    expect(bumpAt("auto").output).toBe("release=true\nversion=0.2.17\nextension=\n");
  });

  it("reads the range from the last v tag, not from a later ext-v tag", () => {
    const other = clone("other");
    release("v0.2.16");
    merge(other, "feat!: after the last release");
    release("ext-v0.2.16");

    expect(bumpAt("auto").output).toBe("release=true\nversion=0.3.0\nextension=\n");
  });

  it("applies an explicit level whatever the commits say", () => {
    release("v0.2.16", "ext-v0.2.16");
    merge(clone("other"), "fix: small");

    const { work, output } = bumpAt("minor");
    expect(output).toBe("release=true\nversion=0.3.0\nextension=\n");
    expect(JSON.parse(readFileSync(join(work, "package.json"), "utf8")).version).toBe("0.3.0");
  });

  it("bumps nothing when nothing was committed since the last v tag", () => {
    release("v0.2.16", "ext-v0.2.16");

    const { work, output } = bumpAt("auto");
    expect(output).toBe("release=false\n");
    expect(git(work, "status", "--porcelain")).toBe("");
  });

  it("commits and tags only when Bump version released, and republish skips the bump", () => {
    const yml = readFileSync(".github/workflows/version.yml", "utf8");
    expect(yml).toMatch(/^ {8}if: steps\.bump\.outputs\.release == 'true'$/m);
    expect(yml).toMatch(/- name: Bump version\n {8}if: inputs\.level != 'republish'$/m);
  });

  it("fails, not skips, a run on a branch other than main", () => {
    expect(() => runStep("Only from main", clone("work"), { GITHUB_REF: "refs/heads/feature" })).toThrow(/main only/);
    expect(() => runStep("Only from main", clone("main"), { GITHUB_REF: "refs/heads/main" })).not.toThrow();
  });

  it("an explicit level reads no messages, and a long history doesn't fail the step", () => {
    const other = clone("other");
    for (let i = 0; i < 30; i++) git(other, "commit", "-q", "--allow-empty", "-m", `fix: ${"x".repeat(4_000)} ${i}`);
    git(other, "push", "-q", "origin", "HEAD:main");
    expect(bumpAt("patch").output).toBe("release=true\nversion=0.2.17\nextension=0.2.16\n");
  });
});

describe("#317: version.yml triggers", () => {
  /** The top-level `on:` block of version.yml. */
  const triggers = () => {
    const yml = readFileSync(".github/workflows/version.yml", "utf8");
    return /^on:\n((?: .*\n|\n)*)/m.exec(yml)?.[1] ?? "";
  };

  it("runs only by hand, never on a push", () => {
    expect(triggers()).toMatch(/^ {2}workflow_dispatch:/m);
    expect(triggers()).not.toMatch(/^ {2}push:/m);
  });

  it("takes a level of auto, patch, minor, major or republish, auto by default", () => {
    expect(triggers()).toMatch(/options: \[auto, patch, minor, major, republish\]/);
    expect(triggers()).toMatch(/default: auto/);
  });
});

describe("version.yml step order", () => {
  /** Each step of the bump job: its text, from its `- ` line to the next step's. */
  function steps() {
    const lines = readFileSync(".github/workflows/version.yml", "utf8").split(/\r?\n/);
    const first = lines.findIndex((l) => l.trim() === "steps:");
    const indent = lines.findIndex((l, i) => i > first && l.trim().startsWith("- "));
    const at = lines[indent].search(/\S/);
    const out: string[] = [];
    for (const line of lines.slice(indent)) {
      if (line.search(/\S/) === at && line.trim().startsWith("- ")) out.push(line);
      else out[out.length - 1] += `\n${line}`;
    }
    return out;
  }
  const named = (name: string) => steps().findIndex((s) => s.split("\n")[0].trim() === `- name: ${name}`);

  // #96: npm test builds dist/ before the bump, so without a build after it the published dist/build.json
  // would name the previous version.
  it("builds again after the version bump and before publishing", () => {
    const all = steps();
    const builds = all.map((s, i) => (/^\s*(- )?run: npm run build\s*$/m.test(s) ? i : -1)).filter((i) => i >= 0);
    expect(named("Bump version")).toBeGreaterThanOrEqual(0);
    expect(named("Publish to npm")).toBeGreaterThanOrEqual(0);
    // The build that npm test makes, before the bump.
    const test = all.findIndex((s) => /^\s*- run: npm test\s*$/m.test(s));
    expect(test).toBeGreaterThanOrEqual(0);
    expect(test).toBeLessThan(named("Bump version"));
    const between = builds.filter((i) => i > named("Bump version") && i < named("Publish to npm"));
    expect(between, "a step that runs npm run build between Bump version and Publish to npm").toHaveLength(1);
  });
});

describe("gitEnv test helper", { timeout: TIMEOUT_MS }, () => {
  // Git on Windows can't open os.devNull (\\.\nul) as a config file and every command dies, so it must be a real file.
  it("points git's user config at a real, empty file", () => {
    const config = gitEnv().GIT_CONFIG_GLOBAL as string;
    expect(statSync(config).isFile()).toBe(true);
    expect(statSync(config).size).toBe(0);
  });

  it("keeps user and system config out", () => {
    expect(gitEnv().GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(git(root, "config", "--global", "--list")).toBe("");
  });
});

describe("bump-version CLI and git tags", { timeout: TIMEOUT_MS }, () => {
  const runCli = (dir: string) =>
    execFileSync(process.execPath, [join(dir, "scripts", "bump-version.mjs"), "patch"], { env: gitEnv(), encoding: "utf8", stdio: "pipe" }).trim();

  it("moves past a tag in the repository it is in", () => {
    const work = clone("work");
    git(work, "tag", "v0.2.17");
    expect(runCli(work).split("\n")[0]).toBe("version=0.2.18");
  });

  it("fails without writing anything when it can't read the tags", () => {
    const plain = project("plain");
    expect(() => runCli(plain)).toThrow(/git tags/);
    expect(JSON.parse(readFileSync(join(plain, "package.json"), "utf8")).version).toBe("0.2.16");
  });
});
