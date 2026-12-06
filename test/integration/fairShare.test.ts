// Sessions share the Teams tab fairly: the hub lets a limited number of calls run on each
// extension at once, and a freed turn goes round the sessions (the hub's own calls are one
// session, each peer another), so one session's long scans can't starve another's quick read.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { isLostCall, LOST_CALL, MIN_SEND_EXTENSION, NOT_SENT } from "../../src/bridge.js";
import { bridgeHarness, FAST, TOKEN, type BridgeHarness, type FakeExtension, type Request } from "../helpers/bridgeHarness.js";
import { until } from "../helpers/timing.js";
import { connectWorker, createFakeChrome, loadWorker, NativeWebSocket, openedSockets, stopWorkers, reply } from "../helpers/fakeChrome.js";

let h: BridgeHarness | undefined;
let link: { disconnect: () => Promise<void> } | undefined;

afterEach(async () => {
  await link?.disconnect();
  // No retry may wait to run after the test, without its fake chrome (#99).
  stopWorkers();
  link = undefined;
  await h?.cleanup();
  h = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  openedSockets.length = 0;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Lets a test fail the hub's TCP listener as a real failure would: its WebSocketServer emits an
 * error after it listens, which listen's error handler turns into a restart in place (#35: tests
 * use the bridge's real inputs, not its private restartHub()). Call it before the hub listens.
 */
function failingListener() {
  const servers: WebSocketServer[] = [];
  const emit = WebSocketServer.prototype.emit;
  vi.spyOn(WebSocketServer.prototype, "emit").mockImplementation(function (this: WebSocketServer, event: string | symbol, ...args: unknown[]) {
    if (event === "listening") servers.push(this);
    return emit.call(this, event, ...args);
  });
  return (port: number, message: string) => {
    const server = servers.find((s) => (s.address() as AddressInfo | null)?.port === port);
    expect(server, "the hub's listener on its port").toBeDefined();
    server!.emit("error", new Error(message));
  };
}

/** How a call ended: its error, or null when it answered. */
const outcome = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e);

/**
 * A Teams tab that works on one request at a time, in the order they arrive: a scan takes
 * scanMs, anything else readMs. So what it is sent first finishes first.
 */
function oneAtATime(scanMs: number, readMs: number) {
  let chain: Promise<unknown> = Promise.resolve();
  return (req: Request) => {
    const work = chain.then(() => sleep(req.method === "searchTranscripts" ? scanMs : readMs).then(() => ({ ok: true, method: req.method })));
    chain = work;
    return work;
  };
}

describe("fair sharing", () => {
  it("2.4: one session's 10 slow scans don't starve another session's read: it finishes before the 3rd scan", async () => {
    h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 2 });
    const a = await h.session(); // the hub: its own calls are one session
    const ext = await h.extension({ handle: oneAtATime(150, 10) });
    const b = await h.session(); // a peer: another session
    await until(() => a.connected && b.connected, 3_000, "both sessions see the extension");

    const scansDone: number[] = [];
    const scans = Array.from({ length: 10 }, (_, i) =>
      a.call("searchTranscripts", { query: `contoso ${i}` }, 30_000).then(() => (scansDone[i] = Date.now())),
    );
    await until(() => ext.requests().length >= 1, 3_000, "the first scan reaches the extension");
    let readDone = 0;
    const read = b.call("listChats", {}, 30_000).then(() => (readDone = Date.now()));

    await Promise.all([...scans, read]);
    expect(readDone, "B's read finished before A's 3rd scan").toBeLessThan(scansDone[2]);
  }, 15_000);
});

/**
 * A Teams tab whose scans run until let go (each one held separately), and that answers
 * anything else at once.
 */
function heldScans() {
  const held: (() => void)[] = [];
  const handle = (req: Request) =>
    req.method === "searchTranscripts" ? new Promise((r) => held.push(() => r({ ok: true }))) : { ok: true, method: req.method };
  return { handle, letGo: () => held.splice(0).forEach((go) => go()) };
}

/** A hub that runs one call at a time on its extension, a peer, and the extension. */
async function oneTurn(handle: (req: Request) => unknown) {
  h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 1 });
  const hub = await h.session();
  const ext = await h.extension({ handle, version: MIN_SEND_EXTENSION }); // sends need 0.2.13 or newer
  const peer = await h.session();
  await until(() => hub.connected && peer.connected, 3_000, "both sessions see the extension");
  return { hub, peer, ext };
}

const sentOf = (ext: FakeExtension, method: string) => ext.requests().filter((r) => r.method === method).length;

// #35 (#186): tests read the hub's turns and peers through read-only getters, never its private fields.
describe("#35: the hub's read-only counts for tests", () => {
  it("running counts the turns in use on the extensions (the hub's own calls and its peers'): 2 while two scans run, 0 once they end; a peer's is 0", async () => {
    const tab = heldScans();
    h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 2 });
    const hub = await h.session();
    const ext = await h.extension({ handle: tab.handle });
    const peer = await h.session();
    await until(() => hub.connected && peer.connected, 3_000, "both sessions see the extension");
    expect(hub.running).toBe(0);
    const scans = [hub.call("searchTranscripts", { query: "contoso" }, 30_000), peer.call("searchTranscripts", { query: "fabrikam" }, 30_000)];
    await until(() => sentOf(ext, "searchTranscripts") === 2, 3_000, "both scans reach the extension");
    expect(hub.running).toBe(2);
    expect(peer.running, "a peer hands out no turns").toBe(0);
    tab.letGo();
    await Promise.all(scans);
    expect(hub.running).toBe(0);
  });

  it("turnQueueCount counts the extension connections the hub keeps turns for: none before a call, 1 once one ran, none after the extension leaves", async () => {
    h = await bridgeHarness(FAST);
    const hub = await h.session();
    const ext = await h.extension();
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    expect(hub.turnQueueCount).toBe(0);
    await hub.call("listChats", {}, 5_000);
    expect(hub.turnQueueCount).toBe(1);
    await ext.close();
    await until(() => !hub.connected, 3_000, "the hub to see the extension leave");
    // The hub drops the leaving connection's turns as it handles the close, which can land a moment after
    // `connected` turns false (seen on Windows CI), so wait for it rather than read it once.
    await until(() => hub.turnQueueCount === 0, 3_000, "the hub to drop the extension's turns");
  });

  it("peerCount counts the sessions joined to the hub as peers, and drops when one closes; a peer's is 0", async () => {
    h = await bridgeHarness(FAST);
    const hub = await h.session();
    expect(hub.peerCount).toBe(0);
    const a = await h.session();
    const b = await h.session();
    expect(hub.peerCount).toBe(2);
    expect(a.peerCount, "a peer has no peers").toBe(0);
    await b.close();
    await until(() => hub.peerCount === 1, 3_000, "the hub to see the peer leave");
  });
});

describe("waiting for a turn", () => {
  it("2.4: a call cancelled while it waits for its turn leaves the line: nothing is sent, nothing stays in flight, not a lost call", async () => {
    const tab = heldScans();
    const { hub, peer, ext } = await oneTurn(tab.handle);
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");

    // The hub's own call...
    const own = new AbortController();
    const ownRead = hub.call("listChats", {}, 30_000, own.signal);
    // ...and a peer's, relayed through the hub.
    const theirs = new AbortController();
    const peerRead = peer.call("readMessages", { conversation: "19:contoso-launch@thread.v2" }, 30_000, theirs.signal);
    peerRead.catch(() => {});
    ownRead.catch(() => {});
    await until(() => hub.queued === 2, 3_000, "both reads wait for a turn");
    expect(hub.inFlight).toEqual({ pending: 1, peerCalls: 1 });

    own.abort();
    theirs.abort();
    const err = await ownRead.then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/not sent/);
    expect(isLostCall(err!.message), "a call never sent is not a lost call").toBe(false);
    await expect(peerRead).rejects.toThrow();
    await until(() => hub.inFlight.peerCalls === 0, 3_000, "the hub drops the peer's call");
    expect(hub.queued).toBe(0);

    tab.letGo();
    await scan;
    await sleep(100);
    expect(ext.requests().map((r) => r.method)).toEqual(["searchTranscripts"]);
    expect(hub.inFlight).toEqual({ pending: 0, peerCalls: 0 });
    expect(peer.inFlight.pending).toBe(0);
  });

  it("2.4: a call whose time limit ends while it waits fails then, unsent, and its wait counts toward the limit", async () => {
    const tab = heldScans();
    const { hub, peer, ext } = await oneTurn(tab.handle);
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");

    const t0 = Date.now();
    const err = await hub.call("listChats", {}, 300).then(() => null, (e: Error) => e);
    const waited = Date.now() - t0;
    expect(err?.message).toMatch(/not sent/);
    expect(isLostCall(err!.message)).toBe(false);
    expect(waited).toBeGreaterThanOrEqual(280);
    expect(waited).toBeLessThan(1_500);

    // A peer's deadline (sent with its call) ends the wait on the hub as well.
    const t1 = Date.now();
    const peerErr = await peer.call("listChats", {}, 300).then(() => null, (e: Error) => e);
    expect(Date.now() - t1).toBeLessThan(1_500);
    expect(peerErr?.message).toMatch(/not sent/);
    expect(hub.queued).toBe(0);

    tab.letGo();
    await scan;
    await sleep(100);
    expect(sentOf(ext, "listChats")).toBe(0);
  });

  it("#188: a call whose turn comes at its deadline is never sent: it fails as not sent (waitedOut), not as a lost call", async () => {
    const tab = heldScans();
    const { hub, ext } = await oneTurn(tab.handle);
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");
    // The clock stands still from here (timers stay real), so the read's wait timer can't fire
    // first: the turn comes exactly when its time limit is up.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const read = outcome(hub.call("listChats", {}, 30_000));
      await until(() => hub.queued === 1, 3_000, "the read waits for a turn");
      vi.setSystemTime(Date.now() + 30_000);
      tab.letGo();
      await scan;
      const err = await read;
      expect(err?.message).toBe(NOT_SENT.waitedOut(1));
      expect(isLostCall(err!.message)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await sleep(100);
    expect(sentOf(ext, "listChats"), "the read never reached the extension").toBe(0);
    expect(hub.running, "its turn was given back").toBe(0);
    expect(hub.inFlight).toEqual({ pending: 0, peerCalls: 0 });
  });

  it("2.4: a call waiting for its turn on a connection that closes fails as not sent", async () => {
    const tab = heldScans();
    const { hub, ext } = await oneTurn(tab.handle);
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    scan.catch(() => {});
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");
    const read = hub.call("listChats", {}, 30_000).then(() => null, (e: Error) => e);
    await until(() => hub.queued === 1, 3_000, "the read waits for a turn");
    const t0 = Date.now();
    expect(hub.running, "the scan holds the turn until then").toBe(1);
    await ext.close();
    const err = await read;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(err?.message).toMatch(/not sent/);
    expect(isLostCall(err!.message)).toBe(false);
    expect(hub.queued).toBe(0);
  });

  it("2.4: no reason a waiting call fails with is a lost call", () => {
    for (const m of Object.values(NOT_SENT)) {
      const message = typeof m === "string" ? m : m(4);
      expect(isLostCall(message), message).toBe(false);
    }
  });
});

describe("calls that never wait for a turn", () => {
  it("2.4: a send waiting for the user's click holds no turn: another session's read still runs", async () => {
    let clicked!: () => void;
    const handle = (req: Request) =>
      req.method === "requestSend" ? new Promise((r) => (clicked = () => r({ sent: true }))) : { ok: true, method: req.method };
    const { hub, peer, ext } = await oneTurn(handle);
    const send = hub.call("requestSend", { conversation: "19:contoso-launch@thread.v2", text: "Hi Alex" }, 30_000);
    await until(() => sentOf(ext, "requestSend") === 1, 3_000, "the confirmation window is open");

    const t0 = Date.now();
    await expect(peer.call("listChats", {}, 30_000)).resolves.toMatchObject({ method: "listChats" });
    expect(Date.now() - t0).toBeLessThan(1_000);

    clicked();
    await expect(send).resolves.toEqual({ sent: true });
  });

  it("2.4: a send is sent at once while scans hold every turn", async () => {
    const tab = heldScans();
    const { hub, peer, ext } = await oneTurn(tab.handle);
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");
    const send = peer.call("requestSend", { conversation: "19:contoso-launch@thread.v2", text: "Hi Alex" }, 30_000);
    await until(() => sentOf(ext, "requestSend") === 1, 1_000, "the send reaches the extension");
    await send;
    tab.letGo();
    await scan;
  });

  it("2.4: status and reload answer while scans hold every turn", async () => {
    const tab = heldScans();
    const { hub, peer, ext } = await oneTurn(tab.handle);
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");
    const t0 = Date.now();
    await expect(hub.call("status", {}, 30_000)).resolves.toMatchObject({ method: "status" });
    await expect(peer.call("status", {}, 30_000)).resolves.toMatchObject({ method: "status" });
    await expect(hub.call("reloadAll", {}, 30_000)).resolves.toEqual({ reloading: 1 });
    expect(Date.now() - t0).toBeLessThan(1_500);
    tab.letGo();
    await scan;
  });

  it("2.4: with two browsers, picking one (a status probe of each) doesn't wait behind the scans", async () => {
    h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 1 });
    const hub = await h.session();
    const tab1 = heldScans();
    const tab2 = heldScans();
    const ext1 = await h.extension({ handle: tab1.handle, instance: "profile-1" });
    const ext2 = await h.extension({ handle: tab2.handle, instance: "profile-2" });
    await until(() => hub.extensions.length === 2, 3_000, "both browsers connected");
    // No call has answered yet, so each call first probes both browsers' status.
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    await until(() => sentOf(ext1, "searchTranscripts") + sentOf(ext2, "searchTranscripts") === 1, 3_000, "the scan holds a turn");
    const t0 = Date.now();
    const read = hub.call("listChats", {}, 300).then(
      () => "answered",
      (e: Error) => e.message,
    );
    // The read waits for its turn behind the scan (one at a time), but its probes were answered.
    await until(() => sentOf(ext1, "status") >= 2 && sentOf(ext2, "status") >= 2, 1_000, "the read's status probes reach both browsers");
    expect(Date.now() - t0).toBeLessThan(1_000);
    await read;
    tab1.letGo();
    tab2.letGo();
    await scan;
  });
});

/**
 * The ids of the requests the worker said wait at a throttle gate ({type:"gate-wait"}, its turn
 * given back) and whose gate is open again ({type:"gate-open"}, it asks for a turn), in order:
 * read from what goes out on the worker's socket (the browser WebSocket API's send).
 */
function gateMessages() {
  const send = vi.spyOn(NativeWebSocket.prototype, "send");
  const of = (type: string) =>
    send.mock.calls.flatMap(([data]) => {
      if (typeof data !== "string" || !data.includes(`"${type}"`)) return [];
      const msg = JSON.parse(data);
      return msg.type === type ? [msg.id as string] : [];
    });
  return { waits: () => of("gate-wait"), opens: () => of("gate-open") };
}

describe("throttled calls and turns", () => {
  it("35: four reads waiting out a throttle hold no turn: another session's call to a service that isn't throttled finishes promptly", async () => {
    h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 4 });
    const hub = await h.session(); // session A
    let busy = true;
    // csa throttles for 3 s; substrate (people search) isn't throttled.
    const csa = () =>
      busy
        ? reply(429, { message: "Too many requests" }, { headers: { "retry-after": "3" } })
        : { teams: [], chats: [{ id: "19:contoso-launch@thread.v2", title: "Contoso launch", chatType: "chat", members: [] }] };
    const substrate = () => ({ Groups: [{ Suggestions: [{ DisplayName: "Alex Doe", EmailAddresses: ["alex.doe@contoso.example"] }] }] });
    const fake = createFakeChrome({ services: { csa, substrate }, local: { token: TOKEN, port: h.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const gate = gateMessages();
    link = await connectWorker(fake, () => hub.connected);
    const peer = await h.session(); // session B
    await until(() => peer.connected, 3_000, "the peer sees the extension");

    let readsDone = 0;
    const reads = Array.from({ length: 4 }, () => hub.call("listTeams", {}, 30_000).then((r) => (readsDone++, r)));
    for (const r of reads) r.catch(() => {}); // awaited below
    await until(() => fake.count("csa") >= 1 && hub.inFlight.pending === 4, 3_000, "A's four reads reach the extension, and csa throttles");
    await until(() => gate.waits().length === 4, 3_000, "A's four reads wait at csa's gate, their turns given back");

    const t0 = Date.now();
    await expect(peer.call("findPeople", { query: "Alex" }, 30_000)).resolves.toMatchObject({ people: [{ name: "Alex Doe" }] });
    expect(Date.now() - t0, "B's call didn't wait for A's throttle").toBeLessThan(1_500);
    expect(readsDone, "A's reads still wait out the throttle").toBe(0);
    expect(fake.count("substrate")).toBe(1);

    busy = false;
    for (const r of await Promise.all(reads)) expect(r).toMatchObject({ teams: [] });
    // #41: each read gave its turn back at the gate and took one again; once they all ended, no turn is left held.
    expect(hub.running, "turns still held after every call ended").toBe(0);
    expect(hub.queued).toBe(0);
  }, 15_000);

  it("35: a call that got its turn back checks the gate again: it doesn't send while another call's 429 has shut it", async () => {
    h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 2 });
    const hub = await h.session(); // session A
    // csa throttles the first read for 1 s and the second for 2 s, then answers.
    const csaAt: number[] = [];
    const csa = () => {
      csaAt.push(Date.now());
      if (csaAt.length > 2) return { teams: [], chats: [] };
      const s = String(csaAt.length);
      return reply(429, { message: "Too many requests" }, { headers: { "retry-after": s } });
    };
    // People search (not throttled) answers when the test lets it go, so B holds its turns.
    const held: (() => void)[] = [];
    const substrate = () =>
      new Promise((r) => held.push(() => r({ Groups: [{ Suggestions: [{ DisplayName: "Alex Doe", EmailAddresses: ["alex.doe@contoso.example"] }] }] })));
    const fake = createFakeChrome({ services: { csa, substrate }, local: { token: TOKEN, port: h.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const gate = gateMessages();
    link = await connectWorker(fake, () => hub.connected);
    const b = await h.session();
    const c = await h.session();
    await until(() => b.connected && c.connected, 3_000, "both peers see the extension");

    const x = hub.call("listTeams", {}, 30_000); // 429 for 1 s: X waits at the gate, its turn given back
    x.catch(() => {}); // settled below
    await until(() => csaAt.length === 1, 3_000, "A's read is throttled");
    // B's two calls can hold both turns only once X gave its turn back.
    const bs = [b.call("findPeople", { query: "Alex" }, 30_000), b.call("findPeople", { query: "Alex" }, 30_000)];
    await until(() => held.length === 2, 3_000, "B's two calls hold both turns");
    const [xId] = gate.waits();
    const z = c.call("listTeams", {}, 30_000); // C's read waits for a turn, ahead of X's rejoin
    z.catch(() => {});
    await until(() => hub.queued === 1, 3_000, "C's read waits for a turn");
    // X's gate is open again (after 1 s): X waits for its turn back, behind C.
    await until(() => gate.opens().includes(xId) && hub.queued === 2, 3_000, "X to ask for its turn back, behind C");
    held.shift()!(); // C's read takes the freed turn, gets a 429 for 2 s and gives its turn back to X
    await until(() => csaAt.length >= 3, 5_000, "a third request to csa");
    held.shift()!();
    await Promise.allSettled([x, z, ...bs]);
    // X got its turn back while C's 429 had shut the gate: it may not send until that is over.
    // So the third request to csa (X's, or C's retry if C asks first once the gate opens: either
    // way the first after C's 429) comes only then.
    expect(csaAt[2], "nothing went to csa while C's 429 had shut the gate").toBeGreaterThanOrEqual(csaAt[1] + 2_000);
  }, 20_000);
});

describe("#186: calls waiting for a turn when the hub restarts or steps down", () => {
  /** A hub that runs one call at a time, its scan holding the turn, and a read of its own and a peer's waiting for it. */
  async function twoWaiting(options: Parameters<typeof bridgeHarness>[0] = {}) {
    h = await bridgeHarness({ ...FAST, maxConcurrentCalls: 1, ...options });
    const hub = await h.session("1.0.0");
    const tab = heldScans();
    const ext = await h.extension({ handle: tab.handle });
    const peer = await h.session("1.0.0");
    await until(() => hub.connected && peer.connected, 3_000, "both sessions see the extension");
    const scan = outcome(hub.call("searchTranscripts", { query: "contoso" }, 30_000));
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the scan holds the only turn");
    const own = outcome(hub.call("listChats", {}, 30_000));
    const theirs = outcome(peer.call("readMessages", { conversation: "19:contoso-launch@thread.v2" }, 30_000));
    await until(() => hub.queued === 2, 3_000, "both reads wait for the turn");
    return { hub, ext, tab, scan, own, theirs };
  }

  /**
   * The reads that only waited never reached the extension (on any connection), and no turn is held.
   * The hub forgets a connection's turns when it stops serving, so `running` shows the turns of
   * whatever it serves now, not of the connection it dropped.
   */
  function nothingQueuedWasSent(ext: FakeExtension, hub: { running: number }) {
    const methods = ext.requests().map((r) => r.method);
    expect(methods).not.toContain("listChats");
    expect(methods).not.toContain("readMessages");
    expect(hub.running, "turns still held").toBe(0);
  }

  it("#186: a hub that restarts fails the calls waiting for a turn, unsent: its own as not sent (gone), a peer's as hubRestarted", async () => {
    const failListener = failingListener();
    const { hub, ext, tab, scan, own, theirs } = await twoWaiting();
    // A failed listener is the one thing that restarts a hub in place.
    const reason = LOST_CALL.serverError("fictional listener failure");
    expect(hub.running, "the scan holds the turn until then").toBe(1);
    failListener(h!.port, "fictional listener failure");

    const ownErr = await own;
    expect(ownErr?.message).toBe(NOT_SENT.gone);
    expect(isLostCall(ownErr!.message)).toBe(false);
    // The peer sees its hub close (1012) before the hub can answer it: #35 accepted hubRestarted here.
    expect((await theirs)?.message).toBe(LOST_CALL.hubRestarted);
    expect((await scan)?.message).toBe(reason);
    expect(hub.queued).toBe(0);
    tab.letGo();
    nothingQueuedWasSent(ext, hub);
  });

  it("#186: a hub that steps down fails the calls still waiting for a turn when its wait is up, unsent: its own as not sent (gone), a peer's as hubRestarted", async () => {
    // The scan never ends, so the hub hands over once stepDownMaxWaitMs is up.
    const { hub, ext, tab, scan, own, theirs } = await twoWaiting({ stepDownMaxWaitMs: 300 });
    expect(hub.running, "the scan holds the turn until then").toBe(1);
    await h!.session("1.0.1"); // a newer server joins: the hub steps down for it

    const ownErr = await own;
    expect(ownErr?.message).toBe(NOT_SENT.gone);
    expect(isLostCall(ownErr!.message)).toBe(false);
    expect((await theirs)?.message).toBe(LOST_CALL.hubRestarted);
    expect((await scan)?.message).toBe(LOST_CALL.updated);
    expect(hub.queued).toBe(0);
    tab.letGo();
    nothingQueuedWasSent(ext, hub);
  });
});

/**
 * A Teams tab whose reads (listTeams) wait out a throttle as the worker does (35): each tells the
 * hub it gives its turn back ({type:"gate-wait"}) as it arrives, and gateOpen(id) asks for a turn
 * again ({type:"gate-open"}). Everything it is sent runs until let go.
 */
function gatedReads() {
  let ext: FakeExtension | undefined;
  const held: (() => void)[] = [];
  const handle = (req: Request) => {
    if (req.method === "listTeams") ext!.ws.send(JSON.stringify({ type: "gate-wait", id: req.id }));
    return new Promise((r) => held.push(() => r({ ok: true, method: req.method })));
  };
  return {
    handle,
    attach: (e: FakeExtension) => (ext = e),
    gateOpen: (id: string) => ext!.ws.send(JSON.stringify({ type: "gate-open", id })),
    letGo: () => held.splice(0).forEach((go) => go()),
  };
}

describe("#41: a call waiting for its turn back after a throttle", () => {
  /**
   * The hub's read X gave its turn back at a gate, the peer's scan took it, then X's gate opened:
   * X waits for its turn back. One turn at a time.
   */
  async function waitingForTurnBack() {
    const tab = gatedReads();
    const { hub, peer, ext } = await oneTurn(tab.handle);
    tab.attach(ext);
    const ac = new AbortController();
    const x = outcome(hub.call("listTeams", {}, 30_000, ac.signal));
    await until(() => sentOf(ext, "listTeams") === 1, 3_000, "X reaches the extension");
    const xId = ext.requests().find((r) => r.method === "listTeams")!.id;
    const scan = outcome(peer.call("searchTranscripts", { query: "contoso" }, 30_000));
    await until(() => sentOf(ext, "searchTranscripts") === 1, 3_000, "the peer's scan takes the turn X gave back");
    tab.gateOpen(xId);
    await until(() => hub.queued === 1, 3_000, "X waits for its turn back");
    const turnSentTo = (id: string) => ext.received.some((m) => m.type === "turn" && m.id === id);
    return { hub, ext, tab, ac, x, xId, scan, turnSentTo };
  }

  it("#41: a call cancelled while it waits for its turn back ends as withdrawn, leaves the line, and the queue is back to 0 running", async () => {
    const { hub, ext, tab, ac, x, xId, scan, turnSentTo } = await waitingForTurnBack();
    expect(hub.running, "the scan holds the turn until then").toBe(1);
    ac.abort();
    const err = await x;
    // It was sent (it may have reached Teams before the gate): withdrawn, a lost call.
    expect(err?.message).toBe(LOST_CALL.withdrawn);
    expect(isLostCall(err!.message)).toBe(true);
    expect(hub.queued, "X left the line for its turn back").toBe(0);
    await until(() => ext.received.some((m) => m.type === "cancel" && m.id === xId), 2_000, "the extension is told to drop X");
    tab.letGo();
    expect(await scan).toBeNull();
    expect(turnSentTo(xId), "X was given a turn after it was cancelled").toBe(false);
    expect(hub.running, "turns still held").toBe(0);
  });

  it("#41: a hub restart while a call waits for its turn back fails it at once, and it is never given a turn", async () => {
    const failListener = failingListener();
    const { hub, tab, x, xId, scan, turnSentTo } = await waitingForTurnBack();
    const reason = LOST_CALL.serverError("fictional listener failure");
    expect(hub.running, "the scan holds the turn until then").toBe(1);
    failListener(h!.port, "fictional listener failure");
    expect((await x)?.message).toBe(reason);
    expect((await scan)?.message).toBe(LOST_CALL.hubRestarted);
    expect(hub.queued).toBe(0);
    tab.letGo();
    expect(turnSentTo(xId)).toBe(false);
    expect(hub.running, "turns still held").toBe(0);
  });

  it("#41: the extension disconnecting while a call waits for its turn back fails it at once, and it is never given a turn", async () => {
    const { hub, ext, x, xId, scan, turnSentTo } = await waitingForTurnBack();
    expect(hub.running, "the scan holds the turn until then").toBe(1);
    await ext.close();
    expect((await x)?.message).toBe(LOST_CALL.disconnected);
    expect((await scan)?.message).toBe(LOST_CALL.disconnected);
    expect(hub.queued).toBe(0);
    expect(turnSentTo(xId)).toBe(false);
    expect(hub.running, "turns still held").toBe(0);
  });
});
