import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Which Node versions must pass (#23, decided 2026-12-02): CI tests Node 20 and 24 on Linux and Windows, releases
// build and publish on Node 24, engines stays ">=20", and docs/testing.md says so. Read as text: no YAML parser here.

/** The jobs of a workflow file, by id: each job's lines, without the id line. */
function jobs(file: string): Map<string, string> {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const start = lines.findIndex((l) => l === "jobs:");
  const found = new Map<string, string>();
  let id: string | undefined;
  for (const line of lines.slice(start + 1)) {
    const header = /^ {2}([\w-]+):\s*$/.exec(line);
    if (header) {
      id = header[1];
      found.set(id, "");
    } else if (id && !/^\s*#/.test(line)) found.set(id, `${found.get(id)}${line}\n`);
  }
  return found;
}

/** The values of `key: [a, b]` in a job, or undefined. */
function list(job: string, key: string): string[] | undefined {
  const m = new RegExp(`^\\s+${key}:\\s*\\[([^\\]]*)\\]`, "m").exec(job);
  return m?.[1].split(",").map((v) => v.trim());
}

describe("Node versions (#23)", () => {
  const ci = jobs(".github/workflows/ci.yml");
  const matrixJobs = [...ci].filter(([, job]) => /^\s+matrix:/m.test(job));

  it("CI runs npm test on Node 20 and 24, each on Linux and Windows, without cancelling the others", () => {
    expect(matrixJobs).toHaveLength(1);
    const [, job] = matrixJobs[0];
    expect(list(job, "node-version")).toEqual(["20", "24"]);
    expect(list(job, "os")).toEqual(["ubuntu-latest", "windows-latest"]);
    expect(job).toMatch(/^\s+fail-fast: false$/m);
    expect(job).toMatch(/^\s+runs-on: \$\{\{ matrix\.os \}\}$/m);
    expect(job).toMatch(/^\s+node-version: \$\{\{ matrix\.node-version \}\}$/m);
    expect(job).toMatch(/^\s+- run: npm test$/m);
  });

  it("keeps the check named test, which the ruleset Protect main requires, failing unless every leg passed", () => {
    const [matrixId] = matrixJobs[0];
    const test = ci.get("test");
    expect(test).toBeDefined();
    expect(test).toMatch(new RegExp(`^\\s+needs: ${matrixId}$`, "m"));
    // A required check that is skipped counts as passed, so it must run even when a leg failed.
    expect(test).toMatch(/^\s+if: always\(\)$/m);
    // Anything but success (failure, cancelled, skipped) fails it; "== failure" would let a cancelled leg pass.
    expect(test).toContain(`"\${{ needs.${matrixId}.result }}" != "success"`);
    expect(test).toMatch(/^\s+exit 1$/m);
    // The job's id is the check's name: a `name:` would rename it, and the required check would never report.
    expect(test).not.toMatch(/^ {4}name:/m);
  });

  it("releases build and publish on Node 24", () => {
    const versions = [...readFileSync(".github/workflows/version.yml", "utf8").matchAll(/^\s+node-version: (\S+)/gm)].map(
      (m) => m[1],
    );
    expect(versions).toEqual(["24"]);
  });

  it("package.json still accepts Node 20", () => {
    expect(JSON.parse(readFileSync("package.json", "utf8")).engines.node).toBe(">=20");
  });

  it("docs/testing.md states that Node 20 and 24 must pass", () => {
    expect(readFileSync("docs/testing.md", "utf8")).toMatch(/Node 20 and 24 must pass/);
  });
});
