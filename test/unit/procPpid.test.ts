import { describe, expect, it } from "vitest";
import { ppidText, procPpid } from "../helpers/procPpid.js";

describe("#399: ppidText (the subreaper test's timeout diagnostics)", () => {
  it("reads the parent after the last ')'", () => {
    expect(ppidText("4676 (node) S 4662 4676 4676 0 -1 4194560")).toBe("4662");
    expect(ppidText("4676 (a) S (b) R 9 4676) S 5 1 1")).toBe("5");
  });
  it("says gone when the file is missing", () => expect(ppidText(null)).toBe("gone"));
  it("says unparseable for text without a parent field", () => expect(ppidText("4676 (node")).toBe("unparseable"));
  it("procPpid says gone for a PID with no /proc entry (and everywhere /proc is missing)", () => expect(procPpid(2 ** 22 + 12345)).toBe("gone"));
});
