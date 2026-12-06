// 2.3: the extension's watchdog. The hub sends {type:"ping"} every keep-alive period; when none has
// come for about 2 periods (the welcome's heartbeatMs, else 45 s; never under 2 s) the worker
// connects again, so a hub that froze is noticed instead of holding the worker's connection open.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { MIN_HUB_SILENCE_MS, proof } from "../../src/bridge.js";
import { FAST, TOKEN as HUB_TOKEN, bridgeHarness, type BridgeHarness } from "../helpers/bridgeHarness.js";
import { stall } from "../helpers/timing.js";
import { connectWorker, createFakeChrome, loadWorker, NativeWebSocket, openedSockets, stopWorkers } from "../helpers/fakeChrome.js";

const TOKEN = "watchdog-token";
const PERIOD = 1_000;

let wss: WebSocketServer | undefined;
let h: BridgeHarness | undefined;
let link: { disconnect: () => Promise<void> } | undefined;
const timers: NodeJS.Timeout[] = [];

afterEach(async () => {
  await link?.disconnect();
  // No retry may wait to run after the test, without its fake chrome (#99).
  stopWorkers();
  link = undefined;
  for (const t of timers.splice(0)) clearInterval(t);
  for (const c of wss?.clients ?? []) c.terminate();
  await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
  wss = undefined;
  await h?.cleanup();
  h = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  openedSockets.length = 0;
});

/**
 * A hub that pairs with the worker like the real one. `heartbeatMs`: what its welcome declares
 * (undefined: declares nothing); `pingEveryMs`: how often it sends {type:"ping"} (0: never, a
 * frozen hub). Records when each connection was opened, welcomed and closed.
 */
async function scriptedHub({ heartbeatMs, pingEveryMs = 0 }: { heartbeatMs?: number; pingEveryMs?: number }) {
  const connections: { openedAt: number; welcomedAt?: number; closedAt?: number }[] = [];
  // Port 0: the system picks a free port and this server keeps it.
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss = server;
  wss.on("connection", (ws: WebSocket) => {
    const c: (typeof connections)[number] = { openedAt: Date.now() };
    connections.push(c);
    ws.on("close", () => (c.closedAt = Date.now()));
    ws.send(JSON.stringify({ type: "challenge", nonce: "challenge-1" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== "hello") return;
      const declared = heartbeatMs === undefined ? {} : { heartbeatMs };
      ws.send(JSON.stringify({ type: "welcome", serverVersion: "0.0.0", proof: proof(TOKEN, "server", msg.nonce), ...declared }));
      c.welcomedAt = Date.now();
      if (pingEveryMs) timers.push(setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "ping" })), pingEveryMs));
    });
  });
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as { port: number };
  return { port, connections };
}

async function connectedWorker(port: number, connected: () => boolean) {
  const fake = createFakeChrome({ local: { token: TOKEN, port } });
  const worker = await loadWorker(fake);
  worker.registerListeners();
  link = await connectWorker(fake, connected);
  return worker;
}

describe("2.3: extension watchdog", () => {
  it("2.3: the hub's welcome declares its heartbeat period", async () => {
    h = await bridgeHarness({ ...FAST, keepAliveMs: PERIOD });
    await h.session();
    const ext = await h.extension();
    expect(ext.welcome.heartbeatMs).toBe(PERIOD);
  });

  it("2.3: without the welcome's heartbeatMs, the watchdog waits 45 s", async () => {
    const fake = createFakeChrome();
    const worker = await loadWorker(fake);
    expect(worker.HEARTBEAT_TIMEOUT_MS).toBe(45_000);
  });

  it("2.3: the worker connects again when a hub that declared its heartbeat sends no ping for about 2 periods", async () => {
    const hub = await scriptedHub({ heartbeatMs: PERIOD });
    await connectedWorker(hub.port, () => hub.connections[0]?.welcomedAt !== undefined);
    await vi.waitFor(() => expect(hub.connections.length).toBeGreaterThanOrEqual(2), { timeout: 10 * PERIOD });
    // It gave up on the frozen hub after about 2 periods of silence, not sooner (the new
    // connection may reach the hub before the old one's close does).
    const [first, second] = hub.connections;
    expect(second.openedAt - first.welcomedAt!).toBeGreaterThanOrEqual(2 * PERIOD);
    expect(second.openedAt - first.welcomedAt!).toBeLessThan(3 * PERIOD + 300);
    await vi.waitFor(() => expect(first.closedAt).toBeDefined(), { timeout: 2_000 });
  });

  it("2.3: the watchdog never waits under 2 s, however short the declared period (a busy machine runs timers late)", async () => {
    // Test hubs ping every 200 ms; 2 periods of silence is a stall of the test machine, not a frozen hub.
    const hub = await scriptedHub({ heartbeatMs: 200 });
    await connectedWorker(hub.port, () => hub.connections[0]?.welcomedAt !== undefined);
    await vi.waitFor(() => expect(hub.connections.length).toBeGreaterThanOrEqual(2), { timeout: 4_000 });
    expect(hub.connections[1].openedAt - hub.connections[0].welcomedAt!).toBeGreaterThanOrEqual(2_000);
  });

  it("2.3: pings from the hub keep the connection", async () => {
    const hub = await scriptedHub({ heartbeatMs: PERIOD, pingEveryMs: PERIOD });
    await connectedWorker(hub.port, () => hub.connections[0]?.welcomedAt !== undefined);
    await new Promise((r) => setTimeout(r, 4 * PERIOD));
    expect(hub.connections).toHaveLength(1);
    expect(hub.connections[0].closedAt).toBeUndefined();
  });

  it("2.3: a worker on a live hub stays connected across many periods", async () => {
    h = await bridgeHarness({ ...FAST, keepAliveMs: PERIOD });
    const bridge = await h.session();
    const fake = createFakeChrome({ local: { token: HUB_TOKEN, port: h.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, () => bridge.connected);
    const extensionSocket = () => [...(bridge as any).sockets.keys()][0];
    const before = extensionSocket();
    await new Promise((r) => setTimeout(r, 4 * PERIOD));
    expect(extensionSocket()).toBe(before);
    expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "connected" });
  });

  // A watchdog that runs more than half its wait late (the process stalled) skips its verdict,
  // since the hub's ping may wait unread, but at most once in a row (see src/bridge.ts). stall()
  // (test/helpers/bridgeHarness.ts) blocks this whole process, hub and worker alike, to show it.

  /**
   * When the worker closed its connection to the hub on `port` (each time). Only the worker's own
   * sockets count: on Node 20 NativeWebSocket is the ws class, which the hub's sockets share
   * (theirs have no url).
   */
  function recordCloses(port: number) {
    const closes: number[] = [];
    const close = NativeWebSocket.prototype.close;
    vi.spyOn(NativeWebSocket.prototype, "close").mockImplementation(function (this: WebSocket, ...args: unknown[]) {
      if (String(this.url ?? "").startsWith(`ws://127.0.0.1:${port}`)) closes.push(Date.now());
      return (close as (...a: unknown[]) => void).apply(this, args);
    });
    return closes;
  }

  it("2.3: the worker keeps its live hub when it stalls past its watchdog", async () => {
    const hub = await scriptedHub({ heartbeatMs: PERIOD, pingEveryMs: PERIOD });
    await connectedWorker(hub.port, () => hub.connections[0]?.welcomedAt !== undefined);
    // Everything stalls well past the watchdog (due 2.25 periods after the welcome, late from
    // 1.125 more): when it runs, the hub's pings sent meanwhile are still unread. Then past the
    // once-more wait it took (2.25 periods), so those pings re-armed it.
    stall(4 * PERIOD);
    await new Promise((r) => setTimeout(r, 3 * PERIOD));
    expect(hub.connections).toHaveLength(1);
    expect(hub.connections[0].closedAt).toBeUndefined();
  }, 15_000);

  it("2.3: a worker whose watchdog runs late twice in a row still drops its frozen hub", async () => {
    const hub = await scriptedHub({ heartbeatMs: PERIOD });
    await connectedWorker(hub.port, () => hub.connections[0]?.welcomedAt !== undefined);
    const closes = recordCloses(hub.port);
    // The hub never pings. Everything stalls well past the watchdog, then, once it has run, past
    // the next one, and so on (at most 3 times).
    const stallEnds: number[] = [];
    const stallAgain = () => {
      if (closes.length || stallEnds.length >= 3) return;
      stall(4 * PERIOD);
      stallEnds.push(Date.now());
      setTimeout(stallAgain, 0); // due after the overdue watchdog, so it runs second
    };
    setTimeout(stallAgain, 0);
    await vi.waitFor(() => expect(closes.length).toBeGreaterThan(0), { timeout: 20 * PERIOD });
    expect(stallEnds).toHaveLength(2);
    expect(closes[0] - stallEnds[1]).toBeGreaterThanOrEqual(0);
    expect(closes[0] - stallEnds[1]).toBeLessThan(0.5 * PERIOD);
  }, 30_000);
});

// #35: the 2 s floor under a liveness wait is defined on each side of the server/extension boundary:
// a peer's watchdog for its hub (src/bridge.ts) and the extension's watchdog (extension/background.js).
// The extension is plain JS loaded unpacked and the server imports nothing from it, so they can't
// share one constant; each names the other, and this keeps them equal.
describe("#35: the 2 s floor under a watchdog's wait", () => {
  it("is 2 s on the server (MIN_HUB_SILENCE_MS) and the same in the extension (MIN_HEARTBEAT_TIMEOUT_MS), and each source names the other", async () => {
    const worker = await loadWorker(createFakeChrome());
    expect(MIN_HUB_SILENCE_MS).toBe(2_000);
    expect(worker.MIN_HEARTBEAT_TIMEOUT_MS).toBe(MIN_HUB_SILENCE_MS);
    const bridgeSource = readFileSync(new URL("../../src/bridge.ts", import.meta.url), "utf8");
    const workerSource = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
    expect(bridgeSource, "src/bridge.ts points at the extension's floor").toContain("MIN_HEARTBEAT_TIMEOUT_MS");
    expect(workerSource, "extension/background.js points at the server's floor").toContain("MIN_HUB_SILENCE_MS");
  });
});
