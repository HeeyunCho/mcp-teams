// The worker's own connection to the hub (extension/background.js connect()), against a
// scripted hub, so the test decides exactly when each message arrives.
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { proof } from "../../src/bridge.js";
import { BASES, connectWorker, createFakeChrome, EXTENSION_VERSION, loadWorker, ME_OID, NativeWebSocket, openedSockets, reply, stopWorkers, TEAMS_ORIGIN, type Worker } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";
import { keyedProfile } from "../helpers/profile.js";
// @ts-expect-error plain JS module of the extension, without types
import { CAPABILITIES } from "../../extension/features.js";
import { until } from "../helpers/timing.js";

const TOKEN = "worker-connection-token";

let wss: WebSocketServer | undefined;
let link: { disconnect: () => Promise<void> } | undefined;

afterEach(() => teardown());

/** What every test's afterEach does (a test may also call it itself, then afterEach finds nothing left). */
async function teardown() {
  await link?.disconnect();
  // No retry may wait to run after the test, without its fake chrome (#99).
  stopWorkers();
  link = undefined;
  // A worker still connected would hold the server's close open.
  for (const c of wss?.clients ?? []) c.terminate();
  await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
  wss = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  openedSockets.length = 0;
}

/**
 * A hub that answers hello with a welcome (proving itself like the real one, unless `forged`)
 * and sends `afterWelcome` right behind it, before the worker can have checked the proof;
 * with `dropAfter` it then drops the connection. `token`: the one it proves (asked per welcome).
 * `holdWelcome`: the welcome waits for releaseWelcome(), so a test can act between hello and welcome.
 * `onMessage`: called with each other message the worker sends, and the connection it came on.
 */
async function scriptedHub(
  afterWelcome: object[],
  { forged = false, dropAfter = false, token = (): string => TOKEN, holdWelcome = false, onMessage = (_msg: any, _ws: WebSocket): void => {} } = {},
) {
  const received: any[] = [];
  let welcomed = false;
  let closed = false;
  let held: (() => void) | undefined;
  let released = !holdWelcome;
  // Port 0: the system picks a free port and this server keeps it.
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss = server;
  wss.on("connection", (ws: WebSocket) => {
    ws.on("close", () => (closed = true));
    ws.send(JSON.stringify({ type: "challenge", nonce: "challenge-1" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      if (msg.type !== "hello") return onMessage(msg, ws);
      const welcome = () => {
        ws.send(JSON.stringify({ type: "welcome", serverVersion: "0.0.0", proof: proof(forged ? "not-the-token" : token(), "server", msg.nonce) }));
        for (const m of afterWelcome) ws.send(JSON.stringify(m));
        welcomed = true;
        // The connection goes away before the worker can have checked the welcome.
        if (dropAfter) ws.terminate();
      };
      if (released) welcome();
      else held = welcome;
    });
  });
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as { port: number };
  return {
    port,
    received,
    welcomed: () => welcomed,
    closed: () => closed,
    /** Sends the held welcome (holdWelcome), now or as soon as the hello comes. */
    releaseWelcome() {
      released = true;
      held?.();
      held = undefined;
    },
  };
}

describe("worker connection", () => {
  it("2.1b: a request that arrives while the worker checks the hub's welcome is answered, not dropped", async () => {
    const hub = await scriptedHub([{ type: "request", id: "r1", method: "status", params: {}, timeoutMs: 5_000 }]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, hub.welcomed);
    await vi.waitFor(() => expect(hub.received).toContainEqual(expect.objectContaining({ type: "response", id: "r1", ok: true })), { timeout: 2_000 });
  });

  it("2.1b: a request held while its connection closed is never run (a send opens no window nobody could answer)", async () => {
    const send = { type: "request", id: "s1", method: "requestSend", params: { conversation: "19:contoso-launch@thread.v2", text: "Hi Alex" }, timeoutMs: 60_000 };
    const hub = await scriptedHub([send], { dropAfter: true });
    // A slow proof check (a busy machine), so the drop always arrives while the welcome is checked.
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args: Parameters<SubtleCrypto["sign"]>) => {
      await new Promise((r) => setTimeout(r, 100));
      return sign(...args);
    });
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    await vi.waitFor(() => expect(hub.closed()).toBe(true), { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 300));
    // Had the check finished first, the send would have run on an open connection and its close
    // withdrawn it: either way no window may be left that nobody can answer.
    const opened = await Promise.all(fake.spies.windowsCreate.mock.results.map((r) => r.value));
    for (const w of opened) expect(fake.spies.windowsRemove).toHaveBeenCalledWith(w.id);
    expect(worker.pendingSendCount()).toBe(0);
  });

  it("#148: a hub that closes while the worker computes its proof gets no hello (nothing is sent on a closed socket)", async () => {
    // A hub that challenges, then closes (as the real one does when its auth timeout runs out)
    // once the worker is computing its hello's proof.
    const received: any[] = [];
    const hubs: WebSocket[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss = server;
    server.on("connection", (ws: WebSocket) => {
      hubs.push(ws);
      ws.on("message", (raw) => received.push(JSON.parse(raw.toString())));
      ws.send(JSON.stringify({ type: "challenge", nonce: "challenge-1" }));
    });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const { port } = server.address() as { port: number };
    // A slow proof (a busy machine); the close lands while it is computed.
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args: Parameters<SubtleCrypto["sign"]>) => {
      for (const h of hubs) h.close(4401, "auth timeout");
      await new Promise((r) => setTimeout(r, 100));
      return sign(...args);
    });
    // Every send, with the socket's state at the time.
    const sends: number[] = [];
    const nativeSend = NativeWebSocket.prototype.send;
    vi.spyOn(NativeWebSocket.prototype, "send").mockImplementation(function (this: globalThis.WebSocket, ...args: Parameters<globalThis.WebSocket["send"]>) {
      sends.push(this.readyState);
      return nativeSend.apply(this, args);
    });
    const fake = createFakeChrome({ local: { token: TOKEN, port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    // Polled before the retry (half a second after the close) connects again.
    await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "unauthorized" }), { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 300)); // the proof has long finished
    expect(sends.filter((s) => s !== NativeWebSocket.OPEN)).toEqual([]);
    expect(received.filter((m) => m.type === "hello")).toEqual([]);
  });

  it("2.1c: a connection refused after the worker already reconnected leaves the newer connection's state alone", async () => {
    // The first connection gets a forged welcome; the pairing changes while it is checked, and the
    // worker's new connection (with the new token) is proven and connected before that check ends.
    const NEW_TOKEN = `${TOKEN}-new`;
    let welcomes = 0;
    const hub = await scriptedHub([], { token: () => (welcomes++ === 0 ? "not-the-token" : NEW_TOKEN) });
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    let signs = 0;
    vi.spyOn(crypto.subtle, "sign").mockImplementation(async (...args: Parameters<SubtleCrypto["sign"]>) => {
      // Sign 1: the first hello's proof; sign 2: checking the first (forged) welcome, made slow.
      if (++signs === 2) await new Promise((r) => setTimeout(r, 500));
      return sign(...args);
    });
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    await vi.waitFor(() => expect(signs).toBe(2), { timeout: 2_000 });
    await fake.chrome.storage.local.set({ token: NEW_TOKEN });
    const status = () => fake.pageMessage("popup.html", { type: "popup:status" }) as Promise<{ state: string }>;
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: "connected" }), { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 700)); // the first connection's check has ended (refused)
    expect(await status()).toMatchObject({ state: "connected" });
  });

  describe("99: after a test's teardown the worker never connects again (chrome is gone by then)", () => {
    /** Stands in for chrome after the teardown unstubbed it: records each use; what the worker calls never settles. */
    function chromeAfterTeardown() {
      const used: string[] = [];
      const stub = (path: string): any =>
        new Proxy(() => new Promise(() => {}), {
          get: (_target, key) => {
            used.push(`${path}.${String(key)}`);
            return stub(`${path}.${String(key)}`);
          },
        });
      return { used, chrome: stub("chrome") };
    }
    /** Longer than the worker's first retry (500 ms) after a connection closes. */
    const PAST_FIRST_RETRY_MS = 1_500;

    it("a worker still connected when the test ends", async () => {
      const hub = await scriptedHub([]);
      const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
      const worker = await loadWorker(fake);
      worker.registerListeners();
      // As 2.1c: connected without connectWorker, so no disconnect() at teardown.
      vi.stubGlobal("WebSocket", NativeWebSocket);
      for (const l of fake.chrome.runtime.onStartup.listeners) l();
      await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "connected" }), { timeout: 3_000 });
      await teardown();
      const after = chromeAfterTeardown();
      vi.stubGlobal("chrome", after.chrome);
      await new Promise((r) => setTimeout(r, PAST_FIRST_RETRY_MS));
      expect(after.used).toEqual([]);
    });

    it("a worker whose connection closed during the test (a retry already waiting)", async () => {
      const hub = await scriptedHub([], { forged: true });
      const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
      const worker = await loadWorker(fake);
      worker.registerListeners();
      vi.stubGlobal("WebSocket", NativeWebSocket);
      for (const l of fake.chrome.runtime.onStartup.listeners) l();
      await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "unauthorized" }), { timeout: 3_000 });
      await teardown();
      const after = chromeAfterTeardown();
      vi.stubGlobal("chrome", after.chrome);
      await new Promise((r) => setTimeout(r, PAST_FIRST_RETRY_MS));
      expect(after.used).toEqual([]);
    });
  });

  it("#115: the worker's hello declares its capabilities: cancelSend, sizeCheck (#219) and sendToSelf (#311), and the largest message it takes", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, hub.welcomed);
    const hello = hub.received.find((m) => m.type === "hello");
    expect(hello.capabilities).toEqual({ features: [...CAPABILITIES.features], maxMessageBytes: 64 * 1024 * 1024 });
  });

  const keyed = (oid: string) => keyedProfile(TOKEN, oid);
  const OTHER_OID = "00000000-0000-4000-8000-000000000002";
  /** Teams in the tab calls csa as the user `oid`, which the worker captures. */
  const teamsRequestAs = (fake: ReturnType<typeof createFakeChrome>, oid: string) =>
    fake.fire("beforeSendHeaders", {
      url: `${BASES.csa}/api/v1/teams/users/me?isPrefetch=false`,
      initiator: TEAMS_ORIGIN,
      requestHeaders: [{ name: "Authorization", value: `Bearer ${fakeJwt({ tid: "tenant-1", oid, iat: 1_790_000_000 })}` }],
    });
  /** The worker starts (as the browser does) and says hello to `hub`, whose welcome is held. */
  const helloHeld = async (fake: ReturnType<typeof createFakeChrome>, hub: { received: any[] }) => {
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    await vi.waitFor(() => expect(hub.received.some((m) => m.type === "hello")).toBe(true), { timeout: 3_000 });
  };

  it("#253: the worker's hello names its profile by the Teams account it has seen, keyed with the pairing token, never in clear", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, hub.welcomed);
    const hello = hub.received.find((m) => m.type === "hello");
    // HMAC-SHA-256 of "profile:<oid>" with the pairing token: the same for both copies in one profile.
    expect(hello.profile).toBe(keyed(ME_OID));
    expect(JSON.stringify(hello)).not.toContain(ME_OID);
  });

  it("#253: a worker that hasn't seen the Teams account yet sends no profile", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port }, captured: [] });
    fake.session.delete("oid");
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, hub.welcomed);
    const hello = hub.received.find((m) => m.type === "hello");
    expect(hello).not.toHaveProperty("profile");
  });

  it("#253: a worker that sees the Teams account after its welcome names its profile then, and again after a switch", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port }, captured: [] });
    fake.session.delete("oid");
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, hub.welcomed);
    const profiles = () => hub.received.filter((m) => m.type === "profile");
    await teamsRequestAs(fake, ME_OID);
    await vi.waitFor(() => expect(profiles()).toEqual([{ type: "profile", profile: keyed(ME_OID) }]), { timeout: 2_000 });
    // The same account again: nothing new to say.
    await teamsRequestAs(fake, ME_OID);
    // Another account in this profile (a switch): its value.
    await teamsRequestAs(fake, OTHER_OID);
    await vi.waitFor(() => expect(profiles()).toEqual([{ type: "profile", profile: keyed(ME_OID) }, { type: "profile", profile: keyed(OTHER_OID) }]), { timeout: 2_000 });
    expect(JSON.stringify(hub.received)).not.toContain(ME_OID);
  });

  it("#253: an account seen between the hello and the welcome is named once the welcome is proven", async () => {
    const hub = await scriptedHub([], { holdWelcome: true });
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port }, captured: [] });
    fake.session.delete("oid");
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await helloHeld(fake, hub);
    await teamsRequestAs(fake, ME_OID);
    await vi.waitFor(() => expect(fake.session.get("oid")).toBe(ME_OID));
    hub.releaseWelcome();
    link = await connectWorker(fake, hub.welcomed);
    await vi.waitFor(() => expect(hub.received.filter((m) => m.type === "profile")).toEqual([{ type: "profile", profile: keyed(ME_OID) }]), { timeout: 2_000 });
    expect(hub.received.find((m) => m.type === "hello")).not.toHaveProperty("profile");
  });

  it("#253: a hub whose welcome doesn't prove itself is never told the profile, though the account was seen while its socket was open", async () => {
    const hub = await scriptedHub([], { forged: true, holdWelcome: true });
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port }, captured: [] });
    fake.session.delete("oid");
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await helloHeld(fake, hub);
    await teamsRequestAs(fake, ME_OID);
    await vi.waitFor(() => expect(fake.session.get("oid")).toBe(ME_OID));
    hub.releaseWelcome();
    await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "unauthorized" }), { timeout: 3_000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.received.filter((m) => m.type === "profile")).toEqual([]);
  });

  it("2.1b: after a welcome without the right proof, a request that came with it is never run", async () => {
    const hub = await scriptedHub([{ type: "request", id: "r1", method: "status", params: {}, timeoutMs: 5_000 }], { forged: true });
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    // Not connectWorker: this worker never gets to "connected".
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    await vi.waitFor(() => expect(hub.closed()).toBe(true), { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(hub.received.filter((m) => m.type === "response")).toEqual([]);
    expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "unauthorized" });
  });
});

/**
 * #41, #186 item 6 (the worker's side): a request that gave its hub turn back at a throttle gate
 * (#35) asks for it again once the gate opens (gate-open) and waits for the hub's turn. When its
 * connection drops then, no turn can come: the request must end at once, not wait for ever. What
 * shows it ended: a request still running holds off the reload into a newer version on disk
 * (#111), so a request that waited for ever would hold it off for ever.
 */
describe("#349: the hello says whether the worker started after a load of the extension or restarted", () => {
  const loads = (hub: { received: any[] }) => hub.received.filter((m) => m.type === "hello").map((m) => m.load);
  /** The worker starts as the browser starts it, and says hello to `hub`; resolves once `hub` has `n` hellos. */
  const start = async (fake: ReturnType<typeof createFakeChrome>, hub: { received: any[] }, n: number) => {
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    await until(() => loads(hub).length >= n, 3_000, `hello ${n}`);
    return worker;
  };
  /** Chrome stops `worker` (its socket closes with it); `then` changes chrome.storage as a reload or a plain stop does. */
  const stop = (worker: Worker, then: () => void) => {
    worker.stopReconnecting();
    for (const c of wss?.clients ?? []) c.terminate();
    then();
  };

  it("a worker whose session storage has no marker (an extension reload, install or update, or a browser start) says load: fresh", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    await start(fake, hub, 1);
    expect(loads(hub)).toEqual(["fresh"]);
  });

  it("a worker Chrome stopped and started again in the same browser session says load: restart; after a reload of the extension, fresh again", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    const first = await start(fake, hub, 1);
    stop(first, () => fake.stopWorker());
    const second = await start(fake, hub, 2);
    stop(second, () => fake.reloadExtension());
    await start(fake, hub, 3);
    expect(loads(hub)).toEqual(["fresh", "restart", "fresh"]);
  });

  it("a reconnect later in the same worker keeps the worker's value", async () => {
    const hub = await scriptedHub([]);
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    await start(fake, hub, 1);
    await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "connected" }), { timeout: 3_000 });
    void fake.pageMessage("popup.html", { type: "popup:reconnect" });
    await until(() => loads(hub).length >= 2, 3_000, "the second hello");
    expect(loads(hub)).toEqual(["fresh", "fresh"]);
  });
});

describe("#41: a request waiting for its turn back when its connection drops (#186)", () => {
  const [major, minor, patch] = EXTENSION_VERSION.split(".").map(Number);

  /** The extension's folder on disk holds a newer version (see selfUpdate.test.ts). */
  function newerOnDisk() {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url !== "chrome-extension://fake-extension-id/manifest.json") throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ manifest_version: 3, version: `${major}.${minor}.${patch + 1}` }), { status: 200 });
    });
  }

  /** Waits until the worker runs no request: it then reloads into the newer version on disk. */
  const untilNothingRuns = (worker: Worker) => until(() => worker.reloadIfUpdatedOnDisk(), 3_000, "the request to end (it still holds off the reload)");

  /**
   * A worker on a scripted hub that sends list_chats with a turn (`turn: true`, #35); csa answers
   * it first with a 429 for 1 s, so it gives its turn back, then asks for it again. The hub never
   * gives it. `onGateOpen` runs when the worker asks.
   */
  async function waitingForTurn(onGateOpen: (ws: WebSocket, server: WebSocketServer) => void = () => {}) {
    let throttled = false;
    const csa = () => (throttled ? { teams: [], chats: [] } : ((throttled = true), reply(429, { message: "Too many requests" }, { headers: { "retry-after": "1" } })));
    let server!: WebSocketServer;
    const hub = await scriptedHub([{ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 60_000, turn: true }], {
      onMessage: (msg, ws) => msg.type === "gate-open" && onGateOpen(ws, server),
    });
    server = wss!;
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port }, services: { csa } });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, hub.welcomed);
    return { hub, fake, worker };
  }

  it("#41: a hub that goes away while the request waits for its turn back ends the request at once", async () => {
    let asked: { ws: WebSocket; server: WebSocketServer } | undefined;
    const { hub, fake, worker } = await waitingForTurn((ws, server) => (asked = { ws, server }));
    await until(() => asked !== undefined, 3_000, "the worker to ask for its turn back");
    newerOnDisk();
    expect(await worker.reloadIfUpdatedOnDisk(), "the request waiting for its turn holds off the reload").toBe(false);
    // The hub restarts: it stops listening and its connections end.
    asked!.server.close();
    asked!.ws.terminate();
    await until(() => hub.closed(), 3_000, "the hub to drop the connection");
    await untilNothingRuns(worker);
    expect(hub.received.map((m) => m.type).filter((t) => t !== "hello")).toEqual(["gate-wait", "gate-open"]);
    expect(fake.count("csa")).toBe(1);
  });

  it("#41: an extension that disconnects while the request waits for its turn back ends the request at once", async () => {
    const { hub, fake, worker } = await waitingForTurn();
    await until(() => hub.received.some((m) => m.type === "gate-open"), 3_000, "the worker to ask for its turn back");
    newerOnDisk();
    expect(await worker.reloadIfUpdatedOnDisk(), "the request waiting for its turn holds off the reload").toBe(false);
    // The pairing changes: the worker closes this connection itself and connects again.
    await link!.disconnect();
    link = undefined;
    await untilNothingRuns(worker);
    expect(hub.received.map((m) => m.type).filter((t) => t !== "hello")).toEqual(["gate-wait", "gate-open"]);
    expect(fake.count("csa")).toBe(1);
  });
});
