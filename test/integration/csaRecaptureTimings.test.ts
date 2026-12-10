// #338: how long list_teams takes, and how it ends, when the team list (csa) session is missing
// while chatsvc and mt are captured, for each way Teams in the background tab may behave. (list_chats
// waits the same, but once the wait failed it falls back to chatsvc's list: #361,
// test/integration/chatsvcFallback.test.ts.) The
// real worker (extension/background.js) runs under a fake chrome with fake timers; the call's
// time is read off the fake clock, to the second.
//
// The shape the issue reported (4 s for the user's tab, then the whole 60 s in the background tab,
// then "team list session is not available") is still what a call gets whenever the worker never
// sees a signed-in chatsvc or mt request from the background tab's own tab id: Teams there never
// signs in, or its signed-in requests come from a service worker or shared worker (Chrome reports
// those with tabId -1, so noteHelperSignIn can't tie them to the tab). Only a sign-in seen from
// the background tab's own id brings the CSA_CACHED cut (#356), and that still fails the call.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, openedSockets, type FakeChrome, type Worker } from "../helpers/fakeChrome.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

const SERVICE_HELP_CSA = "list_teams is unavailable: Teams' team list session is not available. Reload the Teams tab and try again.";
const CSA_CACHED = "list_teams is unavailable: Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list there (it likely read it from its cache).";

/** What Teams in the background tab does, `at` ms after the call started (it opens at 4 s). */
type Helper = { signIn?: { at: number; tabId: "helper" | number }; csaAt?: number };

/** Runs list_teams with chatsvc and mt captured and no csa; returns how it ended and after how many ms. */
async function listTeamsWith(helper: Helper) {
  const fake = createFakeChrome({ captured: ["chatsvc", "mt", "substrate"], services: { csa: () => ({ teams: [], chats: [] }) } });
  const worker: Worker = await loadWorker(fake);
  worker.registerListeners();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const start = Date.now();
  const replies: any[] = [];
  const done = worker.dispatch({ type: "request", id: "r1", method: "listTeams", params: {}, timeoutMs: 180_000 }, (r) => replies.push(r));
  const helperId = () => fake.tabs.find((t) => t.id !== 1)?.id;
  const events = [
    helper.signIn && { at: helper.signIn.at, fire: () => signedIn(fake, helper.signIn!.tabId === "helper" ? helperId()! : helper.signIn!.tabId) },
    helper.csaAt != null && { at: helper.csaAt, fire: () => csaRequest(fake, helperId()!) },
  ].filter(Boolean) as { at: number; fire: () => Promise<unknown> }[];
  let opened: number | null = null;
  while (!replies.length && Date.now() - start < 170_000) {
    await vi.advanceTimersByTimeAsync(1_000);
    const t = Date.now() - start;
    if (opened === null && helperId() !== undefined) opened = t;
    for (const e of events.filter((e) => e.at === t)) await e.fire();
  }
  await done;
  return { ms: Date.now() - start, helperOpenedAt: opened, reply: replies[0], tabsReloaded: fake.spies.tabsReload.mock.calls.length };
}

const signedIn = (fake: FakeChrome, tabId: number) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.chatsvc}/v1/users/ME/conversations?view=msnp24Equivalent`, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh-chatsvc" }], tabId });
const csaRequest = (fake: FakeChrome, tabId: number) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v2/teams/users/me?isPrefetch=false`, requestHeaders: [{ name: "Authorization", value: "Bearer fake-fresh-csa" }], tabId });

describe("#338: list_teams with chatsvc and mt captured and no csa session", () => {
  it("the background tab opens after the 4 s wait for the user's tab", async () => {
    const r = await listTeamsWith({ csaAt: 12_000 });
    expect(r.helperOpenedAt).toBe(4_000);
  });

  it("Teams there fetches its team list (csa): the call answers (the success seen live, ~16.5 s)", async () => {
    const r = await listTeamsWith({ signIn: { at: 8_000, tabId: "helper" }, csaAt: 16_000 });
    expect(r.reply).toMatchObject({ ok: true });
    expect(r.ms).toBe(17_000);
  });

  it("Teams there signs in from the tab and reads its list from its cache: CSA_CACHED 20 s after the sign-in (#356), not 64 s; the call still fails", async () => {
    const r = await listTeamsWith({ signIn: { at: 6_000, tabId: "helper" } });
    expect(r.reply).toMatchObject({ ok: false, error: CSA_CACHED });
    expect(r.ms).toBe(26_000);
  });

  it("Teams there never signs in: 4 s + 60 s, then the generic help message (by design: the tab may be stuck at sign-in)", async () => {
    const r = await listTeamsWith({});
    expect(r.reply).toMatchObject({ ok: false, error: SERVICE_HELP_CSA });
    expect(r.ms).toBe(64_000);
    expect(r.tabsReloaded).toBe(0);
  });

  it("Teams there signs in, but its signed-in requests come from a worker (tabId -1): still 4 s + 60 s and the generic message, as before #356", async () => {
    const r = await listTeamsWith({ signIn: { at: 6_000, tabId: -1 } });
    expect(r.reply).toMatchObject({ ok: false, error: SERVICE_HELP_CSA });
    expect(r.ms).toBe(64_000);
  });

  it("a sign-in seen only from the user's own tab doesn't cut the wait either: 4 s + 60 s", async () => {
    const r = await listTeamsWith({ signIn: { at: 6_000, tabId: 1 } });
    expect(r.reply).toMatchObject({ ok: false, error: SERVICE_HELP_CSA });
    expect(r.ms).toBe(64_000);
  });
});
