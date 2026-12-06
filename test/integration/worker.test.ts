// The extension's service worker (extension/background.js) against a fake chrome with Teams
// open (test/helpers/fakeChrome.ts). These are also the fake's self-tests.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, EXTENSION_VERSION, loadWorker, ME_OID, networkError, never, openedSockets, reply, TEAMS_ORIGIN, timedOut, type SentRequest } from "../helpers/fakeChrome.js";
import { until } from "../helpers/timing.js";

const CHAT = "19:contoso-launch@thread.v2";
const ALEX = "8:orgid:00000000-0000-4000-8000-00000000000a";

/** The csa list: one titled group chat. */
const csa = () => ({ teams: [], chats: [{ id: CHAT, title: "Contoso launch", chatType: "chat", members: [{ mri: `8:orgid:${ME_OID}` }, { mri: ALEX }] }] });

/** A chatsvc message from Alex Doe, `minutes` past nine. */
const message = (id: number, minutes: number) => ({
  id: String(id),
  messagetype: "RichText/Html",
  content: `<p>Update ${id} from Alex</p>`,
  imdisplayname: "Alex Doe",
  from: `https://emea.ng.msg.teams.microsoft.com/v1/users/ME/contacts/${ALEX}`,
  originalarrivaltime: `2026-10-01T09:${String(minutes).padStart(2, "0")}:00.000Z`,
});

/** chatsvc: `pages` pages of messages, newest first, linked by backwardLink. */
const chatsvc = (pages: number, perPage = 3) => (req: SentRequest) => {
  if (!/\/conversations\/.+\/messages/.test(req.path)) return undefined;
  const page = Number(/[?&]page=(\d+)/.exec(req.path)?.[1] ?? 0);
  const first = (pages - page) * perPage;
  return {
    messages: Array.from({ length: perPage }, (_, i) => message(first - i, first - i)),
    _metadata: page + 1 < pages ? { backwardLink: `${BASES.chatsvc}/v1/users/ME/conversations/${encodeURIComponent(CHAT)}/messages?page=${page + 1}` } : {},
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

describe("service worker outside Chrome", () => {
  it("loads under a fake chrome without connecting or registering listeners", async () => {
    const fake = createFakeChrome();
    const worker = await loadWorker(fake);
    expect(Object.keys(worker.handlers)).toContain("readMessages");
    expect(openedSockets).toEqual([]);
    expect(fake.listenerCounts()).toEqual({ onMessage: 0, windowsOnRemoved: 0, storageOnChanged: 0, webRequest: 0, onAlarm: 0 });
  });

  it("registerListeners() registers the chrome listeners, still without connecting", async () => {
    const fake = createFakeChrome();
    const worker = await loadWorker(fake);
    worker.registerListeners();
    // webRequest: the session capture and the last calls (#103); the api_traffic log's two only where the
    // manifest requests its hosts (#218), which the shipped one doesn't.
    expect(fake.listenerCounts()).toEqual({ onMessage: 2, windowsOnRemoved: 1, storageOnChanged: 1, webRequest: 2, onAlarm: 1 });
    expect(openedSockets).toEqual([]);
  });

  it("dispatch answers a request with the handler's result", async () => {
    const fake = createFakeChrome();
    const worker = await loadWorker(fake);
    const send = vi.fn();
    await worker.dispatch({ type: "request", id: "r1", method: "status", params: {} }, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ type: "response", id: "r1", ok: true, result: { extensionVersion: EXTENSION_VERSION, teamsTabs: 1 } });
  });

  it("dispatch answers an unknown method with an error", async () => {
    const worker = await loadWorker(createFakeChrome());
    const send = vi.fn();
    await worker.dispatch({ type: "request", id: "r2", method: "toString" }, send);
    expect(send).toHaveBeenCalledWith({ type: "response", id: "r2", ok: false, error: "Unknown method toString" });
  });

  it("a Teams tab closed between finding it and running in it: a read looks the tabs up again and runs in the Teams tab still open", async () => {
    const fake = createFakeChrome({ services: { csa } });
    fake.tabs.push({ id: 2, url: `${TEAMS_ORIGIN}/v2/`, status: "complete" });
    const worker = await loadWorker(fake);
    // The worker finds tab 1, then the user closes it before the request runs there.
    const query = fake.spies.tabsQuery.getMockImplementation()!;
    fake.spies.tabsQuery.mockImplementationOnce(async (q) => {
      const found = await query(q);
      fake.closeTab(1);
      return found;
    });
    const send = vi.fn();
    await worker.dispatch({ type: "request", id: "r3", method: "listChats", params: {} }, send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "response", id: "r3", ok: true }));
    expect(fake.sent.map((r) => r.tabId)).toEqual([2]);
  });

  it("#189: a Teams tab that went to another origin between finding it and running in it gets no request with the session's headers: a read runs in the Teams tab still open", async () => {
    const fake = createFakeChrome({ services: { csa } });
    fake.tabs.push({ id: 2, url: `${TEAMS_ORIGIN}/v2/`, status: "complete" });
    const worker = await loadWorker(fake);
    // The worker finds tab 1, then the user goes to another site in it before the request runs there.
    const query = fake.spies.tabsQuery.getMockImplementation()!;
    fake.spies.tabsQuery.mockImplementationOnce(async (q) => {
      const found = await query(q);
      fake.navigate(1, "https://www.contoso.example/");
      return found;
    });
    const send = vi.fn();
    await worker.dispatch({ type: "request", id: "r5", method: "listChats", params: {} }, send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "response", id: "r5", ok: true }));
    expect(fake.sent.map((r) => r.tabId)).toEqual([2]);
  });

  async function onlyTabClosedUnder(method: string, params: object, timeoutMs: number, withinMs: number) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const fake = createFakeChrome({ services: { csa, chatsvc: chatsvc(1) } });
    const worker = await loadWorker(fake);
    const query = fake.spies.tabsQuery.getMockImplementation()!;
    fake.spies.tabsQuery.mockImplementationOnce(async (q) => {
      const found = await query(q);
      fake.closeTab(1);
      return found;
    });
    let response: any = null;
    void worker.dispatch({ type: "request", id: "r4", method, params, timeoutMs }, (r) => (response = r));
    for (let ms = 0; ms < withinMs && !response; ms += 500) await vi.advanceTimersByTimeAsync(500);
    return { response, fake };
  }

  // #280: when the tab fails, sendTo looks the tabs up again (findTeamsTab). For a read in general
  // that opens a background Teams tab when none is left and waits for it to sign in (#45 accepted
  // it). list_chats and list_teams never open a tab: with none open they fail at once with "There
  // is no Teams tab open" (requireTeamsTab), also when their only one closes mid-call.
  for (const method of ["listChats", "listTeams"]) {
    it(`#45, #280: ${method} whose only Teams tab closes between finding it and running in it fails at once with the no-Teams-tab error, opening no tab`, async () => {
      try {
        const { response, fake } = await onlyTabClosedUnder(method, {}, 120_000, 1_000);
        expect(response, "no answer within 1 s").toMatchObject({ type: "response", id: "r4", ok: false, error: expect.stringContaining("There is no Teams tab open") });
        expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
        expect(fake.sent).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  // Unlike list_chats and list_teams (#280), a read in general opens one background Teams tab and
  // waits for it to sign in, as #45 accepted ("No Teams tab left"): here no session comes, so the
  // read's own time limit ends it.
  it("#45: a read whose only Teams tab closes between finding it and running in it doesn't hang: it opens one background tab, fails by its time limit, and nothing is sent", async () => {
    try {
      const { response, fake } = await onlyTabClosedUnder("readMessages", { conversation: CHAT }, 30_000, 31_000);
      expect(response, "no answer by the read's time limit").toEqual({ type: "response", id: "r4", ok: false, error: "The request's time limit (30 s) passed before Teams answered." });
      expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
      expect(fake.spies.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ active: false }));
      expect(fake.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // setup's list_teams({openTab: true}) opens Teams itself (it is how a new user signs in), so
  // #280's rule doesn't apply to it: when its only Teams tab closes mid-call, it opens one
  // background tab, as with none open, and answers from it once that tab has signed in.
  it("#45, #280: setup's list_teams (openTab) whose only Teams tab closes between finding it and running in it opens one background tab and answers from it once signed in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = createFakeChrome({ services: { csa } });
      const worker = await loadWorker(fake);
      worker.registerListeners();
      const query = fake.spies.tabsQuery.getMockImplementation()!;
      fake.spies.tabsQuery.mockImplementationOnce(async (q) => {
        const found = await query(q);
        fake.closeTab(1);
        return found;
      });
      let response: any = null;
      void worker.dispatch({ type: "request", id: "r4", method: "listTeams", params: { refresh: true, openTab: true }, timeoutMs: 120_000 }, (r) => (response = r));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
      expect(fake.spies.tabsCreate).toHaveBeenCalledWith(expect.objectContaining({ active: false }));
      const opened = await fake.spies.tabsCreate.mock.results[0].value;
      expect(response, "it waits for the opened tab to sign in").toBeNull();
      // Teams in the new tab makes its first request, after the tab opened; the worker captures the session.
      await fake.fire("beforeSendHeaders", { url: `${BASES.chatsvc}/v1/users/ME/conversations?view=msnp24Equivalent`, requestHeaders: [{ name: "Authorization", value: "Bearer fake" }] });
      for (let ms = 0; ms < 5_000 && !response; ms += 500) await vi.advanceTimersByTimeAsync(500);
      expect(response, "an answer within 5 s of the sign-in").toMatchObject({ type: "response", id: "r4", ok: true, result: { teams: [] } });
      expect(fake.spies.tabsCreate).toHaveBeenCalledTimes(1);
      expect(fake.sent.map((r) => r.tabId)).toEqual([opened.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fake chrome", () => {
  it("routes readMessages to the fake services and counts the requests", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: chatsvc(1) } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.readMessages({ conversation: CHAT, limit: 30 });
    expect(r.conversation).toEqual({ id: CHAT, kind: "group", title: "Contoso launch" });
    expect(r.messages.map((m: any) => m.text)).toEqual(["Update 1 from Alex", "Update 2 from Alex", "Update 3 from Alex"]);
    expect(fake.count("chatsvc", /\/messages/)).toBe(1);
    expect(fake.count("csa")).toBe(1);
    expect(fake.count("mt")).toBe(0);
  });

  it("follows chatsvc's backward links, one request per page", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: chatsvc(3) } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.readMessages({ conversation: CHAT, limit: 30 });
    expect(r.count).toBe(9);
    expect(fake.count("chatsvc", /\/messages/)).toBe(3);
  });

  it("turns a reply() status into the worker's HTTP error", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: () => reply(403, { message: "Forbidden" }) } });
    const worker = await loadWorker(fake);
    await expect(worker.handlers.readMessages({ conversation: CHAT })).rejects.toThrow(/Teams HTTP 403 \(chatsvc\)/);
  });

  it("never() is a frozen tab: the call stays pending", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: () => never() } });
    const worker = await loadWorker(fake);
    const replies: any[] = [];
    const running = worker.dispatch({ type: "request", id: "r7", method: "readMessages", params: { conversation: CHAT }, timeoutMs: 60_000 }, (r) => replies.push(r));
    const outcome = await Promise.race([running.then(() => "settled"), new Promise((r) => setTimeout(() => r("pending"), 200))]);
    expect(outcome).toBe("pending");
    expect(fake.count("chatsvc")).toBe(1);
    // Withdrawn and over before the test ends: nothing of it runs after its fake chrome is gone.
    await worker.dispatch({ type: "cancel", id: "r7" }, () => {});
    await running;
    expect(replies).toEqual([expect.objectContaining({ id: "r7", ok: false, error: expect.stringContaining("withdrawn") })]);
  });

  it("runs a tab script only in a tab that exists, like Chrome", async () => {
    const fake = createFakeChrome({ services: { csa } });
    await loadWorker(fake);
    const pageFetch = async function pageFetch() {};
    const run = (tabId: number) => fake.chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: pageFetch, args: [`${BASES.csa}/x`, "GET", {}, null, 1] });
    await expect(run(42)).rejects.toThrow("No tab with id: 42.");
    fake.closeTab(1);
    await expect(run(1)).rejects.toThrow("No tab with id: 1.");
    expect(fake.tabs).toEqual([]);
  });

  it("networkError() is a fetch that failed in the page: the worker's 'Could not reach Teams' error with the reason", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: () => networkError("Failed to fetch") } });
    const worker = await loadWorker(fake);
    await expect(worker.handlers.readMessages({ conversation: CHAT })).rejects.toThrow("Could not reach Teams: Failed to fetch");
    expect(fake.count("chatsvc")).toBe(1);
  });

  it("timedOut() is a request the page gave up on: the worker's 'did not answer' error", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: () => timedOut() } });
    const worker = await loadWorker(fake);
    await expect(worker.handlers.readMessages({ conversation: CHAT })).rejects.toThrow("Teams did not answer within 60 s. Reload the Teams tab and try again.");
  });

  it("captures a session from a Teams request fired at the worker's webRequest listeners", async () => {
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v1/teams/users/me`, requestHeaders: [{ name: "Authorization", value: "Bearer fake-token" }] });
    expect(fake.session.get("capture:csa")).toMatchObject({ base: BASES.csa, headers: { authorization: "Bearer fake-token" } });
  });

  it("opens the confirmation window and reports when the user closes it", async () => {
    const fake = createFakeChrome({ services: { csa } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const result = worker.handlers.requestSend({ conversation: CHAT, text: "Hi Alex" });
    await vi.waitFor(() => expect(fake.spies.windowsCreate).toHaveBeenCalledTimes(1));
    const win = await fake.spies.windowsCreate.mock.results[0].value;
    expect(await fake.pageMessage("confirm.html?id=x", { type: "confirm:get", id: /id=([^&]+)/.exec(fake.spies.windowsCreate.mock.calls[0][0]!.url!)![1] })).toMatchObject({
      request: { conversation: { id: CHAT }, text: "Hi Alex" },
    });
    fake.closeWindow(win.id);
    await expect(result).resolves.toEqual({ sent: false, reason: "The user closed the confirmation window; nothing was sent." });
    expect(fake.count("chatsvc")).toBe(0);
  });
});

// #35 Q2 (#45 non-blocker 6): the browser discards (puts to sleep) a Teams tab between the call's
// lookup and its request. A discarded tab runs no script, so the request waited out its whole time
// limit. As elsewhere (README "When Teams has no session"), a discarded tab is never woken: a read
// goes once more in an awake Teams tab, and with none it fails soon, saying why.
describe("#35 Q2: a Teams tab discarded between finding it and running in it", () => {
  /** Tab 1 on TEAMS_ORIGIN, and `others` (tab ids from 2) on these URLs. */
  async function discardedUnder(others: (string | { url: string; status: "loading" | "complete" })[], timeoutMs = 60_000, withinMs = 5_000) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const fake = createFakeChrome({ services: { csa } });
    others.forEach((t, i) => fake.tabs.push({ id: i + 2, ...(typeof t === "string" ? { url: t, status: "complete" as const } : t) }));
    const worker = await loadWorker(fake);
    // The worker finds tab 1 awake, then the browser discards it before the request runs there.
    const query = fake.spies.tabsQuery.getMockImplementation()!;
    fake.spies.tabsQuery.mockImplementationOnce(async (q) => {
      const found = await query(q);
      fake.discardTab(1);
      return found;
    });
    let response: any = null;
    void worker.dispatch({ type: "request", id: "r6", method: "listChats", params: {}, timeoutMs }, (r) => (response = r));
    /** Moves the clock on, half a second at a time, for `ms` or until the answer comes; returns the answer (null: none yet). */
    const advance = async (ms: number) => {
      for (let t = 0; t < ms && !response; t += 500) await vi.advanceTimersByTimeAsync(500);
      return response;
    };
    await advance(withinMs);
    return { response, fake, advance };
  }

  it("#35 review: with the capture's origin holding a discarded tab and one still loading, the read waits for the loading one, not failing as asleep", async () => {
    const { response, fake, advance } = await discardedUnder([{ url: `${TEAMS_ORIGIN}/v2/`, status: "loading" }], 60_000, 3_000);
    expect(response, "the read failed while a Teams tab was still loading").toBeNull();
    const loading = fake.tabs.find((t) => t.id === 2)!;
    loading.status = "complete";
    fake.navigate(2, loading.url); // reported through tabs.onUpdated, as Chrome does once it has loaded
    expect(await advance(5_000)).toMatchObject({ type: "response", id: "r6", ok: true });
    expect(fake.sent.map((r) => r.tabId)).toEqual([2]);
  });

  it("#35 review: a tab on the capture's origin that is awake but still loading keeps the request there, before an awake tab on Teams' other origin (as before)", async () => {
    const fake = createFakeChrome({ services: { csa } });
    fake.tabs[0].status = "loading";
    fake.tabs.push({ id: 2, url: "https://teams.microsoft.com/v2/", status: "complete" });
    const worker = await loadWorker(fake);
    const replies: any[] = [];
    await worker.dispatch({ type: "request", id: "r8", method: "listChats", params: {}, timeoutMs: 60_000 }, (r) => replies.push(r));
    expect(replies[0]).toMatchObject({ id: "r8", ok: true });
    expect(fake.sent.map((r) => r.tabId)).toEqual([1]);
  });

  afterEach(() => vi.useRealTimers());

  it("#35 Q2: a read goes once more in the Teams tab still awake, well before its time limit, and the discarded tab isn't woken", async () => {
    const { response, fake } = await discardedUnder([`${TEAMS_ORIGIN}/v2/`]);
    expect(response, "no answer within 5 s of a 60 s limit").toMatchObject({ type: "response", id: "r6", ok: true });
    expect(fake.sent.map((r) => r.tabId)).toEqual([2]);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });

  it("#35 review: with the only other Teams tab awake on Teams' other origin, the read goes once more there", async () => {
    const { response, fake } = await discardedUnder(["https://teams.microsoft.com/v2/"]);
    expect(response, "no answer within 5 s of a 60 s limit").toMatchObject({ type: "response", id: "r6", ok: true });
    expect(fake.sent.map((r) => r.tabId)).toEqual([2]);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
  });

  it("#35 Q2: with no other Teams tab, the read fails soon, saying the tab is asleep; nothing is sent, and no tab is woken or opened", async () => {
    const { response, fake } = await discardedUnder([]);
    expect(response, "no answer within 5 s of a 60 s limit").toMatchObject({ type: "response", id: "r6", ok: false, error: expect.stringMatching(/asleep/) });
    expect(fake.sent).toEqual([]);
    expect(fake.spies.tabsReload).not.toHaveBeenCalled();
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
  });
});

// #35 review: a post is never sent twice. The script of a post into a tab the browser discarded
// may still run if the user wakes the tab before the deadline, so the post isn't failed early (a
// retry would post it again) and isn't sent again in another tab: it waits as before.
describe("#35 review: send_message into a Teams tab the browser discards just as the post runs", () => {
  it("#35 review: the post isn't failed by the discarded-tab check, isn't sent in the other tab, and is sent once when the tab wakes", async () => {
    const fake = createFakeChrome({ services: { csa, chatsvc: (req) => (req.method === "POST" ? { OriginalArrivalTime: Date.parse("2026-10-01T09:00:00Z") } : undefined) } });
    fake.tabs.push({ id: 2, url: `${TEAMS_ORIGIN}/v2/`, status: "complete" });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const run = fake.spies.executeScript.getMockImplementation()!;
    fake.spies.executeScript.mockImplementation(async (opts) => {
      if (opts.args[1] === "POST" && /\/messages$/.test(String(opts.args[0])) && opts.target.tabId === 1) fake.discardTab(1);
      return run(opts);
    });
    let result: any = null;
    const sending = worker.handlers.requestSend({ conversation: CHAT, text: "Hi Alex" }).then((r) => (result = r));
    await vi.waitFor(() => expect(fake.spies.windowsCreate).toHaveBeenCalledTimes(1));
    const id = /id=([^&]+)/.exec(fake.spies.windowsCreate.mock.calls[0][0]!.url!)![1];
    const clicked = fake.pageMessage(`confirm.html?id=${id}`, { type: "confirm:decide", id, approve: true });
    await until(() => fake.tabs.find((t) => t.id === 1)!.discarded === true, 3_000, "the post to reach the tab as it is discarded");
    await new Promise((r) => setTimeout(r, 2_500)); // well past the 1 s a read waits before it looks at the tab
    expect(result, "the post was failed while its tab slept").toBeNull();
    fake.wake(1);
    await sending;
    await clicked;
    expect(result).toMatchObject({ sent: true });
    expect(fake.sent.filter((r) => r.service === "chatsvc" && r.method === "POST").map((r) => r.tabId)).toEqual([1]);
  });
});
