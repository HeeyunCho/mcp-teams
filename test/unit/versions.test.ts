// #192: the bridge reads versions in one place (isReadableVersion). It reads x.y.z only: Chrome
// allows a manifest version of 1 to 4 parts, but every mcp-teams release has 3, so any other form
// counts as unreadable (a dev build), never as older or newer.
import { describe, expect, it } from "vitest";
import { featuresOfExtension, isNewer, isReadableVersion } from "../../src/bridge.js";

describe("isReadableVersion", () => {
  it.each([
    ["1", false],
    ["1.2", false],
    ["1.2.3", true],
    ["0.2.13", true],
    ["10.20.30", true],
    ["1.2.3.4", false],
    ["", false],
    ["v1.2.3", false],
    ["1.2.3-beta", false],
    ["1..3", false],
    ["dev", false],
    ["unknown", false],
  ])("%j: %s", (v, readable) => {
    expect(isReadableVersion(v)).toBe(readable);
  });

  it("is false for anything but a string", () => {
    for (const v of [undefined, null, 123, ["1", "2", "3"], { major: 1 }]) expect(isReadableVersion(v)).toBe(false);
  });

  it("isNewer compares only readable versions: a 1-, 2- or 4-part one is never newer nor older", () => {
    expect(isNewer("0.2.14", "0.2.13")).toBe(true);
    expect(isNewer("0.10.0", "0.9.9")).toBe(true);
    expect(isNewer("0.2.13", "0.2.13")).toBe(false);
    for (const v of ["1", "1.2", "1.2.3.4"]) {
      expect(isNewer(v, "0.0.1")).toBe(false);
      expect(isNewer("99.0.0", v)).toBe(false);
    }
  });

  it("an extension that declares no features and whose version has 4 parts has none", () => {
    expect(featuresOfExtension({ version: "0.3.80.1" })).toEqual([]);
    expect(featuresOfExtension({ version: "0.3.80" })).toEqual(["cancelSend", "sizeCheck"]);
  });
});
