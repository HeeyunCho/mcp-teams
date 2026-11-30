import { describe, expect, it, afterEach, beforeEach } from "vitest";
import WebSocket from "ws";
import { DEFAULT_BRIDGE_OPTIONS, ExtensionBridge, MIN_EXTENSION, MIN_SEND_EXTENSION } from "../../src/bridge.js";
import { until } from "../helpers/timing.js";

// Each test's port: 0 until its first bridge listens (the system picks a free port and the
// bridge keeps it), then that bridge's port. A "free" port picked and closed before a bridge
// binds it could be taken by a test file or worktree running alongside (#23).
let PORT: number;
beforeEach(() => {
  PORT = 0;
});

/** A bridge on this test's port; the first one started sets PORT to the port it got. */
class TestBridge extends ExtensionBridge {
  constructor(...[token, version, options]: Tail<ConstructorParameters<typeof ExtensionBridge>>) {
    super(PORT, token, version, options);
  }
  override async start(): Promise<void> {
    await super.start();
    PORT ||= this.port;
  }
}
type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;
const ORIGIN = "chrome-extension://abcdefghijklmnop";

/** An extension saying hello with `token` (no proof), from `origin`, at `version`. */
function connectExt(token: string, { origin = ORIGIN, version = MIN_EXTENSION }: { origin?: string; version?: string } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin });
  ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token, version, browser: "Edge" })));
  return ws;
}

describe("ExtensionBridge", () => {
  let bridge: ExtensionBridge | undefined;
  afterEach(async () => bridge?.close());

  it("accepts a paired extension and routes RPC calls", async () => {
    bridge = new TestBridge("secret", "0.1.0");
    await bridge.start();
    const ws = connectExt("secret");
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request") {
        ws.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { echo: msg.method, p: msg.params } }));
      }
    });
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    expect(bridge.extension).toEqual({ version: "0.1.0", browser: "Edge", origin: ORIGIN, capabilities: { features: [], maxMessageBytes: null }, transport: "websocket" });
    await expect(bridge.call("ping", { a: 1 })).resolves.toEqual({ echo: "ping", p: { a: 1 } });
    ws.close();
  });

  it("propagates extension errors", async () => {
    bridge = new TestBridge("secret", "0.1.0");
    await bridge.start();
    const ws = connectExt("secret");
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request") ws.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: "boom" }));
    });
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    await expect(bridge.call("x")).rejects.toThrow("boom");
    ws.close();
  });

  it("1.2: only a send waits out the cancel grace; any other timed-out call fails at its timeout", async () => {
    bridge = new TestBridge("secret", "0.1.0", { cancelGraceMs: 1_500 });
    await bridge.start();
    const ws = connectExt("secret", { version: MIN_SEND_EXTENSION }); // never answers (new enough to be given sends)
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    const t0 = Date.now();
    await expect(bridge.call("listChats", {}, 200)).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    const t1 = Date.now();
    await expect(bridge.call("requestSend", {}, 200)).rejects.toThrow(/timed out/);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(1_500);
    ws.close();
  });

  it("rejects a wrong token", async () => {
    bridge = new TestBridge("secret", "0.1.0");
    await bridge.start();
    const ws = connectExt("wrong");
    const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)));
    expect(code).toBe(4401);
    expect(bridge.connected).toBe(false);
  });

  it("rejects connections that are not from a browser extension (e.g. a web page)", async () => {
    bridge = new TestBridge("secret", "0.1.0");
    await bridge.start();
    const ws = connectExt("secret", { origin: "https://evil.example" });
    const err = await new Promise<Error>((r) => ws.on("error", r));
    expect(err.message).toMatch(/401|Unexpected server response/);
  });

  it("an oversized message fails the call instead of crashing, and the extension can reconnect", async () => {
    bridge = new TestBridge("secret", "0.1.0", 1024);
    await bridge.start();
    const reply = (ws: WebSocket, size: number) =>
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "request") ws.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: "x".repeat(size) }));
      });
    const big = connectExt("secret");
    big.on("error", () => {});
    reply(big, 4096);
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    await expect(bridge.call("big")).rejects.toThrow(/too large/);
    await until(() => !bridge!.connected, 3_000, "the bridge to drop the extension");

    const small = connectExt("secret");
    reply(small, 10);
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    await expect(bridge.call("small")).resolves.toBe("x".repeat(10));
    small.close();
  }, 10_000);

  it("reloads the extension and waits until the new version is connected", async () => {
    bridge = new TestBridge("secret", "0.2.0");
    await bridge.start();
    const ext = (version: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: ORIGIN });
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token: "secret", version })));
      return ws;
    };
    const old = ext("0.1.0");
    old.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== "request") return;
      old.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { reloading: true } }));
      // Like chrome.runtime.reload(): the old worker goes away, the new one connects.
      setTimeout(() => {
        old.close();
        setTimeout(() => ext("0.2.0"), 200);
      }, 250);
    });
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    await expect(bridge.reloadExtension(5_000)).resolves.toEqual({ before: "0.1.0", after: "0.2.0" });
  }, 10_000);

  it("fails calls clearly when no extension is connected", async () => {
    bridge = new TestBridge("secret", "0.1.0");
    await bridge.start();
    await expect(bridge.call("x")).rejects.toThrow(/not connected/);
  });
});

describe("ExtensionBridge with several sessions", () => {
  const bridges: ExtensionBridge[] = [];
  const sockets: WebSocket[] = [];
  const make = async (token = "secret", version = "0.1.0") => {
    const b = new TestBridge(token, version);
    bridges.push(b);
    await b.start();
    return b;
  };
  /** A fake extension that echoes requests and reconnects like the real one does. */
  const fakeExtension = () => {
    const ws = connectExt("secret");
    sockets.push(ws);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request") ws.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: { echo: msg.method, p: msg.params } }));
    });
    return ws;
  };
  afterEach(async () => {
    sockets.splice(0).forEach((s) => s.close());
    await Promise.all(bridges.splice(0).map((b) => b.close()));
  });

  it("the first server is the hub, later ones forward their calls through it", async () => {
    const hub = await make();
    const peer = await make("secret", "0.0.9");
    expect([hub.role, peer.role]).toEqual(["hub", "peer"]);
    expect(peer.hubVersion).toBe("0.1.0");
    expect(peer.connected).toBe(false);

    fakeExtension();
    await until(() => peer.connected, 3_000, "the peer to see the extension"); // the hub tells peers when the extension connects
    // Peers learn where the extension connected from too (setup checks it is ours).
    expect(peer.extension).toEqual({ version: "0.1.0", browser: "Edge", origin: ORIGIN, capabilities: { features: [], maxMessageBytes: null }, transport: "websocket" });
    await expect(peer.call("search", { q: 1 })).resolves.toEqual({ echo: "search", p: { q: 1 } });
    await expect(hub.call("read")).resolves.toEqual({ echo: "read", p: {} });
  });

  it("forwards extension errors to the peer", async () => {
    await make();
    const peer = await make();
    const ws = connectExt("secret");
    sockets.push(ws);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request") ws.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: "boom" }));
    });
    await until(() => peer.connected, 3_000, "the peer to see the extension");
    await expect(peer.call("x")).rejects.toThrow("boom");
  });

  it("a peer takes over when the hub exits, and the extension reconnects to it", async () => {
    const hub = await make();
    const peer = await make();
    fakeExtension();
    await until(() => peer.connected, 3_000, "the peer to see the extension");

    await hub.close();
    await until(() => peer.role === "hub", 3_000, "the peer to take over as hub");
    expect(peer.connected).toBe(false);
    fakeExtension(); // the real extension retries every 30 s
    await until(() => peer.connected, 3_000, "the peer to see the extension");
    await expect(peer.call("after")).resolves.toEqual({ echo: "after", p: {} });
  }, 10_000);

  it("a server with another token does not join", async () => {
    await make("secret");
    const stranger = await make("other");
    expect(stranger.role).toBe("none");
    expect(stranger.listenError).toMatch(/rejected this server's token/);
    await expect(stranger.call("x")).rejects.toThrow(/rejected/);
  });
});

describe("ExtensionBridge options", () => {
  let bridge: ExtensionBridge | undefined;
  afterEach(async () => bridge?.close());

  /** An extension on the bridge's port that says hello with the token; pong: false is a frozen browser. */
  const helloExt = (port: number, pong = true) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: ORIGIN, autoPong: pong });
    ws.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "challenge") ws.send(JSON.stringify({ type: "hello", token: "secret", version: "0.1.0" }));
    });
    return ws;
  };

  it("defaults to the timings it has always used", () => {
    expect(DEFAULT_BRIDGE_OPTIONS).toEqual({
      maxMessageBytes: 64 * 1024 * 1024, // #169: what Teams answers need, with headroom (it was 256 MB)
      keepAliveMs: 20_000,
      retryMs: 2_000,
      retryMaxMs: 30_000, // the role=none wait doubles from retryMs up to this, with ±50% jitter
      joinTimeoutMs: 3_000,
      authTimeoutMs: 5_000,
      pickStatusTimeoutMs: 3_000,
      stepDownMaxWaitMs: 5 * 60_000,
      cancelGraceMs: 2_000, // 1.2: how long a withdrawn call's answer still counts
      maxPeerBufferedBytes: 64 * 1024 * 1024, // 2.3: a peer's backlog that closes it at two ticks in a row
      maxConcurrentCalls: 4, // 2.4: calls that run at once on each extension (as in mcp-newoutlook)
      hubPollMs: 5_000, // #123 decision 7: a TCP server checks the hub socket for the native host
      tcpRetryMs: 5_000, // #123 decision 7: the native host tries the held TCP port again
    });
  });

  it("listens on a free port when given port 0, and reports the port it got", async () => {
    bridge = new ExtensionBridge(0, "secret", "0.1.0");
    await bridge.start();
    expect(bridge.role).toBe("hub");
    expect(bridge.port).toBeGreaterThan(0);
    const ws = helloExt(bridge.port);
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    ws.close();
  });

  it("drops an extension that stops answering pings after the keep-alive interval it was given", async () => {
    bridge = new ExtensionBridge(0, "secret", "0.1.0", { keepAliveMs: 100 });
    await bridge.start();
    const ws = helloExt(bridge.port, false);
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    await until(() => !bridge!.connected, 3_000, "the bridge to drop the extension");
    expect(await closed).toBe(1006); // terminated, not closed politely
  }, 10_000);

  it("keeps the defaults for options given as undefined", async () => {
    bridge = new ExtensionBridge(0, "secret", "0.1.0", {
      maxMessageBytes: undefined,
      keepAliveMs: undefined,
      retryMs: undefined,
      joinTimeoutMs: undefined,
      authTimeoutMs: undefined,
      pickStatusTimeoutMs: undefined,
      stepDownMaxWaitMs: undefined,
    });
    await bridge.start();
    // A frozen extension (no pongs) and a socket that never authenticates: with the default
    // 20 s keep-alive and 5 s auth timeout, both are still there 500 ms later.
    const frozen = helloExt(bridge.port, false);
    await until(() => bridge!.connected, 3_000, "the extension to connect");
    const silent = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: ORIGIN });
    let silentClosed = false;
    silent.on("close", () => (silentClosed = true));
    await new Promise((r) => silent.on("open", r));
    await new Promise((r) => setTimeout(r, 500));
    expect(bridge.connected).toBe(true);
    expect(silentClosed).toBe(false);
    frozen.terminate();
    silent.terminate();
  });

  it("closes a connection that doesn't authenticate within the auth timeout it was given", async () => {
    bridge = new ExtensionBridge(0, "secret", "0.1.0", { authTimeoutMs: 100 });
    await bridge.start();
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: ORIGIN });
    const started = Date.now();
    const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)));
    expect(code).toBe(4401);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

