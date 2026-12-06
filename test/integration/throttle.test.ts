// Throttling: when Teams answers 429 with Retry-After, the worker sends nothing more to that
// service until the wait is over, a caller hears that Teams is busy, and a list built
// without the names it couldn't look up says so. The real worker (extension/background.js)
// runs under a fake chrome; the waits are real (one or two seconds).
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, ME_OID, openedSockets, reply, TEAMS_ORIGIN, type Worker } from "../helpers/fakeChrome.js";
import { until } from "../helpers/timing.js";

const ALEX = "8:orgid:00000000-0000-4000-8000-000000000002";
const SAM = "8:orgid:00000000-0000-4000-8000-000000000003";
const ME = `8:orgid:${ME_OID}`;

/** csa's view: one untitled group chat with Alex and Sam, and a meeting Sam organized. */
const csa = () => ({
  teams: [],
  chats: [
    { id: "19:contoso-group@thread.v2", chatType: "chat", members: [{ mri: ME }, { mri: ALEX }, { mri: SAM }], lastMessage: { composeTime: "2026-10-01T09:00:00Z" } },
    {
      id: "19:meeting_contoso-review@thread.v2",
      chatType: "meeting",
      title: "Contoso review",
      meetingInformation: { subject: "Contoso review", startTime: "2026-09-30T09:00:00Z", organizerId: SAM.slice("8:orgid:".length) },
      members: [],
    },
  ],
});
/** mt's short profiles for whoever is asked. */
const profiles = (req: { body: string[] }) =>
  req.body.map((mri) => ({ mri, displayName: mri === ALEX ? "Alex Doe" : mri === SAM ? "Sam Roe" : "Contoso User" }));
const throttled = (seconds: string) => reply(429, { message: "Too many requests" }, { headers: { "retry-after": seconds } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

/** Runs one request as the bridge sends it; resolves with the worker's response and how long it took. */
async function request(worker: Worker, method: string, params: object, timeoutMs: number) {
  const start = Date.now();
  const replies: any[] = [];
  await worker.dispatch({ type: "request", id: "r1", method, params, timeoutMs }, (r) => replies.push(r));
  return { reply: replies[0], ms: Date.now() - start };
}

describe("throttling (429 with Retry-After)", () => {
  it("2.2: after mt answers 429 with Retry-After: 2, nothing goes to mt for 2 s, and list_chats says names are missing (throttled)", async () => {
    let busy = true;
    const mtAt: number[] = []; // when each mt request was sent
    const fake = createFakeChrome({
      services: {
        csa,
        mt: (req) => {
          mtAt.push(Date.now());
          return busy ? throttled("2") : profiles(req);
        },
      },
    });
    const worker = await loadWorker(fake);
    const t0 = Date.now(); // the 429 comes after this, so the gate stays shut until t0 + 2 s at least

    const first = await request(worker, "listChats", {}, 10_000);
    expect(first.reply).toMatchObject({ ok: true });
    expect(first.reply.result.note).toMatch(/names missing \(throttled\)/i);
    expect(mtAt).toHaveLength(1);
    const t1 = Date.now(); // the 429 came before this, so the gate is open again by t1 + 2 s
    busy = false;

    // Within the 2 s, about halfway and near the end: the gap is noted again rather than cached silently.
    await sleep(Math.max(0, t0 + 1_000 - Date.now()));
    const second = await request(worker, "listChats", {}, 10_000);
    expect(second.reply).toMatchObject({ ok: true });
    if (Date.now() < t0 + 2_000) expect(second.reply.result.note).toMatch(/names missing \(throttled\)/i);
    await sleep(Math.max(0, t0 + 1_800 - Date.now()));
    await request(worker, "listChats", {}, 10_000);

    // Once the wait is over: names again, and no note.
    await sleep(Math.max(0, t1 + 2_300 - Date.now()));
    const third = await request(worker, "listChats", {}, 10_000);
    expect(third.reply.result.note).toBeUndefined();
    expect(third.reply.result.chats.map((c: any) => c.title)).toContain("Alex Doe, Sam Roe");

    // However slow the machine: no mt request until the 2 s were over, then one again.
    expect(mtAt.length).toBeGreaterThan(1);
    for (const at of mtAt.slice(1)) expect(at).toBeGreaterThanOrEqual(t0 + 2_000);
  });

  it("2.2: list_meetings says organizer names are missing (throttled) when mt is throttled", async () => {
    const fake = createFakeChrome({ services: { csa, mt: () => throttled("2") } });
    const worker = await loadWorker(fake);
    const { reply: r } = await request(worker, "listMeetings", {}, 10_000);
    expect(r).toMatchObject({ ok: true });
    expect(r.result.note).toMatch(/names missing \(throttled\)/i);
    expect(fake.count("mt")).toBe(1);
  });

  it("2.2: get_meeting says the organizer's name is missing (throttled) when mt is throttled", async () => {
    const fake = createFakeChrome({ services: { csa, mt: () => throttled("2"), chatsvc: () => ({ messages: [] }) } });
    const worker = await loadWorker(fake);
    const { reply: r } = await request(worker, "getMeeting", { meeting: "Contoso review" }, 10_000);
    expect(r).toMatchObject({ ok: true, result: { meeting: { organizer: SAM } } });
    expect(r.result.note).toMatch(/name missing \(throttled\)/i);
  });

  it("2.2: a throttled service fails the call with 'Teams is busy (throttled)', and a call within the wait sends nothing", async () => {
    const fake = createFakeChrome({ services: { csa: () => throttled("2") } });
    const worker = await loadWorker(fake);

    // A 1 s deadline can't wait 2 s: busy, at once.
    const first = await request(worker, "listChats", {}, 1_000);
    expect(first.reply).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\) for 2 s; try again after that/) });
    expect(first.ms).toBeLessThan(900);
    expect(fake.count("csa")).toBe(1);

    const second = await request(worker, "listTeams", {}, 1_000);
    expect(second.reply).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\) for [12] s/) });
    expect(second.ms).toBeLessThan(500);
    expect(fake.count("csa")).toBe(1);
  });

  it("2.2: a call to a throttled service waits out Retry-After when that fits its deadline", async () => {
    let calls = 0;
    const fake = createFakeChrome({ services: { csa: () => (calls++ === 0 ? throttled("1") : csa()), mt: profiles } });
    const worker = await loadWorker(fake);
    const { reply: r, ms } = await request(worker, "listTeams", {}, 5_000);
    expect(r).toMatchObject({ ok: true });
    expect(fake.count("csa")).toBe(2);
    expect(ms).toBeGreaterThanOrEqual(950);
  });

  it("2.2: Retry-After given as an HTTP date is honoured too", async () => {
    const fake = createFakeChrome({ services: { csa: () => reply(429, {}, { headers: { "retry-after": new Date(Date.now() + 3_000).toUTCString() } }) } });
    const worker = await loadWorker(fake);
    const first = await request(worker, "listTeams", {}, 500);
    expect(first.reply).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\) for [23] s/) });
    const second = await request(worker, "listTeams", {}, 500);
    expect(second.reply).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\)/) });
    expect(fake.count("csa")).toBe(1);
  });

  it("2.2: a send whose post Teams throttles after the click says it failed (Teams refused it), and is not sent again", async () => {
    const fake = createFakeChrome({ services: { csa, mt: profiles, chatsvc: (req) => (req.method === "POST" ? throttled("2") : undefined) } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "s1", method: "requestSend", params: { conversation: "19:contoso-group@thread.v2", text: "Hi both" }, timeoutMs: 60_000 }, (r) => replies.push(r));
    await vi.waitFor(() => expect(fake.spies.windowsCreate).toHaveBeenCalledTimes(1));
    const id = /id=([^&]+)/.exec(fake.spies.windowsCreate.mock.calls[0][0]!.url!)![1];
    await fake.pageMessage(`confirm.html?id=${id}`, { type: "confirm:decide", id, approve: true });
    await done;
    expect(replies[0].result).toMatchObject({ sent: false, reason: expect.stringMatching(/^Sending failed: Teams is busy \(throttled\)/) });
    expect(replies[0].result.reason).not.toMatch(/may have been posted/);
    expect(fake.sent.filter((r) => r.service === "chatsvc" && r.method === "POST")).toHaveLength(1);
  });

  it("2.2: a chat looked up by a person's name while names are throttled says why it isn't found", async () => {
    const fake = createFakeChrome({ services: { csa, mt: () => throttled("2"), chatsvc: () => ({ messages: [] }) } });
    const worker = await loadWorker(fake);
    const { reply: r } = await request(worker, "readMessages", { conversation: "Alex Doe" }, 10_000);
    // On its own line, after the lookup's own message (which may end in a list of ids).
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/\nChat names missing \(throttled\)/) });
  });

  it("2.2: names that fail to load for another reason are noted too, with the reason, not as throttled", async () => {
    const fake = createFakeChrome({ services: { csa, mt: () => reply(500, { message: "Internal error" }) } });
    const worker = await loadWorker(fake);
    const { reply: r } = await request(worker, "listChats", {}, 10_000);
    expect(r).toMatchObject({ ok: true });
    expect(r.result.note).toMatch(/Chat names missing: .*Teams HTTP 500 \(mt\)/);
    expect(r.result.note).not.toMatch(/throttled/);
    // The reason reads on its own, not as a bracket inside a bracket.
    expect(r.result.note).not.toMatch(/\(Teams HTTP/);
  });

  it("2.2: a person given by id for a new chat is named after Teams' throttle, not shown as the raw id", async () => {
    let calls = 0;
    const fake = createFakeChrome({ services: { csa, mt: (req) => (calls++ === 0 ? throttled("1") : profiles(req)) } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    void worker.dispatch({ type: "request", id: "s1", method: "requestSend", params: { to: [ALEX], text: "Hi Alex" }, timeoutMs: 60_000 }, () => {});
    await vi.waitFor(() => expect(fake.spies.windowsCreate).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    const id = /id=([^&]+)/.exec(fake.spies.windowsCreate.mock.calls[0][0]!.url!)![1];
    const shown = (await fake.pageMessage(`confirm.html?id=${id}`, { type: "confirm:get", id })) as { request: { people: { name: string }[] } };
    expect(shown.request.people.map((p) => p.name)).toEqual(["Alex Doe"]);
  });

  it("2.2: a person given by id whose name can't be looked up before the deadline fails the send as busy (no window with a raw id)", async () => {
    const fake = createFakeChrome({ services: { csa, mt: () => throttled("5") } });
    const worker = await loadWorker(fake);
    const { reply: r } = await request(worker, "requestSend", { to: [ALEX], text: "Hi Alex" }, 2_000);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\)/) });
    expect(fake.spies.windowsCreate).not.toHaveBeenCalled();
  });

  it("2.2: a throttle on one service base doesn't hold calls to another (another region or tenant)", async () => {
    const other = `${TEAMS_ORIGIN}/api/csa/amer`;
    const fake = createFakeChrome({ services: { csa: (req) => (req.url.startsWith(`${BASES.csa}/`) ? throttled("5") : csa()), mt: profiles } });
    const worker = await loadWorker(fake);
    const first = await request(worker, "listTeams", {}, 1_000);
    expect(first.reply).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\)/) });
    fake.session.set("capture:csa", { base: other, region: "amer", headers: { authorization: "Bearer fake-other" }, at: 2 });
    const second = await request(worker, "listTeams", {}, 1_000);
    expect(second.reply).toMatchObject({ ok: true });
    expect(fake.sent.filter((q) => q.url.startsWith(`${other}/`))).toHaveLength(1);
  });

  it("2.2: get_meeting calls a missing organizer name throttled only when its own lookup was throttled", async () => {
    let throttle = false;
    // mt doesn't know Sam (no profile), and later throttles a different lookup.
    const fake = createFakeChrome({ services: { csa, mt: (req) => (throttle ? throttled("5") : profiles(req).filter((p) => p.mri !== SAM)), chatsvc: () => ({ messages: [] }) } });
    const worker = await loadWorker(fake);
    await request(worker, "listMeetings", {}, 10_000); // the list (cached for a minute) has no name for Sam: not throttled
    throttle = true;
    await request(worker, "requestSend", { to: ["8:orgid:00000000-0000-4000-8000-000000000004"], text: "Hi" }, 1_000); // closes mt's gate
    const { reply: r } = await request(worker, "getMeeting", { meeting: "Contoso review" }, 10_000);
    expect(r).toMatchObject({ ok: true, result: { meeting: { organizer: SAM } } });
    expect(r.result.note ?? "").not.toMatch(/throttled/);
  });

  it("2.2: with names looked up in batches, only organizers whose own batch was throttled are noted, not one Teams just has no name for", async () => {
    // 101 meetings, each organized by someone else: two batches of name lookups (100, then 1).
    const organizer = (n: number) => `8:orgid:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const meetingId = (n: number) => `19:meeting_contoso-${String(n).padStart(3, "0")}@thread.v2`;
    const many = () => ({
      teams: [],
      chats: Array.from({ length: 101 }, (_, i) => ({
        id: meetingId(i + 1),
        chatType: "meeting",
        title: `Contoso review ${i + 1}`,
        meetingInformation: { subject: `Contoso review ${i + 1}`, startTime: "2026-09-30T09:00:00Z", organizerId: organizer(i + 1).slice("8:orgid:".length) },
        members: [],
      })),
    });
    // The first batch works, but Teams has no profile for organizer 1; the second (organizer 101) is
    // throttled, so the list is kept until the throttle ends and get_meeting reads that same list.
    const mt = (req: { body: string[] }) =>
      req.body.includes(organizer(101)) ? throttled("5") : req.body.filter((m) => m !== organizer(1)).map((mri) => ({ mri, displayName: "Contoso User" }));
    const fake = createFakeChrome({ services: { csa: many, mt, chatsvc: () => ({ messages: [] }) } });
    const worker = await loadWorker(fake);
    expect((await request(worker, "listMeetings", { limit: 200 }, 10_000)).reply.result.note).toMatch(/Organizer names missing/);
    expect(fake.count("mt")).toBe(2);

    const known = (await request(worker, "getMeeting", { meeting: meetingId(1) }, 10_000)).reply;
    expect(known).toMatchObject({ ok: true });
    expect(known.result.note).toBeUndefined();
    const failed = (await request(worker, "getMeeting", { meeting: meetingId(101) }, 10_000)).reply;
    expect(failed.result.note).toMatch(/Organizer name missing/);
  });

  it("#189: a batch that failed, then a throttled one: the failed batch's names keep their own reason (not 'throttled'), and the list isn't kept", async () => {
    // 101 meetings, each organized by someone else: two batches of name lookups (100, then 1).
    const organizer = (n: number) => `8:orgid:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const many = () => ({
      teams: [],
      chats: Array.from({ length: 101 }, (_, i) => ({
        id: `19:meeting_contoso-${String(i + 1).padStart(3, "0")}@thread.v2`,
        chatType: "meeting",
        title: `Contoso review ${i + 1}`,
        meetingInformation: { subject: `Contoso review ${i + 1}`, startTime: "2026-09-30T09:00:00Z", organizerId: organizer(i + 1).slice("8:orgid:".length) },
        members: [],
      })),
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    // The first batch fails (HTTP 500), the second (organizer 101) is throttled.
    const mt = (req: { body: string[] }) => (req.body.includes(organizer(101)) ? throttled("5") : reply(500, { message: "Internal error" }));
    // Each read of the list comes after the last throttle is over, so it asks mt for every batch again.
    const csa = () => (vi.setSystemTime(Date.now() + 6_000), many());
    const fake = createFakeChrome({ services: { csa, mt, chatsvc: () => ({ messages: [] }) } });
    const worker = await loadWorker(fake);
    const first = (await request(worker, "listMeetings", { limit: 200 }, 10_000)).reply;
    expect(fake.count("mt")).toBe(2);
    expect(first.result.note).toMatch(/Organizer names missing: .*Teams HTTP 500 \(mt\)/);
    expect(first.result.note).not.toMatch(/throttled/);
    // A list missing names for a reason other than a throttle isn't kept: the next call reads it again.
    await request(worker, "listMeetings", { limit: 200 }, 10_000);
    expect(fake.count("csa")).toBe(2);
    // Each meeting's own note gives its own batch's reason (get_meeting reads the list again).
    const one = (await request(worker, "getMeeting", { meeting: "19:meeting_contoso-001@thread.v2" }, 60_000)).reply;
    expect(one).toMatchObject({ ok: true });
    expect(one.result.note).toMatch(/Organizer name missing: .*HTTP 500/);
    expect(one.result.note).not.toMatch(/throttled/);
    const last = (await request(worker, "getMeeting", { meeting: "19:meeting_contoso-101@thread.v2" }, 60_000)).reply;
    expect(last.result.note).toMatch(/Organizer name missing \(throttled\)/);
  });
});

/**
 * Sends `method` as a hub that hands out turns (#35), but gives a turn back only when the test
 * calls give(). `log` lists what the worker sent (gate-wait, gate-open, response), and "turn"
 * where the test gave it its turn back.
 */
function turnOnDemand(worker: Worker, id: string, method: string, params: object, timeoutMs = 60_000) {
  const log: string[] = [];
  let answered!: (r: any) => void;
  const response = new Promise<any>((r) => (answered = r));
  void worker.dispatch({ type: "request", id, method, params, timeoutMs, turn: true }, (m) => {
    const msg = m as { type: string };
    log.push(msg.type);
    if (msg.type === "response") answered(msg);
  });
  return {
    log,
    response,
    give: () => (log.push("turn"), worker.dispatch({ type: "turn", id }, () => {})),
    cancel: () => worker.dispatch({ type: "cancel", id }, () => {}),
  };
}

/** Lets what is already queued run (promise jobs and I/O callbacks), without waiting for any timer. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

describe("#41: a request that gave its hub turn back at a throttle gate (#186)", () => {
  it("#41: a read cancelled while it waits for its turn back ends as withdrawn at once, and isn't sent again", async () => {
    let throttledOnce = false;
    const fake = createFakeChrome({ services: { csa: () => (throttledOnce ? csa() : ((throttledOnce = true), throttled("1"))), mt: profiles } });
    const worker = await loadWorker(fake);
    const read = turnOnDemand(worker, "r1", "listChats", {});
    await until(() => read.log.includes("gate-open"), 3_000, "the read to ask for its turn back once the gate opens");
    expect(read.log).toEqual(["gate-wait", "gate-open"]);

    void read.cancel();
    await until(() => read.log.includes("response"), 1_000, "the cancelled read to answer");
    expect(await read.response).toMatchObject({ ok: false, error: expect.stringContaining("withdrawn") });
    expect(read.log).toEqual(["gate-wait", "gate-open", "response"]);
    expect(fake.count("csa")).toBe(1);
  });

  it("#41: a read whose gate shuts again past its deadline while it waited fails busy, but only once it has its turn back", async () => {
    const A = "19:contoso-a@thread.v2";
    const B = "19:contoso-b@thread.v2";
    const to = (conversation: string, req: { path: string }) => decodeURIComponent(req.path).includes(conversation);
    let answerB: (() => void) | undefined;
    const fake = createFakeChrome({
      services: {
        csa,
        mt: profiles,
        chatsvc: (req) => {
          // A's read is throttled for 1 s; B's, sent before it, answers late with a 429 for 120 s.
          if (to(A, req)) return fake.count("chatsvc", /contoso-a/) > 1 ? { messages: [], _metadata: {} } : throttled("1");
          if (to(B, req)) return new Promise((r) => (answerB = () => r(throttled("120"))));
          return undefined;
        },
      },
    });
    const worker = await loadWorker(fake);
    const b = request(worker, "readMessages", { conversation: B }, 5_000);
    await until(() => answerB !== undefined, 3_000, "B's read to reach chatsvc");
    const a = turnOnDemand(worker, "rA", "readMessages", { conversation: A });
    await until(() => a.log.includes("gate-wait"), 3_000, "A's read to give its turn back at the gate");
    answerB!(); // while A waits out its 1 s, the gate shuts for 120 s: past A's 60 s

    await until(() => a.log.includes("gate-open"), 3_000, "A's read to ask for its turn back");
    await settle();
    expect(a.log, "A's read answered before it had its turn back").toEqual(["gate-wait", "gate-open"]);
    await a.give();
    expect(await a.response).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\)/) });
    expect(a.log).toEqual(["gate-wait", "gate-open", "turn", "response"]);
    expect(fake.count("chatsvc", /contoso-a/)).toBe(1);
    expect((await b).reply).toMatchObject({ ok: false, error: expect.stringMatching(/Teams is busy \(throttled\)/) });
  });
});

// #35 Q2 (#41 non-blocker 3): a request holds one hub turn. hubTurn keeps a single wait for it
// back, so a second takeAgain must not replace the first (which would then never go on) or ask
// the hub for a second turn: one turn is never handed out twice.
describe("#35 Q2: one request's hub turn is handed out once (hubTurn)", () => {
  async function turnFor(id = "r1") {
    const worker = await loadWorker(createFakeChrome());
    const sent: string[] = [];
    return { sent, turn: worker.hubTurn(id, (m) => sent.push(m.type)) };
  }

  it("#35 Q2: a second takeAgain while the first waits asks the hub once, and both go on with its one turn", async () => {
    const { sent, turn } = await turnFor();
    turn.giveBack();
    const goneOn: string[] = [];
    void turn.takeAgain().then(() => goneOn.push("first"));
    void turn.takeAgain().then(() => goneOn.push("second"));
    expect(sent).toEqual(["gate-wait", "gate-open"]);
    turn.given();
    await settle();
    expect(goneOn).toEqual(["first", "second"]);
  });

  it("#35 Q2: a turn the hub gives back before the ask has returned (a synchronous send) still lets it go on", async () => {
    const worker = await loadWorker(createFakeChrome());
    const turn = worker.hubTurn("r1", (m) => m.type === "gate-open" && turn.given());
    turn.giveBack();
    let goneOn = false;
    void turn.takeAgain().then(() => (goneOn = true));
    await settle();
    expect(goneOn).toBe(true);
  });

  it("#35 Q2: takeAgain while it still holds its turn asks for none and goes on at once", async () => {
    const { sent, turn } = await turnFor();
    let goneOn = false;
    void turn.takeAgain().then(() => (goneOn = true));
    await settle();
    expect(goneOn).toBe(true);
    expect(sent).toEqual([]);
  });

  it("#35 Q2: giving the turn back twice tells the hub once; a turn the hub gives unasked isn't kept for a later takeAgain", async () => {
    const { sent, turn } = await turnFor();
    turn.giveBack();
    turn.giveBack();
    expect(sent).toEqual(["gate-wait"]);
    turn.given(); // unasked: ignored
    let goneOn = false;
    void turn.takeAgain().then(() => (goneOn = true));
    await settle();
    expect(goneOn, "went on without a turn from the hub").toBe(false);
    expect(sent).toEqual(["gate-wait", "gate-open"]);
    turn.given();
    await settle();
    expect(goneOn).toBe(true);
  });
});
