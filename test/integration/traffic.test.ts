// The api_traffic log (3.4, #19): the worker records the Teams tab's API calls only while the
// AI has turned recording on with api_traffic({ record: true }). Only the sideloaded copy's manifest (the
// repo's) requests the hosts it listens on (#218, #239), so these tests run it (trafficHosts: true).
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS extension module without types
import { EXTENSION_HOSTS } from "../../extension/teams.js";
import { BASES, createFakeChrome, loadWorker, ME_OID, openedSockets, TEAMS_ORIGIN, type FakeChrome } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";
import { until } from "../helpers/timing.js";

afterEach(() => {
  vi.useRealTimers();
  openedSockets.length = 0;
});

/** The Teams tab calls an mt endpoint, and Chrome reports the request and its answer. */
async function teamsCalls(fake: FakeChrome, path: string) {
  const url = `https://teams.cloud.microsoft/api/mt/emea/beta/${path}`;
  await fake.fire("beforeSendHeaders", { url, requestHeaders: [{ name: "Authorization", value: "Bearer fictional" }] });
  await fake.fire("completed", { url, statusCode: 200 });
}

/** The log is saved half a second after the last change; wait past that. */
const settle = () => new Promise((r) => setTimeout(r, 800));

const trafficWrites = (fake: FakeChrome) => fake.chrome.storage.session.set.mock.calls.filter(([items]: [Record<string, unknown>]) => "traffic" in items).length;

describe("3.4: the traffic log records only while api_traffic turned it on", () => {
  it("3.4: before api_traffic turns recording on, Teams' calls are neither recorded nor written to storage", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await teamsCalls(fake, "teams/users/ME/fictionalList");
    const r = await worker.handlers.apiTraffic({}); // the log's queued updates have run by now
    worker.savePendingTraffic(); // a save that would run half a second later, now
    expect(r).toMatchObject({ recording: false, recorded: 0, requests: [] });
    expect(r.note).toMatch(/record: true/);
    expect(trafficWrites(fake)).toBe(0);
  });

  it("3.4: record: true starts recording, record: false stops it, and what was recorded stays until clear", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    expect(await worker.handlers.apiTraffic({ record: true })).toMatchObject({ recording: true, recorded: 0 });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    const on = await worker.handlers.apiTraffic({});
    expect(on).toMatchObject({ recording: true, recorded: 1 });
    expect(on.requests[0]).toMatchObject({ host: "teams.cloud.microsoft", status: 200 });

    expect(await worker.handlers.apiTraffic({ record: false })).toMatchObject({ recording: false, recorded: 1 });
    await teamsCalls(fake, "teams/users/ME/fictionalList");
    expect(await worker.handlers.apiTraffic({ clear: true })).toMatchObject({ recording: false, recorded: 1 });
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recording: false, recorded: 0 });
  });

  it("3.4: recording stops by itself 30 minutes after it was turned on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T10:00:00Z"));
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const r = await worker.handlers.apiTraffic({ record: true });
    expect(r.recordingUntil).toBe("2026-10-01T10:30:00.000Z");
    await teamsCalls(fake, "users/ME/fictionalSettings");
    vi.setSystemTime(new Date("2026-10-01T10:30:01Z"));
    await teamsCalls(fake, "teams/users/ME/fictionalList");
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recording: false, recorded: 1 });
  });

  it("3.4: recording that was turned on survives a restart of the service worker", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const first = await loadWorker(fake);
    await first.handlers.apiTraffic({ record: true });
    await settle();
    // Chrome stops the worker and starts it again; chrome.storage.session is kept.
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await teamsCalls(fake, "users/ME/fictionalSettings");
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recording: true, recorded: 1 });
  });

  // The log is saved half a second after a change. The save goes to the browser the request was
  // recorded in, even once another fake chrome (the next test's) has taken its place.
  it("a pending save of the log goes to the storage of the browser it was recorded in, not to the next one's", async () => {
    const first = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(first);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(first, "users/ME/fictionalSettings");
    await worker.handlers.apiTraffic({}); // the log's queued updates (the request and its status) have run
    const next = createFakeChrome({ trafficHosts: true });
    await loadWorker(next);
    // The save's timer fires about half a second later; until's 3 s leaves a busy machine room for that.
    await until(() => trafficWrites(first) > 0, 3_000, "the pending save of the log");
    expect((await first.chrome.storage.session.get("traffic")).traffic).toHaveLength(1);
    expect(await next.chrome.storage.session.get("traffic")).toEqual({});
  });
});

// #35 (#40 review 3, #186): when recording ends is saved, so a restart of the service worker keeps
// it. A failed save used to be swallowed; it is logged to the service worker's console instead.
describe("#35: a failed save of when recording ends", () => {
  it("is logged to the service worker's console with the storage error, not swallowed; recording still starts", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const set = fake.chrome.storage.session.set.getMockImplementation()!;
    fake.chrome.storage.session.set.mockImplementation(async (items: Record<string, unknown>) => {
      if ("trafficUntil" in items) throw new Error("fictional QUOTA_BYTES quota exceeded");
      return set(items);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await worker.handlers.apiTraffic({ record: true })).toMatchObject({ recording: true });
      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0].map(String).join(" ");
      expect(line).toMatch(/api_traffic/);
      expect(line).toMatch(/when recording ends/);
      expect(line).toContain("fictional QUOTA_BYTES quota exceeded");
    } finally {
      warn.mockRestore();
    }
  });
});

// #35 item D (#186): the log holds the Teams tab's paths, which can name the signed-in user's chats and
// people. An account switch forgets what the previous account saw (forgetAccount), and the log too.
describe("#35: an account switch clears the api_traffic log", () => {
  const SAM = "00000000-0000-4000-8000-0000000000b1";

  it("what was recorded before Teams switched to another account is gone from api_traffic and from storage; recording goes on", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalBeforeTheSwitch");
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recorded: 1 });
    worker.savePendingTraffic();

    // Teams' tab now sends Sam's token: the account switched.
    await fake.fire("beforeSendHeaders", {
      url: `${BASES.csa}/api/v1/teams/users/me`,
      initiator: TEAMS_ORIGIN,
      requestHeaders: [{ name: "Authorization", value: `Bearer ${fakeJwt({ oid: SAM, iat: 1_790_000_600 })}` }],
    });
    await until(async () => (await fake.chrome.storage.session.get("oid")).oid === SAM, 2_000, "the switch to Sam to be stored");
    await teamsCalls(fake, "users/ME/fictionalAfterTheSwitch");

    const r = await worker.handlers.apiTraffic({});
    expect(r.recording).toBe(true);
    const paths = r.requests.map((q: { path: string }) => q.path);
    expect(paths.some((p: string) => p.includes("fictionalBeforeTheSwitch")), "the previous account's request is gone").toBe(false);
    expect(paths.some((p: string) => p.includes("fictionalAfterTheSwitch")), "recording goes on for the new account").toBe(true);
    worker.savePendingTraffic();
    expect(JSON.stringify((await fake.chrome.storage.session.get("traffic")).traffic ?? [])).not.toContain("fictionalBeforeTheSwitch");
  });

  /** Teams' tab sends a request to `path` (under csa) with a token naming `oid`, issued at `iat`. */
  const teamsSendsAs = (fake: FakeChrome, path: string, oid: string, iat: number) =>
    fake.fire(
      "beforeSendHeaders",
      { url: `${BASES.csa}/api/v1/${path}`, initiator: TEAMS_ORIGIN, requestHeaders: [{ name: "Authorization", value: `Bearer ${fakeJwt({ oid, iat })}` }] },
      { asChrome: true }, // the capture and the traffic log hear it together, as in Chrome
    );
  const pathsIn = async (worker: Awaited<ReturnType<typeof loadWorker>>) => (await worker.handlers.apiTraffic({})).requests.map((q: { path: string }) => q.path) as string[];

  it("the request that switched accounts stays in the log: the clear takes only what came before it", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSendsAs(fake, "fictionalAlexsRead", ME_OID, 1_790_000_000);
    await teamsSendsAs(fake, "fictionalSamsFirstRead", SAM, 1_790_000_600); // switches to Sam
    await until(async () => (await fake.chrome.storage.session.get("oid")).oid === SAM, 2_000, "the switch to Sam to be stored");
    const paths = await pathsIn(worker);
    expect(paths.some((p) => p.includes("fictionalAlexsRead")), "the previous account's request is gone").toBe(false);
    expect(paths.some((p) => p.includes("fictionalSamsFirstRead")), "the new account's first request is kept").toBe(true);
  });

  it("#77: Teams' retries with the previous account's old token after the switch aren't recorded", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSendsAs(fake, "fictionalSamsFirstRead", SAM, 1_790_000_600); // switches to Sam
    await until(async () => (await fake.chrome.storage.session.get("oid")).oid === SAM, 2_000, "the switch to Sam to be stored");
    // Within 30 s Teams retries a read of Alex's with his older token: dropped as old (#77), Sam stays.
    await teamsSendsAs(fake, "fictionalAlexsRetry", ME_OID, 1_790_000_000);
    await teamsCalls(fake, "users/ME/fictionalNoUserNamed"); // a token naming no user is still recorded
    const paths = await pathsIn(worker);
    expect((await fake.chrome.storage.session.get("oid")).oid).toBe(SAM);
    expect(paths.some((p) => p.includes("fictionalAlexsRetry")), "the old token's request isn't recorded").toBe(false);
    expect(paths.some((p) => p.includes("fictionalSamsFirstRead"))).toBe(true);
    expect(paths.some((p) => p.includes("fictionalNoUserNamed"))).toBe(true);
  });
});

// #200: the Teams tab also opens WebSockets (trouter) and sends beacons (navigator.sendBeacon, Chrome's
// "ping" type). Chrome reports a request to a webRequest listener only if the filter's types include its
// type, and a WebSocket handshake under its wss:// URL, which an https:// pattern doesn't match.
describe("#200: the traffic log records the Teams tab's websocket and ping requests", () => {
  const SOCKET = "wss://go.trouter.teams.microsoft.com/v4/c";
  const BEACON = "https://teams.cloud.microsoft/api/fictional/beacon";

  it("a websocket and a ping from the Teams tab are recorded while recording is on, with their type", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await fake.fire("beforeSendHeaders", { url: SOCKET, type: "websocket" });
    await fake.fire("beforeSendHeaders", { url: BEACON, method: "POST", type: "ping" });
    const r = await worker.handlers.apiTraffic({});
    expect(r).toMatchObject({ recording: true, recorded: 2 });
    expect(r.requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "GET", host: "go.trouter.teams.microsoft.com", path: "/v4/c", type: "websocket" }),
        expect.objectContaining({ method: "POST", host: "teams.cloud.microsoft", path: "/api/fictional/beacon", type: "ping" }),
      ]),
    );
  });

  it("a websocket handshake's status (101) is recorded when Chrome reports it completed", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await fake.fire("beforeSendHeaders", { url: SOCKET, type: "websocket" });
    await fake.fire("completed", { url: SOCKET, type: "websocket", statusCode: 101 });
    expect((await worker.handlers.apiTraffic({})).requests).toEqual([expect.objectContaining({ host: "go.trouter.teams.microsoft.com", type: "websocket", status: 101 })]);
  });

  // The Teams-origin gate stays (#122): Outlook on the web's sockets and beacons are not Teams'.
  it("a websocket or ping from another origin is not recorded", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    const initiator = "https://outlook.office.com";
    await fake.fire("beforeSendHeaders", { url: "wss://substrate.office.com/fictional/socket", type: "websocket", initiator });
    await fake.fire("beforeSendHeaders", { url: "https://outlook.office.com/fictional/beacon", method: "POST", type: "ping", initiator });
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recording: true, recorded: 0 });
  });
});

// #218 #239: the web store copy's manifest requests only the five Teams and SharePoint hosts, not the hosts the
// traffic log listens on, so api_traffic isn't available there: it says so, and the worker doesn't listen.
describe("#218: api_traffic without the traffic hosts (the web store copy)", () => {
  const SHIPPED_HOSTS: string[] = [...EXTENSION_HOSTS];
  /** Whether a listener's pattern lies within one of the shipped hosts (the host itself, or a path below it). */
  const withinShipped = (pattern: string) => SHIPPED_HOSTS.some((host) => pattern === host || pattern.startsWith(host.slice(0, -1)));

  it("api_traffic({ record: true }) answers that it isn't available in this build, and nothing records", async () => {
    const fake = createFakeChrome();
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const answers: { ok: boolean; error?: string }[] = [];
    await worker.dispatch({ type: "request", id: "t1", method: "apiTraffic", params: { record: true }, timeoutMs: 10_000 }, (m: any) => answers.push(m));
    expect(answers).toHaveLength(1);
    expect(answers[0].ok).toBe(false);
    expect(answers[0].error).toMatch(/api_traffic isn't available in this build/);
    expect(answers[0].error).toMatch(/host_permissions/);
    await teamsCalls(fake, "users/ME/fictionalSettings");
    worker.savePendingTraffic();
    expect(await fake.chrome.storage.session.get(["traffic", "trafficUntil"])).toEqual({});
  });

  it("the worker registers no webRequest listener on a host the manifest doesn't request", async () => {
    const fake = createFakeChrome();
    const worker = await loadWorker(fake);
    worker.registerListeners();
    expect(fake.webRequestUrls().length).toBeGreaterThan(0);
    expect(fake.webRequestUrls().filter((p: string) => !withinShipped(p))).toEqual([]);
  });

  it("with the traffic hosts added to the manifest (the sideloaded copy), it listens on them and records as before", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    expect(fake.webRequestUrls()).toEqual(expect.arrayContaining(["https://*.microsoft.com/*", "wss://*.microsoft.com/*"]));
    expect(await worker.handlers.apiTraffic({ record: true })).toMatchObject({ recording: true });
  });
});

// #338: #356's CSA_AFTER_SIGNIN_MS cut starts only when the background tab's signed-in chatsvc or mt
// request carries that tab's id. If Teams sends them from a service or shared worker, Chrome reports
// tabId -1 and the cut never fires. api_traffic now says, per request, which tab it came from.
describe("#338: api_traffic says which tab each request came from", () => {
  const chat = `${BASES.chatsvc}/v1/users/ME/conversations`;
  const chatFrom = async (fake: FakeChrome, tabId: number) => {
    await fake.fire("beforeSendHeaders", { url: `${chat}?view=msnp24Equivalent`, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh" }], tabId });
    await fake.fire("completed", { url: `${chat}?view=msnp24Equivalent`, statusCode: 200, tabId });
  };

  it("a chatsvc request from the background tab is tab: helper, the same from tabId -1 is tab: worker, each with its status", async () => {
    // Nothing is captured, so list_chats opens the background tab to get Teams to sign in there.
    const fake = createFakeChrome({ trafficHosts: true, captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const done = worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 120_000 }, () => {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    expect(helperId).not.toBe(1); // fake.fire's default tabId is 1 (the user's tab): a helper with that id couldn't be told apart

    await chatFrom(fake, -1);
    await chatFrom(fake, helperId);
    const r = await worker.handlers.apiTraffic({ filter: "/v1/users/ME/conversations" });
    expect(r.requests.map((e: { tab: string; count: number; status: number }) => [e.tab, e.count, e.status])).toEqual([
      ["helper", 1, 200],
      ["worker", 1, 200],
    ]);
    // The marker is all it adds: no tab id, URL or title of the tab.
    for (const e of r.requests) for (const k of ["tabId", "url", "title"]) expect(e).not.toHaveProperty(k);
    await vi.advanceTimersByTimeAsync(120_000);
    await done;
  });

  it("a request from the background tab keeps its status on the helper entry when the tab's run ended before Chrome reported it completed", async () => {
    const fake = createFakeChrome({ trafficHosts: true, captured: [], services: { csa: () => ({ teams: [], chats: [] }) } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const done = worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 120_000 }, () => {});
    await vi.advanceTimersByTimeAsync(5_000);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    expect(helperId).not.toBe(1); // fake.fire's default tabId is 1 (the user's tab)

    // Teams in the background tab asks for its team list: the capture ends the wait and the tab closes.
    const url = `${BASES.csa}/api/v2/teams/users/me?isPrefetch=false`;
    await fake.fire("beforeSendHeaders", { url, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh-csa" }], tabId: helperId, requestId: "7" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.spies.tabsRemove).toHaveBeenCalledWith(helperId);
    await done;
    // Only now does Chrome report the request completed.
    await fake.fire("completed", { url, statusCode: 200, tabId: helperId, requestId: "7" });
    const r = await worker.handlers.apiTraffic({ filter: "/api/v2/teams/users/me" });
    expect(r.requests.map((e: { tab: string; status?: number }) => [e.tab, e.status])).toEqual([["helper", 200]]);
  });

  // #366: the request's entry was known only to the worker that heard it sent; Chrome stops an idle
  // worker, and a long poll's answer may come to the next one.
  it("a request in flight when the service worker restarts keeps its status", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const first = await loadWorker(fake);
    first.registerListeners();
    await first.handlers.apiTraffic({ record: true });
    const url = "https://teams.cloud.microsoft/api/mt/emea/beta/users/ME/fictionalPoll";
    await fake.fire("beforeSendHeaders", { url, requestHeaders: [{ name: "Authorization", value: "Bearer fictional" }], requestId: "41" });
    await first.handlers.apiTraffic({}); // its queued update has run
    first.savePendingTraffic();
    // Chrome stops the worker and starts it again; chrome.storage.session is kept.
    fake.stopWorker();
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await fake.fire("completed", { url, statusCode: 200, requestId: "41" });
    const r = await worker.handlers.apiTraffic({});
    expect(r.requests.map((e: { tab: string; count: number; status?: number }) => [e.tab, e.count, e.status])).toEqual([["user", 1, 200]]);
  });

  // #366: a restarted worker has no run of its own, but the background tab a previous one opened is
  // still open (until the next alarm closes it) and still sends Teams' requests.
  it("after a restart of the service worker, the background tab the previous one opened is still tab: helper, with its status", async () => {
    const fake = createFakeChrome({ trafficHosts: true, captured: [] });
    const first = await loadWorker(fake);
    first.registerListeners();
    await first.handlers.apiTraffic({ record: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    void first.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 120_000 }, () => {});
    await vi.advanceTimersByTimeAsync(5_000);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    expect(helperId).not.toBe(1); // fake.fire's default tabId is 1 (the user's tab)
    // Chrome stops the worker while the tab is open, and starts it again; chrome.storage.session is kept.
    fake.stopWorker();
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await chatFrom(fake, helperId);
    const r = await worker.handlers.apiTraffic({ filter: "/v1/users/ME/conversations" });
    expect(r.requests.map((e: { tab: string; count: number; status?: number }) => [e.tab, e.count, e.status])).toEqual([["helper", 1, 200]]);
  });

  it("a request from the user's Teams tab is tab: user", async () => {
    const fake = createFakeChrome({ trafficHosts: true });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings"); // from tab 1, the user's
    expect((await worker.handlers.apiTraffic({})).requests[0]).toMatchObject({ tab: "user", status: 200 });
  });
});

// #366: per request in flight the worker keeps the key of its log entry, the newest 1,000 only. One
// Chrome reports failed gives up its place; one dropped as the oldest gets, when its response comes,
// the key its URL, method and tab name then.
describe("#366: the log entries of requests in flight", () => {
  const TEAM_LIST = `${BASES.csa}/api/v2/teams/users/me?isPrefetch=false`;
  // The worker's limit, read from its source: both tests send exactly this many requests, so raising it keeps them testing the limit.
  const LIMIT = Number(/const MAX_TRAFFIC_IN_FLIGHT = (\d+);/.exec(readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8"))?.[1]);

  /**
   * Teams in the background tab asks for its team list (requestId "7"): the capture ends the tab's run
   * and the tab closes before Chrome reports the request completed. Until then it is in flight, under its helper entry.
   */
  async function helperRequestInFlight() {
    const fake = createFakeChrome({ trafficHosts: true, captured: [], services: { csa: () => ({ teams: [], chats: [] }) } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const done = worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 120_000 }, () => {});
    await vi.advanceTimersByTimeAsync(5_000);
    const helperId = (await fake.spies.tabsCreate.mock.results[0].value).id;
    expect(helperId).not.toBe(1); // fake.fire's default tabId is 1 (the user's tab)
    await fake.fire("beforeSendHeaders", { url: TEAM_LIST, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh-csa" }], tabId: helperId, requestId: "7" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.spies.tabsRemove).toHaveBeenCalledWith(helperId);
    await done;
    return { fake, worker, helperId };
  }

  /** The user's Teams tab sends `n` requests to a fictional endpoint (each its own requestId); with `fail`, Chrome reports each failed. */
  async function userRequests(fake: FakeChrome, n: number, { fail = false } = {}) {
    for (let i = 0; i < n; i++) {
      const url = `https://teams.cloud.microsoft/api/mt/emea/beta/users/ME/fictionalFiller?n=${i}`;
      await fake.fire("beforeSendHeaders", { url, requestHeaders: [{ name: "Authorization", value: "Bearer fictional" }] });
      if (fail) await fake.fire("errorOccurred", { url });
    }
  }

  /** The team list's entries, as [tab, status]. */
  const teamListEntries = async (worker: Awaited<ReturnType<typeof loadWorker>>) =>
    (await worker.handlers.apiTraffic({ filter: "/api/v2/teams/users/me" })).requests.map((e: { tab: string; status?: number }) => [e.tab, e.status]);

  it("reads the worker's limit on requests in flight", () => expect(LIMIT).toBeGreaterThan(0));

  it("a request Chrome reports failed gives up its place: after the limit's worth of failed requests, one still in flight keeps its status on its helper entry", async () => {
    const { fake, worker, helperId } = await helperRequestInFlight();
    await userRequests(fake, LIMIT, { fail: true });
    await fake.fire("completed", { url: TEAM_LIST, statusCode: 200, tabId: helperId, requestId: "7" });
    expect(await teamListEntries(worker)).toEqual([["helper", 200]]);
  });

  it("a request pushed out by the limit's worth of newer ones gets its status on the entry its URL, method and tab name when the response comes", async () => {
    const { fake, worker, helperId } = await helperRequestInFlight();
    // The user's tab asks for the team list too (still in flight): the team list has a user entry.
    await fake.fire("beforeSendHeaders", { url: TEAM_LIST, requestHeaders: [{ name: "Authorization", value: "Bearer fictional" }], requestId: "8" });
    await userRequests(fake, LIMIT); // in flight: the team list's two requests are the oldest, and go
    // The background tab's run has ended, so the tab its response comes from now counts as tab: user.
    await fake.fire("completed", { url: TEAM_LIST, statusCode: 200, tabId: helperId, requestId: "7" });
    expect(await teamListEntries(worker)).toEqual([
      ["user", 200],
      ["helper", undefined],
    ]);
  });
});
