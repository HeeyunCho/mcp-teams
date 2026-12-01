// #103: the worker always keeps when the Teams tab last made a call, and when it last made a signed-in
// one (a bearer token), so get_version can tell a tab stuck at sign-in or asleep from a capture problem.
// Only the time and the host are kept, never a URL, header value or token.
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionNote, type TeamsStatus } from "../../src/sessionNote.js";
import { BASES, HELPER_TAB_KEY, TEAMS_ORIGIN, createFakeChrome, loadWorker, openedSockets, type FakeChrome } from "../helpers/fakeChrome.js";

afterEach(() => {
  vi.useRealTimers();
  openedSockets.length = 0;
});

/** The Teams tab calls `url`, with these request headers. */
const teamsCalls = (fake: FakeChrome, url: string, requestHeaders: { name: string; value: string }[] = []) =>
  fake.fire("beforeSendHeaders", { url, requestHeaders });

const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe("#103: the Teams tab's last calls", () => {
  it("a tab that makes only calls without a bearer token has a last call, but no signed-in one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    at("2026-10-01T10:25:58Z");
    await teamsCalls(fake, "https://go.trouter.teams.microsoft.com/v4/fictionalCheck");
    at("2026-10-01T10:26:37Z");
    await teamsCalls(fake, "https://teams.cloud.microsoft/diagnostics/network", [{ name: "Cookie", value: "fictional=1" }]);
    expect(await worker.handlers.status({})).toMatchObject({
      teamsTabs: 1,
      sessions: [{ sessionCaptured: false }],
      lastTeamsCall: { at: "2026-10-01T10:26:37.000Z", host: "teams.cloud.microsoft" },
      lastSignedInCall: null,
    });
  });

  // Only a call to a service whose session is captured (chatsvc, csa, mt, substrate) counts as signed in.
  it("a bearer token to another host (Graph, authsvc) is not a signed-in call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const bearer = [{ name: "Authorization", value: "Bearer fictional-token" }];
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://graph.microsoft.com/v1.0/me/fictional", bearer);
    at("2026-10-01T10:00:01Z");
    await teamsCalls(fake, "https://teams.cloud.microsoft/api/authsvc/v1.0/authz", bearer);
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:01.000Z", host: "teams.cloud.microsoft" },
      lastSignedInCall: null,
    });
  });

  it("a call with a bearer token is the last signed-in call, with recording off, and a restart of the worker keeps both", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [], trafficHosts: true });
    const first = await loadWorker(fake);
    first.registerListeners();
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://teams.cloud.microsoft/api/csa/emea/api/v1/teams/users/me", [{ name: "Authorization", value: "Bearer fictional-token" }]);
    at("2026-10-01T10:00:05Z");
    await teamsCalls(fake, "https://teams.microsoft.com/config/v1/fictional");
    first.savePendingCalls(); // the save that would run half a second later, now
    // Chrome stops the worker and starts it again; chrome.storage.session is kept.
    const worker = await loadWorker(fake);
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:05.000Z", host: "teams.microsoft.com" },
      lastSignedInCall: { at: "2026-10-01T10:00:00.000Z", host: "teams.cloud.microsoft" },
    });
    expect((await first.handlers.apiTraffic({})).recorded).toBe(0);
  });

  it("only the times and hosts are stored: no URL, header value or token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://teams.cloud.microsoft/api/mt/emea/beta/users/fictional?secret=fictional-query", [
      { name: "Authorization", value: "Bearer fictional-token" },
    ]);
    worker.savePendingCalls();
    expect(await fake.chrome.storage.session.get("teamsCalls")).toEqual({
      teamsCalls: {
        lastTeamsCall: { at: 1790848800000, host: "teams.cloud.microsoft" },
        lastSignedInCall: { at: 1790848800000, host: "teams.cloud.microsoft" },
      },
    });
  });

  // #200: a trouter WebSocket opens once and stays open, and a beacon is fire-and-forget (often sent as
  // the page goes away), so neither on its own says the tab is active.
  it("a websocket or ping from the Teams tab is not a last call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [], trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://teams.microsoft.com/config/v1/fictional");
    at("2026-10-01T10:00:05Z");
    await fake.fire("beforeSendHeaders", { url: "wss://go.trouter.teams.microsoft.com/v4/c", type: "websocket" });
    await fake.fire("beforeSendHeaders", {
      url: `${BASES.chatsvc}/v1/fictional/beacon`,
      method: "POST",
      type: "ping",
      requestHeaders: [{ name: "Authorization", value: "Bearer fictional-token" }],
    });
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:00.000Z", host: "teams.microsoft.com" },
      lastSignedInCall: null,
    });
  });

  it("a browser restart (a new chrome.storage.session) has no last calls", async () => {
    const worker = await loadWorker(createFakeChrome({ captured: [] }));
    expect(await worker.handlers.status({})).toMatchObject({ lastTeamsCall: null, lastSignedInCall: null });
  });

  // A save waits half a second after a call. It goes to the browser the call was made in, even once
  // another fake chrome (the next test's) has taken its place, or none is left: no test has to wait for it.
  it("a pending save goes to the storage of the browser the call was made in, not to the next one's", async () => {
    const first = createFakeChrome({ captured: [] });
    (await loadWorker(first)).registerListeners();
    await teamsCalls(first, "https://teams.microsoft.com/config/v1/fictional");
    const next = createFakeChrome({ captured: [] });
    await loadWorker(next);
    await vi.waitFor(async () =>
      expect(await first.chrome.storage.session.get("teamsCalls")).toHaveProperty("teamsCalls.lastTeamsCall.host", "teams.microsoft.com"),
    );
    expect(await next.chrome.storage.session.get("teamsCalls")).toEqual({});
  });

  it("a call is kept when reading the stored calls fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const get = fake.chrome.storage.session.get.getMockImplementation()!;
    fake.chrome.storage.session.get.mockImplementation(async (keys) => {
      if (keys === "teamsCalls") throw new Error("fictional storage failure");
      return get(keys);
    });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://teams.microsoft.com/config/v1/fictional");
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:00.000Z", host: "teams.microsoft.com" },
      lastSignedInCall: null,
    });
  });

  // End to end: the real worker's status, read by get_version's note.
  it("a bearer call to a captured service captures chatsvc and is the last signed-in call, and the note goes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://teams.cloud.microsoft/diagnostics/network");
    expect(sessionNote((await worker.handlers.status({})) as TeamsStatus, Date.now())).toMatch(/stuck at sign-in/);
    at("2026-10-01T10:00:05Z");
    await teamsCalls(fake, `${BASES.chatsvc}/v1/users/ME/conversations?view=fictional`, [{ name: "Authorization", value: "Bearer fictional-token" }]);
    const status = (await worker.handlers.status({})) as TeamsStatus;
    expect(status).toMatchObject({
      sessions: [{ sessionCaptured: true }],
      services: { chatsvc: "2026-10-01T10:00:05.000Z" },
      lastTeamsCall: { at: "2026-10-01T10:00:05.000Z", host: "teams.cloud.microsoft" },
      lastSignedInCall: { at: "2026-10-01T10:00:05.000Z", host: "teams.cloud.microsoft" },
    });
    expect(sessionNote(status, Date.now())).toBeNull();
  });

  // The background (helper) tab the worker opens to recapture a session (recorded under HELPER_TAB_KEY)
  // isn't the user's tab: its signed-in calls would hide that the user's own tab is stuck at sign-in.
  it("a signed-in call from the helper tab leaves the last signed-in call as it was; the same call from the user's tab updates it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    fake.tabs.push({ id: 200, url: `${TEAMS_ORIGIN}/`, status: "complete", active: false });
    fake.session.set(HELPER_TAB_KEY, 200);
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const bearer = [{ name: "Authorization", value: "Bearer fictional-token" }];
    const chats = `${BASES.chatsvc}/v1/users/ME/conversations?view=fictional`;
    at("2026-10-01T10:00:00Z");
    await teamsCalls(fake, "https://teams.cloud.microsoft/diagnostics/network");
    at("2026-10-01T10:00:05Z");
    await fake.fire("beforeSendHeaders", { url: chats, tabId: 200, requestHeaders: bearer });
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:00.000Z", host: "teams.cloud.microsoft" },
      lastSignedInCall: null,
    });
    at("2026-10-01T10:00:10Z");
    await fake.fire("beforeSendHeaders", { url: chats, tabId: 1, requestHeaders: bearer });
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:10.000Z", host: "teams.cloud.microsoft" },
      lastSignedInCall: { at: "2026-10-01T10:00:10.000Z", host: "teams.cloud.microsoft" },
    });
  });

  // Each call first reads which tab is the helper tab; those reads may come back out of order, and an
  // older call's must not move a last call back over a newer one.
  it("an older call whose helper tab read comes back last doesn't move the last calls back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const get = fake.chrome.storage.session.get.getMockImplementation()!;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const olderReading = new Promise<void>((r) => (held = r));
    let holdNext = true;
    fake.chrome.storage.session.get.mockImplementation(async (keys) => {
      if (keys === HELPER_TAB_KEY && holdNext) {
        holdNext = false;
        held();
        await slow;
      }
      return get(keys);
    });
    at("2026-10-01T10:00:00Z");
    const older = teamsCalls(fake, `${BASES.chatsvc}/v1/users/ME/conversations?view=fictional`, [{ name: "Authorization", value: "Bearer fictional-token" }]);
    await olderReading; // the older call has taken its time and waits on its read
    at("2026-10-01T10:00:05Z");
    await teamsCalls(fake, "https://teams.microsoft.com/config/v1/fictional");
    release();
    await older;
    expect(await worker.handlers.status({})).toMatchObject({
      lastTeamsCall: { at: "2026-10-01T10:00:05.000Z", host: "teams.microsoft.com" },
      lastSignedInCall: { at: "2026-10-01T10:00:00.000Z", host: "teams.cloud.microsoft" },
    });
  });

  // #218: the last calls don't depend on the api_traffic hosts, which the manifest no longer requests:
  // calls to the five kept hosts still count, from every one of them.
  it("#218: without the traffic hosts, calls to each kept host update the last call and the last signed-in call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const bearer = [{ name: "Authorization", value: "Bearer fictional-token" }];
    const calls: [string, string, { name: string; value: string }[], string | null][] = [
      ["2026-10-01T10:00:00Z", "https://teams.microsoft.com/config/v1/fictional", [], null],
      ["2026-10-01T10:00:01Z", "https://substrate.office.com/search/api/v2/query", bearer, "substrate.office.com"],
      ["2026-10-01T10:00:02Z", "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/properties", bearer, "emea.ng.msg.teams.microsoft.com"],
      ["2026-10-01T10:00:03Z", "https://contoso-my.sharepoint.com/_api/fictional", [], null],
      ["2026-10-01T10:00:04Z", `${BASES.mt}/beta/users/fictional`, bearer, "teams.cloud.microsoft"],
    ];
    let signedIn: { at: string; host: string } | null = null;
    for (const [iso, url, headers, signedHost] of calls) {
      at(iso);
      await teamsCalls(fake, url, headers);
      const at_ = new Date(iso).toISOString();
      if (signedHost) signedIn = { at: at_, host: signedHost };
      expect(await worker.handlers.status({})).toMatchObject({ lastTeamsCall: { at: at_, host: new URL(url).host }, lastSignedInCall: signedIn });
    }
  });
});
