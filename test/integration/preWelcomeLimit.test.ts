// #285: until a connection to the hub is welcomed (it proved the pairing token), it may send only
// small messages: hello or peer-hello, which also carries the challenge's answer. Over
// PRE_WELCOME_MAX_BYTES the hub closes it with 1009 as soon as the frame's header declares the
// length, so it never buffers the frame. Once welcomed, the limit is MAX_MESSAGE_BYTES again
// (#169), as before.
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { DEFAULT_BRIDGE_OPTIONS, ExtensionBridge, PRE_WELCOME_MAX_BYTES, proof } from "../../src/bridge.js";
import { bridgeHarness, FAST, TOKEN, type BridgeHarness } from "../helpers/bridgeHarness.js";
import { connectWorker, createFakeChrome, loadWorker, ME_OID, NativeWebSocket, stopWorkers } from "../helpers/fakeChrome.js";
import { until } from "../helpers/timing.js";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
let h: BridgeHarness | undefined;
let link: { disconnect: () => Promise<void> } | undefined;
afterEach(async () => {
  await link?.disconnect();
  link = undefined;
  stopWorkers();
  await h?.cleanup();
  h = undefined;
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllGlobals();
});

/** A scripted hub on a free port: sends a challenge to every connection and records what comes back. */
async function scriptedHub() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => new Promise<void>((r) => (wss.close(() => r()), wss.clients.forEach((c) => c.terminate()))));
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const got: Buffer[] = [];
  wss.on("connection", (ws) => {
    ws.on("message", (raw: Buffer) => got.push(raw));
    ws.send(JSON.stringify({ type: "challenge", nonce: "n".repeat(43) }));
  });
  return { port: (wss.address() as { port: number }).port, got };
}

/** A hub of its own: on TCP, or as the native host on a hub socket of its own (where peers must prove the token). */
async function hub(on: "tcp" | "socket") {
  let hostSocket: string | undefined;
  if (on === "socket") {
    const dir = mkdtempSync(join(tmpdir(), "mt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    hostSocket = process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "hub.sock");
  }
  const b = new ExtensionBridge(0, TOKEN, "1.0.0", { ...FAST, ...(hostSocket ? { hostSocket, features: ["native"], socketNeedsProof: true, tcpRetryMs: 300 } : {}) });
  cleanups.push(() => b.close());
  await b.start();
  const path = hostSocket;
  const client = () => (path ? new WebSocket("ws://localhost/", { createConnection: () => connect(path) }) : new WebSocket(`ws://127.0.0.1:${b.port}`));
  return { bridge: b, client };
}

/** Resolves once the hub's challenge came on `ws`, before anything is sent; `closed`: its close code. */
function challenged(ws: WebSocket) {
  cleanups.push(() => ws.terminate());
  const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
  return new Promise<{ nonce: string; closed: Promise<number> }>((resolve, reject) => {
    ws.once("message", (raw) => resolve({ nonce: JSON.parse(raw.toString()).nonce, closed }));
    ws.once("error", reject);
  });
}

/**
 * Only the header of a masked text frame (as a client sends one) that declares `length` payload
 * bytes, and none of the payload: the hub can only close on it if it checks the declared length.
 */
function frameHeader(length: number): Buffer {
  const head = Buffer.alloc(14);
  head[0] = 0x81; // FIN, text
  head[1] = 0x80 | 127; // masked, 64-bit length
  head.writeBigUInt64BE(BigInt(length), 2);
  head.writeUInt32BE(0x01020304, 10); // the mask key
  return head;
}

describe("the pre-welcome limit (#285)", () => {
  for (const on of ["tcp", "socket"] as const) {
    it(`on ${on === "tcp" ? "the TCP port" : "the hub socket"}: a frame declaring one byte over the limit before welcome is closed with 1009 on its header alone, unbuffered`, async () => {
      const { bridge, client } = await hub(on);
      const ws = client();
      const { closed } = await challenged(ws);
      // Raw bytes on the client's own socket: the header alone, the payload never follows. A hub
      // that waited to buffer the payload would close only at its auth timeout (4401).
      (ws as unknown as { _socket: Socket })._socket.write(frameHeader(PRE_WELCOME_MAX_BYTES + 1));
      expect(await closed).toBe(1009);
      expect(bridge.extensions).toEqual([]);
    });
  }

  it("is tens of KB, at least 16 times the real extension's hello and a server's peer-hello", async () => {
    // The real extension (extension/background.js), signed in to Teams, so its hello names a profile.
    const hub = await scriptedHub();
    const fake = createFakeChrome({ local: { token: TOKEN, port: hub.port } });
    await fake.chrome.storage.session.set({ oid: ME_OID });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    vi.stubGlobal("WebSocket", NativeWebSocket);
    for (const l of fake.chrome.runtime.onStartup.listeners) l();
    await until(() => hub.got.length > 0, 3_000, "the extension's hello");
    const hello = hub.got[0];
    expect(JSON.parse(hello.toString())).toMatchObject({ type: "hello", profile: expect.any(String), capabilities: expect.any(Object) });

    // A server joining as a peer (ExtensionBridge), with the native host's extra feature.
    const peers = await scriptedHub();
    const peer = new ExtensionBridge(peers.port, TOKEN, "10.10.10", { ...FAST, features: ["native"] });
    cleanups.push(() => peer.close());
    void peer.start().catch(() => {});
    await until(() => peers.got.length > 0, 3_000, "the server's peer-hello");
    const peerHello = peers.got[0];
    expect(JSON.parse(peerHello.toString())).toMatchObject({ type: "peer-hello", capabilities: expect.any(Object) });

    // Measured at #285: hello 342 B, peer-hello 218 B.
    expect(PRE_WELCOME_MAX_BYTES).toBeGreaterThanOrEqual(10 * 1024);
    expect(PRE_WELCOME_MAX_BYTES).toBeLessThan(100 * 1024);
    expect(hello.length * 16).toBeLessThanOrEqual(PRE_WELCOME_MAX_BYTES);
    expect(peerHello.length * 16).toBeLessThanOrEqual(PRE_WELCOME_MAX_BYTES);
  });

  it("the real extension still connects to the hub, and a hello of exactly the limit is still welcomed", async () => {
    h = await bridgeHarness(FAST);
    const b = await h.session();
    const fake = createFakeChrome({ local: { token: TOKEN, port: h.port } });
    await fake.chrome.storage.session.set({ oid: ME_OID });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, () => b.connected);
    expect(b.extensions).toHaveLength(1);

    // A raw client's proven hello, padded to exactly PRE_WELCOME_MAX_BYTES.
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}`);
    const { nonce: challenge } = await challenged(ws);
    const hello = { type: "hello", proof: proof(TOKEN, "client", challenge), nonce: "mine", version: "1.0.0", browser: "Edge", instance: "padded", pad: "" };
    hello.pad = "x".repeat(PRE_WELCOME_MAX_BYTES - Buffer.byteLength(JSON.stringify(hello)));
    expect(Buffer.byteLength(JSON.stringify(hello))).toBe(PRE_WELCOME_MAX_BYTES);
    const welcome = new Promise<any>((r) => ws.on("message", (raw) => r(JSON.parse(raw.toString()))));
    ws.send(JSON.stringify(hello));
    expect(await welcome).toMatchObject({ type: "welcome", proof: proof(TOKEN, "server", "mine") });
    await until(() => b.extensions.length === 2, 3_000, "the padded hello's extension");
  });

  for (const on of ["tcp", "socket"] as const) {
    it(`on ${on === "tcp" ? "the TCP port" : "the hub socket"}: once welcomed, a peer's 300 KB request is taken (the limit is MAX_MESSAGE_BYTES again)`, async () => {
      const { client } = await hub(on);
      const ws = client();
      const { nonce: challenge, closed } = await challenged(ws);
      // The next message, or the close code if the hub closes first.
      const next = () => Promise.race([new Promise<any>((r) => ws.once("message", (raw) => r(JSON.parse(raw.toString())))), closed.then((code) => ({ closed: code }))]);
      let reply = next();
      ws.send(JSON.stringify({ type: "peer-hello", proof: proof(TOKEN, on === "tcp" ? "client" : "client:socket", challenge), nonce: "mine", version: "0.0.1" }));
      expect(await reply).toMatchObject({ type: "peer-welcome" });
      // Any reply to the request shows the hub took it whole; no extension is connected, so it fails.
      reply = next();
      ws.send(JSON.stringify({ type: "request", id: "big", method: "status", params: { pad: "x".repeat(300 * 1024) }, timeoutMs: 1_000 }));
      expect(await reply).toMatchObject({ type: "response", id: "big" });
    });
  }

  it("once welcomed, the extension's 300 KB answer reaches the hub", async () => {
    h = await bridgeHarness({ ...FAST, keepAliveMs: DEFAULT_BRIDGE_OPTIONS.keepAliveMs });
    const b = await h.session();
    await h.extension({ handle: () => ({ text: "x".repeat(300 * 1024) }) });
    await until(() => b.connected, 3_000, "the extension");
    await expect(b.call("readMessages", {}, 10_000)).resolves.toEqual({ text: "x".repeat(300 * 1024) });
  });
});

