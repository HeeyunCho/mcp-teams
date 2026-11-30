// An extension older than 0.2.13 ignores {type:"cancel"}: its confirmation window stays open
// after the AI stops waiting, so a late click would still post. send_message refuses to open
// a window on such an extension (#22, gap 1), before anything reaches it.
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { isLostCall, MIN_SEND_EXTENSION, NOT_SENT, proof, type ExtensionBridge } from "../../src/bridge.js";
import { registerTools } from "../../src/tools.js";
import { bridgeHarness, TOKEN, type BridgeHarness, type FakeExtension } from "../helpers/bridgeHarness.js";
import { until } from "../helpers/timing.js";

const SEND = { conversation: "19:contoso-launch@thread.v2", text: "Hi Alex" };

let h: BridgeHarness | undefined;
let old: { port: number; close: () => Promise<void> } | undefined;

afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await old?.close();
  old = undefined;
});

/**
 * A hub from before #22 (it says it is 0.2.14), scripted: it pairs extensions and peers with
 * the same challenge, proofs and welcomes as the real hub, tells peers every extension it has,
 * and relays a peer's call to the extension that connected last, with no version check. That is
 * whom the old hub's pickExtension picks among browsers that score alike (newest first). The
 * current ExtensionBridge can't stand in for it: as a hub it refuses the send itself, before
 * the peer's own check is ever reached.
 */
async function oldHub() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const extensions: { ws: WebSocket; info: { version: string; browser?: string; instance?: string } }[] = [];
  const peers = new Set<WebSocket>();
  const relayed = new Map<string, WebSocket>(); // request id -> the peer that sent it
  const state = () => ({ extension: extensions.at(-1)?.info ?? null, extensions: extensions.map((e) => e.info) });
  wss.on("connection", (ws) => {
    const challenge = "old-hub-challenge";
    let authed = false;
    ws.send(JSON.stringify({ type: "challenge", nonce: challenge }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (!authed) {
        if (msg.proof !== proof(TOKEN, "client", challenge)) return void ws.close(4401, "bad token");
        authed = true;
        const welcome = { serverVersion: "0.2.14", proof: proof(TOKEN, "server", msg.nonce) };
        if (msg.type === "hello") {
          extensions.push({ ws, info: { version: String(msg.version), browser: msg.browser, instance: msg.instance } });
          ws.send(JSON.stringify({ type: "welcome", ...welcome }));
          for (const p of peers) p.send(JSON.stringify({ type: "ext-state", ...state() }));
        } else {
          peers.add(ws);
          ws.send(JSON.stringify({ type: "peer-welcome", ...welcome, ...state() }));
        }
        return;
      }
      if (peers.has(ws) && msg.type === "request") {
        relayed.set(msg.id, ws);
        extensions.at(-1)!.ws.send(JSON.stringify(msg));
      } else if (msg.type === "response") {
        relayed.get(msg.id)?.send(JSON.stringify(msg));
        relayed.delete(msg.id);
      }
    });
  });
  return {
    port: (wss.address() as { port: number }).port,
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

/** send_message through `bridge`'s tools: whether it failed, and its text. */
async function sendMessage(bridge: ExtensionBridge) {
  const server = new McpServer({ name: "mcp-teams", version: "0.0.0" });
  registerTools(server, bridge, { port: h!.port, token: TOKEN });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = (await client.callTool({ name: "send_message", arguments: SEND })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  return { isError: !!r.isError, text: r.content[0].text };
}

/** A fake extension's answers: a send posts. */
const posts = (req: { method: string }) => (req.method === "requestSend" ? { sent: true } : { ok: true });

/** A hub, and an extension of `version` that would post on a click (it ignores cancel, like one before 0.2.13). */
async function setup(version: string) {
  h = await bridgeHarness();
  const hub = await h.session();
  const ext = await h.extension({ version, handle: posts });
  await until(() => hub.connected, 3_000, "the hub sees the extension");
  return { hub, ext };
}

const sends = (ext: FakeExtension) => ext.requests().filter((r) => r.method === "requestSend").length;

/** Refused as not sent: says to update the extension, and never that it may have been posted. */
function expectRefused(r: { isError: boolean; text: string }, ext: FakeExtension) {
  expect(r.isError).toBe(true);
  expect(r.text).toMatch(/nothing was sent/i);
  expect(r.text).toMatch(/reload_extension/);
  expect(r.text).not.toMatch(/may have been posted/);
  expect(sends(ext)).toBe(0);
}

describe("send_message and an extension that can't close its window", () => {
  it("22: an extension older than 0.2.13 gets no send: refused as not sent, no window opens", async () => {
    const { hub, ext } = await setup("0.2.12");
    const r = await sendMessage(hub);
    expectRefused(r, ext);
    expect(r.text).toMatch(/the Chrome extension \(0\.2\.12\)/); // names the browser
  });

  it("22: a peer session's send is refused too, before it reaches the extension", async () => {
    const { ext } = await setup("0.2.12");
    const peer = await h!.session();
    await until(() => peer.connected, 3_000, "the peer sees the extension");
    expectRefused(await sendMessage(peer), ext);
  });

  it("22: behind a hub from before #22, a peer refuses the send while any browser is older than 0.2.13", async () => {
    old = await oldHub();
    h = await bridgeHarness(undefined, { port: old.port });
    const newer = await h.extension({ version: MIN_SEND_EXTENSION, instance: "profile-1", handle: posts });
    const older = await h.extension({ version: "0.2.12", instance: "profile-2", browser: "Edge", handle: posts }); // last: the old hub's pick
    const peer = await h.session();
    expect(peer.role).toBe("peer");
    await until(() => peer.extensions.length === 2, 3_000, "the peer sees both browsers");
    const r = await sendMessage(peer);
    expectRefused(r, older);
    expect(r.text).toMatch(/the Edge extension \(0\.2\.12\)/); // names the browser that is too old
    expect(sends(newer)).toBe(0);
  });

  it("22: behind a current hub, a peer leaves the check to the hub: with browsers at 0.2.12 and 0.2.13 the send reaches 0.2.13", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const older = await h.extension({ version: "0.2.12", instance: "profile-1", handle: posts });
    const newer = await h.extension({ version: MIN_SEND_EXTENSION, instance: "profile-2", handle: posts }); // last: the hub's pick
    await until(() => hub.extensions.length === 2, 3_000, "the hub sees both browsers");
    const peer = await h.session();
    expect(peer.role).toBe("peer");
    await until(() => peer.extensions.length === 2, 3_000, "the peer sees both browsers");
    expect(await sendMessage(peer)).toEqual({ isError: false, text: JSON.stringify({ sent: true }, null, 2) });
    expect(sends(newer)).toBe(1);
    expect(sends(older)).toBe(0);
  });

  it("192: behind a hub from before #22, a peer sends when every browser is 0.2.13 or newer: one POST", async () => {
    old = await oldHub();
    h = await bridgeHarness(undefined, { port: old.port });
    const first = await h.extension({ version: MIN_SEND_EXTENSION, instance: "profile-1", handle: posts });
    const last = await h.extension({ version: "0.2.14", instance: "profile-2", handle: posts }); // last: the old hub's pick
    const peer = await h.session();
    expect(peer.role).toBe("peer");
    await until(() => peer.extensions.length === 2, 3_000, "the peer sees both browsers");
    expect(await sendMessage(peer)).toEqual({ isError: false, text: JSON.stringify({ sent: true }, null, 2) });
    expect(sends(last)).toBe(1);
    expect(sends(first)).toBe(0);
  });

  it("192: behind a current hub that picks the 0.2.12 browser, a peer's send is refused and no window opens", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const newer = await h.extension({ version: MIN_SEND_EXTENSION, instance: "profile-1", handle: posts });
    const older = await h.extension({ version: "0.2.12", instance: "profile-2", browser: "Edge", handle: posts }); // last: the hub's pick
    await until(() => hub.extensions.length === 2, 3_000, "the hub sees both browsers");
    const peer = await h.session();
    expect(peer.role).toBe("peer");
    await until(() => peer.extensions.length === 2, 3_000, "the peer sees both browsers");
    const r = await sendMessage(peer);
    expectRefused(r, older);
    expect(r.text).toMatch(/the Edge extension \(0\.2\.12\)/); // names the browser the hub picked
    expect(sends(newer)).toBe(0);
  });

  it("192: a browser replaced while the hub picks is refused as not sent, never as '(unknown)' or a lost call", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    // Profile 1 has Teams signed in, so it's picked. Profile 2 answers its status only once
    // profile 1 has reconnected (same instance), so the pick lands on the replaced connection.
    let firstAnswered = false;
    let replacement: FakeExtension | undefined;
    const first = await h.extension({
      version: MIN_SEND_EXTENSION,
      instance: "profile-1",
      reconnect: false,
      handle: (req) => {
        if (req.method !== "status") return posts(req);
        firstAnswered = true;
        return { teamsTabs: 1, sessions: [{ sessionCaptured: true }] };
      },
    });
    const second = await h.extension({
      version: MIN_SEND_EXTENSION,
      instance: "profile-2",
      handle: async (req) => {
        if (req.method !== "status") return posts(req);
        await until(() => firstAnswered, 3_000, "profile 1 to answer its status");
        replacement = await h!.extension({ version: MIN_SEND_EXTENSION, instance: "profile-1", handle: posts });
        return { teamsTabs: 0, sessions: [{ sessionCaptured: false }] };
      },
    });
    await until(() => hub.extensions.length === 2, 3_000, "the hub sees both browsers");
    const r = await sendMessage(hub);
    expect(replacement).toBeDefined();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(NOT_SENT.gone);
    expect(r.text).not.toMatch(/unknown/);
    expect(r.text).not.toMatch(/may have been posted/);
    expect(isLostCall(r.text)).toBe(false);
    expect(sends(first) + sends(second) + sends(replacement!)).toBe(0);
  });

  it("22: an extension whose version can't be read counts as too old", async () => {
    const { hub, ext } = await setup("dev");
    expectRefused(await sendMessage(hub), ext);
  });

  it("22: an extension of 0.2.13 or newer still gets the send", async () => {
    const { hub, ext } = await setup(MIN_SEND_EXTENSION);
    expect(await sendMessage(hub)).toEqual({ isError: false, text: JSON.stringify({ sent: true }, null, 2) });
    expect(sends(ext)).toBe(1);
  });
});

// #219: the extension has its own version line (1.0.0 on), so the gate asks what it declares,
// not how its version compares with the server's. One that declares no features (every
// extension up to 0.3.79) still goes by the 0.2.13 rule.
describe("#219: the send gate checks the cancelSend feature", () => {
  async function setupDeclaring(version: string, features: string[]) {
    h = await bridgeHarness();
    const hub = await h.session("0.9.0");
    const ext = await h.extension({ version, handle: posts, capabilities: { features, maxMessageBytes: 1024 * 1024 } });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    return { hub, ext };
  }

  it("an extension of 1.0.0 that declares cancelSend gets the send, though the server is 0.9.0", async () => {
    const { hub, ext } = await setupDeclaring("1.0.0", ["cancelSend", "sizeCheck"]);
    expect(await sendMessage(hub)).toEqual({ isError: false, text: JSON.stringify({ sent: true }, null, 2) });
    expect(sends(ext)).toBe(1);
  });

  it("an extension whose version reads as old gets the send when it declares cancelSend", async () => {
    const { hub, ext } = await setupDeclaring("0.2.5", ["cancelSend"]);
    expect(await sendMessage(hub)).toEqual({ isError: false, text: JSON.stringify({ sent: true }, null, 2) });
    expect(sends(ext)).toBe(1);
  });

  it("an extension that declares features but not cancelSend is refused, however high its version", async () => {
    const { hub, ext } = await setupDeclaring("7.0.0", ["sizeCheck"]);
    const r = await sendMessage(hub);
    expectRefused(r, ext);
    expect(r.text).toMatch(/cancelSend/);
    expect(r.text).toMatch(/store/i); // says what to do for a web store copy too
  });

  it("a peer behind a current hub gets the send through an extension that declares cancelSend", async () => {
    const { ext } = await setupDeclaring("1.0.0", ["cancelSend"]);
    const peer = await h!.session("0.9.0");
    await until(() => peer.connected, 3_000, "the peer sees the extension");
    expect(await sendMessage(peer)).toEqual({ isError: false, text: JSON.stringify({ sent: true }, null, 2) });
    expect(sends(ext)).toBe(1);
  });
});
