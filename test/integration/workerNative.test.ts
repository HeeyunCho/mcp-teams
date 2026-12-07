// #123 (ADR 0001): the worker's native-first connect (extension/background.js connect()). Under a
// fake chrome whose connectNative hands each port to a scripted native host, and a scripted TCP
// hub, so the test decides what each side does. pairing.json (a stubbed fetch) says whether
// config.json turns the native host on.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { proof } from "../../src/bridge.js";
import { toExtensionFrames } from "../../src/native.js";
import { createFakeChrome, loadWorker, ME_OID, NativeWebSocket, openedSockets, stopWorkers, type FakeChrome, type FakeNativeHost } from "../helpers/fakeChrome.js";
import { keyedProfile } from "../helpers/profile.js";
import { until } from "../helpers/timing.js";

const TOKEN = "worker-native-token";

let wss: WebSocketServer | undefined;
let fake: FakeChrome | undefined;
/** Every WebSocket the workers opened (start() makes WebSocket record them). */
const workerSockets: InstanceType<typeof NativeWebSocket>[] = [];

/** The browser's WebSocket, recording each one a worker opens. */
class RecordedWebSocket extends NativeWebSocket {
  constructor(...args: ConstructorParameters<typeof NativeWebSocket>) {
    super(...args);
    workerSockets.push(this);
  }
}

afterEach(async () => {
  vi.useRealTimers();
  // No retry may run after the test (#99), and no socket may still be closing when chrome goes:
  // its close handler would run without the fake chrome.
  stopWorkers();
  for (const h of fake?.nativePorts ?? []) h.disconnect();
  fake = undefined;
  // Closed while the server still answers: a socket still connecting when the server's side is
  // terminated may never get its close event (Node 22's WebSocket), so each wait is bounded too.
  await Promise.all(
    workerSockets.splice(0).map((s) =>
      s.readyState === NativeWebSocket.CLOSED
        ? undefined
        : new Promise<void>((r) => {
            const bound = setTimeout(r, 2_000);
            s.addEventListener("close", () => (clearTimeout(bound), r()));
            s.close();
          }),
    ),
  );
  for (const c of wss?.clients ?? []) c.terminate();
  await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
  wss = undefined;
  // The native ports' disconnects (queued) are delivered by now; a macrotask more for any close they cause.
  await new Promise((r) => setTimeout(r, 0));
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

/** The installed folder's pairing.json, as the server writes it (nativeHost: config.json's switch). */
function pairing(file: object | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url !== "chrome-extension://fake-extension-id/pairing.json" || file === null) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(file), { status: 200 });
    }),
  );
}

/**
 * A native host that serves like dist/hub.js: a challenge the extension needn't answer (Chrome
 * vouches for it), then a welcome proving the hello's nonce. `then` runs on it after the welcome.
 * `maxMessageBytes`: what its welcome declares it takes (null: no capabilities at all).
 */
function servingHost({ then, maxMessageBytes = 1024 }: { then?: (host: FakeNativeHost) => void; maxMessageBytes?: number | null } = {}) {
  return (host: FakeNativeHost) => {
    host.send({ type: "challenge", nonce: "host-challenge" });
    host.onPost = (msg) => {
      if (msg.type !== "hello") return;
      const capabilities = maxMessageBytes === null ? {} : { capabilities: { features: ["native"], maxMessageBytes } };
      host.send({ type: "welcome", serverVersion: "0.0.0", heartbeatMs: 20_000, ...capabilities, proof: proof(TOKEN, "server", msg.nonce) });
      then?.(host);
    };
  };
}

/**
 * A TCP hub that welcomes the worker like the real one, or refuses it with `refuseWith`: at once,
 * or with `holdRefusal` only when the test calls refuse(). `checksProof`: a hello that doesn't prove
 * TOKEN is refused with 4401, as the real hub does.
 */
async function tcpHub({ refuseWith, holdRefusal = false, checksProof = false }: { refuseWith?: number; holdRefusal?: boolean; checksProof?: boolean } = {}) {
  const received: any[] = [];
  const held: WebSocket[] = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss = server;
  server.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ type: "challenge", nonce: "tcp-challenge" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      if (msg.type !== "hello") return;
      if (refuseWith && holdRefusal) return void held.push(ws);
      if (refuseWith) return void ws.close(refuseWith, "refused");
      // checksProof: as the real hub, a hello that doesn't prove TOKEN is refused (4401).
      if (checksProof && msg.proof !== proof(TOKEN, "client", "tcp-challenge")) return void ws.close(4401, "bad token");
      ws.send(JSON.stringify({ type: "welcome", serverVersion: "0.0.0", proof: proof(TOKEN, "server", msg.nonce) }));
    });
  });
  await new Promise<void>((r) => server.once("listening", () => r()));
  return {
    port: (server.address() as { port: number }).port,
    received,
    /** Refuses the connections held so far (holdRefusal). */
    refuse: () => held.splice(0).forEach((ws) => ws.close(refuseWith, "refused")),
  };
}

/** Loads the worker and starts it as the browser does. */
async function start(f: FakeChrome) {
  fake = f;
  const worker = await loadWorker(f);
  worker.registerListeners();
  vi.stubGlobal("WebSocket", RecordedWebSocket);
  for (const l of f.chrome.runtime.onStartup.listeners) l();
  return worker;
}

const status = (f: FakeChrome) => f.pageMessage("popup.html", { type: "popup:status" }) as Promise<{ state: string; lastError: string | null }>;
const connected = async (f: FakeChrome) => vi.waitFor(async () => expect(await status(f)).toMatchObject({ state: "connected" }), { timeout: 3_000 });

describe("#123: the worker connects to the native host first, and falls back to TCP", () => {
  it("with nativeHost off (pairing.json without it) it never tries native messaging: TCP as before", async () => {
    pairing({ token: TOKEN });
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { token: TOKEN, port: hub.port }, nativeHost: servingHost() });
    await start(f);
    await connected(f);
    expect(hub.received.some((m) => m.type === "hello")).toBe(true);
    expect(f.connectNative).not.toHaveBeenCalled();
  });

  it("with nativeHost on it connects by native messaging: hello at once with its nonce, the welcome's proof checked, requests answered", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const f = createFakeChrome({ nativeHost: servingHost() });
    await start(f);
    await connected(f);
    expect(f.connectNative).toHaveBeenCalledWith("com.mcp_teams.hub");
    expect(openedSockets).toEqual([]);
    const host = f.nativePorts[0];
    const hello = host.received.find((m) => m.type === "hello");
    expect(hello).toMatchObject({ nonce: expect.any(String), browser: "Chrome", capabilities: { maxMessageBytes: 64 * 1024 * 1024 }, load: "fresh" }); // #349: the native hello says it too
    // #253: its profile too, as over TCP: the Teams account it has seen, keyed with the pairing token.
    expect(hello.profile).toBe(keyedProfile(TOKEN, ME_OID));
    // Only one hello: the host's challenge needs no answer on the native port.
    expect(host.received.filter((m) => m.type === "hello")).toHaveLength(1);
    host.send({ type: "request", id: "r1", method: "noSuchMethod", params: {}, timeoutMs: 5_000 });
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "response", id: "r1", ok: false, error: "Unknown method noSuchMethod" }), { timeout: 2_000 });
  });

  it("with nativeHost on, a welcome that doesn't prove its nonce isn't trusted: the worker leaves for TCP", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub();
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => {
        host.onPost = (msg) => {
          if (msg.type !== "hello") return;
          host.send({ type: "welcome", serverVersion: "0.0.0", proof: proof("not-the-token", "server", msg.nonce) });
          host.send({ type: "request", id: "r1", method: "noSuchMethod", params: {} });
        };
      },
    });
    await start(f);
    await connected(f);
    expect(hub.received.some((m) => m.type === "hello")).toBe(true);
    expect(f.nativePorts[0].received.filter((m) => m.type === "response")).toEqual([]);
  });

  it("with no native host installed (Chrome closes the port before any welcome) it connects over TCP at once", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => host.disconnect("Specified native messaging host not found.") });
    await start(f);
    await connected(f);
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    expect(hub.received.some((m) => m.type === "hello")).toBe(true);
  });

  it("joins a message the host split into chunks (over Chrome's 1 MB) before handling it", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const f = createFakeChrome({ nativeHost: servingHost() });
    await start(f);
    await connected(f);
    const host = f.nativePorts[0];
    const request = { type: "request", id: "big-1", method: "noSuchMethod", params: { text: "Hallo Sam, 안녕하세요! ".repeat(80_000) }, timeoutMs: 5_000 };
    // Split by the host's own code: each frame's payload is one message to the extension.
    const frames = toExtensionFrames(JSON.stringify(request)).map((b) => JSON.parse(b.subarray(4).toString("utf8")));
    expect(frames.length).toBeGreaterThan(1);
    for (const chunk of frames) host.send(chunk);
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "response", id: "big-1", ok: false, error: "Unknown method noSuchMethod" }), { timeout: 3_000 });
  });

  it("an answer over what the native connection takes (the host's maxMessageBytes, at most Chrome's 64 MB) is answered with a short error at once, and the port stays open", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    // servingHost declares maxMessageBytes: 1024; this answer ("Unknown method …") is over 2 KB.
    const f = createFakeChrome({ nativeHost: servingHost() });
    await start(f);
    await connected(f);
    const host = f.nativePorts[0];
    host.send({ type: "request", id: "huge-1", method: "x".repeat(2_000), params: {}, timeoutMs: 60_000 });
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "response", id: "huge-1", ok: false, error: expect.stringMatching(/too large .*native connection/) }), {
      timeout: 2_000,
    });
    expect(host.open).toBe(true);
    host.send({ type: "request", id: "small-1", method: "noSuchMethod", params: {}, timeoutMs: 5_000 });
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "response", id: "small-1", ok: false, error: "Unknown method noSuchMethod" }), { timeout: 2_000 });
  });

  for (const [what, maxMessageBytes] of [
    ["declares no limit", null],
    ["declares more than Chrome passes (256 MB)", 256 * 1024 * 1024],
  ] as const) {
    it(`an answer Chrome refuses to post (over its 64 MiB; here lowered) still gets a short error at once, when the host ${what}`, async () => {
      pairing({ token: TOKEN, nativeHost: true });
      // Chrome's refusal at 1 KB instead of 64 MiB: the same path, without allocating 64 MB.
      const f = createFakeChrome({ nativeHost: servingHost({ maxMessageBytes }), nativeRefusesOver: 1024 });
      await start(f);
      await connected(f);
      const host = f.nativePorts[0];
      host.send({ type: "request", id: "huge-2", method: "x".repeat(2_000), params: {}, timeoutMs: 60_000 });
      await vi.waitFor(
        () =>
          expect(host.received).toContainEqual({
            type: "response",
            id: "huge-2",
            ok: false,
            error: expect.stringMatching(/too large .*native connection \(Message length exceeded maximum allowed length\.\)/),
          }),
        { timeout: 2_000 },
      );
      expect(host.open).toBe(true);
    });
  }

  it("with a host that declares a tiny limit, the error answer itself fits: a bare 'too large'", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    // 100 bytes: the full explanation (about 250) would itself be over, and the hub would drop the connection.
    const f = createFakeChrome({ nativeHost: servingHost({ maxMessageBytes: 100 }) });
    await start(f);
    await connected(f);
    const host = f.nativePorts[0];
    host.send({ type: "request", id: "t1", method: "x".repeat(2_000), params: {}, timeoutMs: 60_000 });
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "response", id: "t1", ok: false, error: "too large" }), { timeout: 2_000 });
    for (const m of host.received) expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThanOrEqual(m.type === "hello" ? Infinity : 100);
  });

  it("a TCP hub that refuses it with 4403 (the native host holds the port) sends it back to native messaging, even before pairing.json says so", async () => {
    pairing({ token: TOKEN });
    const hub = await tcpHub({ refuseWith: 4403 });
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: servingHost() });
    await start(f);
    await vi.waitFor(() => expect(f.connectNative).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    await connected(f);
    expect(hub.received.filter((m) => m.type === "hello")).toHaveLength(1);
  });

  it("after a 4403, a native host that still fails sends it back to TCP, and native is tried again with backoff (no tight loop)", async () => {
    pairing({ token: TOKEN });
    const hub = await tcpHub({ refuseWith: 4403 });
    const tried: number[] = [];
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => {
        tried.push(Date.now());
        host.disconnect("Native host has exited.");
      },
    });
    await start(f);
    await until(() => tried.length >= 2, 3_000, "a second native try");
    // Each failed native try goes to TCP once (whose 4403 sends the next one back), and the retries
    // back off (RETRY_MIN_MS 0.5 s, doubling): the first 4403 waits 0.5 s, the second (after native
    // try 1) 1 s, so try 2 comes at least 1 s after try 1; 900 ms leaves room for timer jitter.
    expect(tried[1] - tried[0]).toBeGreaterThanOrEqual(900);
    const hellos = () => hub.received.filter((m) => m.type === "hello").length;
    await until(() => hellos() >= 3, 3_000, "TCP after the second native try");
    // The third native try waits 2 s more: TCP once per native try, no loop.
    expect([tried.length, hellos()]).toEqual([2, 3]);
    expect((await status(f)).lastError).toMatch(/native/i);
  });

  it("#99: a connection a hub refuses (4403) after the worker was stopped (a test's teardown) leaves chrome alone", async () => {
    pairing({ token: TOKEN });
    const hub = await tcpHub({ refuseWith: 4403, holdRefusal: true });
    for (const nativeHost of [undefined, servingHost()]) {
      const f = createFakeChrome({ local: { port: hub.port }, nativeHost });
      await start(f);
      await until(() => hub.received.filter((m) => m.type === "hello").length > 0, 3_000, "the worker's hello");
      hub.received.length = 0;
      // As a teardown: the worker stops, and chrome is gone (here: a stand-in that records each use).
      stopWorkers();
      const used: string[] = [];
      const stub = (path: string): any =>
        new Proxy(() => new Promise(() => {}), {
          get: (_target, key) => {
            used.push(`${path}.${String(key)}`);
            return stub(`${path}.${String(key)}`);
          },
        });
      vi.stubGlobal("chrome", stub("chrome"));
      hub.refuse();
      await new Promise((r) => setTimeout(r, 300));
      expect(used).toEqual([]);
      vi.stubGlobal("chrome", f.chrome);
    }
  });
});

/** A native host that never says anything: hung, or still starting. */
const hungHost = () => {};

/** Lets real I/O and promises run while setTimeout is faked (until() polls on setTimeout). */
async function settle(cond: () => boolean, what: string, rounds = 2_000) {
  for (let i = 0; i < rounds && !cond(); i++) await new Promise((r) => setImmediate(r));
  if (!cond()) throw new Error(`never happened: ${what}`);
}

describe("#195: the worker's native attempt", () => {
  it("#195: a popup Reconnect during a native attempt connects by native messaging again, not over TCP", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: hungHost });
    await start(f);
    await until(() => f.connectNative!.mock.calls.length === 1, 3_000, "the native attempt");
    // The abandoned attempt's close must not send the Reconnect's own attempt to TCP.
    await f.pageMessage("popup.html", { type: "popup:reconnect" });
    await until(() => f.connectNative!.mock.calls.length === 2, 3_000, "the Reconnect's native attempt");
    await new Promise((r) => setTimeout(r, 300));
    expect(hub.received.filter((m) => m.type === "hello")).toEqual([]);
    expect(f.connectNative).toHaveBeenCalledTimes(2);
    expect(f.nativePorts[1].open).toBe(true);
  });

  it("#195: a native host that never welcomes is given up after WELCOME_TIMEOUT_MS, and the worker falls back to TCP", { timeout: 15_000 }, async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: hungHost });
    const worker = await start(f);
    const deadline = worker.WELCOME_TIMEOUT_MS;
    // Long enough for a host whose Node starts slowly on a busy machine (#250).
    expect(deadline).toBeGreaterThanOrEqual(10_000);
    await settle(() => f.connectNative!.mock.calls.length === 1, "the native attempt");
    await vi.advanceTimersByTimeAsync(deadline - 1_000);
    expect(f.nativePorts[0].open).toBe(true);
    expect((await status(f)).state).toBe("connecting");
    // Past the deadline, and the port's close (delivered later, as a WebSocket's close event) with it.
    await vi.advanceTimersByTimeAsync(1_010);
    vi.useRealTimers();
    await until(() => hub.received.some((m) => m.type === "hello"), 3_000, "the TCP fallback's hello");
    expect(f.nativePorts[0].open).toBe(false);
    await connected(f);
  });

  it("#195: a program on the TCP port that never welcomes is given up after WELCOME_TIMEOUT_MS, and the worker tries again", { timeout: 15_000 }, async () => {
    pairing({ token: TOKEN });
    const opened: number[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss = server;
    server.on("connection", () => opened.push(Date.now()));
    await new Promise<void>((r) => server.once("listening", () => r()));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = createFakeChrome({ local: { token: TOKEN, port: (server.address() as AddressInfo).port } });
    const worker = await start(f);
    await settle(() => opened.length === 1, "the first connection");
    await vi.advanceTimersByTimeAsync(worker.WELCOME_TIMEOUT_MS - 1_000);
    expect(opened).toHaveLength(1);
    expect((await status(f)).state).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await until(() => opened.length >= 2, 5_000, "the next attempt");
    expect((await status(f)).lastError).toMatch(/didn't welcome the extension in time/);
    // It sent no challenge either: the note names a server of 0.2.0 or before as one cause.
    expect((await status(f)).lastError).toMatch(/older than this extension/);
  });

  it("#195: a native welcome that fails its proof stays in the popup's error when the TCP fallback fails too", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    // The fallback fails too: the program on the port refuses the extension's token.
    const hub = await tcpHub({ refuseWith: 4401 });
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => {
        host.onPost = (msg) => msg.type === "hello" && host.send({ type: "welcome", serverVersion: "0.0.0", proof: proof("not-the-token", "server", msg.nonce) });
      },
    });
    await start(f);
    await until(() => workerSockets[0]?.readyState === NativeWebSocket.CLOSED, 3_000, "the TCP fallback failing");
    const { lastError } = await status(f);
    expect(lastError).toMatch(/The native host could not prove it is your mcp-teams server/);
    expect(lastError).toMatch(/refused this extension/);
  });
});

/**
 * A native host like dist/hub.js since #217: its welcome also hands over the pairing token
 * (`pairing: { token }`), which a web store copy has no pairing.json for. `token`: the token
 * it holds and proves with.
 */
function pairingHost(token = TOKEN) {
  return (host: FakeNativeHost) => {
    host.send({ type: "challenge", nonce: "host-challenge" });
    host.onPost = (msg) => {
      if (msg.type !== "hello") return;
      host.send({ type: "welcome", serverVersion: "0.0.0", heartbeatMs: 20_000, capabilities: { features: ["native"] }, proof: proof(token, "server", msg.nonce), pairing: { token } });
    };
  };
}

/** A TCP program that welcomes every hello with a welcome proving `proves` and handing over `hands`. */
async function tcpHanding(proves: string, hands: string) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss = server;
  server.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ type: "challenge", nonce: "tcp-challenge" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "hello") ws.send(JSON.stringify({ type: "welcome", serverVersion: "0.0.0", proof: proof(proves, "server", msg.nonce), pairing: { token: hands } }));
    });
  });
  await new Promise<void>((r) => server.once("listening", () => r()));
  return (server.address() as AddressInfo).port;
}

/** The popup's status as text, to check that no token shows in it. */
const statusText = async (f: FakeChrome) => JSON.stringify(await f.pageMessage("popup.html", { type: "popup:status" }));

/**
 * The connection on `host` still serves: a request on it is answered. Waits for that answer, so
 * anything the worker did before (a storage change it delivered) has run by then.
 */
async function stillServes(host: FakeNativeHost, id: string) {
  host.send({ type: "request", id, method: "noSuchMethod", params: {}, timeoutMs: 5_000 });
  await vi.waitFor(() => expect(host.received).toContainEqual({ type: "response", id, ok: false, error: "Unknown method noSuchMethod" }), { timeout: 2_000 });
}

const notice = async (f: FakeChrome) => ((await status(f)) as { notice?: string | null }).notice ?? null;

// Every worker here has a test hub's port: a failing one must never reach a real mcp-teams on the default port.
describe("#217: a copy without pairing.json pairs over native messaging", () => {
  it("#217: with no pairing.json and no saved token it goes native first, is handed the token, keeps it, and connects", async () => {
    pairing(null);
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: pairingHost() });
    await start(f);
    await connected(f);
    expect(f.connectNative).toHaveBeenCalledWith("com.mcp_teams.hub");
    expect(hub.received).toEqual([]);
    // Where the popup keeps a pasted one (#217: the native host's replaces it), marked as the native
    // host's so the popup doesn't show it in its field (nor write it back over a newer one).
    expect(f.local.get("token")).toBe(TOKEN);
    expect(f.local.get("tokenFrom")).toBe("native");
    expect(f.local.has("nativeToken")).toBe(false);
    // The hello went without a proof: Chrome vouches for the extension to its host.
    const hello = f.nativePorts[0].received.find((m) => m.type === "hello");
    expect(hello).toMatchObject({ nonce: expect.any(String) });
    expect(hello).not.toHaveProperty("proof");
    // Saving the token is not a pairing change that drops the connection it came on.
    await stillServes(f.nativePorts[0], "after-save");
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    expect((await status(f)).state).toBe("connected");
    expect(await statusText(f)).not.toContain(TOKEN);
  });

  it("#217: afterwards, with the native host gone, it connects over TCP with the saved token and the usual proofs", async () => {
    pairing(null);
    const hub = await tcpHub();
    let nativeAvailable = true;
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => (nativeAvailable ? pairingHost()(host) : host.disconnect("Specified native messaging host not found.")),
    });
    await start(f);
    await connected(f);
    expect(f.local.get("token")).toBe(TOKEN);
    nativeAvailable = false;
    f.nativePorts[0].disconnect("Native host has exited.");
    await until(() => hub.received.some((m) => m.type === "hello"), 5_000, "the TCP hello");
    await connected(f);
    const hello = hub.received.find((m) => m.type === "hello");
    expect(hello.proof).toBe(proof(TOKEN, "client", "tcp-challenge"));
    expect(hello).not.toHaveProperty("token");
    expect(await statusText(f)).not.toContain(TOKEN);
  });

  it("#217: a native welcome with neither a token nor a valid proof is still refused, and nothing is saved", async () => {
    pairing(null);
    const hub = await tcpHub();
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => {
        host.onPost = (msg) => {
          if (msg.type !== "hello") return;
          host.send({ type: "welcome", serverVersion: "0.0.0", proof: proof("not-the-token", "server", msg.nonce) });
          host.send({ type: "request", id: "r1", method: "noSuchMethod", params: {} });
        };
      },
    });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).lastError).toMatch(/The native host could not prove it is your mcp-teams server/), { timeout: 3_000 });
    expect(f.connectNative).toHaveBeenCalled();
    expect((await status(f)).state).not.toBe("connected");
    expect(f.nativePorts[0].received.filter((m) => m.type === "response")).toEqual([]);
    expect(f.local.has("token")).toBe(false);
  });

  it("#217: a native welcome whose proof isn't made with the token it hands over is refused, and that token isn't saved", async () => {
    pairing(null);
    const hub = await tcpHub();
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => {
        host.onPost = (msg) => msg.type === "hello" && host.send({ type: "welcome", serverVersion: "0.0.0", proof: proof("not-the-token", "server", msg.nonce), pairing: { token: TOKEN } });
      },
    });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).lastError).toMatch(/The native host could not prove it is your mcp-teams server/), { timeout: 3_000 });
    expect(f.connectNative).toHaveBeenCalled();
    expect(f.local.has("token")).toBe(false);
  });

  it("#217: a native token that differs from the saved one replaces it; the status says so for ten minutes (NOTICE_MS), never the token", async () => {
    const OLD = "an-old-fictional-token";
    pairing({ nativeHost: true });
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { token: OLD, port: hub.port }, nativeHost: pairingHost() });
    await start(f);
    await connected(f);
    expect(f.local.get("token")).toBe(TOKEN);
    await stillServes(f.nativePorts[0], "after-replace");
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    // Kept across a reconnect that changes nothing: a popup opened later still says so.
    f.nativePorts[0].disconnect("Native host has exited.");
    await until(() => f.connectNative!.mock.calls.length === 2, 5_000, "the native reconnect");
    await connected(f);
    expect(await notice(f)).toMatch(/pairing token was updated from the native host/i);
    const text = await statusText(f);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(OLD);
  });

  it("#217: a sideloaded copy with pairing.json behaves as before: the same token from the native host saves nothing", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: pairingHost() });
    await start(f);
    await connected(f);
    expect(f.local.has("token")).toBe(false);
    expect(await notice(f)).toBeNull();
  });

  it("#217: a sideloaded copy's pairing.json stays first: a native host holding another token doesn't change what TCP proves", async () => {
    const HOSTS = "a-fictional-token-of-another-config";
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub();
    let nativeAvailable = true;
    const f = createFakeChrome({
      local: { port: hub.port },
      nativeHost: (host) => (nativeAvailable ? pairingHost(HOSTS)(host) : host.disconnect("Specified native messaging host not found.")),
    });
    await start(f);
    await connected(f);
    expect(f.local.has("token")).toBe(false);
    nativeAvailable = false;
    f.nativePorts[0].disconnect("Native host has exited.");
    await until(() => hub.received.some((m) => m.type === "hello"), 5_000, "the TCP hello");
    await connected(f);
    expect(hub.received.find((m) => m.type === "hello").proof).toBe(proof(TOKEN, "client", "tcp-challenge"));
    expect(await statusText(f)).not.toContain(HOSTS);
  });

  it("#217: a stale token pasted into the popup doesn't block a copy the native host can pair: refused over TCP, it goes native, the token is replaced, and TCP then works", async () => {
    const STALE = "a-fictional-stale-pasted-token";
    pairing(null);
    const hub = await tcpHub({ checksProof: true });
    let nativeAvailable = true;
    const f = createFakeChrome({
      local: { token: STALE, port: hub.port },
      nativeHost: (host) => (nativeAvailable ? pairingHost()(host) : host.disconnect("Specified native messaging host not found.")),
    });
    await start(f);
    await connected(f);
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    expect(f.local.get("token")).toBe(TOKEN);
    expect(f.local.get("tokenFrom")).toBe("native");
    expect(await notice(f)).toMatch(/pairing token was updated from the native host/i);
    // Replacing the pasted token doesn't drop the connection it came on.
    await stillServes(f.nativePorts[0], "after-replace");
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    const text = await statusText(f);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(STALE);
    // Over TCP afterwards: the token the native host handed over.
    nativeAvailable = false;
    hub.received.length = 0;
    f.nativePorts[0].disconnect("Native host has exited.");
    await until(() => hub.received.some((m) => m.type === "hello"), 5_000, "the TCP hello");
    await connected(f);
    expect(hub.received.find((m) => m.type === "hello").proof).toBe(proof(TOKEN, "client", "tcp-challenge"));
  });

  it("#217: a sideloaded copy's pairing.json comes before a token pasted into the popup (the server rewrites that file)", async () => {
    pairing({ token: TOKEN });
    const hub = await tcpHub({ checksProof: true });
    const f = createFakeChrome({ local: { token: "a-fictional-stale-pasted-token", port: hub.port } });
    await start(f);
    await connected(f);
    expect(hub.received.find((m) => m.type === "hello").proof).toBe(proof(TOKEN, "client", "tcp-challenge"));
  });

  it("#217: a TCP welcome that carries a token is ignored: not saved, and its proof still has to check out", async () => {
    const OTHER = "a-tcp-fictional-token";
    // No pairing.json token: a token wrongly taken from a TCP welcome would be saved here.
    pairing(null);
    // Proves the token it hands over, not the extension's: as a program that took the port might.
    const port = await tcpHanding(OTHER, OTHER);
    const f = createFakeChrome({ local: { token: TOKEN, port } });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).lastError).toMatch(/could not prove it is your mcp-teams server/), { timeout: 3_000 });
    expect(f.local.get("token")).toBe(TOKEN);
    expect(f.local.has("tokenFrom")).toBe(false);
    expect(await statusText(f)).not.toContain(OTHER);
  });

  it("#217: a TCP hub that refuses the token (4401) names both ways to pair", async () => {
    pairing({ token: TOKEN });
    const hub = await tcpHub({ refuseWith: 4401 });
    const f = createFakeChrome({ local: { port: hub.port } });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).state).toBe("unauthorized"), { timeout: 3_000 });
    const { lastError } = await status(f);
    expect(lastError).toMatch(/refused this extension/);
    expect(lastError).toMatch(/native host/);
    expect(lastError).toMatch(/Reconnect/);
    expect(lastError).toMatch(/npx mcp-teams token/);
  });

  it("#217: a TCP welcome with a valid proof and another token connects, and that token is not saved", async () => {
    pairing(null);
    const port = await tcpHanding(TOKEN, "a-tcp-fictional-token");
    const f = createFakeChrome({ local: { token: TOKEN, port } });
    await start(f);
    // The worker saves a native token before it says connected: by now it would have.
    await connected(f);
    expect(f.local.get("token")).toBe(TOKEN);
  });

  it("#217: with no token anywhere and no native host, the refusal names both ways to pair", async () => {
    pairing(null);
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => host.disconnect("Specified native messaging host not found.") });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).state).toBe("unauthorized"), { timeout: 3_000 });
    const { lastError } = await status(f);
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    expect(lastError).toMatch(/native host/);
    expect(lastError).toMatch(/npx mcp-teams token/);
    expect(lastError).toMatch(/Pairing token/);
    // A native host turned on later is asked at once from the popup, or by reloading the extension.
    expect(lastError).toMatch(/Reconnect/);
  });

  it("#217: with no token and a native host that is off, it doesn't start the host again on every retry", async () => {
    pairing(null);
    const hub = await tcpHub();
    // As dist/hub.js with "nativeHost" off: it exits at once, before any welcome.
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => host.disconnect("Native host has exited.") });
    await start(f);
    // Each retry opens the TCP port again (and is refused there for want of a token).
    await until(() => workerSockets.length >= 3, 8_000, "three TCP attempts");
    for (const l of f.chrome.alarms.onAlarm.listeners) l({ name: "reconnect" });
    await until(() => workerSockets.length >= 4, 8_000, "the alarm's TCP attempt");
    expect(f.connectNative).toHaveBeenCalledTimes(1);
  });

  it("#217: Reconnect in the popup asks the native host again at once (setup or config.json may have turned it on)", async () => {
    pairing(null);
    const hub = await tcpHub();
    let nativeOn = false;
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => (nativeOn ? pairingHost()(host) : host.disconnect("Native host has exited.")) });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).state).toBe("unauthorized"), { timeout: 3_000 });
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    nativeOn = true;
    await f.pageMessage("popup.html", { type: "popup:reconnect" });
    await connected(f);
    expect(f.connectNative).toHaveBeenCalledTimes(2);
    expect(f.local.get("token")).toBe(TOKEN);
  });

  it("#217: the failed native attempt is remembered by the next worker (chrome.storage.session), until the pairing changes", async () => {
    pairing(null);
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => host.disconnect("Native host has exited.") });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).state).toBe("unauthorized"), { timeout: 3_000 });
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    // Chrome stops the worker and starts a new one; its alarm connects.
    stopWorkers();
    f.stopWorker();
    const sockets = workerSockets.length;
    const next = await loadWorker(f);
    next.registerListeners();
    vi.stubGlobal("WebSocket", RecordedWebSocket);
    for (const l of f.chrome.alarms.onAlarm.listeners) l({ name: "reconnect" });
    await until(() => workerSockets.length > sockets, 5_000, "the new worker's TCP attempt");
    expect(f.connectNative).toHaveBeenCalledTimes(1);
    // A pairing change in storage (a token pasted, then removed): native is asked again.
    await f.chrome.storage.local.set({ token: "a-fictional-wrong-token" });
    await f.chrome.storage.local.remove("token");
    await until(() => f.connectNative!.mock.calls.length === 2, 5_000, "the native attempt after the change");
  });

  it("#217: a token pasted into the popup afterwards is used at once", async () => {
    pairing(null);
    const hub = await tcpHub();
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => host.disconnect("Native host has exited.") });
    await start(f);
    await vi.waitFor(async () => expect((await status(f)).state).toBe("unauthorized"), { timeout: 3_000 });
    await f.chrome.storage.local.set({ token: TOKEN, port: hub.port });
    await connected(f);
    expect(hub.received.find((m) => m.type === "hello").proof).toBe(proof(TOKEN, "client", "tcp-challenge"));
  });

  it("#217: a copy with pairing.json that turns the native host on still tries it on every retry", async () => {
    pairing({ token: TOKEN, nativeHost: true });
    const hub = await tcpHub({ refuseWith: 4401 });
    const f = createFakeChrome({ local: { port: hub.port }, nativeHost: (host) => host.disconnect("Native host has exited.") });
    await start(f);
    await until(() => f.connectNative!.mock.calls.length >= 2, 8_000, "a second native try");
  });
});
