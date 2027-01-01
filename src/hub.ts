#!/usr/bin/env node
/**
 * The native host (#123, ADR 0001): Chrome or Edge starts it through
 * chrome.runtime.connectNative("com.mcp_teams.hub") and talks to it on stdin/stdout, in Chrome's
 * framing (src/native.ts).
 *
 * - As the serving host (the first to bind the hub socket) it is the hub: an ExtensionBridge with
 *   the native port as its extension, serving the sessions' servers (peers) on the hub socket, and
 *   on the TCP port for peers only.
 * - When another native host (another browser's, or one this extension started earlier) already
 *   holds the hub socket, it is a relaying host: it passes its extension's messages to that serving
 *   host, and takes the socket over (becoming the serving host) if it goes away.
 * - When stdin closes it lingers 30 s for the extension to come back (a relaying host counts), then
 *   drains as a TCP hub does when its session ends (#112) and exits (decision 5).
 * - It moves to another build (src/versionSwitch.ts, decisions 5, 12 and 13): once dist/build.json
 *   names one and has been unchanged for 10 s, or, as the serving host, once a relaying host of a
 *   newer version is connected, it exits as soon as it is idle, and the extension has Chrome start
 *   a new one. Not idle for 10 minutes, it drains first (ExtensionBridge.handOver); an open send
 *   confirmation window is always waited for.
 * - With "nativeHost": false in config.json (on by default) it exits at once and the extension
 *   stays on TCP.
 *
 * stdout is the native-messaging channel: nothing else may be written to it. The log is hub.log
 * (src/hubLog.ts): metadata only.
 *
 * Ported from mcp-newoutlook src/hub.ts (commit 127715c). Teams' relaying host answers the serving
 * host's challenge with a proof of the pairing token (Outlook sends the token itself) and checks
 * the holder by its own nonce, then gives the extension a welcome whose proof is for the
 * extension's own nonce (Outlook passes the welcome on as it came); and there is no late-answer log
 * or build-mismatch line yet.
 */
import { join } from "node:path";
import WebSocket from "ws";
import { DEFAULT_BRIDGE_OPTIONS, DRAIN_MAX_WAIT_MS, ExtensionBridge, MAX_MESSAGE_BYTES, NOT_SENT, clientHandshake, isNewer, proof, proofRole, socketTransport, type BridgeSocket } from "./bridge.js";
import { storeHomeFor } from "./buildInfo.js";
import { BUILD_DIR, CONFIG_DIR, RUNNING_BUILD, SERVER_VERSION, loadConfig } from "./config.js";
import { keepRunningFresh, nextStart } from "./launch.cjs";
import { isTrustedOrigin, normalizeOrigin } from "./extension.js";
import { errorFields, hubLog, trafficLogger } from "./hubLog.js";
import { FrameDecoder, NativePort, hubSocketPath, msFromEnv, socketNeedsProof } from "./native.js";
import { versionSwitch, type SwitchReason } from "./versionSwitch.js";

const envMs = (name: string) => msFromEnv(process.env[name]);
/** How long the host keeps serving once no extension is connected (tests set it shorter). */
const LINGER_MS = envMs("TEAMS_MCP_HUB_LINGER_MS") ?? 30_000;
/** Ping period towards the extension and the peers (tests set it shorter). */
const KEEP_ALIVE_MS = envMs("TEAMS_MCP_HUB_KEEPALIVE_MS");
/**
 * How long a connection has to prove the token: the serving host's authTimeoutMs, and a relaying
 * host's limit for the hub socket's holder to send its challenge and then its proven welcome
 * (tests set it shorter).
 */
const AUTH_TIMEOUT_MS = envMs("TEAMS_MCP_HUB_AUTH_TIMEOUT_MS") ?? DEFAULT_BRIDGE_OPTIONS.authTimeoutMs;
/** The version switch's waits, and the drain's limit (tests set them shorter; see src/versionSwitch.ts). */
const SWITCH_WAITS = {
  checkMs: envMs("TEAMS_MCP_HUB_CHECK_MS"),
  stableMs: envMs("TEAMS_MCP_HUB_STABLE_MS"),
  idleLimitMs: envMs("TEAMS_MCP_HUB_IDLE_LIMIT_MS"),
};
const DRAIN_MS = envMs("TEAMS_MCP_HUB_DRAIN_MS") ?? DRAIN_MAX_WAIT_MS;
/**
 * The most of the extension's frames a relaying host holds before the hub socket's holder has
 * proved itself, and their bytes. The extension sends its hello and waits for the welcome (it
 * answers requests, and none can come before), so a handful is already generous; past this the
 * host exits rather than grow its memory, and the extension connects again. Dropping instead would
 * lose answers without a word. 1 MB is Chrome's own limit for one message to the extension.
 *
 * After a relaying host moves to another holder (the one it relayed to went away) the extension
 * still answers the old holder's requests, and one answer may be up to MAX_FROM_EXTENSION_BYTES:
 * then the host holds up to that much more than MAX_HELD_BYTES (#195), and the deadline bounds how
 * long they are held.
 */
const MAX_HELD_FRAMES = 64;
const MAX_HELD_BYTES = 1024 * 1024;

const log = hubLog(join(CONFIG_DIR, "hub.log"));
const traffic = trafficLogger(log);

process.on("unhandledRejection", (err) => log("error", { what: "unhandled-rejection", ...errorFields(err) }));
process.on("uncaughtException", (err) => log("error", { what: "uncaught-exception", ...errorFields(err) }));

// Chrome passes the caller's origin first ("chrome-extension://<id>/"; on Windows a
// --parent-window argument follows). Only our extension may use this host: any id in the trusted
// list (#216: sideload, Chrome Web Store, Edge Add-ons), matched exactly (isTrustedOrigin).
const origin = normalizeOrigin(process.argv[2] ?? "");
if (!isTrustedOrigin(origin)) {
  log("refused", { reason: "unknown caller origin" });
  process.stderr.write("mcp-teams hub: refused: only the mcp-teams extension may start this host.\n");
  process.exit(1);
}

const config = loadConfig();
if (!config.nativeHost) {
  // Switched off: the port closes before any welcome, so the extension uses TCP.
  log("disabled", { reason: "nativeHost is off" });
  process.stderr.write('mcp-teams hub: the native host is off ("nativeHost" in config.json).\n');
  process.exit(1);
}
const socketPath = hubSocketPath();
/** The store this host was started from (launch.cjs hub, #304); undefined when it runs without the launcher. */
const storeHome = storeHomeFor(process.env, RUNNING_BUILD.version, CONFIG_DIR);
// The launcher wrote this host's running marker; a host can run for days (#432).
if (storeHome) keepRunningFresh(storeHome, RUNNING_BUILD.version);

// ------------------------------------------------------------------ the version switch

/** What this host does now, as the switch sees it; undefined between two roles. */
let current: { idle(): boolean; newerHost?(): string | undefined; handOver(): Promise<void> } | undefined;
let checker: ReturnType<typeof versionSwitch> | undefined;
let switching = false;
/** Deferred: what asks for a check is often in the middle of accepting a connection. */
const checkSoon = () => setImmediate(() => checker?.check());

/**
 * The requests a relaying host passed to its extension that aren't answered yet, by id: what it
 * must not close (a send's confirmation window) or cut short. Kept when it moves to another
 * holder, or becomes the serving host, as the extension still has them. `end`: until when each is
 * waited for. That is its deadline, when the extension withdraws it itself (and closes a send's
 * window); a send has the bridge's cancel grace more, for a click just before.
 */
const relayed = new Map<string, { send: boolean; end: number }>();
/** Whether a relayed request (only a send, with `sends`) is still waited for. */
function relayedOpen(sends = false): boolean {
  const now = Date.now();
  for (const [id, r] of relayed) if (r.end <= now) relayed.delete(id);
  return [...relayed.values()].some((r) => r.send || !sends);
}

/**
 * Forgets the relayed request a frame of the extension's answers. A large frame isn't parsed for
 * it: only an answer is that large here, and its id is at one end of the text.
 */
function noteAnswer(frame: Buffer) {
  if (!relayed.size) return;
  const msg = messageOf(frame);
  if (msg) return void (msg.type === "response" && relayed.delete(msg.id));
  const ends = frame.toString("latin1", 0, 256) + frame.toString("latin1", Math.max(0, frame.length - 256));
  for (const id of relayed.keys()) if (ends.includes(`"id":"${id}"`)) relayed.delete(id);
}

/**
 * A request of the holder's, from the start and end of its text (the bridge writes type, id and
 * method first, and the deadline last), so a large one isn't parsed here; undefined for anything else.
 */
function requestOf(text: string): { id: string; method: string; deadline: number } | undefined {
  const head = /^\{"type":"request","id":"([\w-]+)","method":"(\w+)"/.exec(text.slice(0, 256));
  if (!head) return undefined;
  const deadline = /"deadline":(\d+)(?:,"turn":true)?\}$/.exec(text.slice(-64));
  return { id: head[1], method: head[2], deadline: Number(deadline?.[1] ?? 0) };
}

function startSwitch() {
  // Under the launcher the host moves when the entry would start another version.
  checker ??= versionSwitch({
    running: RUNNING_BUILD,
    dir: BUILD_DIR,
    ...(storeHome ? { nextStart: () => nextStart(storeHome) } : {}),
    ...SWITCH_WAITS,
    idle: () => !!current?.idle(),
    newerHost: () => current?.newerHost?.(),
    handOver: (why) => void handOver(why),
  });
}

/** Exits for another host to take over (Chrome starts one as the port closes); drains first unless idle. */
async function handOver(why: SwitchReason) {
  switching = true;
  log("switch", { ...why, drain: current?.idle() ? "no" : "yes" });
  await current?.handOver().catch((err) => log("error", { what: "handover", ...errorFields(err) }));
  log("exit", { reason: why.reason === "build" ? "new build" : "newer host" });
  process.exit(0);
}

// ------------------------------------------------------------------ the extension's port

const port = new NativePort(process.stdout, traffic);
port.on("error", () => {}); // stdout gone: Chrome closed the port, stdin ends too

/** Each small frame's message, parsed once (#195): the decoder, isHello and the relay read it. */
const parsed = new WeakMap<Buffer, any>();
/** A small frame's message; undefined for a large frame or one that isn't JSON. Not to be changed: it is shared. */
const messageOf = (frame: Buffer): any => {
  if (frame.length > 64 * 1024) return undefined;
  if (!parsed.has(frame)) {
    let msg: any;
    try {
      msg = JSON.parse(frame.toString("utf8"));
    } catch {
      msg = undefined;
    }
    parsed.set(frame, msg);
  }
  return parsed.get(frame);
};
/** A small frame's message type (hello, profile, …); undefined for a large frame or one that isn't JSON. */
const typeOf = (frame: Buffer): unknown => messageOf(frame)?.type;
const isHello = (frame: Buffer) => typeOf(frame) === "hello";

/**
 * The extension's last hello, sent again when this native host moves (relaying host → serving host,
 * or relaying to another serving host).
 */
let hello: Buffer | undefined;
/**
 * The extension's last {type:"profile"} since that hello (#253), sent again right behind it: the
 * hello was sent before the copy saw its Teams account, so it names none or an older one.
 */
let profile: Buffer | undefined;
/** Frames waiting until this native host knows whether it is the serving host or a relaying host. */
let queue: Buffer[] = [];
let sink: (frame: Buffer) => void = (f) => queue.push(f);
let stdinClosed = false;

/**
 * Chrome's limit for one native-messaging message from the extension to its host (64 MiB): stdin
 * carries no larger frame. Chrome's fixed value, not a choice: it equals the bridge's
 * MAX_MESSAGE_BYTES (src/bridge.ts) and extension/chunks.js's NATIVE_MAX_MESSAGE_BYTES, which a
 * test pins to each other.
 */
const MAX_FROM_EXTENSION_BYTES = 64 * 1024 * 1024;

const decoder = new FrameDecoder(
  (frame) => {
    const type = typeOf(frame);
    if (type === "hello") [hello, profile] = [frame, undefined];
    else if (type === "profile") profile = frame;
    noteAnswer(frame);
    sink(frame);
  },
  MAX_FROM_EXTENSION_BYTES,
  (bytes) => {
    log("oversize", { bytes });
    // As on the WebSocket: the calls on this connection fail with a readable error.
    port.emit("error", Object.assign(new Error("message too large"), { code: "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" }));
  },
);
process.stdin.on("data", (d: Buffer) => decoder.push(d));
const onStdinEnd = () => {
  if (stdinClosed) return;
  stdinClosed = true;
  log("extension disconnected");
  port.close(1001, "extension disconnected");
  relaySocket?.close(1000, "extension disconnected");
};
process.stdin.on("end", onStdinEnd);
process.stdin.on("close", onStdinEnd);

// ------------------------------------------------------------------ serving host

let lingerTimer: NodeJS.Timeout | undefined;

async function becomeHost(replay: Buffer[]): Promise<boolean> {
  let bridge: ExtensionBridge;
  const linger = (count: number) => {
    if (count > 0) {
      clearTimeout(lingerTimer);
      lingerTimer = undefined;
      return;
    }
    if (lingerTimer) return;
    lingerTimer = setTimeout(async () => {
      log("exit", { reason: "no extension", lingerMs: LINGER_MS });
      // As a TCP hub whose session ended (#112): calls in flight get the drain's few seconds, then
      // peers fail what is left with "try again" and fall back to TCP.
      await bridge.drainAndClose().catch(() => {});
      process.exit(0);
    }, LINGER_MS);
  };
  bridge = new ExtensionBridge(config.port, config.token, SERVER_VERSION, {
    hostSocket: socketPath,
    socketNeedsProof: socketNeedsProof(),
    features: ["native", "hostSwitch"],
    onExtensionsChange: (list) => {
      linger(list.length);
      checkSoon(); // a relaying host may have come, with a newer version
    },
    onEvent: (event, fields) => {
      log(event, fields);
      // A server of a newer version: the build on disk may be newer too (decision 12).
      if (event === "peer" && isNewer(fields?.version, SERVER_VERSION)) checkSoon();
    },
    authTimeoutMs: AUTH_TIMEOUT_MS,
    ...(KEEP_ALIVE_MS ? { keepAliveMs: KEEP_ALIVE_MS } : {}),
  });
  await bridge.start();
  if (bridge.role !== "hub") {
    await bridge.close();
    return false;
  }
  log("host", { version: SERVER_VERSION, role: "serving" });
  current = {
    idle: () => bridge.idle && !relayedOpen(),
    newerHost: () => bridge.relayingHostVersions.find((v) => isNewer(v, SERVER_VERSION)),
    handOver: () => bridge.handOver(DRAIN_MS),
  };
  startSwitch();
  linger(0);
  if (!stdinClosed && port.readyState === WebSocket.OPEN) {
    bridge.attachExtension(port, origin);
    sink = (f) => port.receive(f);
    for (const f of [...replay, ...queue.splice(0)]) port.receive(f);
  }
  // The bridge dropped the native port while Chrome still holds it (a restart after a server
  // error): exit, so the extension connects again to a fresh host.
  port.on("close", (code: number) => {
    // Handing over closes it too; handOver() exits once the bridge is done.
    if (!stdinClosed && !switching && code !== 4000) {
      log("exit", { reason: "port closed by the hub", code });
      setTimeout(() => process.exit(1), 100);
    }
  });
  return true;
}

// ------------------------------------------------------------------ relaying host

let relaySocket: BridgeSocket | undefined;

/**
 * Passes the extension's messages to the serving host on the hub socket and back; resolves with
 * the close code. Both sides prove the pairing token here, as a peer and its hub do:
 * - the serving host's challenge is answered with the extension's hello, a proof of the token
 *   ("client:socket") and this host's own nonce;
 * - nothing from the hub socket reaches the extension, and nothing of the extension's but that
 *   hello goes there, until the welcome carries proof(token, "server:socket", nonce). Anything
 *   else first (another user's program holding the Windows pipe while no host ran) ends this
 *   host: the extension's port closes and it connects again.
 * The extension proves the serving host by its own nonce, which never reaches the hub socket: the
 * welcome it gets carries proof(token, "server", that nonce) instead, as a welcome on the native
 * port does. This host checked the holder, and it holds the token.
 * After that every message passes through unchanged.
 *
 * A signing oracle, and why that is accepted (#195, ADR 0001's consequences; the #130 review found
 * it not exploitable): before the holder has proved anything, this host answers its challenge with
 * proof(token, "client:socket", challenge), for whatever nonce the holder chose, as a server's
 * join() does on the hub socket. Such a proof counts only on the hub socket, never on the TCP port
 * (the label differs), and while that holder holds the socket no serving host listens there that
 * could be shown it: on macOS and Linux the socket's folder is owner-only, and on Windows the
 * serving host creates the pipe as its first instance, so another user can't add one beside it. A
 * program of the same user could read the token anyway. Nothing else reaches the holder, and
 * nothing of its reaches the extension, until its welcome proves this host's own nonce.
 *
 * relayedBefore: the host relayed before, so the extension may still send answers to
 * requests from then: it may hold one such answer (MAX_FROM_EXTENSION_BYTES) beyond MAX_HELD_BYTES (#195).
 */
function relay(pending: Buffer[], relayedBefore: boolean): Promise<number> {
  return new Promise((resolve) => {
    // At most PRE_WELCOME_MAX_BYTES from the holder until its welcome is proven (#288).
    const { socket: ws, welcomed } = socketTransport({ path: socketPath, maxMessageBytes: MAX_MESSAGE_BYTES }).connect();
    relaySocket = ws;
    const handshake = clientHandshake(config.token, "socket");
    let challenge: string | undefined;
    let proven = false;
    /** The nonce of the extension's hello that went to the holder: the extension checks the welcome by it. */
    let extensionNonce: unknown;
    // The hello also names the extension's origin, which this host checked (#216), so the serving
    // host records which trusted id it is rather than taking it for the sideloaded one.
    // And this host's version, so an older serving host hands over to it (#123 decision 5).
    const prepare = (f: Buffer) => (isHello(f) && challenge ? JSON.stringify({ ...messageOf(f), origin, host: { version: SERVER_VERSION }, ...handshake.answer(challenge) }) : f.toString("utf8"));
    /** Draining for a version switch: the holder's new requests get "try again". */
    let draining = false;
    const drain = async () => {
      draining = true;
      const sleep = () => new Promise((r) => setTimeout(r, 25));
      const serving = () => ws.readyState === WebSocket.OPEN;
      const end = Date.now() + DRAIN_MS;
      while (relayedOpen() && Date.now() < end && serving()) await sleep();
      while (relayedOpen(true) && serving()) await sleep();
      if (!serving()) return;
      // Closed before the exit, so the holder has what was sent (at most a second more).
      const closed = new Promise((r) => (ws.on("close", r), setTimeout(r, 1_000)));
      ws.close(1000, "moving to another build");
      await closed;
    };
    /** A message from the proven holder, for the extension. */
    const toExtension = (text: string) => {
      const request = requestOf(text);
      if (request) {
        const { id, method, deadline } = request;
        if (draining) return ws.send(JSON.stringify({ type: "response", id, ok: false, error: NOT_SENT.switching }));
        const send = method === "requestSend";
        relayed.set(id, { send, end: deadline + (send ? DEFAULT_BRIDGE_OPTIONS.cancelGraceMs : 0) });
      }
      port.send(text);
    };
    // Logged as the serving host's NativePort logs what it receives (the frame as the extension sent it, without the proof).
    const forward = (f: Buffer) => {
      traffic("in", f);
      ws.send(prepare(f));
    };
    const waiting = [...pending];
    let held = waiting.reduce((n, f) => n + f.length, 0); // bytes in `waiting`
    let helloSent = false;
    /** From now on the holder has AUTH_TIMEOUT_MS to send its proven welcome. */
    const awaitWelcome = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => refuse("the hub socket's holder sent no proven welcome in time"), AUTH_TIMEOUT_MS);
    };
    const sendHello = (f: Buffer) => {
      helloSent = true;
      extensionNonce = messageOf(f).nonce;
      forward(f);
      // The welcome must come as soon as the serving host has the hello, as it comes to any client.
      awaitWelcome();
    };
    sink = (f) => {
      if (proven && ws.readyState === WebSocket.OPEN) return forward(f);
      // A hello that comes after the challenge goes on at once; the rest waits for the welcome's proof.
      if (challenge && !helloSent && isHello(f)) return sendHello(f);
      waiting.push(f);
      held += f.length;
      // Not one buffer more for a holder that never proves itself (see MAX_HELD_FRAMES).
      if (waiting.length > MAX_HELD_FRAMES || held > (relayedBefore ? MAX_FROM_EXTENSION_BYTES : 0) + MAX_HELD_BYTES) refuse("the extension sent too much before the hub socket's holder proved itself");
    };
    const refuse = (reason = "the hub socket's holder failed its proof") => {
      log("exit", { reason });
      ws.terminate();
      process.exit(1);
    };
    // A holder that keeps quiet gets no longer than a client gets from the serving host to prove itself.
    let deadline = setTimeout(() => refuse("the hub socket's holder sent no challenge in time"), AUTH_TIMEOUT_MS);
    ws.on("message", (raw: Buffer) => {
      if (proven) return toExtension(raw.toString("utf8"));
      let msg: any;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return refuse();
      }
      if (!challenge) {
        challenge = handshake.challengeOf(msg);
        if (challenge === undefined) return refuse();
        log("relay", { version: SERVER_VERSION });
        // The hello first, alone: the serving host takes nothing else before it. With no hello yet
        // the clock runs from the challenge (an extension that never says hello gets no longer);
        // a hello that comes later restarts it, once (helloSent), so a late hello gives the holder
        // at most two deadlines in all.
        const first = waiting.filter(isHello).at(-1) ?? hello;
        if (first) sendHello(first);
        else awaitWelcome();
        return;
      }
      if (msg?.type !== "welcome" || !handshake.proven(msg)) return refuse();
      proven = true;
      // The holder is the serving host: what it relays to the extension from now on may be large.
      // bridge.ts's once-only warning goes to Chrome's stderr here, not hub.log: log it there too.
      if (!welcomed()) log("error", { what: "lift-failed", reason: "could not lift the hub socket's message limit after the welcome (ws's Receiver has no _maxPayload): messages over 32 KiB will be refused (1009)" });
      clearTimeout(deadline);
      // The welcome on the native port hands over the pairing token (#217), as the serving host's
      // does on its own (the holder's welcome on the hub socket carries none; this one replaces any).
      const { proof: _forThisHost, ...welcome } = msg;
      const forExtension = { ...welcome, ...(typeof extensionNonce === "string" ? { proof: proof(config.token, proofRole("server", "native"), extensionNonce) } : {}), pairing: { token: config.token } };
      port.send(JSON.stringify(forExtension));
      // Relaying: the build on disk still decides when this host makes way (not a newer host: that is the holder's to see).
      current = { idle: () => !relayedOpen(), handOver: drain };
      startSwitch();
      for (const f of waiting.splice(0)) if (!isHello(f)) forward(f);
    });
    ws.on("error", (err: NodeJS.ErrnoException) => {
      // A frame over PRE_WELCOME_MAX_BYTES before the proven welcome (ws closed it with 1009 on its
      // header): no serving host sends that much first, so this holder failed its proof (#288).
      if (!proven && err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") refuse("the hub socket's holder sent too much before proving itself");
    });
    ws.on("close", (code: number) => {
      clearTimeout(deadline);
      relaySocket = undefined;
      current = undefined;
      sink = (f) => queue.push(f);
      resolve(code);
    });
  });
}

// ------------------------------------------------------------------ start

void (async () => {
  let replay: Buffer[] = [];
  for (let attempt = 0; ; attempt++) {
    if (stdinClosed && attempt > 0) {
      log("exit", { reason: "extension disconnected" });
      process.exit(0);
    }
    if (switching) return; // handOver() exits
    if (await becomeHost(replay)) return;
    const code = await relay([...replay, ...queue.splice(0)], attempt > 0);
    // Why the relay ended (#149): what follows (a takeover, relaying again, or an exit) shows the rest.
    log("relay-closed", { code });
    if (switching) return; // handOver() exits
    if (code === 4401 || code === 4409) {
      log("exit", { reason: "refused by the host", code });
      process.exit(1);
    }
    // The serving host went away: take the hub socket over (or relay to the native host that did),
    // with only the hello (and the profile named since, #253) sent again; requests that were on their
    // way there fail at their callers.
    replay = hello ? [hello, ...(profile ? [profile] : [])] : [];
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 250));
  }
})();
