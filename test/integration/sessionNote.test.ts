// #103: with a Teams tab open but no chat session captured, get_version says which case it looks like
// (stuck at sign-in, asleep, or a call the capture missed), from the extension's last calls. The tools
// against a scripted bridge whose extension answers status with the given object. The cases themselves
// (sessionNote) are in test/unit/sessionNote.test.ts; here, that get_version shows the note or none.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { registerTools } from "../../src/tools.js";
import { getVersion as getVersionOf } from "../helpers/getVersion.js";

afterEach(async () => {
  vi.useRealTimers();
});

/** get_version's output, at `now`, with an extension whose status is `status`. */
async function getVersion(status: object, now: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
  const bridge = {
    connected: true,
    extension: { version: "0.3.44", browser: "Chrome" },
    extensions: [{ version: "0.3.44", browser: "Chrome" }],
    listenError: null,
    role: "hub",
    port: 0,
    hubVersion: null,
    call: async (method: string) => (method === "status" ? status : Promise.reject(new Error(`unexpected ${method}`))),
  } as unknown as Parameters<typeof registerTools>[1];
  return getVersionOf(bridge);
}

const noServices = { chatsvc: null, csa: null, mt: null, substrate: null };
/** A status with a Teams tab open and no chat session, as the extension reports it. */
const uncaptured = (calls: object, services: object = noServices) => ({
  extensionVersion: "0.3.44",
  teamsTabs: 1,
  sessions: [{ sessionCaptured: false }],
  services,
  region: null,
  signedInAs: null,
  ...calls,
});

describe("#103: get_version names why there is no session", () => {
  it("a tab whose calls were never signed in looks stuck at sign-in", async () => {
    const v = await getVersion(
      uncaptured({ lastTeamsCall: { at: "2026-10-01T10:26:37.000Z", host: "teams.cloud.microsoft" }, lastSignedInCall: null }),
      "2026-10-01T11:30:00Z",
    );
    expect(v.teams).toMatchObject({ lastTeamsCall: { at: "2026-10-01T10:26:37.000Z", host: "teams.cloud.microsoft" }, lastSignedInCall: null });
    expect(v.note).toBe(
      "The Teams tab hasn't made a signed-in call since the extension started watching; its last call (2026-10-01T10:26:37.000Z, teams.cloud.microsoft) wasn't signed in. It looks stuck at sign-in. Within about a minute and a half of the browser or the extension starting, the extension tries to bring the session back by itself; if get_version still says so after that, open the Teams tab and finish signing in (an account picker, a sign-in page or a prompt may be waiting there).",
    );
  });

  it("no note once the chat session is captured (with or without a Teams tab), or from an extension that doesn't report its last calls", async () => {
    const call = { at: "2026-10-01T10:00:08.000Z", host: "teams.cloud.microsoft" };
    const captured = {
      ...uncaptured({ lastTeamsCall: call, lastSignedInCall: call }, { chatsvc: "2026-10-01T10:00:08.000Z", csa: null, mt: null, substrate: null }),
      sessions: [{ sessionCaptured: true }],
    };
    expect(await getVersion(captured, "2026-10-01T10:00:10Z")).not.toHaveProperty("note");
    expect(await getVersion({ ...captured, teamsTabs: 0 }, "2026-10-01T10:00:10Z")).not.toHaveProperty("note");
    expect(await getVersion({ extensionVersion: "0.3.43", teamsTabs: 1, sessions: [{ sessionCaptured: false }], services: noServices }, "2026-10-01T10:00:10Z")).not.toHaveProperty(
      "note",
    );
  });
});

// #352: with no Teams tab and no session, get_version says so (the wording is in test/unit/sessionNote.test.ts).
describe("#352: get_version names a missing Teams tab", () => {
  it("the status #352 reported (no Teams tab, nothing captured, no calls seen) gets a note", async () => {
    const reported = {
      extensionVersion: "1.8.0",
      teamsTabs: 0,
      sessions: [{ sessionCaptured: false }],
      services: noServices,
      region: null,
      signedInAs: null,
      lastTeamsCall: null,
      lastSignedInCall: null,
      droppedOldCaptures: { count: 0, lastAt: null },
      accountUnsure: null,
    };
    const v = await getVersion(reported, "2026-12-07T15:41:00Z");
    expect(v.bridge).toBe("connected");
    expect(v.teams).toMatchObject({ teamsTabs: 0, lastTeamsCall: null, lastSignedInCall: null });
    expect(v).toHaveProperty("note");
    expect(v.note).toMatch(/^No Teams tab is open/);
    expect(v.note).toContain("if Teams is open, it is in another browser profile or browser");
  });
});
