// #103: with a Teams tab open but no chat session captured, sessionNote says which case it looks like
// (stuck at sign-in, asleep, or a call the capture missed), from the extension's last calls. That
// get_version shows the note, and the extension's last calls, is in test/integration/sessionNote.test.ts.
import { describe, expect, it } from "vitest";
import { sessionNote, type TeamsStatus } from "../../src/sessionNote.js";

const noServices: Record<string, string | null> = { chatsvc: null, csa: null, mt: null, substrate: null };
/** A status with a Teams tab open and no chat session, as the extension reports it. */
const uncaptured = (calls: Pick<TeamsStatus, "lastTeamsCall" | "lastSignedInCall">, services = noServices): TeamsStatus & Record<string, unknown> => ({
  extensionVersion: "0.3.44",
  teamsTabs: 1,
  sessions: [{ sessionCaptured: false }],
  services,
  region: null,
  signedInAs: null,
  ...calls,
});
const at = (iso: string) => Date.parse(iso);

describe("#103: sessionNote names why there is no session", () => {
  it("a tab whose calls were never signed in looks stuck at sign-in", () => {
    const status = uncaptured({ lastTeamsCall: { at: "2026-10-01T10:26:37.000Z", host: "teams.cloud.microsoft" }, lastSignedInCall: null });
    expect(sessionNote(status, at("2026-10-01T11:30:00Z"))).toBe(
      "The Teams tab hasn't made a signed-in call since the extension started watching; its last call (2026-10-01T10:26:37.000Z, teams.cloud.microsoft) wasn't signed in. It looks stuck at sign-in. Within about a minute and a half of the browser or the extension starting, the extension tries to bring the session back by itself; if get_version still says so after that, open the Teams tab and finish signing in (an account picker, a sign-in page or a prompt may be waiting there).",
    );
  });

  it("unsigned calls after the last signed-in one look stuck at sign-in too", () => {
    const status = uncaptured(
      {
        lastTeamsCall: { at: "2026-10-01T10:26:37.000Z", host: "go.trouter.teams.microsoft.com" },
        lastSignedInCall: { at: "2026-10-01T09:00:00.000Z", host: "teams.cloud.microsoft" },
      },
      { ...noServices, csa: "2026-10-01T09:00:00.000Z" },
    );
    expect(sessionNote(status, at("2026-10-01T10:27:00Z"))).toBe(
      "The Teams tab hasn't made a signed-in call since 2026-10-01T09:00:00.000Z; its last call (2026-10-01T10:26:37.000Z, go.trouter.teams.microsoft.com) wasn't signed in. It looks stuck at sign-in: open the Teams tab and finish signing in (an account picker, a sign-in page or a prompt may be waiting there).",
    );
  });

  it("a tab that made no calls at all may be asleep", () => {
    expect(sessionNote(uncaptured({ lastTeamsCall: null, lastSignedInCall: null }), at("2026-10-01T10:30:00Z"))).toBe(
      "The Teams tab has made no calls since the extension started watching; it may be asleep. Click into the Teams tab, or add teams.cloud.microsoft to Chrome's \"Always keep these sites active\" (Settings > Performance).",
    );
  });

  it("a tab whose last (signed-in, captured) call is more than 5 minutes old may be asleep", () => {
    const call = { at: "2026-10-01T10:00:00.000Z", host: "teams.cloud.microsoft" };
    const status = uncaptured({ lastTeamsCall: call, lastSignedInCall: call }, { ...noServices, csa: "2026-10-01T10:00:00.000Z" });
    expect(sessionNote(status, at("2026-10-01T10:05:01Z"))).toBe(
      "The Teams tab has made no calls since 2026-10-01T10:00:00.000Z; it may be asleep. Click into the Teams tab, or add teams.cloud.microsoft to Chrome's \"Always keep these sites active\" (Settings > Performance).",
    );
  });

  it("a recent signed-in call without a chat session looks like a capture problem", () => {
    const status = uncaptured(
      {
        lastTeamsCall: { at: "2026-10-01T10:00:09.000Z", host: "go.trouter.teams.microsoft.com" },
        lastSignedInCall: { at: "2026-10-01T10:00:08.000Z", host: "teams.cloud.microsoft" },
      },
      { ...noServices, csa: "2026-10-01T09:00:00.000Z" },
    );
    expect(sessionNote(status, at("2026-10-01T10:00:10Z"))).toBe(
      "The Teams tab made a signed-in call at 2026-10-01T10:00:08.000Z (teams.cloud.microsoft), but no chat session was captured. Refresh the Teams tab or reload the extension; if that doesn't help, this looks like a capture problem: please report it. In the sideloaded copy, add api_traffic output (call it with record: true, use Teams for a minute, then call it again); the web store copy doesn't record it.",
    );
  });

  it("a signed-in call with nothing captured at all looks like a capture problem", () => {
    const call = { at: "2026-10-01T10:00:08.000Z", host: "teams.cloud.microsoft" };
    expect(sessionNote(uncaptured({ lastTeamsCall: call, lastSignedInCall: call }), at("2026-10-01T10:00:10Z"))).toBe(
      "The Teams tab made a signed-in call at 2026-10-01T10:00:08.000Z (teams.cloud.microsoft), but no chat session was captured. Refresh the Teams tab or reload the extension; if that doesn't help, this looks like a capture problem: please report it. In the sideloaded copy, add api_traffic output (call it with record: true, use Teams for a minute, then call it again); the web store copy doesn't record it.",
    );
  });

  // sessionCaptured means chatsvc's session: another service's capture, however recent, doesn't explain its absence.
  it("csa captured but not chatsvc, and a signed-in call after: a capture problem", () => {
    const status = uncaptured(
      {
        lastTeamsCall: { at: "2026-10-01T10:00:09.000Z", host: "go.trouter.teams.microsoft.com" },
        lastSignedInCall: { at: "2026-10-01T10:00:08.500Z", host: "teams.cloud.microsoft" },
      },
      { ...noServices, csa: "2026-10-01T10:00:08.000Z" },
    );
    expect(sessionNote(status, at("2026-10-01T10:00:10Z"))).toBe(
      "The Teams tab made a signed-in call at 2026-10-01T10:00:08.500Z (teams.cloud.microsoft), but no chat session was captured. Refresh the Teams tab or reload the extension; if that doesn't help, this looks like a capture problem: please report it. In the sideloaded copy, add api_traffic output (call it with record: true, use Teams for a minute, then call it again); the web store copy doesn't record it.",
    );
  });
});

// #103 R1: a signed-in Teams page makes a signed-in call every few seconds, so a tab that keeps calling
// without one for more than a minute (STUCK_MS) is stuck; 5 minutes (IDLE_MS, how long a silent tab
// takes to count as asleep) was too long. The cases sit just either side of the minute.
describe("#103 R1: a tab still calling more than a minute after its last signed-in call is stuck", () => {
  const signedIn = { at: "2026-10-01T10:00:00.000Z", host: "teams.cloud.microsoft" };

  it("a tab still calling just over a minute (1:01) after its last signed-in call looks stuck at sign-in", () => {
    const status = uncaptured({ lastTeamsCall: { at: "2026-10-01T10:01:01.000Z", host: "go.trouter.teams.microsoft.com" }, lastSignedInCall: signedIn });
    expect(sessionNote(status, at("2026-10-01T10:01:02Z"))).toBe(
      "The Teams tab hasn't made a signed-in call since 2026-10-01T10:00:00.000Z; its last call (2026-10-01T10:01:01.000Z, go.trouter.teams.microsoft.com) wasn't signed in. It looks stuck at sign-in: open the Teams tab and finish signing in (an account picker, a sign-in page or a prompt may be waiting there).",
    );
  });

  it("a tab still calling just under a minute (0:59) after its last signed-in call is not stuck (a capture problem)", () => {
    const status = uncaptured({ lastTeamsCall: { at: "2026-10-01T10:00:59.000Z", host: "go.trouter.teams.microsoft.com" }, lastSignedInCall: signedIn });
    expect(sessionNote(status, at("2026-10-01T10:01:00Z"))).toBe(
      "The Teams tab made a signed-in call at 2026-10-01T10:00:00.000Z (teams.cloud.microsoft), but no chat session was captured. Refresh the Teams tab or reload the extension; if that doesn't help, this looks like a capture problem: please report it. In the sideloaded copy, add api_traffic output (call it with record: true, use Teams for a minute, then call it again); the web store copy doesn't record it.",
    );
  });
});

describe("#103: sessionNote is null when there is nothing to explain", () => {
  it("once the chat session is captured (with or without a Teams tab), or from an extension that doesn't report its last calls", () => {
    const call = { at: "2026-10-01T10:00:08.000Z", host: "teams.cloud.microsoft" };
    const captured = {
      ...uncaptured({ lastTeamsCall: call, lastSignedInCall: call }, { ...noServices, chatsvc: "2026-10-01T10:00:08.000Z" }),
      sessions: [{ sessionCaptured: true }],
    };
    expect(sessionNote(captured, at("2026-10-01T10:00:10Z"))).toBeNull();
    // #352: with the session captured, tools that open a Teams tab themselves still work.
    expect(sessionNote({ ...captured, teamsTabs: 0 }, at("2026-10-01T10:00:10Z"))).toBeNull();
    expect(sessionNote({ teamsTabs: 1, sessions: [{ sessionCaptured: false }], services: noServices }, at("2026-10-01T10:00:10Z"))).toBeNull();
  });

  it("no status", () => {
    expect(sessionNote(null, at("2026-10-01T10:00:10Z"))).toBeNull();
    expect(sessionNote(undefined, at("2026-10-01T10:00:10Z"))).toBeNull();
  });
});

// #352: no Teams tab and no session: a browser that started without restoring Teams, a tab still on the
// Microsoft sign-in page (which the extension can't see), or Teams open in another browser profile. #103
// left get_version silent here; now it says so. A failed call says so in its own error, or opens a tab itself.
describe("#352: sessionNote names a missing Teams tab", () => {
  /** The status #352 reported: no Teams tab, nothing captured, no calls seen. */
  const noTab: TeamsStatus & Record<string, unknown> = {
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

  it("get_version says no Teams tab is open, that an open one is in another profile or browser, and where to open one", () => {
    expect(sessionNote(noTab, at("2026-12-07T15:41:00Z"), "get_version")).toBe(
      "No Teams tab is open in this browser (a tab still on the Microsoft sign-in page doesn't count); if Teams is open, it is in another browser profile or browser. " +
        "Open https://teams.cloud.microsoft/ and sign in, in the same browser profile as the mcp-teams extension.",
    );
  });

  it("a failed call gets no note: its own error says there is no Teams tab, or a tab opened for it isn't signed in", () => {
    expect(sessionNote(noTab, at("2026-12-07T15:41:00Z"), "failed call")).toBeNull();
  });
});
