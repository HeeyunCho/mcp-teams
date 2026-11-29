import { describe, expect, it } from "vitest";
// @ts-expect-error -- a plain .mjs script without types
import { parseArgs } from "../../scripts/test-load.mjs";

// #185: scripts/test-load.mjs (npm run test:load) runs test files again and again under load.
describe("#185: test-load options", () => {
  it("defaults to 4 in parallel, 5 rounds and no busy loops, and keeps the files in order", () => {
    expect(parseArgs(["test/a.test.ts", "test/b.test.ts"])).toEqual({ parallel: 4, rounds: 5, busy: 0, files: ["test/a.test.ts", "test/b.test.ts"] });
  });

  it("takes --parallel, --rounds and --busy before or after the files, and skips a bare --", () => {
    expect(parseArgs(["--parallel", "2", "--", "test/a.test.ts", "--rounds", "10", "--busy", "0"])).toEqual({ parallel: 2, rounds: 10, busy: 0, files: ["test/a.test.ts"] });
  });

  it.each([
    [["--parallel"], /--parallel needs a whole number of at least 1, got nothing/],
    [["--rounds", "0", "x.test.ts"], /--rounds needs a whole number of at least 1, got "0"/],
    [["--busy", "-1", "x.test.ts"], /--busy needs a whole number of at least 0/],
    [["--parallel", "two", "x.test.ts"], /--parallel needs a whole number/],
    [["--times", "3", "x.test.ts"], /unknown option --times/],
    [["--rounds", "3"], /name at least one test file/],
  ])("rejects %j", (argv, error) => {
    expect(() => parseArgs(argv)).toThrow(error);
  });
});
