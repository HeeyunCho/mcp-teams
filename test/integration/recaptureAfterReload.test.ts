// recaptureMissingChatSession (via recaptureOnce). After the extension reloads (an update,
// reload_extension) or the browser starts, Chrome has cleared chrome.storage.session, so the
// captured Teams sessions are gone. A Teams tab left in the background (or restored at the start)
// may make no request of its own for a long time, so status said "session not captured" until
// someone used Teams. The worker now gets Teams to sign in again without touching the user's tab:
// it opens Teams in a background tab next to it, and closes that tab once Teams' requests there
// brought the session back. The real worker (extension/background.js) runs under a fake chrome;
// the reload is Chrome's onInstalled event for the new worker, the browser start its onStartup.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, openedSockets, reply, TEAMS_ORIGIN, type FakeChrome, type Worker } from "../helpers/fakeChrome.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

/** A Teams tab is open (id 1) and nothing is captured: the worker right after it was reloaded. */
async function reloadedWorker(options: Parameters<typeof createFakeChrome>[0] = {}) {
  const fake = createFakeChrome({ captured: [], ...options });
  const worker = await loadWorker(fake);
  worker.registerListeners();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  return { fake, worker };
}

/** Chrome starts the new worker after an update or reload and reports it (`reason`), or reports a browser start. */
function chromeReports(fake: FakeChrome, event: "onInstalled" | "onStartup", reason = "update") {
  for (const l of fake.chrome.runtime[event].listeners) l(event === "onInstalled" ? { reason } : undefined);
}

/** Chrome's 30 s reconnect alarm wakes the worker. */
const alarm = (fake: FakeChrome) => {
  for (const l of fake.chrome.alarms.onAlarm.listeners) l({ name: "reconnect" });
};

/** Teams makes a chat request with its session: Chrome shows it to the worker. */
const teamsChatRequest = (fake: FakeChrome) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.chatsvc}/v1/users/ME/conversations?view=msnp24Equivalent`, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh" }] });
/**
 * Teams asks for its team and chat list (csa). Not on every load (#338): Teams v2 may read the
 * list from its cache, so a load can bring chatsvc and mt and no csa at all.
 */
const teamsListRequest = (fake: FakeChrome, tabId = 1) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v2/teams/users/me?isPrefetch=false`, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh-csa" }], tabId });
/** A signed-in request (chatsvc or mt) from a given tab, e.g. Teams in the background tab once it signed in. */
const signedInRequest = (fake: FakeChrome, tabId: number, service: "chatsvc" | "mt" = "chatsvc") =>
  fake.fire("beforeSendHeaders", {
    url: service === "chatsvc" ? `${BASES.chatsvc}/v1/users/ME/conversations?view=msnp24Equivalent` : `${BASES.mt}/beta/users/fetchShortProfile`,
    requestHeaders: [{ name: "Authorization", value: `Bearer fake-fresh-${service}` }],
    tabId,
  });

/** Where the worker records the background tab it opened (chrome.storage.session). */
const HELPER_KEY = "recaptureHelperTab";

const captured = async (worker: Worker) => (await worker.handlers.status({})).sessions[0].sessionCaptured as boolean;

/** Lets the worker run for `ms` of (fake) time. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("after the extension reloads with a Teams tab open and no session", () => {
  it("opens Teams in a background tab, captures the session from its requests, then closes that tab; the user's tab is left alone", async () => {
    const { fake, worker } = await reloadedWorker();
    expect(await captured(worker)).toBe(false);
    chromeReports(fake, "onInstalled", "update");

    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    const [{ url, active }] = fake.spies.tabsCreate.mock.calls[0];
    expect(url).toBe(`${TEAMS_ORIGIN}/`);
    expect(active).toBe(false);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;

    await teamsChatRequest(fake);
    await pass(2_000);
    expect(await captured(worker)).toBe(true);
    expect(fake.spies.tabsRemove).toHaveBeenCalledWith(helperId);
    expect(fake.tabs.map((t) => t.id)).toEqual([1]);
    // Nothing ran in or reloaded the user's tab (a call, a draft or a screen share there goes on).
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    expect(fake.spies.executeScript).not.toHaveBeenCalled();
  });

  it("does the same on a fresh install", async () => {
    const { fake } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "install");
    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
  });

  it("a tool call meanwhile waits for that instead of reloading the user's tab, and succeeds once the session is back", async () => {
    const { fake, worker } = await reloadedWorker({ services: { csa: () => ({ teams: [], chats: [] }) } });
    chromeReports(fake, "onInstalled", "update");
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 120_000 }, (r) => replies.push(r));
    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    // Teams loads in the background tab and calls its services.
    await teamsListRequest(fake);
    await teamsChatRequest(fake);
    await pass(5_000);
    await done;
    expect(replies[0]).toMatchObject({ id: "r1", ok: true });
    expect(fake.count("csa")).toBeGreaterThan(0);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("records the background tab while it is open, and forgets it once closed", async () => {
    const { fake } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    await pass(30_000);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    expect(fake.session.get(HELPER_KEY)).toBe(helperId);
    await teamsChatRequest(fake);
    await pass(2_000);
    expect(fake.session.has(HELPER_KEY)).toBe(false);
  });

  it("waits for Teams' own requests first: a tab that sends one soon gets no second tab", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    await pass(3_000);
    await teamsChatRequest(fake);
    await pass(60_000);
    expect(await captured(worker)).toBe(true);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });

  it("never reloads a Teams tab, even one in a call (audible)", async () => {
    const { fake } = await reloadedWorker();
    fake.tabs[0].audible = true;
    chromeReports(fake, "onInstalled", "update");
    await pass(30_000);
    await teamsChatRequest(fake);
    await pass(2_000);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    expect(fake.spies.executeScript).not.toHaveBeenCalled();
  });

  it("leaves the background tab open if the user switched to it", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    await pass(30_000);
    const helper = fake.tabs.find((t) => t.id !== 1)!;
    helper.active = true;
    await teamsChatRequest(fake);
    await pass(2_000);
    expect(await captured(worker)).toBe(true);
    expect(fake.spies.tabsRemove).not.toHaveBeenCalled();
  });

  it("closes the background tab when Teams doesn't sign in there in time", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    await pass(120_000);
    expect(fake.spies.tabsRemove).toHaveBeenCalledTimes(1);
    expect(fake.tabs.map((t) => t.id)).toEqual([1]);
    expect(await captured(worker)).toBe(false);
  });
});

describe("nothing is opened", () => {
  it("without a Teams tab", async () => {
    const { fake } = await reloadedWorker({ teamsTab: false });
    chromeReports(fake, "onInstalled", "update");
    await pass(120_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.spies.windowsCreate).not.toHaveBeenCalled();
  });

  it("when the only Teams tab is discarded (asleep): it isn't woken for this", async () => {
    const { fake } = await reloadedWorker();
    fake.tabs[0].discarded = true;
    chromeReports(fake, "onInstalled", "update");
    await pass(120_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("when the session is still captured", async () => {
    const { fake } = await reloadedWorker({ captured: ["chatsvc", "csa", "mt", "substrate"] });
    chromeReports(fake, "onInstalled", "update");
    await pass(120_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });

  it("when only the worker restarted (no reload, update or browser start), or Chrome itself updated", async () => {
    const { fake } = await reloadedWorker();
    await pass(120_000);
    chromeReports(fake, "onInstalled", "chrome_update");
    await pass(120_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });

  it("twice when Chrome reports the reload twice (one background tab at most)", async () => {
    const { fake } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    chromeReports(fake, "onInstalled", "update");
    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
  });

  it("when the Teams tab is still loading (it will call its services itself)", async () => {
    const { fake } = await reloadedWorker();
    fake.tabs[0].status = "loading";
    chromeReports(fake, "onInstalled", "update");
    await pass(120_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });
});

/** Runs one request as the bridge sends it; the promise resolves with the worker's reply. */
function request(worker: Worker, method: string, params: object = {}, timeoutMs = 120_000) {
  const replies: any[] = [];
  return { replies, done: worker.dispatch({ type: "request", id: "r1", method, params, timeoutMs }, (r) => replies.push(r)) };
}

describe("after a reload, the extension never reloads the user's Teams tab for a missing service", () => {
  it("chatsvc comes back first and the background tab closes: a call that needs csa says so, without a reload", async () => {
    const { fake, worker } = await reloadedWorker({ services: { csa: () => ({ teams: [], chats: [] }) } });
    chromeReports(fake, "onInstalled", "update");
    const { replies, done } = request(worker, "listTeams");
    await pass(30_000);
    await teamsChatRequest(fake); // Teams in the background tab: chats first, its list not yet
    await pass(90_000);
    expect(fake.spies.tabsRemove).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("team list session is not available") });
  });

  it("search (substrate, signed in only once the search box was used) says so, without a reload", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    await pass(30_000);
    await teamsChatRequest(fake);
    await pass(2_000);
    const { replies, done } = request(worker, "searchMessages", { query: "contoso" });
    await pass(90_000);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("search session is not available") });
  });

  it("a call that gave up while the recovery waited causes no reload once the recovery fails", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onInstalled", "update");
    const { replies, done } = request(worker, "listChats", {}, 5_000);
    await pass(10_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: false });
    await pass(180_000); // Teams never signs in in the background tab
    // The withdrawn call's background tab (closed when it gave up) and the recovery's: both closed.
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(2);
    expect(fake.tabs.map((t) => t.id)).toEqual([1]);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

});

describe("outside a reload or update, a missing or rejected session is recaptured in a background tab, never by reloading the user's Teams tab", () => {
  /** A worker that runs as usual (no reload reported), with `captured` sessions held. */
  async function runningWorker(options: Parameters<typeof createFakeChrome>[0] = {}) {
    const fake = createFakeChrome(options);
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    return { fake, worker };
  }
  const helperTabs = (fake: FakeChrome) => fake.tabs.filter((t) => t.id !== 1);

  it("a missing session: Teams' own tab gets a moment, then Teams opens in a background tab; the call succeeds once its session is captured there, and the tab closes", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    const { replies, done } = request(worker, "listChats");
    await pass(3_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled(); // the 4 s grace for Teams' own tab
    await pass(2_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsCreate.mock.calls[0][0]).toMatchObject({ url: `${TEAMS_ORIGIN}/`, active: false });
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    expect(fake.session.get(HELPER_KEY)).toBe(helperId);

    await teamsListRequest(fake);
    await pass(2_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: true });
    expect(fake.spies.tabsRemove).toHaveBeenCalledWith(helperId);
    expect(helperTabs(fake)).toEqual([]);
    expect(fake.session.has(HELPER_KEY)).toBe(false);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    // The requests ran in the user's tab, not in the background one.
    expect(fake.sent.filter((r) => r.service === "csa").every((r) => r.tabId === 1)).toBe(true);
  });

  it("a rejected session (401): Teams opens in a background tab at once, and the call is retried with the session captured there", async () => {
    const tokens: string[] = [];
    const { fake, worker } = await runningWorker({
      services: {
        csa: (req) => {
          tokens.push(req.headers.authorization);
          return req.headers.authorization === "Bearer fake" ? reply(401) : { teams: [], chats: [] };
        },
      },
    });
    const { replies, done } = request(worker, "listChats");
    await pass(100);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsCreate.mock.calls[0][0]).toMatchObject({ url: `${TEAMS_ORIGIN}/`, active: false });
    await teamsListRequest(fake);
    await pass(2_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: true });
    expect(tokens).toEqual(["Bearer fake", "Bearer fake-fresh-csa"]);
    expect(helperTabs(fake)).toEqual([]);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("calls that need different services at once share one background tab, which closes once both sessions are back", async () => {
    const { fake, worker } = await runningWorker({ captured: ["mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }), chatsvc: () => ({ messages: [] }) } });
    const list = request(worker, "listChats");
    const read = request(worker, "readMessages", { conversation: "19:contoso-notes@thread.v2", limit: 5 });
    await pass(6_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    await teamsChatRequest(fake);
    await pass(2_000);
    expect(fake.spies.tabsRemove).not.toHaveBeenCalled(); // the team list isn't back yet
    await teamsListRequest(fake);
    await pass(2_000);
    await Promise.all([list.done, read.done]);
    expect(list.replies[0]).toMatchObject({ ok: true });
    expect(read.replies[0]).toMatchObject({ ok: true });
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsRemove).toHaveBeenCalledTimes(1);
    expect(helperTabs(fake)).toEqual([]);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("a call during the recovery after a reload uses the recovery's background tab, not a second one", async () => {
    const { fake, worker } = await reloadedWorker({ services: { csa: () => ({ teams: [], chats: [] }) } });
    chromeReports(fake, "onInstalled", "update");
    await pass(20_000); // the recovery's tab is open, waiting for the chat session
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    const { replies, done } = request(worker, "listChats");
    await pass(6_000);
    await teamsListRequest(fake);
    await teamsChatRequest(fake);
    await pass(2_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: true });
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(helperTabs(fake)).toEqual([]);
  });

  it("when Teams doesn't bring the session there in time, the call fails with the help message and the background tab closes", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    const { replies, done } = request(worker, "listTeams", {}, 180_000);
    await pass(5_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    await pass(70_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("team list session is not available") });
    expect(fake.spies.tabsRemove).toHaveBeenCalledTimes(1);
    expect(helperTabs(fake)).toEqual([]);
    expect(fake.session.has(HELPER_KEY)).toBe(false);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("the user closing the background tab ends the call's wait for it at once", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    const { replies, done } = request(worker, "listTeams", {}, 180_000);
    await pass(5_000);
    const helper = helperTabs(fake)[0];
    fake.closeTab(helper.id);
    await pass(100);
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("team list session is not available") });
    expect(fake.session.has(HELPER_KEY)).toBe(false);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("#189: reading the session fails while the call waits for it: no unhandled rejection, and the wait still ends once the session is read", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
      const { replies, done } = request(worker, "listChats");
      await pass(5_000);
      expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
      // While Teams brings the session, chrome.storage fails to read it back.
      const get = fake.chrome.storage.session.get.getMockImplementation()!;
      let failing = true;
      fake.chrome.storage.session.get.mockImplementation(async (keys) => {
        if (failing && keys === "capture:csa") throw new Error("storage read failed");
        return get(keys);
      });
      await teamsListRequest(fake);
      await pass(100);
      await new Promise((r) => setImmediate(r)); // Node reports an unhandled rejection after a turn
      failing = false;
      // Teams' next request with the same session is seen: this time it is read, and the wait ends.
      await teamsListRequest(fake);
      await pass(2_000);
      await done;
      expect(replies[0]).toMatchObject({ ok: true });
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("after a 401, the rejected token sent again (by Teams or another call) doesn't end the wait: only a different session does", async () => {
    const tokens: string[] = [];
    const { fake, worker } = await runningWorker({
      services: {
        csa: (req) => {
          tokens.push(req.headers.authorization);
          return req.headers.authorization === "Bearer fake" ? reply(401) : { teams: [], chats: [] };
        },
      },
    });
    const { replies, done } = request(worker, "listChats");
    await pass(100);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    // The expired token goes out again (Teams' own tab, or another call replaying it).
    await fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v2/teams/users/me?isPrefetch=false`, requestHeaders: [{ name: "Authorization", value: "Bearer fake" }] });
    await pass(2_000);
    expect(replies).toEqual([]);
    expect(helperTabs(fake)).toHaveLength(1);
    await teamsListRequest(fake);
    await pass(2_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: true });
    expect(tokens).toEqual(["Bearer fake", "Bearer fake-fresh-csa"]);
  });

  it("a call that joins the background tab late still gets its own wait, and the tab stays open for it", async () => {
    let expired = false; // the team list's token expires later, while the tab is open
    const { fake, worker } = await runningWorker({
      captured: ["csa", "mt", "substrate"],
      services: { csa: (req) => (expired && req.headers.authorization === "Bearer fake" ? reply(401) : { teams: [], chats: [] }) },
    });
    // The chat session is missing: the tab opens at about 4 s for it, and Teams never brings it.
    const read = request(worker, "readMessages", { conversation: "19:contoso-notes@thread.v2", limit: 5 }, 300_000);
    await pass(5_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    await pass(57_000);
    // At about 62 s, 2 s before the tab's minute ends, the team list's session is rejected: it joins the tab.
    expired = true;
    const list = { replies: [] as any[], done: null as unknown as Promise<void> };
    list.done = worker.dispatch({ type: "request", id: "r2", method: "listChats", params: { refresh: true }, timeoutMs: 300_000 }, (r) => list.replies.push(r));
    await pass(4_000);
    await read.done;
    expect(read.replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("chat session is not available") });
    await pass(6_000); // about 72 s: past the tab's minute
    expect(list.replies).toEqual([]);
    expect(helperTabs(fake).map((t) => t.id)).toEqual([helperId]); // the same tab, kept open for it
    await teamsListRequest(fake);
    await pass(2_000);
    await list.done;
    expect(list.replies[0]).toMatchObject({ ok: true });
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(helperTabs(fake)).toEqual([]);
  });

  it("the background tab is closed even if recording it fails", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    const set = fake.chrome.storage.session.set.getMockImplementation()!;
    fake.chrome.storage.session.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (HELPER_KEY in items) throw new Error("storage quota");
      return set(items);
    });
    const { replies, done } = request(worker, "listTeams");
    await pass(5_000);
    await done;
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("team list session is not available") });
    expect(helperTabs(fake)).toEqual([]);
  });

  it("while the user's Teams tab is still loading (it signs in by itself), no background tab is opened: the call waits for that tab", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    fake.tabs[0].status = "loading";
    const { replies, done } = request(worker, "listChats");
    await pass(10_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    await teamsListRequest(fake);
    await pass(1_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: true });
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("a Teams tab that keeps loading without bringing the session: the call fails with the help message, still without a background tab", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    fake.tabs[0].status = "loading";
    const { replies, done } = request(worker, "listTeams");
    await pass(40_000);
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("team list session is not available") });
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("search (substrate) opens no background tab, since Teams signs in to it only once its search box was used: the call says so after a short wait", async () => {
    const { fake, worker } = await runningWorker({ captured: ["chatsvc", "csa", "mt"] });
    const { replies, done } = request(worker, "searchMessages", { query: "contoso" });
    await pass(2_500);
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("search session is not available") });
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("a rejected search session (401) fails with the help message, without a background tab or a reload", async () => {
    const { fake, worker } = await runningWorker({ services: { substrate: () => reply(401) } });
    const { replies, done } = request(worker, "searchMessages", { query: "contoso" });
    await pass(100);
    await done;
    expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("search session is not available") });
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  // #338: Teams v2 may read its team list from its cache on a load, so the background tab can sign
  // in (chatsvc, mt) and never ask csa. The call then stops waiting soon after the sign-in, with
  // an error that says so, instead of after the whole minute. The calls that fail are list_teams':
  // list_chats falls back to chatsvc's list then (#361, test/integration/chatsvcFallback.test.ts).
  describe("#338: the background tab signs in but never asks for the team list (csa)", () => {
    const csaList = () => ({ teams: [], chats: [] });

    it.each(["chatsvc", "mt"] as const)("a call that needs csa fails soon after the background tab's signed-in %s request, saying Teams didn't fetch its team list", async (service) => {
      const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: csaList } });
      const { replies, done } = request(worker, "listTeams", {}, 180_000);
      await pass(5_000); // 4 s for the user's tab, then the background tab opens
      const helper = helperTabs(fake)[0];
      expect(helper).toBeDefined();
      await pass(1_000);
      await signedInRequest(fake, helper.id, service); // Teams there signed in, and reads its list from its cache
      await pass(24_000); // 30 s since the call started (the cut is 20 s after the sign-in); it used to fail only at 64 s
      expect(replies).toHaveLength(1);
      await done;
      // No "try again later": a retry likely reads the same cache, and that isn't verified either way.
      expect(replies[0]).toMatchObject({
        ok: false,
        error: "list_teams is unavailable: Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list there (it likely read it from its cache).",
      });
      expect(helperTabs(fake)).toEqual([]);
      expect(fake.session.has(HELPER_KEY)).toBe(false);
      expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    });

    it("a team list (csa) request 18 s after the background tab signed in, shortly before the cut, still answers the call", async () => {
      const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: csaList } });
      const { replies, done } = request(worker, "listChats", {}, 180_000);
      await pass(5_000);
      const helper = helperTabs(fake)[0];
      await pass(1_000);
      await signedInRequest(fake, helper.id);
      await pass(18_000);
      await teamsListRequest(fake, helper.id);
      await pass(1_000);
      await done;
      expect(replies[0]).toMatchObject({ ok: true });
      expect(helperTabs(fake)).toEqual([]);
    });

    it("a call withdrawn while it waits for the cut ends at once: the tab closes, and the cut fires nothing later", async () => {
      const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: csaList } });
      const { replies, done } = request(worker, "listChats", {}, 180_000);
      await pass(5_000);
      const helper = helperTabs(fake)[0];
      await pass(1_000);
      await signedInRequest(fake, helper.id);
      await pass(5_000); // the cut is 15 s away
      await worker.dispatch({ type: "cancel", id: "r1" }, () => {});
      await pass(1_000);
      await done;
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ ok: false });
      expect(replies[0].error).not.toContain("didn't fetch its team list");
      expect(helperTabs(fake)).toEqual([]);
      expect(fake.session.has(HELPER_KEY)).toBe(false);
      await pass(30_000); // past where the cut would have been
      expect(replies).toHaveLength(1);
      expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    });

    it("a call for csa that joins the background tab after Teams there signed in gets its own 20 s from when its wait joined", async () => {
      // After an update the extension opens the background tab for the chat session by itself; Teams
      // there signs in (mt) but the chat session isn't back yet, so the tab stays open.
      const { fake, worker } = await reloadedWorker({ services: { csa: csaList } });
      chromeReports(fake, "onInstalled", "update");
      await pass(16_000);
      const helper = helperTabs(fake)[0];
      expect(helper).toBeDefined();
      await signedInRequest(fake, helper.id, "mt"); // 16 s: Teams there signed in
      await pass(10_000);
      const { replies, done } = request(worker, "listTeams", {}, 180_000); // 26 s: needs csa
      await pass(4_000); // 30 s: Teams' own tab had its 4 s, and the csa wait joins the background tab
      await pass(15_000); // 45 s: 29 s after the sign-in, 15 s after the wait joined
      expect(replies).toHaveLength(0);
      await pass(10_000); // 55 s: 25 s after the wait joined
      await done;
      expect(replies[0]).toMatchObject({ ok: false, error: expect.stringContaining("didn't fetch its team list") });
    });

    it("a background tab that never signs in still gets the whole minute, and a signed-in request from the user's own tab doesn't cut it short", async () => {
      const { fake, worker } = await runningWorker({ captured: ["chatsvc", "mt", "substrate"], services: { csa: csaList } });
      const { replies, done } = request(worker, "listTeams", {}, 180_000);
      await pass(5_000);
      expect(helperTabs(fake)).toHaveLength(1);
      await pass(1_000);
      await signedInRequest(fake, 1); // the user's tab, not the background one
      await pass(55_000); // 61 s since the call started: still waiting for the background tab
      expect(replies).toHaveLength(0);
      await pass(10_000);
      await done;
      expect(replies[0]).toMatchObject({ ok: false, error: "list_teams is unavailable: Teams' team list session is not available. Reload the Teams tab and try again." });
      expect(helperTabs(fake)).toEqual([]);
    });
  });
});

describe("a background tab left over from a suspended worker", () => {
  /** A worker starts with tab 200 recorded as its background tab (`open`: the tab still exists), and Chrome's reconnect alarm wakes it. */
  async function startsWith(open: { active: boolean } | null) {
    const fake = createFakeChrome();
    if (open) fake.tabs.push({ id: 200, url: `${TEAMS_ORIGIN}/`, status: "complete", active: open.active });
    fake.session.set(HELPER_KEY, 200);
    const worker = await loadWorker(fake);
    worker.registerListeners();
    alarm(fake);
    return fake;
  }

  it("is closed, and forgotten", async () => {
    const fake = await startsWith({ active: false });
    await vi.waitFor(() => expect(fake.spies.tabsRemove).toHaveBeenCalledWith(200));
    expect(fake.tabs.map((t) => t.id)).toEqual([1]);
    await vi.waitFor(() => expect(fake.session.has(HELPER_KEY)).toBe(false));
  });

  it("is kept if the user switched to it, and forgotten", async () => {
    const fake = await startsWith({ active: true });
    await vi.waitFor(() => expect(fake.session.has(HELPER_KEY)).toBe(false));
    expect(fake.spies.tabsRemove).not.toHaveBeenCalled();
    expect(fake.tabs.map((t) => t.id)).toEqual([1, 200]);
  });

  it("that is already gone is just forgotten", async () => {
    const fake = await startsWith(null);
    await vi.waitFor(() => expect(fake.session.has(HELPER_KEY)).toBe(false));
    expect(fake.spies.tabsRemove).not.toHaveBeenCalled();
  });
});

// #104: a Teams tab restored at a browser start can load before the worker listens, then make no
// call to its services while idle, so its session was never captured until someone used Teams.
describe("after a browser start with a Teams tab open and no session", () => {
  it("recovers it as after a reload: Teams' own tab gets its moment, then a background tab brings the session and closes", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onStartup");
    await pass(10_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled(); // the grace for Teams' own tab
    await pass(20_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsCreate.mock.calls[0][0]).toMatchObject({ url: `${TEAMS_ORIGIN}/`, active: false });
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    await teamsChatRequest(fake);
    await pass(2_000);
    expect(await captured(worker)).toBe(true);
    expect(fake.spies.tabsRemove).toHaveBeenCalledWith(helperId);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    expect(fake.spies.executeScript).not.toHaveBeenCalled();
  });

  it("a Teams tab still loading at the start: nothing then; once it loaded without bringing the session, the next alarm recovers it", async () => {
    const { fake } = await reloadedWorker();
    fake.tabs[0].status = "loading";
    chromeReports(fake, "onStartup");
    alarm(fake);
    await pass(60_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    fake.tabs[0].status = "complete";
    alarm(fake);
    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
  });

  it("a Teams tab that brings the session itself in time gets no background tab", async () => {
    const { fake, worker } = await reloadedWorker();
    chromeReports(fake, "onStartup");
    await pass(3_000);
    await teamsChatRequest(fake);
    alarm(fake);
    await pass(60_000);
    expect(await captured(worker)).toBe(true);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });

  it("opens one background tab at most per browser session, even when Teams never signs in there (stuck at sign-in)", async () => {
    const { fake } = await reloadedWorker();
    chromeReports(fake, "onStartup");
    for (let i = 0; i < 10; i++) {
      alarm(fake);
      await pass(30_000);
    }
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.tabs.map((t) => t.id)).toEqual([1]);
  });

  it.each([
    ["the session is captured", { captured: ["chatsvc", "csa", "mt", "substrate"] }, false],
    ["the Teams tab is asleep", {}, true],
    ["there is no Teams tab", { teamsTab: false }, false],
  ] as const)("opens nothing when %s", async (_name, options, asleep) => {
    const { fake } = await reloadedWorker(options as Parameters<typeof createFakeChrome>[0]);
    if (asleep) fake.tabs[0].discarded = true;
    chromeReports(fake, "onStartup");
    alarm(fake);
    await pass(120_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });

  it("a worker suspended while the background tab was open checks again; one that restarts after the check doesn't open a second tab", async () => {
    const { fake } = await reloadedWorker();
    chromeReports(fake, "onStartup");
    await pass(20_000); // the background tab is open, the run not finished
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.session.has("startRecaptureChecked")).toBe(false);

    // Chrome suspends the worker; a new one starts in the same browser session.
    vi.useRealTimers();
    const next = await loadWorker(fake);
    next.registerListeners();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    alarm(fake); // closes the leftover tab, then runs the check again
    await pass(30_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(2);
    await pass(120_000); // Teams never signs in there: the run finishes and sets the flag
    expect(fake.session.get("startRecaptureChecked")).toBe(true);

    // Another worker restart in the same browser session: nothing more is opened.
    vi.useRealTimers();
    const third = await loadWorker(fake);
    third.registerListeners();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    alarm(fake);
    await pass(120_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(2);
  });
});

// #218: without the tabs permission, the worker still reads the URL of a tab on a Teams host it holds, so
// the background tab opens on the user's own Teams origin (teamsOrigin), not only on the default one.
describe("#218: the background tab opens on the origin of the user's Teams tab", () => {
  it("a Teams tab on teams.microsoft.com: the background tab opens on https://teams.microsoft.com/", async () => {
    const fake = createFakeChrome({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
    fake.tabs[0].url = "https://teams.microsoft.com/v2/";
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { done } = request(worker, "listChats");
    await pass(5_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    expect(fake.spies.tabsCreate.mock.calls[0][0]).toMatchObject({ url: "https://teams.microsoft.com/", active: false });
    await pass(120_000);
    await done;
  });
});
