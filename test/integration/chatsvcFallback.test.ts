// #361: when Teams' team list session (csa) can't be had, because Teams read its team list from its
// cache and so never sent csa a request to capture, list_chats falls back to the chat service's
// (chatsvc) conversation list, but only once the csa wait has failed (4 s for the user's tab, then
// the background tab: 60 s, or 20 s after Teams there signed in). list_teams and list_meetings have
// no such source: they say they are unavailable rather than return an empty list. The real worker
// (extension/background.js) runs under a fake chrome with fake timers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, ME_OID, openedSockets, reply, type FakeChrome, type SentRequest, type Worker } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

const ME = `8:orgid:${ME_OID}`;
const MINJUN = "8:orgid:00000000-0000-4000-8000-0000000000d1";
const SERVICE_HELP_CSA = "Teams' team list session is not available. Reload the Teams tab and try again.";
const CSA_CACHED = "Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list there (it likely read it from its cache).";
const LIST = /^\/v1\/users\/ME\/conversations\?/;
const contact = (mri: string) => `https://emea.ng.msg.teams.microsoft.com/v1/users/ME/contacts/${mri}`;

/** chatsvc's conversation list as assumed (#361: its live shape is unchecked). */
const conversations = [
  {
    id: `19:${ME_OID}_00000000-0000-4000-8000-0000000000d1@unq.gbl.spaces`,
    threadProperties: { threadType: "chat", productThreadType: "OneOnOneChat" },
    properties: { consumptionhorizon: "1767225500000;1767225500000;0" },
    lastMessage: { id: "1767225600000", from: contact(MINJUN), imdisplayname: "김민준", content: "<p>회의록 공유드립니다</p>", originalarrivaltime: "2026-01-01T00:00:00.000Z" },
  },
  {
    id: "19:contoso-launch@thread.v2",
    threadProperties: { threadType: "chat", topic: "CONTOSO launch" },
    lastMessage: { id: "1767312000000", from: contact(ME), imdisplayname: "Alex Doe", content: "done", originalarrivaltime: "2026-01-02T00:00:00.000Z" },
  },
  {
    id: "19:contoso-untitled@thread.v2",
    threadProperties: { threadType: "chat" },
    lastMessage: { id: "1767139200000", from: contact(MINJUN), imdisplayname: "김민준", content: "ok", originalarrivaltime: "2025-12-31T00:00:00.000Z" },
  },
  { id: "19:contoso-general@thread.tacv2", threadProperties: { threadType: "topic", topic: "General" } },
  { id: "19:meeting_contoso-review@thread.v2", threadProperties: { threadType: "meeting", topic: "CONTOSO review" } },
];

/** csa's list, for when Teams does send it a request. */
const csaList = () => ({ teams: [], chats: [{ id: "19:contoso-csa@thread.v2", title: "From csa", chatType: "chat", members: [{ mri: ME }] }] });

type Timed = { at: number; path: string };

/**
 * A worker with chatsvc and mt captured and no csa. `chatsvc` answers the conversation list (page
 * by page); every chatsvc conversation-list request is recorded with when it came (`listReads`).
 */
async function setup({ chatsvc = (_req: SentRequest, _page: number): unknown => ({ conversations }), csa = csaList as (req: SentRequest) => unknown } = {}) {
  const listReads: Timed[] = [];
  const fake = createFakeChrome({
    captured: ["chatsvc", "mt", "substrate"],
    namedSessions: true,
    services: {
      csa,
      chatsvc: (req) => {
        if (!LIST.test(req.path)) return undefined;
        listReads.push({ at: Date.now(), path: req.path });
        return chatsvc(req, listReads.length);
      },
    },
  });
  const worker: Worker = await loadWorker(fake);
  worker.registerListeners();
  return { fake, worker, listReads };
}

/** What Teams in the background tab does, `at` ms after the call started (it opens at 4 s). */
type Helper = { signIn?: number; csaAt?: number };

/** Runs one request on a fake clock, firing the background tab's events; how it ended and after how long. */
async function run(fake: FakeChrome, worker: Worker, method: string, params: object = {}, helper: Helper = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const start = Date.now();
  const replies: any[] = [];
  const done = worker.dispatch({ type: "request", id: `r${Math.random()}`, method, params, timeoutMs: 180_000 }, (r) => replies.push(r));
  const helperId = () => fake.tabs.find((t) => t.id !== 1)?.id;
  while (!replies.length && Date.now() - start < 170_000) {
    await vi.advanceTimersByTimeAsync(1_000);
    const t = Date.now() - start;
    if (helper.signIn === t) await signedIn(fake, helperId()!);
    if (helper.csaAt === t) await csaRequest(fake, helperId()!);
  }
  await done;
  vi.useRealTimers();
  return { start, ms: Date.now() - start, reply: replies[0] };
}

const bearer = (oid = ME_OID) => [{ name: "Authorization", value: `Bearer ${fakeJwt({ oid })}` }];
const signedIn = (fake: FakeChrome, tabId: number) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.chatsvc}/v1/users/ME/properties`, requestHeaders: bearer(), tabId });
const csaRequest = (fake: FakeChrome, tabId: number) =>
  fake.fire("beforeSendHeaders", { url: `${BASES.csa}/api/v2/teams/users/me?isPrefetch=false`, requestHeaders: bearer(), tabId });

describe("#361: list_chats falls back to chatsvc's conversation list once the csa wait failed", () => {
  it("Teams in the background tab never signs in: the fallback is read only after 4 s + 60 s, and says where the list came from", async () => {
    const { fake, worker, listReads } = await setup();
    const r = await run(fake, worker, "listChats");
    expect(r.reply).toMatchObject({ ok: true, result: { source: "chatsvc" } });
    expect(listReads.length).toBe(1);
    expect(listReads[0].at - r.start).toBeGreaterThanOrEqual(64_000);
    expect(listReads[0].path).toMatch(/^\/v1\/users\/ME\/conversations\?view=msnp24Equivalent&pageSize=\d+/);
    expect(r.reply.result.note).toMatch(/chat service/);
    expect(r.reply.result.note).toMatch(/team list session is not available/);
  });

  it("Teams there signs in but reads its team list from its cache (CSA_CACHED): the fallback is read after 26 s, not before", async () => {
    const { fake, worker, listReads } = await setup();
    const r = await run(fake, worker, "listChats", {}, { signIn: 6_000 });
    expect(r.reply).toMatchObject({ ok: true, result: { source: "chatsvc" } });
    expect(listReads.length).toBe(1);
    expect(listReads[0].at - r.start).toBeGreaterThanOrEqual(26_000);
  });

  it("Teams there fetches its team list in time: csa's list, and chatsvc's list is never read", async () => {
    const { fake, worker, listReads } = await setup();
    const r = await run(fake, worker, "listChats", {}, { signIn: 6_000, csaAt: 12_000 });
    expect(r.reply).toMatchObject({ ok: true, result: { chats: [{ id: "19:contoso-csa@thread.v2", title: "From csa" }] } });
    expect(r.reply.result.source).toBeUndefined();
    expect(listReads).toEqual([]);
  });

  it("keeps chats only, names an untitled 1:1 after its last sender, and leaves an untitled group unnamed with a note why", async () => {
    const { fake, worker } = await setup();
    const { reply } = await run(fake, worker, "listChats");
    expect(reply.result.total).toBe(3);
    expect(reply.result.chats).toEqual([
      { id: "19:contoso-launch@thread.v2", title: "CONTOSO launch", kind: "group", lastMessage: { from: "Alex Doe", time: "2026-01-02T00:00:00.000Z", preview: "done" } },
      {
        id: `19:${ME_OID}_00000000-0000-4000-8000-0000000000d1@unq.gbl.spaces`,
        title: "김민준",
        kind: "oneOnOne",
        lastMessage: { from: "김민준", time: "2026-01-01T00:00:00.000Z", preview: "회의록 공유드립니다" },
        unread: true,
      },
      { id: "19:contoso-untitled@thread.v2", title: null, kind: "group", lastMessage: { from: "김민준", time: "2025-12-31T00:00:00.000Z", preview: "ok" } },
    ]);
    expect(reply.result.note).toMatch(/untitled group chats .* can't be named reliably/);
  });

  it("query matches titles, unreadOnly and limit apply", async () => {
    const { fake, worker } = await setup();
    expect((await run(fake, worker, "listChats", { query: "민준" })).reply.result).toMatchObject({ total: 1, chats: [{ title: "김민준" }] });
    expect((await run(fake, worker, "listChats", { unreadOnly: true })).reply.result).toMatchObject({ total: 1, chats: [{ title: "김민준" }] });
    const limited = (await run(fake, worker, "listChats", { limit: 1 })).reply.result;
    expect(limited).toMatchObject({ total: 3, chats: [{ title: "CONTOSO launch" }] });
    expect(limited.note).not.toMatch(/can't be named/); // the unnamed group isn't among those returned
  });

  it("reads every page by _metadata.backwardLink", async () => {
    const { fake, worker, listReads } = await setup({
      chatsvc: (_req, page) =>
        page === 1
          ? { conversations: conversations.slice(0, 1), _metadata: { backwardLink: "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=100&syncState=p2" } }
          : { conversations: conversations.slice(1, 2), _metadata: {} },
    });
    const { reply } = await run(fake, worker, "listChats");
    expect(listReads.map((r) => r.path)).toEqual([expect.stringMatching(LIST), "/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=100&syncState=p2"]);
    expect(reply.result.total).toBe(2);
  });

  it("stops after MAX_PAGES (20) pages", async () => {
    const { fake, worker, listReads } = await setup({
      chatsvc: (_req, page) => ({
        conversations: [{ id: `19:contoso-${page}@thread.v2`, threadProperties: { topic: `Chat ${page}` } }],
        _metadata: { backwardLink: `https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations?view=msnp24Equivalent&syncState=p${page + 1}` },
      }),
    });
    const { reply } = await run(fake, worker, "listChats", { limit: 200 });
    expect(listReads.length).toBe(20);
    expect(reply.result.total).toBe(20);
  });

  it("never follows a backward link that isn't the conversation list's own next page", async () => {
    const { fake, worker } = await setup({
      chatsvc: () => ({ conversations, _metadata: { backwardLink: "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/properties" } }),
    });
    const { reply } = await run(fake, worker, "listChats");
    expect(reply).toMatchObject({ ok: true, result: { total: 3 } });
    expect(fake.count("chatsvc", /\/properties/)).toBe(0);
  });

  it("isn't cached: once csa is captured, the next list_chats reads csa", async () => {
    const { fake, worker } = await setup();
    expect((await run(fake, worker, "listChats")).reply.result.source).toBe("chatsvc");
    await csaRequest(fake, 1);
    const next = await run(fake, worker, "listChats");
    expect(next.reply).toMatchObject({ ok: true, result: { chats: [{ title: "From csa" }] } });
    expect(next.reply.result.source).toBeUndefined();
  });

  it("an account switch while the list is read fails the call (ACCOUNT_CHANGED_WHILE), with nothing of the old account's list", async () => {
    const { fake, worker } = await setup({
      chatsvc: () => {
        void fake.fire("beforeSendHeaders", { url: `${BASES.chatsvc}/v1/users/ME/properties`, requestHeaders: bearer("00000000-0000-4000-8000-0000000000e9") });
        return { conversations };
      },
    });
    const { reply } = await run(fake, worker, "listChats");
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/^The signed-in Teams account changed while the chat list was read/) });
  });
});

describe("#361: no fallback for other failures", () => {
  it.each([
    ["a 403", () => reply(403, { message: "Forbidden" }), /Teams HTTP 403 \(csa\)/],
    ["a throttle", () => reply(429, { message: "Too many requests" }, { headers: { "retry-after": "600" } }), /Teams is busy \(throttled\)/],
  ])("csa answers %s: the error propagates and chatsvc's list is never read", async (_what, answer, error) => {
    const { fake, worker, listReads } = await setup({ csa: answer });
    await csaRequest(fake, 1);
    const { reply } = await run(fake, worker, "listChats");
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    expect(listReads).toEqual([]);
  });

  it("a call withdrawn during the csa wait reads nothing from chatsvc", async () => {
    const { fake, worker, listReads } = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "w1", method: "listChats", params: {}, timeoutMs: 180_000 }, (r) => replies.push(r));
    await vi.advanceTimersByTimeAsync(10_000);
    await worker.dispatch({ type: "cancel", id: "w1" }, () => {});
    for (let i = 0; i < 70 && !replies.length; i++) await vi.advanceTimersByTimeAsync(1_000);
    await done;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(replies[0]).toMatchObject({ ok: false });
    expect(listReads).toEqual([]);
  });
});

describe("#361: list_teams and list_meetings say they are unavailable without csa", () => {
  it.each([
    ["listTeams", "list_teams", {}, SERVICE_HELP_CSA],
    ["listMeetings", "list_meetings", {}, SERVICE_HELP_CSA],
    ["listTeams", "list_teams", { signIn: 6_000 }, CSA_CACHED],
    ["listMeetings", "list_meetings", { signIn: 6_000 }, CSA_CACHED],
  ] as const)("%s (%#): fails with '%s is unavailable: <csa reason>', never an empty list, and reads nothing from chatsvc", async (method, tool, helper, reason) => {
    const { fake, worker, listReads } = await setup();
    const { reply } = await run(fake, worker, method, {}, helper);
    expect(reply).toEqual(expect.objectContaining({ ok: false, error: `${tool} is unavailable: ${reason}` }));
    expect(listReads).toEqual([]);
  });
});
