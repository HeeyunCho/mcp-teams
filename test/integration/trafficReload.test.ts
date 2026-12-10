// #345: Chrome reloads unpacked extensions (the Update button on chrome://extensions reloads every one
// of them), and a reload clears chrome.storage.session, where the api_traffic recording kept when it
// ends, its log and the #335 tokenUsers counts. While a recording window is open these are now also
// kept in chrome.storage.local, restored after a reload while the window is still open, and removed
// from chrome.storage.local when the window ends. api_traffic says when a reload (or a browser start,
// which clears chrome.storage.session too) came during a window (restartedDuringWindow), and whether
// the recording was restored or lost.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, ME_OID, openedSockets, SHAREPOINT_ORIGIN, TEAMS_ORIGIN, type FakeChrome, type Worker } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";
import { until } from "../helpers/timing.js";

afterEach(() => {
  vi.useRealTimers();
  openedSockets.length = 0;
});

const ISSUED = 1_790_000_000;
const named = (iat = ISSUED) => `Bearer ${fakeJwt({ oid: ME_OID, iat })}`;
const nobody = (iat = ISSUED) => `Bearer ${fakeJwt({ rgn: "emea", iat })}`;

/** The Teams tab calls an mt endpoint, and Chrome reports the request and its answer. */
async function teamsCalls(fake: FakeChrome, path: string) {
  const url = `https://teams.cloud.microsoft/api/mt/emea/beta/${path}`;
  await fake.fire("beforeSendHeaders", { url, requestHeaders: [{ name: "Authorization", value: "Bearer fictional" }] });
  await fake.fire("completed", { url, statusCode: 200 });
}

/** Teams in the tab sends a csa request with this token. */
const teamsSendsCsa = (fake: FakeChrome, value: string) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v1/teams/users/me`, initiator: TEAMS_ORIGIN, requestHeaders: [{ name: "Authorization", value }] });

async function devWorker(fake = createFakeChrome({ trafficHosts: true, captured: [] })) {
  const worker = await loadWorker(fake);
  worker.registerListeners();
  return { fake, worker };
}

/** Chrome reloads the extension: session storage is cleared, local storage stays; the next worker starts. */
async function reload(fake: FakeChrome): Promise<Worker> {
  fake.reloadExtension();
  const worker = await loadWorker(fake);
  worker.registerListeners();
  return worker;
}

/** Chrome's 30 s reconnect alarm wakes the worker. */
const alarm = (fake: FakeChrome) => {
  for (const l of fake.chrome.alarms.onAlarm.listeners) l({ name: "reconnect" });
};

/** api_traffic's part of chrome.storage.local (its keys name the traffic log or tokenUsers), as one string. */
const recordingKeys = (fake: FakeChrome) => [...fake.local.keys()].filter((k) => /traffic|tokenUsers/i.test(k));
const localText = (fake: FakeChrome) => JSON.stringify(recordingKeys(fake).map((k) => [k, fake.local.get(k)]));
/** Whether chrome.storage.local holds anything of api_traffic's. */
const localHoldsRecording = (fake: FakeChrome) => recordingKeys(fake).length > 0;

describe("#345: a reload of the extension while api_traffic records", () => {
  it("keeps the recording window, the log and the tokenUsers counts; api_traffic says the recording was restored after a reload", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalBeforeReload");
    await teamsSendsCsa(fake, named());
    await teamsSendsCsa(fake, nobody(ISSUED + 60));
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recorded: 2, tokenUsers: { csa: { named: 1, unnamed: 1 } } }); // the mt call and the csa path
    expect((await worker.handlers.apiTraffic({})).restartedDuringWindow).toBeUndefined();
    worker.savePendingTraffic();

    vi.setSystemTime(new Date("2026-12-06T12:10:00Z"));
    const next = await reload(fake);
    await teamsCalls(fake, "users/ME/fictionalAfterReload");
    const r = await next.handlers.apiTraffic({});
    expect(r).toMatchObject({
      recording: true,
      recordingUntil: "2026-12-06T12:30:00.000Z",
      recorded: 3,
      tokenUsers: { csa: { named: 1, unnamed: 1 } },
      restartedDuringWindow: { at: "2026-12-06T12:10:00.000Z", restored: true },
    });
    const paths = r.requests.map((q: { path: string }) => q.path).join(" ");
    expect(paths).toContain("fictionalBeforeReload");
    expect(paths).toContain("fictionalAfterReload");
    // The digests that tell one token from another were in memory only: a token seen before counts again.
    expect(r.note).toMatch(/reload/i);
    expect(r.note).toMatch(/count(ed)? again/i);
  });

  it("a token seen before the reload counts again after it (the digests aren't stored); clear: true drops the counts, the log and the note", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSendsCsa(fake, named());
    await worker.handlers.apiTraffic({});
    const next = await reload(fake);
    await teamsSendsCsa(fake, named());
    const r = await next.handlers.apiTraffic({ clear: true });
    expect(r.tokenUsers.csa).toEqual({ named: 2, unnamed: 0 });
    expect(r.restartedDuringWindow).toMatchObject({ restored: true });
    const after = await next.handlers.apiTraffic({});
    expect(after.tokenUsers.csa).toEqual({ named: 0, unnamed: 0 });
    expect(after.recorded).toBe(0);
    expect(after.restartedDuringWindow).toBeUndefined();
    expect(after.recording).toBe(true);
  });

  it("a restart of the service worker (session storage kept) isn't a reload: no restartedDuringWindow", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    fake.stopWorker();
    const next = await devWorker(fake);
    const r = await next.worker.handlers.apiTraffic({});
    expect(r).toMatchObject({ recording: true, recorded: 1 });
    expect(r.restartedDuringWindow).toBeUndefined();
  });

  it("a reload that outlasts the window's end can't restore it: api_traffic says the recording was lost to a reload, and nothing of it stays in local storage", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await teamsSendsCsa(fake, named());
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localHoldsRecording(fake), 2_000, "the recording to be kept in local storage");

    vi.setSystemTime(new Date("2026-12-06T12:31:00Z"));
    const next = await reload(fake);
    const r = await next.handlers.apiTraffic({});
    expect(r).toMatchObject({ recording: false, recorded: 0, restartedDuringWindow: { at: "2026-12-06T12:31:00.000Z", restored: false } });
    // The worker can't tell a reload from a browser start (Chrome quit during the window): the note names both.
    expect(r.note).toMatch(/reload/i);
    expect(r.note).toMatch(/browser start/i);
    expect(localHoldsRecording(fake)).toBe(false);
  });
});

// #366: an extension from before #338 saved entries with no tab, keyed by method and path only. An update
// during a recording window (a reload, #345) restores them; the same endpoint then has to stay one entry.
describe("#366: a restored log saved before entries had a tab", () => {
  const mt = "https://teams.cloud.microsoft/api/mt/emea/beta/users/ME";
  const legacy = (path: string, count: number, status: number) => ({
    key: `GET teams.cloud.microsoft/api/mt/emea/beta/users/ME/${path}`,
    method: "GET",
    host: "teams.cloud.microsoft",
    path: `/api/mt/emea/beta/users/ME/${path}`,
    queryParams: [],
    headerNames: ["authorization"],
    auth: "bearer",
    type: "xmlhttprequest",
    count,
    lastAt: Date.parse("2026-12-06T12:05:00Z"),
    status,
  });

  it("an endpoint called again is one entry, with the new tab, both counts and the new status; one only answered keeps its status updating", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T12:10:00Z"));
    const fake = createFakeChrome({ trafficHosts: true, captured: [] });
    // What the older extension kept in local storage during its window, which the update's reload left there.
    fake.local.set("trafficWindow:until", Date.parse("2026-12-06T12:30:00Z"));
    fake.local.set("trafficWindow:traffic", [legacy("fictionalSettings", 3, 200), legacy("fictionalPoll", 1, 200)]);
    const { worker } = await devWorker(fake);

    await fake.fire("beforeSendHeaders", { url: `${mt}/fictionalSettings`, requestHeaders: [{ name: "Authorization", value: "Bearer fictional" }] });
    await fake.fire("completed", { url: `${mt}/fictionalSettings`, statusCode: 503 });
    // A long poll sent before the update is answered after it: this worker never heard it sent.
    await fake.fire("completed", { url: `${mt}/fictionalPoll`, statusCode: 504, requestId: "sent-before-the-update" });

    const r = await worker.handlers.apiTraffic({ filter: "/users/ME/" });
    expect(r).toMatchObject({ recording: true, recorded: 2 });
    const rows = (path: string) => r.requests.filter((e: { path: string }) => e.path.endsWith(path)).map((e: { tab?: string; count: number; status?: number }) => [e.tab, e.count, e.status]);
    expect(rows("/fictionalSettings")).toEqual([["user", 4, 503]]);
    expect(rows("/fictionalPoll")).toEqual([[undefined, 1, 504]]);
  });
});

describe("#345: what api_traffic keeps in chrome.storage.local, and when it goes", () => {
  it("only while the window is open: record: false removes it", async () => {
    const { fake, worker } = await devWorker();
    expect(localHoldsRecording(fake)).toBe(false);
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localText(fake).includes("fictionalSettings"), 2_000, "the log to be kept in local storage");
    await worker.handlers.apiTraffic({ record: false });
    await until(() => !localHoldsRecording(fake), 2_000, "local storage to be emptied");
    // What was recorded stays readable (session storage), as before.
    expect(await worker.handlers.apiTraffic({})).toMatchObject({ recording: false, recorded: 1 });
  });

  it("the window's end passing removes it, at the next alarm", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localHoldsRecording(fake), 2_000, "the recording to be kept in local storage");
    vi.setSystemTime(new Date("2026-12-06T12:30:01Z"));
    alarm(fake);
    await until(() => !localHoldsRecording(fake), 2_000, "local storage to be emptied after the window ended");
  });

  it("the window's end passing while no worker ran: the next worker removes it at its first alarm", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localHoldsRecording(fake), 2_000, "the recording to be kept in local storage");
    fake.stopWorker();
    vi.setSystemTime(new Date("2026-12-06T12:45:00Z"));
    await devWorker(fake);
    alarm(fake);
    await until(() => !localHoldsRecording(fake), 2_000, "local storage to be emptied by the next worker");
  });

  it("#35: an account switch clears the previous account's log from local storage too", async () => {
    const SAM = "00000000-0000-4000-8000-0000000000b1";
    const { fake, worker } = await devWorker(createFakeChrome({ trafficHosts: true }));
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalBeforeTheSwitch");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localText(fake).includes("fictionalBeforeTheSwitch"), 2_000, "the log to be kept in local storage");
    await fake.fire("beforeSendHeaders", {
      url: `${BASES.csa}/api/v1/teams/users/me`,
      initiator: TEAMS_ORIGIN,
      requestHeaders: [{ name: "Authorization", value: `Bearer ${fakeJwt({ oid: SAM, iat: ISSUED + 600 })}` }],
    });
    await until(async () => (await fake.chrome.storage.session.get("oid")).oid === SAM, 2_000, "the switch to Sam to be stored");
    await until(() => !localText(fake).includes("fictionalBeforeTheSwitch"), 2_000, "the previous account's log to leave local storage");
  });

  it("a save that comes first in a restarted worker, before it read when recording ends, leaves the open window on disk", async () => {
    const SAM = "00000000-0000-4000-8000-0000000000b1";
    const { fake, worker } = await devWorker(createFakeChrome({ trafficHosts: true }));
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalBeforeTheSwitch");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localText(fake).includes("fictionalBeforeTheSwitch"), 2_000, "the log to be kept in local storage");
    fake.stopWorker(); // Chrome stops the worker; session storage stays
    await devWorker(fake);
    // A slow read of when recording ends, so the switch's save comes before it.
    const get = fake.chrome.storage.session.get.getMockImplementation()!;
    fake.chrome.storage.session.get.mockImplementation(async (keys?: string | string[] | null) => {
      if ([keys].flat().includes("trafficUntil")) await new Promise((r) => setTimeout(r, 100));
      return get(keys);
    });
    // The next worker's first event: an account switch, whose clear of the log is saved at once.
    await fake.fire("beforeSendHeaders", {
      url: `${BASES.csa}/api/v1/teams/users/me`,
      initiator: TEAMS_ORIGIN,
      requestHeaders: [{ name: "Authorization", value: `Bearer ${fakeJwt({ oid: SAM, iat: ISSUED + 600 })}` }],
    });
    await until(() => !localText(fake).includes("fictionalBeforeTheSwitch"), 2_000, "the previous account's log to leave local storage");
    // The window is still open, so it is still on disk: a reload now restores it.
    const after = await reload(fake);
    expect(await after.handlers.apiTraffic({})).toMatchObject({ recording: true, restartedDuringWindow: { restored: true } });
  });

  it("record: true again while a token is being counted doesn't put a lower count on disk", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSendsCsa(fake, nobody());
    await worker.handlers.apiTraffic({}); // counted: csa unnamed 1
    // A slowish session storage for the counts, and a slower disk for the window's own write (the one with its end).
    const sessionSet = fake.chrome.storage.session.set.getMockImplementation()!;
    fake.chrome.storage.session.set.mockImplementation(async (items: Record<string, unknown>) => {
      if ("tokenUsers" in items) await new Promise((r) => setTimeout(r, 30));
      return sessionSet(items);
    });
    let slowWrites = 0;
    const set = fake.chrome.storage.local.set.getMockImplementation()!;
    fake.chrome.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (!Object.keys(items).some((k) => /until/i.test(k))) return set(items);
      slowWrites++;
      await new Promise((r) => setTimeout(r, 100));
      await set(items);
      slowWrites--;
    });
    const sent = teamsSendsCsa(fake, named(ISSUED + 60)); // counted while record: true runs
    await worker.handlers.apiTraffic({ record: true });
    await sent;
    await worker.handlers.apiTraffic({});
    await until(() => slowWrites === 0, 2_000, "the window's write to land");
    const next = await reload(fake);
    expect((await next.handlers.apiTraffic({})).tokenUsers.csa).toEqual({ named: 1, unnamed: 1 });
  });

  it("clear: true removes the log from local storage at once, not half a second later", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localText(fake).includes("fictionalSettings"), 2_000, "the log to be kept in local storage");
    await worker.handlers.apiTraffic({ clear: true });
    expect(localText(fake)).not.toContain("fictionalSettings");
  });

  it("no token, credential header, digest or id: the log's entries as api_traffic returns them, and the counts only", async () => {
    const OTHER_OID = "00000000-0000-4000-8000-00000000c0de";
    const TID = "00000000-0000-4000-8000-0000000071d0";
    const tokens = [
      `Bearer ${fakeJwt({ oid: ME_OID, tid: TID, name: "Alex Doe", upn: "alex@contoso.example", iat: ISSUED })}`,
      `skypetoken=${fakeJwt({ skypeid: `orgid:${OTHER_OID}`, iat: ISSUED + 1 })}`,
      `Bearer ${fakeJwt({ tid: TID, rgn: "emea", iat: ISSUED + 2 })}`,
    ];
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    for (const t of tokens) {
      await fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v1/fictional?x=${encodeURIComponent(t)}`, initiator: TEAMS_ORIGIN, requestHeaders: [{ name: t.startsWith("skypetoken=") ? "Authentication" : "Authorization", value: t }] });
      await fake.fire("beforeSendHeaders", { url: `${SHAREPOINT_ORIGIN}/_api/v2.1/fictional`, initiator: TEAMS_ORIGIN, requestHeaders: [{ name: "Authorization", value: t }] });
    }
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localText(fake).includes("unnamed") && localText(fake).includes("fictional"), 2_000, "the log and counts to be kept in local storage");
    const stored = localText(fake);
    const secrets = [ME_OID, OTHER_OID, TID, "Alex Doe", "alex@contoso.example", String(ISSUED), ...tokens.flatMap((t) => t.split(/[ =.]/).filter((p) => p.length > 20))];
    for (const s of secrets) expect(stored).not.toContain(s);
    // No SHA-256 digest (32 bytes) in any form: the token digests stay in memory.
    expect(stored).not.toMatch(/(\d{1,3},){31}\d{1,3}/);
    expect(stored).not.toMatch(/[0-9a-f]{64}/i);
  });

  it("a busy log is written to local storage in batches, not on every request", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    for (let i = 0; i < 40; i++) await teamsCalls(fake, `users/ME/fictional${i}`);
    await worker.handlers.apiTraffic({});
    worker.savePendingTraffic();
    await until(() => localText(fake).includes("fictional39"), 2_000, "the log to be kept in local storage");
    const writes = fake.chrome.storage.local.set.mock.calls.filter(([items]: [Record<string, unknown>]) => Object.keys(items).some((k) => /traffic/i.test(k))).length;
    expect(writes).toBeLessThan(10);
  });

  it("the web store copy keeps nothing in local storage for it", async () => {
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const answers: { ok: boolean }[] = [];
    await worker.dispatch({ type: "request", id: "t1", method: "apiTraffic", params: { record: true }, timeoutMs: 10_000 }, (m: any) => answers.push(m));
    expect(answers[0].ok).toBe(false);
    await teamsCalls(fake, "users/ME/fictionalSettings");
    await teamsSendsCsa(fake, named());
    worker.savePendingTraffic();
    alarm(fake);
    await worker.handlers.status({}); // the alarm's and the requests' queued work has had its turn
    expect(localHoldsRecording(fake)).toBe(false);
  });
});
