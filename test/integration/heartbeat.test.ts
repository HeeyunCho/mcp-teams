// 2.3: liveness between the hub and its peers. The hub pings each peer every keep-alive period
// and drops one that stops answering; a peer drops a hub that declared its heartbeat but stopped
// pinging (a suspended or hung server), so its calls fail at once instead of hanging, and the
// takeover path runs. Real timers, with a 1.5 s period so "within 2 periods" is measurable and
// differs from the 2 s a peer's watchdog never waits under.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { LOST_CALL, isLostCall, proof } from "../../src/bridge.js";
import { FAST, TOKEN, bridgeHarness, type BridgeHarness } from "../helpers/bridgeHarness.js";
import { stall, until } from "../helpers/timing.js";

const PERIOD = 1_500;
const OPTIONS = { ...FAST, keepAliveMs: PERIOD };
/** How late after it is due a drop may come here (timers and I/O on a busy machine). 500 ms, the
 * loosest of the bounds this replaced (#187), so no check got tighter. */
const LATE_MS = 500;

let h: BridgeHarness | undefined;
const extra: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of extra.splice(0)) await close();
  await h?.cleanup();
  h = undefined;
  vi.useRealTimers();
});

/**
 * A hub that pairs with peers like the real one (challenge, proof) and then never pings them and
 * never answers: a hub that froze right after the welcome. `heartbeatMs`: what its welcome declares
 * (undefined: a hub of 0.2.13 or older, which never pings peers). It listens on port 0: pass its
 * port to bridgeHarness().
 */
async function frozenHub(heartbeatMs?: number) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const connections: { welcomedAt?: number; closedAt?: number; requests: any[] }[] = [];
  wss.on("connection", (ws) => {
    const c: (typeof connections)[number] = { requests: [] };
    connections.push(c);
    ws.send(JSON.stringify({ type: "challenge", nonce: randomUUID() }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "peer-hello") {
        const declared = heartbeatMs === undefined ? {} : { heartbeatMs };
        ws.send(JSON.stringify({ type: "peer-welcome", serverVersion: "1.0.0", extension: { version: "1.0.0" }, extensions: [{ version: "1.0.0" }], proof: proof(TOKEN, "server", msg.nonce), ...declared }));
        c.welcomedAt = Date.now();
      } else if (msg.type === "request") c.requests.push(msg);
    });
    ws.on("close", () => (c.closedAt = Date.now()));
  });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  extra.push(() => new Promise<void>((r) => (wss.clients.forEach((c) => c.terminate()), wss.close(() => r()))));
  return { port: (wss.address() as { port: number }).port, connections };
}

/** A peer on the real hub, by hand: pairs, records what it gets; pong false: a frozen session. */
async function rawPeer(port: number, { pong = true } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { autoPong: pong });
  const received: any[] = [];
  let closeCode: number | undefined;
  const nonce = randomUUID();
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    received.push(msg);
    if (msg.type === "challenge") ws.send(JSON.stringify({ type: "peer-hello", proof: proof(TOKEN, "client", msg.nonce), nonce, version: "1.0.0" }));
  });
  ws.on("close", (code) => (closeCode = code));
  ws.on("error", () => {});
  extra.push(() => ws.terminate());
  await until(() => received.some((m) => m.type === "peer-welcome"), 3_000, "peer-welcome");
  return {
    ws,
    received,
    welcome: received.find((m) => m.type === "peer-welcome"),
    get closeCode() {
      return closeCode;
    },
  };
}

describe("2.3: peer heartbeat", { timeout: 15_000 }, () => {
  it("2.3: the hub declares its heartbeat period to peers", async () => {
    h = await bridgeHarness(OPTIONS);
    await h.session();
    const peer = await rawPeer(h.port);
    expect(peer.welcome.heartbeatMs).toBe(PERIOD);
  });

  it("2.3: a peer whose hub froze fails its pending call within 2 heartbeat periods, as a lost call", async () => {
    const hub = await frozenHub(PERIOD);
    h = await bridgeHarness(OPTIONS, { port: hub.port });
    const peer = await h.session();
    expect(peer.role).toBe("peer");
    const call = peer.call("listChats", {}, 60_000).then(
      () => null,
      (err: Error) => ({ err, at: Date.now() }),
    );
    await until(() => hub.connections[0].requests.length === 1, 3_000, "the request to reach the hub");
    const hung = new Promise<{ err: Error; at: number }>((r) => setTimeout(() => r({ err: new Error("still waiting"), at: Date.now() }), 4 * PERIOD));
    const outcome = await Promise.race([call, hung]);
    expect(outcome?.err.message).toBe(LOST_CALL.hubSilent);
    expect(isLostCall(outcome!.err.message)).toBe(true);
    // The hub went silent at its welcome: no ping ever came.
    const silentFor = outcome!.at - hub.connections[0].welcomedAt!;
    expect(silentFor).toBeGreaterThanOrEqual(2 * PERIOD - 20); // the hub stamps the welcome first; clock rounding
    expect(silentFor).toBeLessThan(2 * PERIOD + LATE_MS);
    // The takeover path runs: it pairs again with whoever holds the port.
    await until(() => hub.connections.length >= 2, 3_000, "the peer to join again");
  });

  it("2.3: a peer's watchdog never waits under 2 s, however short the declared period (a busy machine runs timers late)", async () => {
    const hub = await frozenHub(200);
    h = await bridgeHarness(OPTIONS, { port: hub.port });
    const peer = await h.session();
    const call = peer.call("listChats", {}, 60_000).then(
      () => null,
      (err: Error) => ({ err, at: Date.now() }),
    );
    const outcome = await call;
    expect(outcome?.err.message).toBe(LOST_CALL.hubSilent);
    // The hub stamps the welcome before the peer starts its timer; allow for clock rounding.
    expect(outcome!.at - hub.connections[0].welcomedAt!).toBeGreaterThanOrEqual(2_000 - 20);
    expect(outcome!.at - hub.connections[0].welcomedAt!).toBeLessThan(2_000 + LATE_MS);
  });

  it("2.3: a peer keeps a hub that declares no heartbeat (0.2.13 and older never ping peers)", async () => {
    const hub = await frozenHub();
    h = await bridgeHarness(OPTIONS, { port: hub.port });
    const peer = await h.session();
    expect(peer.role).toBe("peer");
    await new Promise((r) => setTimeout(r, 4 * PERIOD));
    expect(hub.connections).toHaveLength(1);
    expect(hub.connections[0].closedAt).toBeUndefined();
    expect(peer.role).toBe("peer");
  });

  it("2.3: a peer stays joined to a live hub across many heartbeat periods", async () => {
    h = await bridgeHarness(OPTIONS);
    await h.session();
    await h.extension();
    const peer = await h.session();
    const hubSocket = peer.hubConnection as WebSocket;
    await new Promise((r) => setTimeout(r, 4 * PERIOD));
    expect(peer.role).toBe("peer");
    expect(peer.hubConnection).toBe(hubSocket);
    expect(await peer.call("status", {})).toEqual({ ok: true });
  });

  // A process that stalls (a busy machine, a GC pause, a large answer being parsed) runs its
  // overdue timers before it reads what arrived meanwhile. A liveness verdict taken then would
  // blame the other side for a pong or ping that is waiting unread. Hub and peer share this
  // process, so blocking it stalls both, like CPU starvation during a full test run.
  it("2.3: the hub keeps a peer whose pong waits unread while the hub stalls past a tick", async () => {
    h = await bridgeHarness(OPTIONS);
    const hub = await h.session();
    const peer = await h.session();
    const hubSocket = peer.hubConnection as WebSocket;
    // The peer pongs as it hears the ping; then everything stalls past the hub's next tick (but
    // not the peer's watchdog, 2 periods), so when that tick runs the pong is still unread.
    await new Promise<void>((r) => hubSocket.once("ping", () => (stall(1.75 * PERIOD), r())));
    await new Promise((r) => setTimeout(r, 1.5 * PERIOD));
    expect(peer.hubConnection === hubSocket, "the peer kept its hub connection").toBe(true);
    expect(hub.peerCount).toBe(1);
  });

  it("2.3: a peer keeps its live hub when the peer stalls past its watchdog", async () => {
    h = await bridgeHarness(OPTIONS);
    const hub = await h.session();
    const peer = await h.session();
    const hubSocket = peer.hubConnection as WebSocket;
    // As the hub reads the peer's pong, everything stalls well past the peer's watchdog (due 2
    // periods after the ping, late from 1 more): when it runs, the hub's next ping is unread.
    const peerSocket = hub.peerSockets[0] as WebSocket;
    await new Promise<void>((r) => peerSocket.once("pong", () => (stall(3.5 * PERIOD), r())));
    await new Promise((r) => setTimeout(r, 1.5 * PERIOD));
    expect(peer.hubConnection === hubSocket, "the peer kept its hub connection").toBe(true);
    expect(peer.role).toBe("peer");
  });

  it("2.3: the hub keeps an extension whose pong waits unread while the hub stalls past a tick", async () => {
    h = await bridgeHarness(OPTIONS);
    const hub = await h.session();
    const ext = await h.extension();
    const socket = ext.ws;
    // As in the peer's case: the extension pongs, then everything stalls past the hub's next tick.
    await new Promise<void>((r) => socket.once("ping", () => (stall(1.75 * PERIOD), r())));
    await new Promise((r) => setTimeout(r, 1.5 * PERIOD));
    expect(ext.ws === socket && socket.readyState === WebSocket.OPEN, "the extension kept its connection").toBe(true);
    expect(await hub.call("status", {})).toEqual({ ok: true });
  });

  // A late check skips its verdict at most once in a row: on a loop that runs late all the
  // time, a frozen peer, extension or hub is still dropped, at the second late check.
  it("2.3: a hub that stalls at tick after tick still drops a frozen peer, at the second late tick", async () => {
    h = await bridgeHarness(OPTIONS);
    await h.session();
    // A frozen peer; each time it hears a ping (at most 3 times), everything stalls past the
    // hub's next tick, so every tick after the first runs late.
    const peer = await rawPeer(h.port, { pong: false });
    const stallEnds: number[] = [];
    peer.ws.on("ping", () => stallEnds.length < 3 && (stall(1.75 * PERIOD), stallEnds.push(Date.now())));
    await until(() => peer.closeCode !== undefined, 10 * PERIOD, "the frozen peer to be dropped");
    const droppedAt = Date.now();
    expect(stallEnds).toHaveLength(2);
    expect(droppedAt - stallEnds[1]).toBeLessThan(0.5 * PERIOD);
  }, 30_000);

  it("2.3: a hub that stalls at tick after tick still drops a frozen extension, at the second late tick", async () => {
    h = await bridgeHarness(OPTIONS);
    await h.session();
    // A frozen browser; each time it hears a ping (at most 3 times), everything stalls past the
    // hub's next tick.
    const ext = await h.extension({ pong: false, reconnect: false });
    const socket = ext.ws;
    let closedAt: number | undefined;
    socket.once("close", () => (closedAt = Date.now()));
    const stallEnds: number[] = [];
    socket.on("ping", () => stallEnds.length < 3 && (stall(1.75 * PERIOD), stallEnds.push(Date.now())));
    await until(() => closedAt !== undefined, 10 * PERIOD, "the frozen extension to be dropped");
    expect(stallEnds).toHaveLength(2);
    expect(closedAt! - stallEnds[1]).toBeLessThan(0.5 * PERIOD);
  }, 30_000);

  it("2.3: a peer whose watchdog runs late twice in a row still drops its frozen hub", async () => {
    const hub = await frozenHub(PERIOD);
    h = await bridgeHarness(OPTIONS, { port: hub.port });
    const peer = await h.session();
    let settled = false;
    const call = peer.call("listChats", {}, 60_000).then(
      () => null,
      (err: Error) => ({ err, at: Date.now() }),
    );
    void call.then(() => (settled = true));
    // The hub never pings. Everything stalls well past the watchdog (due 2 periods after the
    // welcome, late from 1 more), then, once it has run, past the next one, and so on (at most
    // 3 times).
    const stallEnds: number[] = [];
    const stallAgain = () => {
      if (settled || stallEnds.length >= 3) return;
      stall(3.5 * PERIOD);
      stallEnds.push(Date.now());
      setTimeout(stallAgain, 0); // due after the overdue watchdog, so it runs second
    };
    setTimeout(stallAgain, 0);
    const outcome = await call;
    expect(outcome?.err.message).toBe(LOST_CALL.hubSilent);
    expect(stallEnds).toHaveLength(2);
    expect(outcome!.at - stallEnds[1]).toBeLessThan(0.5 * PERIOD);
  }, 30_000);

  it("2.3: the hub drops a peer that stops answering pings within 2 periods, and withdraws its calls", async () => {
    h = await bridgeHarness(OPTIONS);
    const hub = await h.session();
    const ext = await h.extension({ silent: true });
    const peer = await rawPeer(h.port, { pong: false });
    const t0 = Date.now();
    peer.ws.send(JSON.stringify({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 60_000 }));
    await until(() => ext.requests().length === 1, 3_000, "the request to reach the extension");
    await until(() => peer.closeCode !== undefined, 4 * PERIOD, "the frozen peer to be dropped");
    expect(Date.now() - t0).toBeLessThan(2 * PERIOD + LATE_MS);
    // Nobody can be told the outcome: the extension is told to drop the call.
    await until(() => ext.received.some((m) => m.type === "cancel" && m.id === ext.requests()[0].id), 2_000, "the cancel");
    expect(hub.inFlight.peerCalls).toBe(0);
  });
});

// A peer that doesn't read its answers (a hung session, or one paused in a debugger) would make
// the hub buffer them without limit. Over maxPeerBufferedBytes at two ticks in a row, or over 4x
// it at any send, the hub closes it (1013): its calls fail and it connects again. Big payloads
// here, so the period is a full second (a pong can queue behind the data).
describe("2.3: slow peers", () => {
  const LIMIT = 1024 * 1024;

  /**
   * A peer that stops reading while one answer far larger than the kernel's socket buffers is
   * sent to it (on an empty buffer, so under the hard cap: only the check at the ticks can close
   * it). Returns how long the hub took from when the backlog showed to dropping the peer, and the
   * code the peer saw.
   */
  async function stallPeer(keepAliveMs: number) {
    h = await bridgeHarness({ ...FAST, keepAliveMs, maxPeerBufferedBytes: LIMIT });
    const hub = await h.session();
    const big = "x".repeat(8 * 1024 * 1024);
    const ext = await h.extension({ handle: () => big });
    const peer = await rawPeer(h.port);
    const peerSocket = hub.peerSockets[0] as WebSocket;
    (peer.ws as any)._socket.pause();
    peer.ws.send(JSON.stringify({ type: "request", id: "r1", method: "readMessages", params: {}, timeoutMs: 60_000 }));
    await until(() => ext.requests().length === 1, 3_000, "the request to reach the extension");
    // From when the backlog shows (Windows may take the whole answer into its loopback buffers,
    // so it may never show: then from now).
    let t0 = Date.now();
    await until(() => peerSocket.bufferedAmount > LIMIT || hub.peerCount === 0, 6 * keepAliveMs, "the backlog");
    if (hub.peerCount) t0 = Date.now();
    await until(() => hub.peerCount === 0, 4 * keepAliveMs, "the hub to drop the stalled peer");
    const tookMs = Date.now() - t0;
    (peer.ws as any)._socket.resume();
    await until(() => peer.closeCode !== undefined, 10_000, "the stalled peer to see the close");
    return { tookMs, closeCode: peer.closeCode };
  }

  // Windows may take the whole answer into its loopback buffers, so the backlog never shows and
  // the peer, not reading, misses a ping instead: dropped without a close frame (1006). That is
  // the OS, not a race a test can force, so the backlog itself (and d64b5e0: a backlogged peer
  // isn't dropped for a ping stuck behind its data) is checked off Windows only, below.
  const SLOW_PEER_CODES = process.platform === "win32" ? [1006, 1013] : [1013];

  it("2.3: a peer that stops reading is closed (1013) within about 2 ticks", async () => {
    const keepAliveMs = 1_000;
    const { tookMs, closeCode } = await stallPeer(keepAliveMs);
    expect(tookMs).toBeLessThanOrEqual(2 * keepAliveMs + 500);
    expect(SLOW_PEER_CODES).toContain(closeCode);
  }, 30_000);

  // The answer follows a tick's ping: at the next tick, that ping is still queued behind the
  // data, so the peer could not have answered it. The race is made to land: the hub's peer beat
  // runs on a fake setInterval that the test moves on (Date and the sockets stay real), and the
  // second tick runs only once the backlog shows. The period is long, so by the real clock no
  // tick runs late (a late tick skips its verdict). Off Windows only, as above.
  it.skipIf(process.platform === "win32")("2.3: a backlog that starts just after a tick closes the peer as slow (1013), not for the ping stuck behind it", async () => {
    const keepAliveMs = 60_000;
    h = await bridgeHarness({ ...FAST, keepAliveMs, maxPeerBufferedBytes: LIMIT });
    const hub = await h.session();
    const big = "x".repeat(8 * 1024 * 1024);
    let ticked = false;
    const ext = await h.extension({ handle: async () => (await until(() => ticked, 10_000, "the first tick"), big) });
    // The extension's keep-alive started on the real setInterval (it never fires here); the peer
    // beat, which starts when the peer joins, runs on the fake one.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const peer = await rawPeer(h.port);
    const peerSocket = hub.peerSockets[0] as WebSocket;
    (peer.ws as any)._socket.pause();
    peer.ws.send(JSON.stringify({ type: "request", id: "r1", method: "readMessages", params: {}, timeoutMs: 60_000 }));
    await until(() => ext.requests().length === 1, 3_000, "the request to reach the extension");
    // Tick 1, on an empty buffer: the hub pings the peer, which doesn't read, so never answers.
    vi.advanceTimersByTime(keepAliveMs);
    ticked = true;
    await until(() => peerSocket.bufferedAmount > LIMIT, 10_000, "the answer to back up behind the ping");
    // Tick 2: a backlog, and no pong for the ping queued behind it: no drop for that ping.
    vi.advanceTimersByTime(keepAliveMs);
    expect(peerSocket.readyState, "tick 2 kept the backlogged peer").toBe(WebSocket.OPEN);
    // Tick 3: the backlog lasted two ticks in a row: closed as slow.
    vi.advanceTimersByTime(keepAliveMs);
    expect(hub.peerCount, "tick 3 closed the peer").toBe(0);
    (peer.ws as any)._socket.resume();
    await until(() => peer.closeCode !== undefined, 10_000, "the stalled peer to see the close");
    expect(peer.closeCode).toBe(1013);
  }, 30_000);

  // Windows takes the whole answer into its loopback buffers, so the hub never sees a backlog here.
  it.skipIf(process.platform === "win32")("2.3: a peer that reads one large answer slowly keeps its live hub (the hub's pings go on behind the backlog)", async () => {
    // The answer lands right after a ping, and the peer reads nothing until the hub has seen the
    // backlog at one tick; then it drains well before the next. Neither side may drop the other.
    const keepAliveMs = 1_000;
    h = await bridgeHarness({ ...FAST, keepAliveMs, maxPeerBufferedBytes: LIMIT });
    const hub = await h.session();
    const big = "x".repeat(8 * 1024 * 1024);
    let pinged = false;
    const ext = await h.extension({ handle: async () => (await until(() => pinged, 4 * keepAliveMs, "a ping to the peer"), big) });
    const peer = await h.session();
    const peerSocket = hub.peerSockets[0] as WebSocket;
    const ping = peerSocket.ping.bind(peerSocket) as (...args: unknown[]) => void;
    // Pings after the first go out 150 ms late (a busy hub), so a skipped one is always missed.
    peerSocket.ping = (...args: unknown[]) => {
      const late = pinged;
      pinged = true;
      setTimeout(() => peerSocket.readyState === 1 && ping(...args), late ? 150 : 0);
    };
    const hubSocket = peer.hubConnection as WebSocket;
    // The peer stops reading right after it heard the ping the answer follows.
    hubSocket.once("ping", () => (hubSocket as any)._socket.pause());
    const call = peer.call<string>("readMessages", {}, 60_000);
    await until(() => ext.requests().length === 1, 3_000, "the request to reach the extension");
    await until(() => hub.sawBacklog(peerSocket), 3 * keepAliveMs, "the hub to see the backlog at a tick");
    (hubSocket as any)._socket.resume();
    expect((await call).length).toBe(big.length);
    await new Promise((r) => setTimeout(r, 2 * keepAliveMs));
    expect(peer.hubConnection).toBe(hubSocket);
    expect(hub.peerCount).toBe(1);
  }, 30_000);

  it("2.3: over 4x the limit, a peer that doesn't read is closed (1013) at once, between ticks", async () => {
    // Ticks are slow here, so only the check at send time can close the stalled peer. All n
    // calls run at once (2.4 lets a session run maxConcurrentCalls), so their answers pile up.
    const n = 20;
    h = await bridgeHarness({ ...FAST, keepAliveMs: 30_000, maxPeerBufferedBytes: LIMIT, maxConcurrentCalls: n });
    const hubLog: { event: string; fields?: Record<string, unknown> }[] = [];
    const serverLog: { event: string; fields?: Record<string, unknown> }[] = [];
    await h.session("1.0.0", { onEvent: (event, fields) => hubLog.push({ event, fields }), diagnose: (event, fields) => serverLog.push({ event, fields }) });
    const big = "x".repeat(4 * 1024 * 1024);
    const ext = await h.extension({ handle: () => big });
    const peer = await rawPeer(h.port);
    (peer.ws as any)._socket.pause();
    for (let i = 0; i < n; i++) peer.ws.send(JSON.stringify({ type: "request", id: `r${i}`, method: "readMessages", params: {}, timeoutMs: 60_000 }));
    await until(() => ext.requests().length === n, 10_000, "every request to reach the extension");
    await new Promise((r) => setTimeout(r, 500));
    (peer.ws as any)._socket.resume();
    await until(() => peer.closeCode !== undefined, 10_000, "the stalled peer to be closed");
    expect(peer.closeCode).toBe(1013);
    expect(peer.received.filter((m) => m.type === "response").length).toBeLessThan(n);
    // #149: logged as a drop with its reason, not as a peer that left.
    await until(() => hubLog.some((e) => e.event === "peer-left"), 3_000, "peer-left");
    expect(hubLog.filter((e) => e.event === "peer-left")).toEqual([{ event: "peer-left", fields: { via: "tcp", reason: "backlog" } }]);
    expect(serverLog.filter((e) => e.event === "peer-dropped")).toEqual([{ event: "peer-dropped", fields: { reason: "backlog" } }]);
  }, 30_000);

  it("2.3: a burst over the limit that drains before the next tick never closes the peer", async () => {
    // 6 answers of 512 KB at once: up to 3 MB buffered, over the 1 MB limit but under the hard
    // cap, and drained long before the next tick.
    const keepAliveMs = 1_000;
    h = await bridgeHarness({ ...FAST, keepAliveMs, maxPeerBufferedBytes: LIMIT });
    await h.session();
    const big = "x".repeat(512 * 1024);
    await h.extension({ handle: () => big });
    const peer = await h.session();
    const hubSocket = peer.hubConnection as WebSocket;
    for (let round = 0; round < 3; round++) {
      const results = await Promise.all(Array.from({ length: 6 }, () => peer.call<string>("readMessages", {})));
      expect(results.every((r) => r.length === big.length)).toBe(true);
      await new Promise((r) => setTimeout(r, keepAliveMs));
    }
    expect(peer.hubConnection).toBe(hubSocket);
    expect(peer.role).toBe("peer");
  }, 20_000);

  it("2.3: a peer that reads its answers gets them all, even ones larger than the limit", async () => {
    h = await bridgeHarness({ ...FAST, keepAliveMs: 1_000, maxPeerBufferedBytes: LIMIT });
    await h.session();
    const big = "x".repeat(2 * 1024 * 1024);
    await h.extension({ handle: () => big });
    const peer = await h.session();
    const hubSocket = peer.hubConnection as WebSocket;
    for (let i = 0; i < 6; i++) expect((await peer.call<string>("readMessages", {})).length).toBe(big.length);
    expect(peer.hubConnection).toBe(hubSocket);
  }, 20_000);
});

// #149: a connection dropped by the keep-alive leaves a line. The native host passes onEvent
// (hub.log), servers pass diagnose (server.log); a TCP hub here takes both, so one test shows each.
// Metadata only: the kind of connection, a reason, a code.
describe("#149: keep-alive drops are logged", { timeout: 15_000 }, () => {
  type Event = { event: string; fields: Record<string, unknown> };
  const recorder = () => {
    const events: Event[] = [];
    const record = (event: string, fields: Record<string, unknown> = {}) =>
      events.push({ event, fields: Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) });
    return { events, record };
  };

  it("#149: an extension dropped for a missing pong is logged to onEvent (hub.log) as extension-dropped reason=no-pong", async () => {
    h = await bridgeHarness(OPTIONS);
    const hubLog = recorder();
    await h.session("1.0.0", { onEvent: hubLog.record });
    await h.extension({ pong: false, reconnect: false });
    await until(() => hubLog.events.some((e) => e.event === "extension-dropped"), 4 * PERIOD, "the drop in hub.log");
    expect(hubLog.events.filter((e) => e.event === "extension-dropped")).toEqual([{ event: "extension-dropped", fields: { reason: "no-pong", transport: "websocket" } }]);
  });

  it("#149: an extension that closes itself writes no extension-dropped line", async () => {
    h = await bridgeHarness(OPTIONS);
    const hubLog = recorder();
    const serverLog = recorder();
    const hub = await h.session("1.0.0", { onEvent: hubLog.record, diagnose: serverLog.record });
    const ext = await h.extension({ reconnect: false });
    await until(() => hub.connected, 3_000, "the extension");
    await ext.close();
    // The close handler logs extension-closed (server.log) where a drop would log extension-dropped.
    await until(() => serverLog.events.some((e) => e.event === "extension-closed"), 3_000, "extension-closed");
    expect(hubLog.events.some((e) => e.event === "extension-dropped")).toBe(false);
    expect(serverLog.events.some((e) => e.event === "extension-dropped")).toBe(false);
  });

  it("#149: a peer dropped for a missing pong logs peer-left reason=no-pong (hub.log) and peer-dropped reason=no-pong (server.log)", async () => {
    h = await bridgeHarness(OPTIONS);
    const hubLog = recorder();
    const serverLog = recorder();
    await h.session("1.0.0", { onEvent: hubLog.record, diagnose: serverLog.record });
    const peer = await rawPeer(h.port, { pong: false });
    await until(() => peer.closeCode !== undefined, 4 * PERIOD, "the frozen peer to be dropped");
    await until(() => hubLog.events.some((e) => e.event === "peer-left"), 2_000, "peer-left");
    expect(hubLog.events.filter((e) => e.event === "peer-left")).toEqual([{ event: "peer-left", fields: { via: "tcp", reason: "no-pong" } }]);
    expect(serverLog.events.filter((e) => e.event === "peer-dropped")).toEqual([{ event: "peer-dropped", fields: { reason: "no-pong" } }]);
  });

  it("#149: a peer that leaves by itself logs a plain peer-left, and no peer-dropped", async () => {
    h = await bridgeHarness(OPTIONS);
    const hubLog = recorder();
    const serverLog = recorder();
    await h.session("1.0.0", { onEvent: hubLog.record, diagnose: serverLog.record });
    const peer = await rawPeer(h.port);
    peer.ws.close();
    await until(() => hubLog.events.some((e) => e.event === "peer-left"), 3_000, "peer-left");
    expect(hubLog.events.filter((e) => e.event === "peer-left")).toEqual([{ event: "peer-left", fields: { via: "tcp" } }]);
    expect(serverLog.events.some((e) => e.event === "peer-dropped")).toBe(false);
  });

  it("#149: a peer whose hub went silent logs hub-closed with reason=hub-silent (server.log)", async () => {
    const frozen = await frozenHub(PERIOD);
    h = await bridgeHarness(OPTIONS, { port: frozen.port });
    const serverLog = recorder();
    await h.session("1.0.0", { diagnose: serverLog.record });
    // A late watchdog skips once and waits again: up to about 6 periods on a stalled machine.
    await until(() => serverLog.events.some((e) => e.event === "hub-closed"), 6 * PERIOD, "the watchdog's drop");
    expect(serverLog.events.find((e) => e.event === "hub-closed")).toEqual({ event: "hub-closed", fields: { code: 1006, reason: "hub-silent" } });
  });

  it("#149: a peer whose hub closed logs hub-closed with its code and no reason", async () => {
    h = await bridgeHarness(OPTIONS);
    const hub = await h.session();
    const serverLog = recorder();
    await h.session("1.0.0", { diagnose: serverLog.record });
    await hub.close();
    await until(() => serverLog.events.some((e) => e.event === "hub-closed"), 3_000, "hub-closed");
    expect(serverLog.events.find((e) => e.event === "hub-closed")?.fields).not.toHaveProperty("reason");
  });
});

// #186: a dropped peer's calls that only waited for a turn (2.4) leave the line, so the turns go to
// the sessions still there. Only calls never sent are checked: what happens to a dropped peer's
// calls already running in the tab is still open in #35.
describe("#186: a peer dropped with calls waiting for a turn", { timeout: 15_000 }, () => {
  const DROPPED_CHAT = "19:dropped-peer@thread.v2";

  /**
   * One turn, held by the hub's own scan until letGo(); a raw peer's two reads wait for it. `pong`
   * false: a frozen peer, which the hub drops for a missed ping. Another session, c, stays.
   */
  async function peerWaiting({ pong = true } = {}) {
    h = await bridgeHarness({ ...OPTIONS, maxConcurrentCalls: 1 });
    const hub = await h.session();
    const held: (() => void)[] = [];
    const ext = await h.extension({
      handle: (req) => (req.method === "searchTranscripts" ? new Promise((r) => held.push(() => r({ ok: true }))) : { ok: true, method: req.method }),
    });
    const c = await h.session();
    const dropped = await rawPeer(h.port, { pong });
    await until(() => hub.connected && c.connected, 3_000, "both sessions see the extension");
    const peerSocket = hub.peerSockets.at(-1)!; // the raw peer joined last
    const scan = hub.call("searchTranscripts", { query: "contoso" }, 30_000);
    scan.catch(() => {}); // awaited in othersTakeTheTurns; a failed test leaves it to cleanup
    await until(() => ext.requests().length === 1, 3_000, "the scan holds the only turn");
    for (const id of ["d1", "d2"]) dropped.ws.send(JSON.stringify({ type: "request", id, method: "readMessages", params: { conversation: DROPPED_CHAT }, timeoutMs: 60_000 }));
    await until(() => hub.queued === 2, 3_000, "the peer's reads wait for the turn");
    return { hub, ext, c, dropped, peerSocket, scan, letGo: () => held.splice(0).forEach((go) => go()) };
  }

  /** c's calls take the turns the dropped peer's reads waited for; none of those reads is ever sent. */
  async function othersTakeTheTurns({ hub, ext, c, scan, letGo }: Awaited<ReturnType<typeof peerWaiting>>) {
    const reads = [c.call("listChats", {}, 30_000), c.call("listTeams", {}, 30_000)];
    await until(() => hub.queued === 2, 3_000, "c's reads wait for the turn");
    letGo();
    await expect(Promise.all(reads)).resolves.toEqual([
      { ok: true, method: "listChats" },
      { ok: true, method: "listTeams" },
    ]);
    await scan;
    expect(ext.requests().filter((r) => r.params?.conversation === DROPPED_CHAT)).toEqual([]);
    expect(hub.running, "turns still held").toBe(0);
  }

  it("#186: a peer dropped for a missed ping leaves the line: queued is 0, and another session's calls take the turns", async () => {
    const setup = await peerWaiting({ pong: false });
    await until(() => setup.dropped.closeCode !== undefined, 4 * PERIOD, "the frozen peer to be dropped");
    await until(() => setup.hub.queued === 0, 1_000, "the dropped peer's reads to leave the line");
    await othersTakeTheTurns(setup);
  });

  it("#186: a peer closed as too slow (1013) leaves the line at once: queued is 0, and another session's calls take the turns", async () => {
    const setup = await peerWaiting();
    // A peer that doesn't read: its close can't complete, so only the hub's own withdrawal frees the line.
    (setup.dropped.ws as any)._socket.pause();
    // The hub's ticks see a backlog that lasts (a real one is made in "2.3: slow peers"; here only its
    // size is faked, so nothing has to be sent to the peer while its reads wait), and close it as slow.
    Object.defineProperty(setup.peerSocket, "bufferedAmount", { get: () => 1024 * 1024 * 1024 });
    await until(() => setup.hub.peerCount === 1, 4 * PERIOD, "the hub to close the slow peer at its ticks");
    expect(setup.hub.queued, "its reads left the line as it was closed").toBe(0);
    // Closed as slow (1013), not dropped for a ping it couldn't answer while it didn't read (1006).
    (setup.dropped.ws as any)._socket.resume();
    await until(() => setup.dropped.closeCode !== undefined, 3_000, "the slow peer to see the close");
    expect(setup.dropped.closeCode).toBe(1013);
    await othersTakeTheTurns(setup);
  });
});

describe("#35 Q2: a dropped peer's running calls keep their turns until the extension is done with them", { timeout: 20_000 }, () => {
  const DROPPED_CHAT = "19:dropped-peer-running@thread.v2";

  /**
   * One turn. A raw peer's read runs at the extension, holding the turn, until finish(); with
   * `answers` false the extension never answers it. `pong` false: a frozen peer, which the hub
   * drops for a missed ping. Another session, c, stays.
   */
  async function peerRunning({ pong = true, answers = true, timeoutMs = 60_000 } = {}) {
    h = await bridgeHarness({ ...OPTIONS, maxConcurrentCalls: 1 });
    const hub = await h.session();
    const held: (() => void)[] = [];
    const ext = await h.extension({
      handle: (req) => (req.params?.conversation === DROPPED_CHAT ? new Promise((r) => answers && held.push(() => r({ ok: true }))) : { ok: true, method: req.method }),
    });
    const c = await h.session();
    const dropped = await rawPeer(h.port, { pong });
    await until(() => hub.connected && c.connected, 3_000, "both sessions see the extension");
    const peerSocket = hub.peerSockets.at(-1)!; // the raw peer joined last
    const sentAt = Date.now(); // before the hub gets it, so its time limit ends no earlier than sentAt + timeoutMs
    dropped.ws.send(JSON.stringify({ type: "request", id: "d1", method: "readMessages", params: { conversation: DROPPED_CHAT }, timeoutMs }));
    await until(() => ext.requests().length === 1, 3_000, "the peer's read runs at the extension");
    const droppedId = ext.requests()[0].id;
    /** The hub withdrew the dropped peer's read: it told the extension to drop it. */
    const withdrawn = () => ext.received.some((m) => m.type === "cancel" && m.id === droppedId);
    return { hub, ext, c, dropped, peerSocket, sentAt, withdrawn, finish: () => held.splice(0).forEach((go) => go()) };
  }

  /** Once the read is withdrawn, c's read waits for the turn the dropped read still holds at the extension. */
  async function cWaits({ hub, ext, c }: Awaited<ReturnType<typeof peerRunning>>) {
    const read = c.call("listChats", {}, 30_000);
    read.catch(() => {}); // awaited by the test; a failed test leaves it to cleanup
    await until(() => hub.queued === 1, 3_000, "c's read to wait for the turn the dropped peer's read still holds");
    expect(hub.running, "the dropped read's turn is still held").toBe(1);
    expect(ext.requests().map((r) => r.method)).toEqual(["readMessages"]);
    return { read }; // wrapped: an async function's returned promise would be awaited
  }

  it("#35 Q2: a peer dropped for a missed ping keeps its running read's turn until the extension answers that read; then c's read runs", async () => {
    const setup = await peerRunning({ pong: false });
    await until(() => setup.dropped.closeCode !== undefined, 4 * PERIOD, "the frozen peer to be dropped");
    await until(setup.withdrawn, 3_000, "the hub to withdraw the dropped peer's read");
    const { read } = await cWaits(setup);
    setup.finish();
    await expect(read).resolves.toEqual({ ok: true, method: "listChats" });
    await until(() => setup.hub.running === 0, 3_000, "every turn to be given back");
  });

  it("#35 Q2: a peer closed as too slow (1013) keeps its running read's turn until that read's time limit, when the extension never answers it; then c's read runs", async () => {
    const LIMIT = 8_000;
    const setup = await peerRunning({ answers: false, timeoutMs: LIMIT });
    // As in #186's test: a peer that doesn't read, and only its backlog's size is faked.
    (setup.dropped.ws as any)._socket.pause();
    Object.defineProperty(setup.peerSocket, "bufferedAmount", { get: () => 1024 * 1024 * 1024 });
    await until(() => setup.hub.peerCount === 1, 4 * PERIOD, "the hub to close the slow peer at its ticks");
    await until(setup.withdrawn, 3_000, "the hub to withdraw the slow peer's read");
    const { read } = await cWaits(setup);
    await expect(read).resolves.toEqual({ ok: true, method: "listChats" });
    // The hub gives the turn back at the read's time limit, LIMIT after sentAt or later; the margin
    // only allows for timer precision (the bug freed it at the drop, about 3 s in).
    expect(Date.now() - setup.sentAt, "c's read ran only once the dropped read's time limit was up").toBeGreaterThanOrEqual(LIMIT - 1_500);
    await until(() => setup.hub.running === 0, 3_000, "every turn to be given back");
  });
});
