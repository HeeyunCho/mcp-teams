import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { EXTENSION_IDS, isTrustedOrigin, normalizeOrigin, SIDELOADED_ORIGIN, type ExtensionIds } from "./extension.js";
import { FairQueue } from "./fairqueue.js";
import { errorFields, escapeRegExp, logVersion } from "./hubLog.js";

/**
 * Local WebSocket bridge between MCP server processes and the browser extension.
 *
 * Several Claude sessions can each run an mcp-teams server, but only one can
 * own the port. The first one becomes the hub: the extension connects to it (MV3
 * service workers cannot listen), authenticates with the pairing token and answers
 * RPC requests. Later servers become peers: they connect to the hub with the same
 * token and forward their calls through it. If the hub exits, a peer takes over the
 * port and the extension reconnects to it.
 *
 * Only loopback connections are accepted, and never from a web page: browsers always
 * send an Origin header, so connections must come from an extension origin or from
 * a local process (no Origin). Both sides prove they know the pairing token without
 * sending it: the server opens with a challenge, the client (extension or peer) answers
 * with proof(token, "client", challenge) and its own nonce, and the welcome carries
 * proof(token, "server", nonce). So neither a program posing as the extension (any
 * local process can send any Origin) nor one holding the port while no AI app runs
 * gets anything. The extension reads the token from pairing.json, which setup writes
 * into its installed folder.
 *
 * On the native host's hub socket (#123) the proofs carry their own labels, "client:socket" and
 * "server:socket", so a proof made on the TCP port never counts there. Otherwise a program holding
 * the port could pass the pipe's challenge to a server (or the native host) joining what it takes
 * for a hub on the port, and hand the answer to the pipe.
 */

/** Which proof: by whom, and on the hub socket (":socket") or the TCP port. */
export type ProofRole = "client" | "server" | "client:socket" | "server:socket";

/** HMAC-SHA256 of `${role}:${nonce}` with the pairing token, base64url. The extension computes the same (teams.js) for the TCP port. */
export function proof(token: string, role: ProofRole, nonce: string): string {
  return createHmac("sha256", token).update(`${role}:${nonce}`).digest("base64url");
}

/** The proof role for `side` on a connection of kind `via`: its socket label on the hub socket. */
export function proofRole(side: "client" | "server", via: Via): ProofRole {
  return via === "socket" ? `${side}:socket` : side;
}

/** Compares a proof in constant time; false for anything but a string of the same length. */
export function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const newNonce = () => randomBytes(24).toString("base64url");

/**
 * The client's half of the handshake on a connection of kind `via`, shared by a server joining a
 * hub (join), the native host nudging an older TCP hub (nudgeTcpHub) and a relaying host (relay in
 * src/hub.ts): its own nonce, the proof that answers the hub's challenge, and the check that the
 * (peer-)welcome proves that nonce. Each says what it sends around these.
 */
export function clientHandshake(token: string, via: Via) {
  const nonce = newNonce();
  return {
    nonce,
    /** The hub's nonce when `msg` is a challenge; undefined otherwise. */
    challengeOf: (msg: any): string | undefined => (msg?.type === "challenge" && typeof msg.nonce === "string" ? msg.nonce : undefined),
    /** What a hello or peer-hello carries for `challenge`: the proof, and this side's nonce for the welcome to prove. */
    answer: (challenge: string) => ({ proof: proof(token, proofRole("client", via), challenge), nonce }),
    /** Whether a welcome or peer-welcome proves this side's nonce. */
    proven: (msg: any): boolean => sameProof(msg?.proof, proof(token, proofRole("server", via), nonce)),
  };
}

export interface ExtensionInfo {
  version: string;
  browser?: string;
  /** chrome-extension://<id> it connected from (unset for connections without an Origin). */
  origin?: string;
  /** Stays the same for one copy of the extension across reconnects (each copy keeps its own, #253). */
  instance?: string;
  /**
   * The copy's profile value (#253, see docs/extension-ids.md): from hello or a later
   * {type:"profile"}, kept only in a keyed hash's shape (isProfile). None from extensions before #253.
   */
  profile?: string;
  /** What it declared in hello (#115); no features for an extension from before #115. Hubs before #115 send none to peers. */
  capabilities?: Capabilities;
  /**
   * How it reaches the hub (#123): native messaging (to the native host, or relayed by another
   * browser's host on the hub socket) or the WebSocket on the TCP port. Hubs before #123 send none.
   */
  transport?: "native" | "websocket";
}

/**
 * The native host's refusals of an extension on its TCP port (#195): how many since it started,
 * and when the last one was (ISO time). Sent to peers in peer-welcome and ext-state as
 * `refusedOnPort`; peers from before #195 ignore it.
 */
export interface PortRefusals {
  count: number;
  last: string;
}

/** A peer-welcome's or ext-state's refusedOnPort, when it has that shape. */
const portRefusalsOf = (msg: any): PortRefusals | undefined => {
  const r = msg?.refusedOnPort;
  return Number.isInteger(r?.count) && r.count > 0 && typeof r.last === "string" ? { count: r.count, last: r.last } : undefined;
};

/**
 * What one side of the bridge tells the other it can do (#115), in hello, peer-hello, welcome and
 * peer-welcome, so newer behaviour is only used with a side that declares it. Ported from
 * mcp-newoutlook src/bridge.ts (Capabilities, SERVER_FEATURES, featuresOf; commit 693e827).
 */
export interface Capabilities {
  /** Protocol features beyond the original request/response (see SERVER_FEATURES). */
  features: string[];
  /** The largest message this side accepts; null when it didn't say (a side from before #115). */
  maxMessageBytes: number | null;
}

/**
 * Protocol features this server supports, sent in welcome, peer-hello and peer-welcome.
 * - "checksSend": as the hub, it checks the browser it picks for a send (#22).
 * The native host adds "native" and "hostSwitch" (it can hand over to another build,
 * ADR 0001) through NativeHostOptions.features (#123).
 */
export const SERVER_FEATURES: readonly string[] = Object.freeze(["checksSend"]);

/** The string features of a message's capabilities; none for a side too old to send them. */
const featuresOf = (msg: any): string[] =>
  Array.isArray(msg?.capabilities?.features) ? msg.capabilities.features.filter((f: unknown): f is string => typeof f === "string") : [];

/**
 * Whether a hello's or {type:"profile"}'s value has the shape of the extension's keyed hash (#253):
 * HMAC-SHA-256 in base64url without padding, 43 characters. Anything else (an oid or email in clear,
 * a longer string) is left out.
 */
const isProfile = (v: unknown): v is string => typeof v === "string" && /^[\w-]{43}$/.test(v);

/** What a hello or welcome declares; no features (and no known limit) for a side too old to send any. */
function capabilitiesOf(msg: any): Capabilities {
  const max = Number(msg?.capabilities?.maxMessageBytes);
  return { features: featuresOf(msg), maxMessageBytes: Number.isFinite(max) && max > 0 ? max : null };
}

export type BridgeRole = "hub" | "peer" | "none";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** Told the other side to drop it ({type:"cancel"}); its answer still counts for a moment. */
  withdrawn?: boolean;
  /** A send: after it is withdrawn its answer still counts for cancelGraceMs (the user may have clicked). */
  grace?: boolean;
  /** Hub: the extension connection the request went to. */
  socket?: BridgeSocket;
  /** Hub: the turn a queued call holds, given back while it waits out a throttle. */
  turn?: Turn;
  /** A requestSend: it may have a confirmation window open, which a version switch never closes (#123). */
  window?: boolean;
}

/** Hub: a queued call's turn on an extension. */
interface Turn {
  queue: FairQueue<BridgeSocket | null>;
  session: BridgeSocket | null;
  /** When the call stops waiting (its time limit or deadline). */
  end: number;
  held: boolean;
  /** While it waits for its turn back: leaves that line. */
  rejoin?: AbortController;
  /** The call is over: a turn handed to it now goes straight back. */
  done?: boolean;
  /**
   * The id of a request withdrawn because its peer went away, which the extension may still be
   * running: its turn is kept until the extension answers it or its time limit is up (#35).
   */
  stillRunning?: string;
}

/** Hub: why a peer's calls are aborted when it goes away (closed, dropped for a missed ping, or too slow). */
const PEER_GONE = Symbol("peer gone");

/** Any extension's origin, trusted or not: what the TCP port lets connect (an extension or no Origin). */
const ANY_EXTENSION_ORIGIN = /^(chrome-extension|extension):\/\/[a-z0-9]+$/i;
/**
 * Largest message accepted on the bridge (#169): 64 MiB, every connection's WebSocket maxPayload
 * (once it is welcomed, PRE_WELCOME_MAX_BYTES before: #285 on the hub, #288 on a peer and a
 * relaying host) and what welcome,
 * peer-hello and the extension's hello declare (extension/features.js). Teams has no attachment
 * path, so the largest answer is a read_messages page: at most 200 entries (limit), but a channel
 * page keeps the replies to its posts, up to the 399 messages fetchMessagePages can stop at, each
 * cut to max_length (up to 100,000). A Teams message holds about 28,000
 * characters (Teams' cap, not this code's: without it, 399 texts cut at 100,000 could reach 114 MiB);
 * all 399 that long in Korean (3 UTF-8 bytes each) and max_length 100,000 is 32.0 MiB of JSON, so
 * 64 MiB leaves twice that worst case. A chat page at those settings is 16 MB, at the
 * defaults (limit 30, max_length 4,000) about 1 MB at most; read_transcript is at most 200,000
 * characters (0.6 MB). It is also Chrome's cap on the native connection (NATIVE_MAX_MESSAGE_BYTES),
 * so both transports take the same. An answer over it fails that one call with a short error
 * (#193), and the 256 MB that came over from the Outlook port's base64 attachments is gone.
 */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
/**
 * Largest message a connection to the hub may send before it is welcomed (#285): until it proves
 * the pairing token, anything local can connect, and it needs only its hello or peer-hello (which
 * carries the challenge's answer). The real extension's hello is about 350 bytes (with a profile;
 * a relaying native host adds its origin, proof and nonce, about 150 more), a server's peer-hello
 * about 220; test/integration/preWelcomeLimit.test.ts keeps both under a sixteenth of this. Old
 * extensions and servers send fewer fields, so they fit too.
 *
 * Also the largest message a peer, or a relaying native host, takes from the hub before the hub's
 * welcome or peer-welcome proved the token (#288): until then whatever holds the port or the hub
 * socket may not be a hub. A hub sends only its challenge (under 100 bytes) and then that welcome,
 * nothing else to a connection it hasn't welcomed (ext-state and responses go to welcomed peers
 * only, and hubs since 0.2.1 do the same); a relaying host ends at anything else. The welcome is
 * about 180 bytes; the peer-welcome lists the connected browsers, about 740 bytes with one and
 * 240 more per browser (2.4 KB with eight), so 32 KiB holds over 100 browser profiles. Older hubs'
 * welcomes have fewer fields. preWelcomeLimit.test.ts keeps these under a sixteenth of it (a
 * quarter with eight browsers).
 */
export const PRE_WELCOME_MAX_BYTES = 32 * 1024;

/**
 * The middle of the quick retry after an ex-hub refused this server's peer-hello with 1012 (150-450
 * ms with the role=none retry's ±50% jitter): a hand-over ends in well under a second. Each further 1012
 * in a row doubles it, up to retryMaxMs (#242).
 */
const HUB_RESTART_MS = 300;

/** Sizes and timings of the bridge. Tests shorten them; the server uses the defaults. */
export interface BridgeTimings {
  /** Largest message accepted on the bridge. */
  maxMessageBytes?: number;
  /** How often the hub pings each extension (also keeps the MV3 service worker alive) and each peer. */
  keepAliveMs?: number;
  /**
   * How long a server that is neither hub nor peer first waits before trying again. The wait
   * doubles after each failed attempt up to retryMaxMs, with ±50% jitter, and starts again from
   * this once the server is hub or peer: a dozen servers facing a port held by something else
   * don't hit it several times a second in lockstep.
   */
  retryMs?: number;
  /** The longest wait between those attempts (before jitter). */
  retryMaxMs?: number;
  /** How long joining an existing hub may take. */
  joinTimeoutMs?: number;
  /** How long a new connection has to prove the token. */
  authTimeoutMs?: number;
  /** How long the hub trusts what it learned about which browser has Teams signed in. */
  pickStatusTimeoutMs?: number;
  /** A hub handing over to a newer server waits this long for its own calls to finish. */
  stepDownMaxWaitMs?: number;
  /** After a call is withdrawn (timeout or cancel), how long its answer still counts. */
  cancelGraceMs?: number;
  /**
   * Hub: a peer with more than this waiting in its send buffer at two keep-alive ticks in a row
   * isn't reading its answers and is closed (1013); over 4x this, at once.
   */
  maxPeerBufferedBytes?: number;
  /**
   * Hub: calls that run at once on each extension; the rest wait their turn, shared fairly
   * between sessions (the hub's own calls are one session, each peer another; see FairQueue).
   */
  maxConcurrentCalls?: number;
  /** A server on TCP with a hubSocket: how often it checks the hub socket for the native host (watchHost). */
  hubPollMs?: number;
  /** The native host: how often it tries again to get the TCP port while another server holds it (#123 decision 7). */
  tcpRetryMs?: number;
}

/**
 * Where a bridge meets the native host (#123, ADR 0001). None of these set: TCP only, as before.
 * Ported from mcp-newoutlook src/bridge.ts BridgeOptions (listenPath, hubSocket, socketNeedsToken,
 * features, onExtensionsChange; commit eb9d32f).
 */
export interface NativeHostOptions {
  /**
   * A server whose config enables the native host: the host's hub socket. start() joins the host
   * there first, and otherwise runs the TCP logic as before; a server on TCP then checks the
   * socket every hubPollMs and moves to the host once the host has the extension (watchHost).
   */
  hubSocket?: string;
  /**
   * The native host (dist/hub.js): the hub on this hub socket (Unix socket path or Windows named
   * pipe), with the extension's native port attached (attachExtension). It also listens on the TCP
   * port, for peers only (ADR decision 4): servers from before the host know only the port. It
   * never joins another hub and never hands over to a newer server.
   */
  hostSocket?: string;
  /** Peers on the hub socket must prove the pairing token (default: on Windows, see socketNeedsProof in native.ts). */
  socketNeedsProof?: boolean;
  /** Protocol features declared besides SERVER_FEATURES (the host: "native"). */
  features?: string[];
  /** Called whenever the connected extensions change (the host's linger timer). */
  onExtensionsChange?: (extensions: ExtensionInfo[]) => void;
  /** Metadata about the hub's connections, for the host's hub.log: never message text. */
  onEvent?: (event: string, fields?: Record<string, string | number | undefined>) => void;
}

type Timings = Required<BridgeTimings>;

/** Metadata about the bridge's state for a server's server.log (#143): never message text. */
export type DiagnoseEvent = (event: string, fields?: Record<string, string | number | undefined>) => void;

/** Sizes and timings, where it meets the native host, and where it reports its changes. */
export interface BridgeOptions extends BridgeTimings, NativeHostOptions {
  /**
   * Told of role changes ("role": role, via, hub), the hand-over to a newer server ("handover": to),
   * the connected extensions ("extensions": count, transport), an extension's close
   * ("extension-closed": code, transport) and the hub's, for a peer ("hub-closed": code).
   */
  diagnose?: DiagnoseEvent;
  /** The jitter source for the role=none retry, in [0, 1) (default Math.random; tests pin it). */
  random?: () => number;
  /**
   * The extension ids this hub treats as ours (#216): default EXTENSION_IDS (src/extension.ts).
   * Tests pass a list with a second, fictional id; the server never sets it.
   */
  trustedExtensionIds?: ExtensionIds;
}

/** After the native host's connection closes, how long start() keeps looking for its successor on the hub socket before taking the TCP port (#381). */
const HOST_RETURN_MS = 2_000;
const HOST_RETURN_POLL_MS = 100;

export const DEFAULT_BRIDGE_OPTIONS: Readonly<Timings> = Object.freeze({
  maxMessageBytes: MAX_MESSAGE_BYTES,
  keepAliveMs: 20_000,
  retryMs: 2_000,
  retryMaxMs: 30_000,
  joinTimeoutMs: 3_000,
  authTimeoutMs: 5_000,
  pickStatusTimeoutMs: 3_000,
  stepDownMaxWaitMs: 5 * 60_000,
  cancelGraceMs: 2_000,
  maxPeerBufferedBytes: 64 * 1024 * 1024,
  maxConcurrentCalls: 4,
  hubPollMs: 5_000,
  tcpRetryMs: 5_000,
});

/**
 * Calls that never wait for a turn: the connection's own (status, reload) answer at once, and a
 * send waits for the user's click (up to minutes), so it must not hold a turn others wait for.
 */
const UNQUEUED = new Set(["status", "reload", "reloadAll", "requestSend"]);
/** The calls an extension below MIN_EXTENSION still gets (#219): enough to see it and update it. */
const BELOW_FLOOR_ALLOWED = new Set(["status", "reload", "reloadAll"]);
/** Calls the extension fails without a Teams tab open (requireTeamsTab in extension/background.js). */
const NEEDS_TEAMS_TAB = new Set(["listTeams", "listChats", "listMeetings", "sendToSelf"]);
/** Calls that post: a late answer still counts for cancelGraceMs (see withdraw), so a post that went out is reported. */
const POSTS = new Set(["requestSend", "sendToSelf"]);

/**
 * The protocol features of the extension that the server checks before relying on them (#219),
 * each with the first version that had it: an extension that declares no features (every one up
 * to 0.3.79) is taken to have those its version had. The extension's CAPABILITIES
 * (extension/features.js) must list each; a new request method, or a changed request or response
 * shape, gets one here in the same change.
 * - "cancelSend": closes a send's confirmation window on {type:"cancel"} (#22). Sends need it.
 * - "sizeCheck": answers a reply too large for its connection with a short error instead (#193).
 * - "sendToSelf": the sendToSelf method (send_to_self, #311), which posts only to notes to self.
 */
export const EXTENSION_FEATURES: Readonly<Record<string, string>> = Object.freeze({ cancelSend: "0.2.13", sizeCheck: "0.3.78", sendToSelf: "1.3.0" });

/** Request methods that only an extension declaring the feature has (ADR 0003): the hub never sends them to one without it. */
const METHOD_FEATURES: Readonly<Record<string, { feature: string; tool: string }>> = Object.freeze({
  sendToSelf: { feature: "sendToSelf", tool: "send_to_self" },
});

/** The oldest extension that closes a send's confirmation window, for one that declares no features. */
export const MIN_SEND_EXTENSION = EXTENSION_FEATURES.cancelSend;

/**
 * The oldest extension the hub serves (#219); today the first one released, so every released
 * extension is served. The extension has its own version line (1.0.0 on), so this is the one
 * version floor: what an extension can do beyond it is decided by the features it declares. Raise
 * it only to drop an extension the server can no longer work with at all. One below it (a readable
 * version) is accepted, so get_version can say what to do, but gets no calls but status and reload.
 */
export const MIN_EXTENSION = "0.1.0";

/**
 * True for a version the bridge can compare: exactly three dot-separated whole numbers (x.y.z,
 * as every mcp-teams release and extension has). Chrome allows a manifest version of 1 to 4 parts
 * ("1", "1.2", "1.2.3.4"): those, and anything else (a dev build's "dev", "1.2.3-beta"), are
 * unreadable, so isNewer never counts them newer or older and they have no features by version.
 */
export const isReadableVersion = (v: unknown): v is string => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v);

type Declaring = Pick<ExtensionInfo, "version" | "capabilities">;

/**
 * What an extension can do: the features it declares, or, when it declares none (one from before
 * #219), the ones its version had. An unreadable version has none.
 */
export function featuresOfExtension(e: Declaring | undefined): string[] {
  const declared = e?.capabilities?.features ?? [];
  if (declared.length) return declared;
  const version = e?.version;
  return isReadableVersion(version) ? Object.keys(EXTENSION_FEATURES).filter((f) => !isNewer(EXTENSION_FEATURES[f], version)) : [];
}

/** The checked features (EXTENSION_FEATURES) an extension lacks. */
export const missingFeatures = (e: Declaring): string[] => {
  const has = featuresOfExtension(e);
  return Object.keys(EXTENSION_FEATURES).filter((f) => !has.includes(f));
};

/** False for an extension whose readable version is below MIN_EXTENSION; an unreadable one (a dev build) is served. */
export const extensionSupported = (e: Pick<ExtensionInfo, "version">): boolean => !isNewer(MIN_EXTENSION, e.version);

/** The browser an extension runs in (ExtensionInfo.browser) for a message, or "browser" when it didn't say. */
const browserName = (browser: unknown) => (typeof browser === "string" && browser.trim() ? browser.trim() : "browser");

/** What to do about an old extension, for a copy mcp-teams installed and for a web store copy. */
const UPDATE_EXTENSION =
  "Update the extension: a copy mcp-teams installed updates with reload_extension (it loads the version mcp-teams put in its folder; run `npx -y mcp-teams@latest setup` if it was loaded from another folder), and one from the Chrome Web Store or Edge Add-ons updates from the store (chrome://extensions, Update).";

/**
 * What a call fails with when it was never sent (it waited for a turn, or was refused before it
 * reached the extension): nothing reached Teams, so none of these is a lost call (isLostCall is
 * false for each).
 */
export const NOT_SENT = Object.freeze({
  cancelled: "Cancelled while it waited for its turn; it was not sent.",
  waitedOut: (running: number) =>
    `Busy: this call waited its whole time limit for a turn (${running} calls at once run on the Teams tab, shared between AI sessions) and was not sent; try again shortly.`,
  /**
   * The connection the call was to go out on was gone before it was sent: the browser extension's
   * (closed or replaced) or a peer's to its hub, or the hub restarted or shut down (dropTurns, #172's
   * checks). #188: worded so it is true for each.
   */
  gone: "The connection this call was to go out on (to the browser extension, or to the mcp-teams hub) closed or restarted before it was sent; it was not sent. Try again.",
  /**
   * A call that came while the hub drains before it closes (#112), or one a peer still had on its
   * way to a hub that said it had answered everything it accepted (its {type:"drained"} note).
   */
  hubClosing: "The mcp-teams hub is closing (the AI session that ran it ended); this call was not sent. Try again in a few seconds.",
  /** A call that reaches the native host while it drains to move to a new version (#123). */
  switching: "mcp-teams is moving to a new version; this call was not sent. Try again in a few seconds.",
  /**
   * A send on an extension that can't close its confirmation window when the send is withdrawn.
   * `browser`: the one it runs in (ExtensionInfo.browser), named when the extension said it.
   */
  extensionTooOld: (version: unknown, browser?: unknown) =>
    `Nothing was sent: the ${browserName(browser)} extension (${String(version)}) doesn't declare cancelSend (for one that declares no features: it is older than ${MIN_SEND_EXTENSION}), so it can't close its confirmation window when the AI stops waiting, and a late click could still post. ${UPDATE_EXTENSION} Then send again.`,
  /**
   * A method the extension doesn't declare (METHOD_FEATURES): it would fail as unknown, or, worse,
   * an older extension could answer it some other way. Nothing reached it. `tool`: the tool that
   * needs it (runCall always names one; the default keeps every reason callable with one argument).
   */
  extensionLacks: (version: unknown, browser?: unknown, tool = "this call") =>
    `Nothing was sent: the ${browserName(browser)} extension (${String(version)}) is too old for ${tool}. ${UPDATE_EXTENSION} Then try again.`,
  /** Any call but status and reload, on an extension below MIN_EXTENSION (#219). */
  extensionUnsupported: (version: unknown) => `Nothing was sent: ${unsupportedExtension(version)}`,
});

/** Why an extension below MIN_EXTENSION gets no calls, and what to do (get_version's hint, #219). */
export function unsupportedExtension(version: unknown): string {
  return `the browser extension (${String(version)}) is older than ${MIN_EXTENSION}, the oldest mcp-teams works with. ${UPDATE_EXTENSION}`;
}

/** True when an extension has `feature` (see featuresOfExtension). */
const hasFeature = (e: Declaring | undefined, feature: string): boolean => featuresOfExtension(e).includes(feature);

/** True when an extension closes its confirmation window on a cancel: it has cancelSend. */
export function closesSendWindow(e: Declaring | undefined): boolean {
  return hasFeature(e, "cancelSend");
}

/**
 * The extension to name when a call is refused for lacking `feature`: of those that lack it, one
 * whose version can't be read, else the oldest (the first of equals). Undefined when there are none.
 */
function oldestLacking(extensions: ExtensionInfo[], feature: string): ExtensionInfo | undefined {
  const tooOld = extensions.filter((e) => !hasFeature(e, feature));
  const unreadable = tooOld.find((e) => !isReadableVersion(e.version));
  if (unreadable) return unreadable;
  let oldest: ExtensionInfo | undefined;
  for (const e of tooOld) if (!oldest || isNewer(oldest.version, e.version)) oldest = e;
  return oldest;
}

/**
 * How long a hub whose AI session ended (its stdin closed) keeps serving the calls in flight before
 * it closes (#112). Ported from mcp-newoutlook src/bridge.ts DRAIN_MAX_WAIT_MS (PR #108 there, #68b).
 * The AI app may kill the process soon after, so this stays short, and is not made longer for a
 * send waiting for the user's click: that one is withdrawn at the end, as on any close.
 */
export const DRAIN_MAX_WAIT_MS = 5_000;

/**
 * A peer's watchdog never waits less for its hub's ping: a busy machine runs timers late. The
 * extension's watchdog has the same floor, MIN_HEARTBEAT_TIMEOUT_MS in extension/background.js
 * (the extension is plain JS and shares no module with the server); keep the two equal
 * (test/integration/watchdog.test.ts checks it). Exported for that test.
 */
export const MIN_HUB_SILENCE_MS = 2_000;

/**
 * A liveness check (the hub's ticks, a peer's watchdog) that runs later than this fraction of
 * its own wait after it was due (a tick: one period; the watchdog: its whole wait) finds its
 * process stalled (a busy machine, a long GC or parse, a suspend).
 * Overdue timers run before the I/O that arrived meanwhile is read, so a verdict taken then
 * would blame the other side for a ping or pong waiting unread: the check skips its verdict.
 * At most once in a row, so on a loop that runs late all the time a frozen peer, extension or
 * hub is still dropped, at the second late check.
 */
const STALL_SLACK = 0.5;

/** Whether a check that waited `waitMs` and was due at `due` ran late (see STALL_SLACK). */
function ranLate(due: number, waitMs: number): boolean {
  return Date.now() - due > waitMs * STALL_SLACK;
}

/**
 * For a check every `periodMs` (setInterval): call the result at each tick; true when this
 * tick ran late and the one before didn't skip, so this one skips its verdicts.
 */
function lateTicks(periodMs: number): () => boolean {
  let lastTickAt = Date.now();
  let skipped = false;
  return () => {
    const due = lastTickAt + periodMs;
    lastTickAt = Date.now();
    skipped = !skipped && ranLate(due, periodMs);
    return skipped;
  };
}

/** Hub: a peer with more than this many times maxPeerBufferedBytes waiting is closed at once. */
const PEER_BUFFER_HARD_CAP = 4;

/**
 * What a call or a background status read fails with before anything was sent because there is
 * no extension to ask (or, notHub, this server can't read in the background). server.log tells
 * these apart by their start (#153), so a message may grow but must keep starting with these.
 */
export const NOT_READ = Object.freeze({
  notHub: "not the hub",
  notConnected: "Browser extension is not connected.",
  connecting: "Connecting to the mcp-teams bridge; try again in a few seconds.",
});

/**
 * What a call fails with when the bridge lost it after sending it, so its outcome is unknown (a
 * send may have been posted). A hub relays them to its peers word for word. src/tools.ts tells
 * the AI to check before sending again on exactly these (isLostCall), so add any new one here.
 */
export const LOST_CALL = Object.freeze({
  timedOut: (method: string) => `Extension call '${method}' timed out`,
  withdrawn: "Cancelled: the request was withdrawn.",
  disconnected: "Browser extension disconnected",
  reconnected: "Browser extension reconnected; try again.",
  hubRestarted: "The mcp-teams hub restarted; try again in a few seconds.",
  hubSilent: "The mcp-teams hub stopped responding; try again in a few seconds.",
  updated: "mcp-teams was updated; try again in a few seconds.",
  shuttingDown: "mcp-teams is shutting down",
  serverError: (detail: string) => `bridge server error: ${detail}`,
  socketError: (detail: string) => `Bridge connection error: ${detail}`,
  // A number of MB, or the pattern builder's placeholder (LOST_CALL_PATTERNS).
  tooLarge: (limitMb: number | string) => `The response was too large (over ${limitMb} MB) and was dropped. The connection is re-established automatically.`,
});

/**
 * What a peer's call fails with when its answer is larger than the peer declared it takes (#193):
 * the hub sends this instead, which fails only that call, where the answer itself would error out
 * the peer's connection and fail every call on it. Worded as the extension's (extension/sizes.js).
 */
export const TOO_LARGE_FOR_SESSION = (detail: string) =>
  `The answer was too large to pass on to this session (${detail}). Nothing else was affected. Ask for less at once (fewer messages, a shorter range), or open it in Teams.`;

const formatSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
/** `text`'s UTF-8 size, or its length when even 3 bytes a character stay within `max` (no need to count). */
const utf8Bytes = (text: string, max: number) => (text.length * 3 <= max ? text.length : Buffer.byteLength(text, "utf8"));

// Each LOST_CALL message as a pattern: its text, with anything in the place of a value.
const SLOT = "\u0000";
const LOST_CALL_PATTERNS = Object.values(LOST_CALL).map((m) => {
  const text = typeof m === "string" ? m : m(SLOT);
  return new RegExp(`^${text.split(SLOT).map(escapeRegExp).join(".*")}`, "s");
});

/** True when `message` is one of LOST_CALL's: the call was sent, and its outcome is unknown. */
export function isLostCall(message: string): boolean {
  return LOST_CALL_PATTERNS.some((p) => p.test(message));
}

const cancelledError = () => new Error(LOST_CALL.withdrawn);

/** True when version a is newer than b; a version isReadableVersion refuses never counts as newer or older. */
export function isNewer(a: unknown, b: unknown): boolean {
  const parse = (v: unknown) => (isReadableVersion(v) ? v.split(".").map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// ------------------------------------------------------------------ transport

/**
 * One connection of the bridge: an extension or a peer (seen by the hub), or the hub (seen by a
 * peer). Shaped like a ws WebSocket, which is the only transport so far; a native-messaging port
 * or a hub socket (ADR 0001, #123) is wrapped to this shape. Ported from mcp-newoutlook
 * src/bridge.ts BridgeSocket (commit 7ef8ac9), without its binary sends (Teams has no binary path).
 *
 * Events, as the ws WebSocket emits them: "message" (one whole message: Buffer or string),
 * "close" (code), "error" (err; the connection closes afterwards), "ping" (the other side's
 * heartbeat, which a peer watches) and "pong" (the answer to ping()).
 */
export interface BridgeSocket {
  /** OPEN while messages can be sent. */
  readonly readyState: number;
  /** Bytes sent but not written out yet. */
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Drops the connection at once. */
  terminate(): void;
  ping(): void;
  on(event: string, listener: (...args: any[]) => void): this;
}

/** BridgeSocket.readyState of an open connection (as WebSocket.OPEN). */
export const OPEN = WebSocket.OPEN;

/**
 * Where a connection came from (#123): the TCP port, the native host's hub socket, or the
 * extension's native-messaging port. The hub decides on it who must prove the token, and that an
 * extension on the native host's TCP port is refused.
 */
export type Via = "tcp" | "socket" | "native";

/**
 * The reasons the hub closes a connection with before accepting it, or a peer that is too slow
 * (#156). server.log's handshake-closed names the one the hub refused a connection with, or
 * "other" when the hub didn't refuse it (the client closed first): what a client sends is never logged.
 * serverLog checks the reason against this set. "not now" and "too slow" close connections that
 * were already accepted, so they never reach a handshake-closed line.
 */
export const CLOSE_REASONS: ReadonlySet<string> = new Set([
  "auth timeout",
  "bad token",
  "not now",
  "another copy of the extension is connected",
  "extension update required",
  "extensions connect to the native host by native messaging",
  "too slow",
]);

/** Where a hub listens, once it listens. */
export interface BridgeListener {
  /** The TCP port it got (the free one, when asked for port 0); none for a listener without a port. */
  readonly port?: number;
  /** Stops listening; resolves once it has stopped. */
  close(): Promise<void>;
}

/** What a listener tells the hub. */
export interface ListenHandlers {
  /**
   * A new connection, not yet authenticated. `via`: the kind of listener that took it. `origin`:
   * the Origin it sent (none: a local process). `port`: the TCP port it connected from, for
   * server.log (none on a local socket). `welcomed`: the hub calls it once the connection proved
   * the token, which lifts its limit from PRE_WELCOME_MAX_BYTES to the bridge's own (#285).
   */
  connection(conn: BridgeSocket, from: { via: Via; origin?: string; port?: number; welcomed?: () => boolean }): void;
  /** The listener failed after it started listening. */
  error(err: Error): void;
}

/**
 * Every bridge WebSocket starts at PRE_WELCOME_MAX_BYTES (its maxPayload), and this lifts one to
 * `maxMessageBytes` once it is welcomed: on the hub, a connection that proved the token (#285); on
 * a peer or a relaying native host, the hub's connection once its welcome or peer-welcome proved
 * the token (#288). ws enforces maxPayload in each connection's Receiver, a server's and a
 * client's alike (a client passes its option to the same Receiver: ws 8.22.0, lib/websocket.js:1048
 * in initAsClient, and lib/websocket.js:234 in setSocket), as soon as a frame's header declares its
 * length (lib/receiver.js:441, haveLength), and then stops reading the socket and closes with 1009
 * (lib/websocket.js:1215, receiverOnError), so an oversized frame is never buffered. A check in
 * the "message" handler would come only after ws had buffered the whole message, and counting the
 * socket's bytes ourselves would still let ws buffer them. Frames are read in order and the
 * hello's (or welcome's) "message" event runs before the next frame's header is read (ws's
 * allowSynchronousEvents, on by default for servers and clients), so the lift is in place for
 * whatever follows it. ws takes maxPayload per server or client, not per connection, so lifting it
 * means setting the Receiver's `_maxPayload`: private API, which is why the small limit is the
 * (public) option and only the lift is private. If a ws upgrade renames it, the lift does nothing
 * and messages over 32 KiB fail after the welcome too (closed with 1009): loud, never a silent
 * 64 MiB before it, and logged once to stderr (a server's server.log; a native host's stderr is
 * Chrome's, not hub.log).
 * test/integration/preWelcomeLimit.test.ts catches it on the locked ws (a 300 KB message after the
 * welcome, both ways, on both transports). permessage-deflate keeps its own maxPayload from the
 * options, which this doesn't lift: the servers leave it off (ws's default), so no hub ever
 * accepts a client's offer of it; turning it on needs the same lift.
 */
function liftOnWelcome(ws: WebSocket, maxMessageBytes: number): () => boolean {
  return () => {
    const receiver = (ws as unknown as { _receiver?: { _maxPayload?: unknown } })._receiver;
    if (receiver && typeof receiver._maxPayload === "number") {
      receiver._maxPayload = maxMessageBytes;
      return true;
    }
    if (!liftFailedLogged) {
      // npx installs take the newest ws 8.x, not the lock's: say why large messages fail (once).
      liftFailedLogged = true;
      console.error("[mcp-teams] could not lift a connection's message limit after its welcome (ws's Receiver has no _maxPayload): messages over 32 KiB will be refused (1009). Please report this with your ws version.");
    }
    return false;
  };
}
let liftFailedLogged = false;

/** How a bridge listens as the hub and connects as a peer. */
export interface BridgeTransport {
  /** "tcp": the WebSocket on the port; "socket": the native host's hub socket. */
  readonly kind: "tcp" | "socket";
  /** Starts listening. Rejects with the listen error, whose code is EADDRINUSE when another server holds the address. */
  listen(handlers: ListenHandlers): Promise<BridgeListener>;
  /**
   * Connects to the hub listening there. The connection takes at most PRE_WELCOME_MAX_BYTES until
   * the caller calls `welcomed`, once the hub's welcome or peer-welcome proved the token (#288).
   */
  connect(): { socket: BridgeSocket; welcomed: () => boolean };
}

/** A client WebSocket of the bridge: small until `welcomed` (see liftOnWelcome). */
function connectSmall(address: string, maxMessageBytes: number, options: WebSocket.ClientOptions = {}) {
  const socket = new WebSocket(address, { ...options, maxPayload: Math.min(PRE_WELCOME_MAX_BYTES, maxMessageBytes) });
  return { socket, welcomed: liftOnWelcome(socket, maxMessageBytes) };
}

/**
 * The bridge's WebSocket on 127.0.0.1:`port`. Only loopback, and never from a web page: browsers
 * always send an Origin header, so a connection must come from an extension origin or from a
 * local process (no Origin).
 */
export function webSocketTransport({ port, maxMessageBytes }: { port: number; maxMessageBytes: number }): BridgeTransport {
  return {
    kind: "tcp",
    listen: (handlers) =>
      new Promise((resolve, reject) => {
        const wss = new WebSocketServer({
          host: "127.0.0.1",
          port,
          maxPayload: Math.min(PRE_WELCOME_MAX_BYTES, maxMessageBytes),
          verifyClient: ({ origin }: { origin?: string; req: IncomingMessage }) => !origin || ANY_EXTENSION_ORIGIN.test(origin),
        });
        let listening = false;
        wss.once("listening", () => {
          listening = true;
          resolve({
            port: (wss.address() as { port: number }).port,
            close: () => new Promise<void>((r) => wss.close(() => r())),
          });
        });
        wss.on("error", (err: NodeJS.ErrnoException) => {
          if (listening) return handlers.error(err);
          wss.close();
          reject(err);
        });
        wss.on("connection", (ws, req) => handlers.connection(ws, { via: "tcp", origin: req.headers.origin, port: req.socket.remotePort, welcomed: liftOnWelcome(ws, maxMessageBytes) }));
      }),
    connect: () => connectSmall(`ws://127.0.0.1:${port}`, maxMessageBytes),
  };
}

/** True when something accepts connections on a local socket path. */
function socketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path);
    const done = (alive: boolean) => (s.destroy(), resolve(alive));
    s.setTimeout(1_000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/**
 * The native host's hub socket (#123): the same WebSocket protocol on a local socket, a Unix socket
 * file or a Windows named pipe. On macOS and Linux the socket is 0600 in a 0700 folder, and a
 * socket file that a crashed host left (nobody listens on it) is replaced. Only local processes
 * connect: any Origin header (a browser page) is refused. Ported from mcp-newoutlook src/bridge.ts
 * listenOnPath, socketAlive and join({ path }) (commit eb9d32f).
 */
export function socketTransport({ path, maxMessageBytes }: { path: string; maxMessageBytes: number }): BridgeTransport {
  const unix = process.platform !== "win32";
  const listen = (handlers: ListenHandlers, retried: boolean): Promise<BridgeListener> => {
    if (unix) {
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        chmodSync(dirname(path), 0o700);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return new Promise((resolve, reject) => {
      const server = createHttpServer((_req, res) => res.writeHead(426).end());
      const wss = new WebSocketServer({
        server,
        maxPayload: Math.min(PRE_WELCOME_MAX_BYTES, maxMessageBytes),
        verifyClient: ({ origin }: { origin?: string; req: IncomingMessage }) => !origin,
      });
      let listening = false;
      server.once("listening", () => {
        listening = true;
        try {
          if (unix) chmodSync(path, 0o600);
        } catch {
          // gone again already; the folder is owner-only either way
        }
        const closeWss = () => new Promise<void>((r) => wss.close(() => r()));
        const closeServer = () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          });
        resolve({ close: () => closeWss().then(closeServer) });
      });
      server.on("error", async (err: NodeJS.ErrnoException) => {
        if (listening) return handlers.error(err);
        wss.close();
        server.close();
        if (err.code === "EADDRINUSE" && unix && !retried && !(await socketAlive(path))) {
          // A socket file nobody listens on (a host that crashed): take it over.
          try {
            unlinkSync(path);
          } catch {
            // another host was quicker
          }
          return listen(handlers, true).then(resolve, reject);
        }
        reject(err);
      });
      wss.on("error", () => {}); // the server's own errors come through `server`
      wss.on("connection", (ws, req) => handlers.connection(ws, { via: "socket", origin: req.headers.origin, welcomed: liftOnWelcome(ws, maxMessageBytes) }));
      server.listen(path);
    });
  };
  return {
    kind: "socket",
    listen: (handlers) => listen(handlers, false),
    connect: () => connectSmall("ws://localhost/", maxMessageBytes, { createConnection: () => connect(path) }),
  };
}

function describeSocketError(err: NodeJS.ErrnoException, limit: number): string {
  return err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? LOST_CALL.tooLarge(Math.round(limit / 1024 / 1024)) : LOST_CALL.socketError(err.message);
}

export class ExtensionBridge {
  private currentRole: BridgeRole = "none";
  /** hub, peer, or none (between the two). A change is reported to `diagnose`. */
  get role(): BridgeRole {
    return this.currentRole;
  }
  set role(role: BridgeRole) {
    if (role === this.currentRole) return;
    this.currentRole = role;
    const via = role === "none" ? undefined : this.isHost || (role === "peer" && this.hubOnSocket) ? "socket" : "tcp";
    this.report("role", { role, via, hub: role === "peer" ? logVersion(this.hubVersion) : undefined });
  }
  /** The extension calls go to (with several browsers: the preferred one). */
  extension?: ExtensionInfo;
  /** Every connected extension, one per browser profile. */
  extensions: ExtensionInfo[] = [];
  listenError?: string;
  /** Peer only: version of the hub server it forwards through. */
  hubVersion?: string;
  /** Peer only: what that hub declared in peer-welcome (#115); no features for a hub from before #115. */
  hubCapabilities?: Capabilities;
  /**
   * The native host refusing an extension on its TCP port (4403, #123 decision 9, #195): how many
   * times since it started, and when last (ISO). The host's own count; a peer's is its hub's, from
   * peer-welcome and ext-state. Undefined before any refusal, and on a hub that isn't the host.
   */
  get refusedOnPort(): PortRefusals | undefined {
    return this.role === "peer" ? this.hubRefusals : this.isHost ? this.refusals : undefined;
  }
  private refusals?: PortRefusals; // the native host: its own
  private hubRefusals?: PortRefusals; // peer: its hub's
  /**
   * Peer only: whether that hub checks the browser it picks for a send (#22); hubs before it don't.
   * Its "checksSend" feature, or the bare checksSend: true of hubs before #115.
   */
  hubChecksSend = false;

  /** Hub: where extensions and peers connect; the native host has its hub socket and its TCP listener (#123). */
  private listeners: BridgeListener[] = [];
  private tcpListener?: BridgeListener; // the native host: its TCP listener, for peers only
  private tcpRetry?: NodeJS.Timeout; // the native host: its next try for the TCP port
  private nudging?: BridgeSocket; // the native host: its connection to an older TCP hub, which hands over to it
  private hostGoneAt?: number; // peer: performance.now() when the native host's connection closed (monotonic: a wall clock that steps back must not extend the wait), for start() to wait for its successor (#381)
  private hubOnSocket = false; // peer: the hub is the native host, reached on its hub socket
  private hostWatch?: NodeJS.Timeout; // a server on TCP with a hubSocket: checks it for the host
  private checkingHost = false;
  private sockets = new Map<BridgeSocket, ExtensionInfo>(); // hub: the extensions
  private relayVersions = new WeakMap<BridgeSocket, string>(); // the native host: what each relaying host runs (#123)
  private preferred?: BridgeSocket; // hub: the extension that last answered a call
  private hub?: BridgeSocket; // peer: the hub
  private peers = new Set<BridgeSocket>();
  private handshaking = new Set<BridgeSocket>(); // hub: connections that haven't said hello yet (#230)
  private peerCalls = new Map<BridgeSocket, Map<string, AbortController>>(); // hub: each peer's calls, by the peer's id
  private peerMax = new WeakMap<BridgeSocket, number>(); // hub: the largest message each peer declared it takes (#193)
  /** Hub: per extension connection, its turns (keyed by session: null for the hub's own calls, else the peer) and who waits. */
  private turns = new Map<BridgeSocket, { queue: FairQueue<BridgeSocket | null>; waiting: Set<(err: Error) => void> }>();
  private pending = new Map<string, Pending>();
  /** Hub: turns kept for a gone peer's withdrawn requests the extension may still run, by request id (see Turn.stillRunning). */
  private keptTurns = new Map<string, { socket: BridgeSocket; timer: NodeJS.Timeout; release: () => void }>();
  private keepAlive?: NodeJS.Timeout;
  private peerBeat?: NodeJS.Timeout; // hub: pings the peers
  private retry?: NodeJS.Timeout;
  private retryBackoffMs?: number; // the next role=none wait before jitter; unset: retryMs
  private hubRestarting = false; // the TCP hub refused our peer-hello with 1012: it just handed over (#230)
  private restartBackoffMs?: number; // the next wait after a 1012 before jitter; unset: HUB_RESTART_MS (#242)
  private closed = false;
  private steppingDown = false;
  /** Hub: its session ended and it drains before closing (#112); it starts no new call. */
  private draining = false;
  /** Hub: draining for a version switch (handOver), and past its bound: nothing more is sent. */
  private switching = false;
  private switchDue = false;
  /** Hub: calls being run (from run() until they settle), the hub's own and its peers'. */
  private active = 0;
  private alive = new WeakSet<BridgeSocket>(); // hub: extensions and peers that answered the last ping
  private accepted = new WeakSet<BridgeSocket>(); // hub: connections accepted as an extension or a peer (server.log)
  private unanswered = new WeakSet<BridgeSocket>(); // hub: extensions dropped for not answering a ping (server.log)
  private refusedWith = new WeakMap<BridgeSocket, { code: number; reason: string }>(); // hub: how it turned a connection away (server.log, #156)
  private backlogged = new WeakSet<BridgeSocket>(); // hub: peers over maxPeerBufferedBytes at the last tick
  private droppedPeers = new WeakMap<BridgeSocket, "no-pong" | "backlog">(); // hub: peers it dropped, and why (#149)
  private legacyReloaded = false; // hub: an extension of 0.2.0 or older was told to reload
  private readonly opts: Timings;
  private readonly native: NativeHostOptions;
  private readonly diagnose?: DiagnoseEvent;
  private readonly random: () => number;
  /** The extension ids treated as ours (#216). */
  private readonly trustedIds: ExtensionIds;
  private boundPort?: number; // the port it got when it first listened (port 0 picks a free one); kept for later takeovers

  /** The 4th argument is the options, or (as before) just the largest message size. */
  constructor(
    private readonly requestedPort: number,
    private readonly token: string,
    private readonly serverVersion: string,
    options: BridgeOptions | number = {},
  ) {
    const given: BridgeOptions = typeof options === "number" ? { maxMessageBytes: options } : options;
    const { hubSocket, hostSocket, socketNeedsProof, features, onExtensionsChange, onEvent, diagnose, random, trustedExtensionIds, ...timings } = given;
    this.diagnose = diagnose;
    this.trustedIds = trustedExtensionIds ?? EXTENSION_IDS;
    this.random = random ?? Math.random;
    // A key given as undefined keeps its default (spreading it would overwrite the default).
    const defined = Object.fromEntries(Object.entries(timings).filter(([, v]) => v !== undefined));
    this.opts = { ...DEFAULT_BRIDGE_OPTIONS, ...defined };
    this.native = { hubSocket: hostSocket ? undefined : hubSocket, hostSocket, socketNeedsProof, features, onExtensionsChange, onEvent };
  }

  /** Tells `diagnose` (server.log, #143); a log that fails must never reach the bridge. */
  private report(event: string, fields?: Record<string, string | number | undefined>) {
    try {
      this.diagnose?.(event, fields);
    } catch {
      // logging never stops the bridge
    }
  }

  /** The connected extensions, for server.log: how many, and by which transports. */
  private reportExtensions() {
    const transports = [...new Set(this.extensions.map((e) => e.transport ?? "unknown"))].sort().join(",");
    this.report("extensions", { count: this.extensions.length, transport: transports || undefined });
  }

  /** Whether `origin` is one of our extension's ids (#216): an exact match against the trusted list. */
  private isOurs(origin: string | undefined): boolean {
    return isTrustedOrigin(origin, this.trustedIds);
  }

  /** The native host (#123): the hub on its hub socket, never a peer. */
  private get isHost(): boolean {
    return !!this.native.hostSocket;
  }

  /** Peer only: true when the hub is the native host, reached on its hub socket; false for another session's TCP hub. */
  get hubIsHost(): boolean {
    return this.role === "peer" && this.hubOnSocket;
  }

  /**
   * The native host: takes the extension's native-messaging port as an extension connection.
   * Chrome only starts the host for the extension ids in its manifest's allowed_origins, and
   * dist/hub.js checks the origin it was given (`origin`, #216: any trusted id), so it is trusted
   * as our extension (no proof). An origin that isn't trusted is refused here as well.
   */
  attachExtension(conn: BridgeSocket, origin: string = SIDELOADED_ORIGIN) {
    if (!this.isOurs(origin)) throw new Error("attachExtension: not a trusted extension origin");
    this.onConnection(conn, { via: "native", origin: normalizeOrigin(origin) });
  }

  /**
   * The bridge's port: the one it was given, or with port 0 the free one it got when it first
   * listened. It keeps that port when it hands over, so its peers and a newer server find it.
   */
  get port(): number {
    return this.boundPort ?? this.requestedPort;
  }

  private get maxMessageBytes(): number {
    return this.opts.maxMessageBytes;
  }

  /** What this server tells extensions, peers and the hub it can do (#115). */
  get capabilities(): Capabilities {
    const extra = (this.native.features ?? []).filter((f) => !SERVER_FEATURES.includes(f));
    return { features: [...SERVER_FEATURES, ...extra], maxMessageBytes: this.maxMessageBytes };
  }

  /** Read-only, for tests: calls waiting for an answer, and (hub) peers' calls being run. */
  get inFlight(): { pending: number; peerCalls: number } {
    let peerCalls = 0;
    for (const calls of this.peerCalls.values()) peerCalls += calls.size;
    return { pending: this.pending.size, peerCalls };
  }

  /** Read-only, for tests: hub calls waiting for a turn on an extension (not sent yet). */
  get queued(): number {
    let n = 0;
    for (const t of this.turns.values()) n += t.queue.waiting;
    return n;
  }

  /** Read-only, for tests: hub turns in use on the extensions (calls sent, holding a turn); 0 on a peer. */
  get running(): number {
    let n = 0;
    for (const t of this.turns.values()) n += t.queue.running;
    return n;
  }

  /** Read-only, for tests: the extension connections the hub keeps turns for (one queue each); 0 on a peer. */
  get turnQueueCount(): number {
    return this.turns.size;
  }

  /** Read-only, for tests: the sessions joined to this hub as peers; 0 on a peer. */
  get peerCount(): number {
    return this.peers.size;
  }

  /** Read-only, for tests: the hub's connections to its peers, in the order they joined. The array is a copy; the sockets are the live ones. */
  get peerSockets(): readonly BridgeSocket[] {
    return [...this.peers];
  }

  /** Read-only, for tests: the hub's connections to its extensions. The array is a copy; the sockets are the live ones. */
  get extensionSockets(): readonly BridgeSocket[] {
    return [...this.sockets.keys()];
  }

  /** Read-only, for tests: a peer's live connection to its hub (not a copy); undefined on a hub, or while not joined. */
  get hubConnection(): BridgeSocket | undefined {
    return this.hub;
  }

  /** Read-only, for tests: connections at their challenge, that haven't said hello yet (#230). */
  get handshakingCount(): number {
    return this.handshaking.size;
  }

  /** Read-only, for tests: whether the hub's last tick saw `peer` over maxPeerBufferedBytes. */
  sawBacklog(peer: BridgeSocket): boolean {
    return this.backlogged.has(peer);
  }

  /** Hub: anything accepted and not answered yet: calls being run, sent, or waiting for a turn. */
  private get busy(): boolean {
    const { pending, peerCalls } = this.inFlight;
    return !!(this.active || pending || peerCalls || this.queued);
  }

  /** Becomes the hub, or a peer of the existing hub. Keeps retrying in the background if neither works. */
  async start(): Promise<void> {
    if (this.closed) return;
    const socket = this.socketTransport;
    if (this.isHost) {
      // The native host: the hub on its socket, or nothing (dist/hub.js then relays to the host there).
      if (await this.listen(socket!)) {
        this.setRole("hub");
        this.native.onEvent?.("host", { socket: "listening" });
        return void this.holdTcp();
      }
      this.role = "none";
      return;
    }
    // The native host serves the extension: join it (#123). Otherwise TCP, as before.
    if (socket && (await this.join(socket))) return this.setRole("peer");
    // The native host just went (Chrome restarts it on a reload): its successor listens a moment
    // later, so wait for it rather than take the TCP port as a hub with no extension (#381).
    if (socket && this.hostGoneAt !== undefined && performance.now() - this.hostGoneAt < HOST_RETURN_MS) {
      this.role = "none";
      clearTimeout(this.retry);
      this.retry = setTimeout(() => void this.start(), HOST_RETURN_POLL_MS);
      this.retry.unref();
      return;
    }
    if (await this.listen(this.tcpTransport)) return (this.setRole("hub"), this.watchHost());
    if (await this.join(this.tcpTransport)) return (this.setRole("peer"), this.watchHost());
    this.role = "none";
    clearTimeout(this.retry);
    let wait: number;
    if (this.hubRestarting) {
      // An ex-hub refused our peer-hello with 1012: the first time, it is handing over and the new
      // hub is there in a moment, so retry about as quickly as after a hub that closed (150-450 ms). If
      // it keeps refusing (a stuck ex-hub), back off from there, as below (#242).
      this.hubRestarting = false;
      [wait, this.restartBackoffMs] = this.backoff(this.restartBackoffMs, HUB_RESTART_MS);
    } else {
      this.restartBackoffMs = undefined; // a run of 1012s is over
      [wait, this.retryBackoffMs] = this.backoff(this.retryBackoffMs, this.opts.retryMs);
    }
    this.retry = setTimeout(() => void this.start(), wait);
    this.retry.unref();
  }

  /**
   * A retry's wait and the next one's before jitter: `next` (unset: `first`) with ±50% jitter, so a
   * dozen servers don't retry in step, doubling after each failed attempt; no wait exceeds
   * retryMaxMs (#171). setRole() starts both backoffs again.
   */
  private backoff(next: number | undefined, first: number): [wait: number, next: number] {
    const base = next ?? first;
    return [Math.min(base * (0.5 + this.random()), this.opts.retryMaxMs), Math.min(base * 2, this.opts.retryMaxMs)];
  }

  get connected(): boolean {
    if (this.role === "hub") return [...this.sockets.keys()].some((s) => s.readyState === OPEN);
    if (this.role === "peer") return this.hub?.readyState === OPEN && !!this.extension;
    return false;
  }

  private setRole(role: BridgeRole) {
    this.role = role;
    this.hostGoneAt = undefined;
    this.listenError = undefined;
    this.retryBackoffMs = undefined;
    this.restartBackoffMs = undefined;
  }

  // ------------------------------------------------------------------ hub

  /** The WebSocket on its port. */
  private get tcpTransport(): BridgeTransport {
    return webSocketTransport({ port: this.port, maxMessageBytes: this.maxMessageBytes });
  }

  /** The native host's hub socket (#123): where the host listens, or where a server looks for it. */
  private get socketTransport(): BridgeTransport | undefined {
    const path = this.native.hostSocket ?? this.native.hubSocket;
    return path ? socketTransport({ path, maxMessageBytes: this.maxMessageBytes }) : undefined;
  }

  /** Peers on the hub socket must prove the token only where the socket isn't owner-only (a Windows pipe). */
  private get socketNeedsProof(): boolean {
    return this.native.socketNeedsProof ?? process.platform === "win32";
  }

  /** Listens on `transport` as the hub; false when the address is taken (or failed: listenError). */
  private listen(transport: BridgeTransport): Promise<boolean> {
    return this.listenOn(transport, (err) => this.restartHub(LOST_CALL.serverError(err.message))).then(
      (listener) => !!listener,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EADDRINUSE") this.listenError = err.message;
        return false;
      },
    );
  }

  private async listenOn(transport: BridgeTransport, onError: (err: Error) => void): Promise<BridgeListener> {
    const listener = await transport.listen({
      connection: (conn, from) => this.onConnection(conn, from),
      error: onError,
    });
    this.listeners.push(listener);
    if (transport.kind === "tcp") this.boundPort = listener.port ?? this.boundPort;
    return listener;
  }

  /**
   * The native host: listens on the TCP port too, for peers only (ADR decision 4). While another
   * server holds the port it tries again every tcpRetryMs (#123 decision 7). A TCP hub older than
   * this host is joined as a newer peer, so its stepDown hands the port over (decision 8); one as
   * new or newer moves to the host itself once the host has the extension (watchHost).
   */
  private async holdTcp() {
    clearTimeout(this.tcpRetry);
    if (this.closed || this.role !== "hub" || this.tcpListener) return;
    let again = this.opts.tcpRetryMs;
    try {
      const listener = await this.listenOn(this.tcpTransport, (err) => {
        // The TCP listener failed: the host stays the hub on its socket and listens again later.
        const { name, code } = errorFields(err);
        this.native.onEvent?.("tcp", { error: name, code });
        this.listeners = this.listeners.filter((l) => l !== listener);
        if (this.tcpListener === listener) this.tcpListener = undefined;
        void listener.close();
        this.scheduleTcp(this.opts.tcpRetryMs);
      });
      if (this.closed || this.role !== "hub") return void this.closeListener(listener);
      this.tcpListener = listener;
      this.native.onEvent?.("tcp", { port: listener.port });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE" && (await this.nudgeTcpHub())) again = 20;
    }
    this.scheduleTcp(again);
  }

  private scheduleTcp(ms: number) {
    if (this.closed || this.role !== "hub") return;
    clearTimeout(this.tcpRetry);
    this.tcpRetry = setTimeout(() => void this.holdTcp(), ms);
    this.tcpRetry.unref();
  }

  private closeListener(listener: BridgeListener) {
    this.listeners = this.listeners.filter((l) => l !== listener);
    return listener.close();
  }

  /**
   * The native host: joins the TCP hub on the port as a peer of its own version. A hub older than
   * that hands over to it (its existing stepDown(), #123 decision 8); this waits until that hub has
   * closed and resolves true, so the port is tried again at once. Any other answer (a hub as new or
   * newer, another program, no answer) resolves false: try again later.
   */
  private nudgeTcpHub(): Promise<boolean> {
    return new Promise((resolve) => {
      const { socket: ws, welcomed } = this.tcpTransport.connect();
      this.nudging = ws;
      const handshake = clientHandshake(this.token, "tcp");
      let challenged = false;
      let older = false;
      const timer = setTimeout(() => ws.terminate(), this.opts.joinTimeoutMs);
      ws.on("message", (raw) => {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const challenge = handshake.challengeOf(msg);
        if (challenge !== undefined && !challenged) {
          challenged = true;
          ws.send(JSON.stringify({ type: "peer-hello", ...handshake.answer(challenge), version: this.serverVersion, capabilities: this.capabilities }));
        } else if (msg?.type === "peer-welcome" && !older) {
          clearTimeout(timer);
          if (!challenged || !handshake.proven(msg) || !isNewer(this.serverVersion, msg.serverVersion)) return void ws.close(1000, "not now");
          // Proven: what this (idle) peer gets from now on may be large (#288). Today it only gets
          // ext-state (about 2.4 KB with eight browsers) before it hands over, so no test needs the
          // raise here; it is for a hub that sends it more, and so the two joins stay alike.
          welcomed();
          // It hands over once its own calls are done; until then this stays its (idle) peer.
          older = true;
          this.native.onEvent?.("tcp", { handover: logVersion(msg.serverVersion) });
        }
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        clearTimeout(timer);
        if (this.nudging === ws) this.nudging = undefined;
        resolve(older);
      });
    });
  }

  /**
   * Turns a connection away, remembering how for server.log (#156): the close event carries the
   * code and reason the other side sent back, which a stalled client (the auth-timeout case) never
   * sends (its event says 1006), and which a client could set to anything.
   */
  private refuse(ws: BridgeSocket, code: number, reason: string) {
    // The first reason stands: e.g. a hand-over's "restarting" isn't overwritten by the auth
    // timeout firing while the close handshake still runs (#230).
    if (!this.refusedWith.has(ws)) this.refusedWith.set(ws, { code, reason });
    ws.close(code, reason);
  }

  private onConnection(ws: BridgeSocket, { via, origin, port, welcomed }: { via: Via; origin?: string; port?: number; welcomed?: () => boolean }) {
    let authed = false;
    // For server.log's handshake-closed (#156): how long it was open, and which hello it sent.
    const openedAt = Date.now();
    let saw: "hello" | "peer-hello" | "none" = "none";
    const authTimer = setTimeout(() => !authed && this.refuse(ws, 4401, "auth timeout"), this.opts.authTimeoutMs);
    const challenge = newNonce();
    this.handshaking.add(ws);
    ws.send(JSON.stringify({ type: "challenge", nonce: challenge }));

    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (!authed) {
        if (msg.type !== "hello" && msg.type !== "peer-hello") return void this.refuse(ws, 4401, "bad token");
        saw = msg.type;
        // A hello that arrives after this hub stopped serving (it handed over between the challenge
        // and the hello, and the hello crossed its close) is turned away, so the client races for
        // the port again instead of staying on an ex-hub that pings it and serves nothing (#230).
        if (this.role !== "hub" || ws.readyState !== OPEN) return void this.refuse(ws, 1012, "restarting");
        // The native host takes extensions only on native messaging (or relayed on its socket): on
        // its TCP port it serves peers only (ADR decision 4, #123 decision 9).
        if (via === "tcp" && this.isHost && msg.type === "hello") {
          this.native.onEvent?.("refused", { reason: "extension on the TCP port" });
          // Its peers' get_version says so too (#195): hub.log alone reaches nobody.
          this.refusals = { count: (this.refusals?.count ?? 0) + 1, last: new Date().toISOString() };
          this.broadcastState();
          return void this.refuse(ws, 4403, "extensions connect to the native host by native messaging");
        }
        if (via === "native" && msg.type !== "hello") return void this.refuse(ws, 4401, "bad token");
        // Clients up to 0.2.0 send the token itself (peers, or an extension paired by hand).
        // Only on TCP: the bare token, and a proof without the socket label (see ProofRole).
        const proven =
          sameProof(msg.proof, proof(this.token, proofRole("client", via), challenge)) || (via === "tcp" && typeof msg.token === "string" && msg.token === this.token);
        // The native port is our extension (Chrome checked it); the hub socket is owner-only except on Windows.
        const trusted = via === "native" || (via === "socket" && !this.socketNeedsProof);
        if (!proven && !trusted) {
          // Our extension up to 0.2.0 says hello with neither; it is only told to reload.
          if (via === "tcp" && msg.type === "hello" && origin === SIDELOADED_ORIGIN && msg.token == null && msg.proof == null) return this.reloadLegacy(ws);
          return void this.refuse(ws, 4401, "bad token");
        }
        authed = true;
        clearTimeout(authTimer);
        this.handshaking.delete(ws);
        // Proven (or trusted): from now on it may send up to maxMessageBytes (#285). Before the
        // welcome goes out, so nothing it sends after the welcome meets the small limit.
        welcomed?.();
        const welcome = {
          ...(typeof msg.nonce === "string" ? { proof: proof(this.token, proofRole("server", via), msg.nonce) } : {}),
          // #217: the native port hands the extension the pairing token, so a copy without
          // pairing.json (a web store copy) can pair. Only there: Chrome opened that pipe to an
          // extension whose id the host manifest allows (and dist/hub.js checked it), and nothing
          // else can read it. Never on the TCP port or the hub socket (a relaying host adds it for
          // its own extension, see src/hub.ts). Never logged.
          ...(via === "native" ? { pairing: { token: this.token } } : {}),
        };
        if (msg.type === "hello") this.acceptExtension(ws, msg, welcome, via, origin);
        else this.acceptPeer(ws, msg.version, welcome, via, capabilitiesOf(msg).maxMessageBytes);
        return;
      }
      if (this.sockets.has(ws)) this.onExtensionMessage(ws, msg);
      else if (this.peers.has(ws)) this.onPeerMessage(ws, msg);
    });

    // Without a listener, a socket error (e.g. a message over MAX_MESSAGE_BYTES) would be
    // an unhandled 'error' event and end the whole process. The socket closes afterwards.
    ws.on("error", (err: NodeJS.ErrnoException) => {
      if (this.sockets.has(ws)) this.rejectAll(describeSocketError(err, this.maxMessageBytes), ws);
    });

    ws.on("close", (code?: number) => {
      clearTimeout(authTimer);
      this.handshaking.delete(ws);
      this.peers.delete(ws);
      const closing = this.sockets.get(ws);
      // Turned away before it was accepted (bad token, auth timeout, an old extension told to
      // reload, another copy connected, an extension on the host's TCP port): the "waiting for
      // extension" case (#111, #124) would otherwise leave no line. Several share 4401, so it
      // says which (#156): the code and reason the hub refused it with (the event's code, and
      // reason "other", when the client left first), the time open, and the hello it sent.
      const refused = this.refusedWith.get(ws);
      if (!this.accepted.has(ws)) this.report("handshake-closed", { code: refused?.code ?? code, reason: refused?.reason ?? "other", via, ms: Date.now() - openedAt, hello: saw, port });
      else if (closing && this.unanswered.has(ws)) {
        // The native host passes onEvent (hub.log) and no diagnose: its drops are logged there (#149).
        this.native.onEvent?.("extension-dropped", { reason: "no-pong", transport: closing.transport });
        this.report("extension-dropped", { reason: "no-pong", transport: closing.transport });
      }
      else if (closing) this.report("extension-closed", { code, transport: closing.transport });
      // A peer that went away can't be told the outcome of its calls: withdraw them (their turns
      // stay taken while the extension may still run them, see Turn.stillRunning).
      for (const ac of this.peerCalls.get(ws)?.values() ?? []) ac.abort(PEER_GONE);
      this.peerCalls.delete(ws);
      if (this.sockets.delete(ws)) {
        if (this.preferred === ws) this.preferred = undefined;
        this.dropTurns(ws);
        this.rejectAll(LOST_CALL.disconnected, ws);
        this.updateExtensions();
        if (!this.sockets.size) clearInterval(this.keepAlive);
      }
    });
  }

  /**
   * Several browsers (or profiles) can be connected at once, one connection each. A
   * reconnect from the same one (same instance, or for older extensions the same origin
   * and browser) replaces its old connection. While our extension (any id in the trusted list,
   * #216) is connected, copies with another id (e.g. an older one loaded from another folder) are
   * turned away, and connecting ours replaces them. Two trusted copies (a web store install and a
   * sideloaded one) are both kept: they have different instances, so they are served as two
   * browsers, and get_version and setup say two copies are installed.
   */
  private acceptExtension(ws: BridgeSocket, msg: any, welcome: object, via: Via, connOrigin?: string) {
    // Only a hub takes extensions (onConnection already checks; #230).
    if (this.role !== "hub") return void this.refuse(ws, 1012, "restarting");
    // On TCP: the Origin header. Native messaging: the origin dist/hub.js checked, as Chrome gave
    // it (attachExtension). A hello on the hub socket is another browser's host relaying its
    // extension (that host checked it): since #216 it names the origin, which is recorded only when
    // this hub trusts it too. A relaying host from before #216 names none, and an origin this hub
    // doesn't trust isn't taken from it: both count as the sideloaded copy, as before.
    const onTcp = via === "tcp";
    const relayed = isTrustedOrigin(msg.origin, this.trustedIds) ? normalizeOrigin(msg.origin) : SIDELOADED_ORIGIN;
    const origin = via === "socket" ? relayed : connOrigin;
    const transport = onTcp ? "websocket" : "native";
    const info: ExtensionInfo = {
      version: String(msg.version ?? "unknown"),
      browser: msg.browser,
      ...(origin ? { origin } : {}),
      ...(typeof msg.instance === "string" ? { instance: msg.instance } : {}),
      ...(isProfile(msg.profile) ? { profile: msg.profile } : {}),
      capabilities: capabilitiesOf(msg),
      transport,
    };
    const ours = this.isOurs(origin);
    const others = [...this.sockets].filter(([s]) => s !== ws);
    if (!ours && others.some(([, i]) => this.isOurs(i.origin))) {
      this.refuse(ws, 4409, "another copy of the extension is connected");
      return;
    }
    const key = (i: ExtensionInfo) => i.instance ?? `${i.origin}|${i.browser}`;
    for (const [s, i] of others) {
      if (key(i) === key(info) || (ours && !this.isOurs(i.origin)) || (!ours && !i.instance)) {
        // Its calls fail now (below), before it sees the close: have it drop them first, so an
        // open confirmation window closes instead of posting on a click in between.
        for (const [id, p] of this.pending) {
          if (p.socket !== s || s.readyState !== OPEN) continue;
          try {
            s.send(JSON.stringify({ type: "cancel", id }));
          } catch {
            // closing anyway
          }
        }
        s.close(4000, "replaced");
        this.report("extension-closed", { code: 4000, transport: i.transport });
        // Its close event comes later and no longer finds it, so fail its calls now.
        this.sockets.delete(s);
        this.dropTurns(s);
        this.rejectAll(LOST_CALL.reconnected, s);
        if (this.preferred === s) this.preferred = undefined;
      }
    }
    this.sockets.set(ws, info);
    // Only a relaying host says hello on the socket (servers say peer-hello), and names its version.
    if (via === "socket" && typeof msg.host?.version === "string") this.relayVersions.set(ws, msg.host.version);
    this.accepted.add(ws);
    // Every connect, also a reconnect that leaves the count as it was; the version for skew (#96, #111).
    // #349: how its worker started (fresh: a reload, install, update or browser start; restart: a worker restart); only these two words.
    const load = msg.load === "fresh" || msg.load === "restart" ? msg.load : undefined;
    this.report("extension-connected", { ext: logVersion(info.version), transport, ...(load ? { load } : {}) });
    // heartbeatMs: this hub sends {type:"ping"} that often; the extension reconnects when they stop.
    ws.send(
      JSON.stringify({ type: "welcome", serverVersion: this.serverVersion, heartbeatMs: this.opts.keepAliveMs, capabilities: this.capabilities, ...welcome }),
    );
    this.startKeepAlive(ws);
    this.updateExtensions();
  }

  /** Refreshes `extension`/`extensions` after a change and tells the peers. */
  private updateExtensions() {
    this.extensions = [...this.sockets.values()];
    this.extension = (this.preferred && this.sockets.get(this.preferred)) ?? this.extensions.at(-1);
    this.broadcastState();
    this.native.onExtensionsChange?.(this.extensions);
    this.reportExtensions();
  }

  /**
   * The extension a call goes to: the only one, the one that answered last, or else the
   * one whose browser has Teams signed in (then: has a Teams tab, then: newest).
   *
   * list_teams, list_chats and list_meetings fail in a browser without a Teams tab, so with several browsers
   * they go to one with a tab first: the one that answered last if it still has one, else the
   * best of those that do. The tab count is asked for each such call, never remembered: a tab
   * closed since the last call counts at once. A browser that doesn't answer counts as none.
   * Every browser is asked at once, so one that doesn't answer delays the call by one status
   * wait (pickStatusTimeoutMs) at most.
   */
  private async pickExtension(method: string): Promise<BridgeSocket | undefined> {
    const open = [...this.sockets.keys()].filter((s) => s.readyState === OPEN);
    if (open.length <= 1) return open[0];
    type Status = { teamsTabs?: number; sessions?: { sessionCaptured?: boolean }[] };
    const status = (s: BridgeSocket) => this.send<Status>(s, "status", {}, this.opts.pickStatusTimeoutMs).catch(() => null);
    const hasTab = (st: Status | null) => (st?.teamsTabs ?? 0) > 0;
    const needsTab = NEEDS_TEAMS_TAB.has(method);
    const preferred = this.preferred && open.includes(this.preferred) ? this.preferred : undefined;
    if (preferred && !needsTab) return preferred;
    // All at once, so a browser that doesn't answer costs one status wait, not one per browser.
    const asked = open.map(status);
    if (preferred && hasTab(await asked[open.indexOf(preferred)])) return preferred;
    const statuses = await Promise.all(asked);
    if (needsTab && preferred && !statuses.some(hasTab)) return preferred; // no tab anywhere: as before
    const score = (st: Status | null) =>
      (needsTab && hasTab(st) ? 3 : 0) +
      (!st ? -1 : st.sessions?.some((x) => x.sessionCaptured) ? 2 : (st.teamsTabs ?? 0) > 0 ? 1 : 0);
    let best = open.length - 1; // newest first among equals
    for (let i = open.length - 1; i >= 0; i--) if (score(statuses[i]) > score(statuses[best])) best = i;
    return open[best];
  }

  /**
   * Our extension up to 0.2.0 can't prove it knows the token, and anything can claim its
   * origin, so it gets no calls. It is asked once to reload, which loads the update this
   * server put in its folder, and the new version connects with a proof. Such an extension is
   * always a copy mcp-teams installed: web store copies start at 1.0.0 (#219).
   */
  private reloadLegacy(ws: BridgeSocket) {
    if (!this.legacyReloaded) {
      this.legacyReloaded = true;
      ws.send(JSON.stringify({ type: "request", id: randomUUID(), method: "reload", params: {}, timeoutMs: 10_000 }));
    }
    setTimeout(() => this.refuse(ws, 4426, "extension update required"), 1_000).unref();
  }

  private acceptPeer(ws: BridgeSocket, peerVersion: unknown, welcome: object, via: Via, maxMessageBytes: number | null) {
    // Only a hub takes peers (onConnection already checks; #230).
    if (this.role !== "hub") return void this.refuse(ws, 1012, "restarting");
    this.peers.add(ws);
    if (maxMessageBytes) this.peerMax.set(ws, maxMessageBytes);
    this.accepted.add(ws);
    this.native.onEvent?.("peer", { version: logVersion(peerVersion), via });
    // A peer this hub dropped says why (#149), so it doesn't read as one that left by itself.
    ws.on("close", () => {
      const reason = this.droppedPeers.get(ws);
      this.native.onEvent?.("peer-left", { via, reason });
      if (reason) this.report("peer-dropped", { reason });
    });
    // heartbeatMs: this hub pings the peer that often, so the peer can tell when it stops.
    ws.send(
      JSON.stringify({
        type: "peer-welcome",
        serverVersion: this.serverVersion,
        extension: this.extension ?? null,
        extensions: this.extensions,
        heartbeatMs: this.opts.keepAliveMs,
        capabilities: this.capabilities,
        // Peers from before #115 read this instead of the "checksSend" feature.
        checksSend: true,
        ...this.refusalsField,
        ...welcome,
      }),
    );
    this.startPeerBeat(ws);
    // A newer server joined: hand the port to it, so its fixes (and what the newer
    // extension expects) take effect without restarting this AI session.
    // The native host stays the hub: Chrome connects the extension to it, not to a server.
    if (!this.isHost && isNewer(peerVersion, this.serverVersion)) void this.stepDown(String(peerVersion));
  }

  /**
   * Hub: stops serving (after this server's own calls finish) and joins again as a peer.
   * Peers see the hub close and race for the port, retrying after 0.1–0.5 s; this one
   * waits longer, so a peer takes over. If an older peer wins, the newer one steps it
   * down in turn when it joins.
   */
  private async stepDown(newer: string) {
    if (this.steppingDown || this.role !== "hub") return;
    this.steppingDown = true;
    const end = Date.now() + this.opts.stepDownMaxWaitMs;
    while ((this.pending.size || this.queued) && Date.now() < end && !this.closed) await new Promise((r) => setTimeout(r, 500));
    if (this.closed || this.role !== "hub") return void (this.steppingDown = false);
    console.error(`[mcp-teams ${this.serverVersion}] handing the bridge to mcp-teams ${newer}`);
    this.report("handover", { to: logVersion(newer) });
    this.restartHub(LOST_CALL.updated, this.opts.retryMs);
    this.steppingDown = false;
  }

  /** Hub: closes the server and every connection, then becomes a hub or peer again. */
  private restartHub(reason: string, delayMs = 100 + Math.random() * 400) {
    this.stopServing(reason);
    if (this.closed) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.start(), delayMs);
    this.retry.unref();
  }

  /** Hub: closes its listeners and every connection; their calls fail with `reason`. */
  private stopServing(reason: string) {
    const listeners = this.listeners;
    this.listeners = [];
    this.tcpListener = undefined;
    clearTimeout(this.tcpRetry);
    this.role = "none";
    clearInterval(this.keepAlive);
    this.stopPeerBeat();
    this.dropTurns();
    this.rejectAll(reason);
    for (const s of this.sockets.keys()) s.close(1012, "restarting");
    for (const peer of this.peers) peer.close(1012, "restarting");
    // Also those still at their challenge: closing the listener (wss.close()) leaves them open, and
    // their hello would otherwise reach a server that no longer serves (#230).
    for (const ws of this.handshaking) this.refuse(ws, 1012, "restarting");
    this.sockets.clear();
    this.peers.clear();
    this.handshaking.clear();
    this.preferred = undefined;
    this.extension = undefined;
    this.extensions = [];
    this.native.onExtensionsChange?.(this.extensions);
    this.reportExtensions();
    for (const l of listeners) void l.close();
  }

  private onExtensionMessage(ws: BridgeSocket, msg: any) {
    // #253: the copy saw its profile's Teams account (or another one) after its welcome. Servers
    // before #253 drop it below (no id), as they drop anything without one.
    if (msg.type === "profile") {
      const info = this.sockets.get(ws);
      if (!info || !isProfile(msg.profile) || info.profile === msg.profile) return;
      info.profile = msg.profile;
      return this.updateExtensions();
    }
    if (typeof msg.id !== "string") return;
    if (msg.type === "response") {
      // A gone peer's request the extension was still running is done now: its turn is free.
      const kept = this.keptTurns.get(msg.id);
      if (kept?.socket === ws) kept.release();
      return this.settle(msg);
    }
    // A queued call waiting out a throttle (35): {type:"gate-wait"} gives its turn back to the
    // others, {type:"gate-open"} asks for one again, and {type:"turn"} says it may go on.
    const p = this.pending.get(msg.id);
    const turn = p?.socket === ws ? p.turn : undefined;
    if (!turn || turn.done) return;
    if (msg.type === "gate-wait" && turn.held) {
      turn.held = false;
      turn.queue.release(turn.session);
    } else if (msg.type === "gate-open" && !turn.held && !turn.rejoin) {
      const rejoin = (turn.rejoin = new AbortController());
      // Not given in time: the call's own timer withdraws it (it may have sent requests already).
      this.takeTurn(ws, turn.session, turn.end, rejoin.signal).then(
        () => {
          turn.rejoin = undefined;
          if (turn.done) return turn.queue.release(turn.session);
          turn.held = true;
          if (ws.readyState === OPEN) ws.send(JSON.stringify({ type: "turn", id: msg.id }));
        },
        () => (turn.rejoin = undefined),
      );
    }
  }

  /** Runs a peer's call against the extension and sends back the outcome; {type:"cancel", id} withdraws it. */
  private onPeerMessage(ws: BridgeSocket, msg: any) {
    if (msg.type === "cancel" && typeof msg.id === "string") return void this.peerCalls.get(ws)?.get(msg.id)?.abort();
    if (msg.type !== "request" || typeof msg.id !== "string") return;
    const reply = (body: object) => {
      try {
        const text = this.fitForPeer(ws, msg.id, JSON.stringify({ type: "response", id: msg.id, ...body }));
        if (text !== null) this.sendToPeer(ws, text);
      } catch (err) {
        console.error(`[mcp-teams] could not answer a peer: ${(err as Error).message}`);
      }
    };
    // Draining (#112): never run, so the peer may say it was not sent.
    if (this.draining) return reply({ ok: false, error: this.refusedWhileDraining });
    let calls = this.peerCalls.get(ws);
    if (!calls) this.peerCalls.set(ws, (calls = new Map()));
    const ac = new AbortController();
    calls.set(msg.id, ac);
    // The peer's deadline stays the call's deadline: the extension must not go on after the peer gave up.
    this.run(ws, String(msg.method), msg.params ?? {}, Number(msg.timeoutMs) || undefined, ac.signal, Number(msg.deadline) || undefined)
      .then(
        (result) => reply({ ok: true, result }),
        (err: Error) => reply({ ok: false, error: err.message }),
      )
      .finally(() => calls.delete(msg.id));
  }

  /** The native host's refusals for peer-welcome and ext-state (#195); nothing before the first. */
  private get refusalsField(): { refusedOnPort?: PortRefusals } {
    return this.refusals ? { refusedOnPort: this.refusals } : {};
  }

  private broadcastState() {
    const state = JSON.stringify({ type: "ext-state", extension: this.extension ?? null, extensions: this.extensions, ...this.refusalsField });
    for (const peer of this.peers) this.sendToPeer(peer, state);
  }

  /**
   * Hub: the answer `text` to the peer's request `id`, or, when it is over what the peer declared
   * it takes (#193), the short too-large error (a bare "too large" for a peer that declares a tiny
   * limit; null when not even that fits). A peer from before #115 declares nothing: no check.
   */
  private fitForPeer(ws: BridgeSocket, id: string, text: string): string | null {
    const max = this.peerMax.get(ws);
    if (!max) return text;
    const bytes = utf8Bytes(text, max);
    if (bytes <= max) return text;
    for (const error of [TOO_LARGE_FOR_SESSION(`${formatSize(bytes)}; the limit is ${formatSize(max)}`), "too large"]) {
      const short = JSON.stringify({ type: "response", id, ok: false, error });
      if (utf8Bytes(short, max) <= max) return short;
    }
    return null;
  }

  /**
   * Hub: sends to a peer that is open and keeping up. One with over 4x maxPeerBufferedBytes
   * waiting is closed instead; a smaller backlog only when it lasts (see startPeerBeat), so a
   * burst of large answers doesn't drop a healthy peer.
   */
  private sendToPeer(ws: BridgeSocket, text: string) {
    if (ws.readyState !== OPEN) return;
    if (ws.bufferedAmount > this.opts.maxPeerBufferedBytes * PEER_BUFFER_HARD_CAP) return this.closeSlowPeer(ws);
    ws.send(text);
  }

  /** Hub: closes a peer that isn't reading its answers (1013); its calls are withdrawn and it connects again. */
  private closeSlowPeer(ws: BridgeSocket) {
    console.error(`[mcp-teams] closing a peer that doesn't read its answers (${Math.round(ws.bufferedAmount / 1024 / 1024)} MB waiting)`);
    this.droppedPeers.set(ws, "backlog");
    this.peers.delete(ws);
    // Its close may wait for the backlog; its calls are withdrawn now (as on close).
    for (const ac of this.peerCalls.get(ws)?.values() ?? []) ac.abort(PEER_GONE);
    this.peerCalls.delete(ws);
    ws.close(1013, "too slow");
  }

  /**
   * Pings keep the MV3 service worker alive while connected. A connection that didn't
   * answer the previous WebSocket ping (a suspended or crashed browser) is dropped.
   */
  private startKeepAlive(ws?: BridgeSocket) {
    if (ws) {
      this.alive.add(ws);
      ws.on("pong", () => this.alive.add(ws));
    }
    clearInterval(this.keepAlive);
    const late = lateTicks(this.opts.keepAliveMs);
    this.keepAlive = setInterval(() => {
      // After a stall a pong may wait unread: no drops at this tick (see STALL_SLACK).
      const stalled = late();
      for (const s of this.sockets.keys()) {
        if (s.readyState !== OPEN) continue;
        if (!stalled && !this.alive.has(s)) {
          this.unanswered.add(s);
          s.terminate();
          continue;
        }
        this.alive.delete(s);
        s.ping();
        s.send(JSON.stringify({ type: "ping" }));
      }
    }, this.opts.keepAliveMs);
    this.keepAlive.unref();
  }

  /**
   * Hub: pings each peer every keepAliveMs; one that didn't answer the previous ping (a
   * suspended or hung session) is dropped, within 2 periods. The peers in turn drop a hub
   * that stops pinging them (see join). A peer over maxPeerBufferedBytes at this tick and the
   * previous one isn't draining its answers and is closed (1013).
   */
  private startPeerBeat(ws: BridgeSocket) {
    // Only a hub pings peers: an ex-hub's beat would keep a stale peer's watchdog (#149) quiet (#230).
    if (this.role !== "hub") return;
    this.alive.add(ws);
    ws.on("pong", () => this.alive.add(ws));
    if (this.peerBeat) return;
    const late = lateTicks(this.opts.keepAliveMs);
    this.peerBeat = setInterval(() => {
      if (!this.peers.size) return this.stopPeerBeat();
      const stalled = late();
      for (const p of this.peers) {
        if (p.readyState !== OPEN) continue;
        if (stalled) {
          // This hub stalled: a pong may wait unread, and its own writes didn't drain. Judge
          // nothing at this tick (see STALL_SLACK), and leave the backlog as the last tick saw
          // it; ping, and let the next tick decide.
          this.alive.delete(p);
          p.ping();
          continue;
        }
        const backlog = p.bufferedAmount > this.opts.maxPeerBufferedBytes;
        if (backlog && this.backlogged.has(p)) {
          this.closeSlowPeer(p);
          continue;
        }
        if (backlog) this.backlogged.add(p);
        else this.backlogged.delete(p);
        // With a backlog, the last ping may still wait behind the data, so a missing pong says
        // nothing: the next tick closes the peer if the backlog lasts. It is still pinged (the
        // ping queues behind the data), so a peer that drains it in time hears from its hub.
        if (!backlog && !this.alive.has(p)) {
          this.droppedPeers.set(p, "no-pong");
          p.terminate();
          continue;
        }
        this.alive.delete(p);
        p.ping();
      }
    }, this.opts.keepAliveMs);
    this.peerBeat.unref();
  }

  private stopPeerBeat() {
    clearInterval(this.peerBeat);
    this.peerBeat = undefined;
  }

  // ------------------------------------------------------------------ peer

  /**
   * Joins the hub on `transport` as a peer: the TCP hub, or the native host on its hub socket.
   * adopt (a server on TCP checking for the host): decides on the peer-welcome whether to stay; when
   * it says yes, this server first leaves the TCP bridge (leaveTcp). Ported from mcp-newoutlook
   * src/bridge.ts join(target, adopt) (commit eb9d32f).
   */
  private join(transport: BridgeTransport, adopt?: (welcome: any) => boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const { socket: ws, welcomed } = transport.connect();
      const onSocket = transport.kind === "socket";
      let discarded = false;
      let joined = false;
      let challenged = false;
      let forged = false;
      const handshake = clientHandshake(this.token, transport.kind);
      const timer = setTimeout(() => ws.terminate(), this.opts.joinTimeoutMs);
      // A hub that declares heartbeatMs pings that often. When its pings stop for 2 periods, never
      // under 2 s (a busy machine runs timers late), the hub is suspended or hung: its calls fail
      // now and the takeover path runs, instead of them hanging until they time out. Hubs of
      // 0.2.13 and older never ping peers: no watchdog.
      let watchdog: NodeJS.Timeout | undefined;
      let heartbeatMs = 0;
      // The hub said it answered every call it accepted and runs no more (#112): whatever is still
      // pending here when it closes never ran, so it fails as not sent rather than as a lost call.
      let drained = false;
      // The watchdog dropped it: hub-closed says hub-silent, a hung hub rather than a closed one (#149).
      let silent = false;
      // When the watchdog itself runs late, this peer stalled: the hub's ping may wait unread, so
      // it waits once more instead, but not twice in a row (see STALL_SLACK).
      const watch = (afterLate = false) => {
        clearTimeout(watchdog);
        const waitMs = Math.max(MIN_HUB_SILENCE_MS, 2 * heartbeatMs);
        const due = Date.now() + waitMs;
        watchdog = setTimeout(() => {
          if (this.hub !== ws) return;
          if (!afterLate && ranLate(due, waitMs)) return watch(true);
          this.rejectAll(LOST_CALL.hubSilent);
          silent = true;
          ws.terminate();
        }, waitMs);
        watchdog.unref();
      };
      ws.on("ping", () => heartbeatMs && watch());
      ws.on("message", (raw) => {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        const challenge = handshake.challengeOf(msg);
        if (challenge !== undefined && !challenged) {
          challenged = true;
          ws.send(JSON.stringify({ type: "peer-hello", ...handshake.answer(challenge), version: this.serverVersion, capabilities: this.capabilities }));
        } else if (msg.type === "peer-welcome" && !joined && !discarded) {
          // Only the real hub can answer our nonce; never forward calls to anything else.
          if (!challenged || !handshake.proven(msg)) {
            forged = true;
            return void ws.terminate();
          }
          // Only the proven hub may send more than PRE_WELCOME_MAX_BYTES (#288). Before anything that
          // follows the peer-welcome is read: ext-state, responses (up to MAX_MESSAGE_BYTES).
          welcomed();
          if (adopt && (this.closed || !adopt(msg))) {
            discarded = true;
            clearTimeout(timer);
            ws.close(1000, "not now");
            return resolve(false);
          }
          if (adopt) this.leaveTcp();
          joined = true;
          clearTimeout(timer);
          this.hub = ws;
          this.hubOnSocket = onSocket;
          if (adopt) this.setRole("peer");
          this.hubVersion = String(msg.serverVersion ?? "unknown");
          this.hubCapabilities = capabilitiesOf(msg);
          this.hubChecksSend = this.hubCapabilities.features.includes("checksSend") || msg.checksSend === true;
          this.extension = msg.extension ?? undefined;
          this.extensions = msg.extensions ?? (msg.extension ? [msg.extension] : []);
          this.hubRefusals = portRefusalsOf(msg);
          this.reportExtensions();
          heartbeatMs =Number(msg.heartbeatMs) > 0 ? Number(msg.heartbeatMs) : 0;
          if (heartbeatMs) watch();
          resolve(true);
        } else if (msg.type === "drained" && joined && this.hub === ws) {
          drained = true;
        } else if (msg.type === "ext-state") {
          this.extension = msg.extension ?? undefined;
          this.extensions = msg.extensions ?? (msg.extension ? [msg.extension] : []);
          this.hubRefusals = portRefusalsOf(msg);
          this.reportExtensions();
        } else if (msg.type === "response" && typeof msg.id === "string") {
          this.settle(msg);
        }
      });
      ws.on("error", (err: NodeJS.ErrnoException) => {
        if (joined && this.hub === ws) this.rejectAll(describeSocketError(err, this.maxMessageBytes));
      });
      ws.on("close", (code) => {
        clearTimeout(timer);
        clearTimeout(watchdog);
        if (discarded) return;
        if (!joined) {
          if (onSocket) {
            // No native host there (or not ours): the TCP logic runs next. Only a refused proof is worth saying.
            if (code === 4401) this.listenError = "The mcp-teams native host on the hub socket rejected this server's token (run `npx -y mcp-teams@latest setup` again).";
            return resolve(false);
          }
          // An ex-hub turning this server away as it hands over (#230): not a port problem, and the
          // new hub is there in a moment. start() retries as quickly as after a hub that closed.
          if (code === 1012) {
            this.hubRestarting = true;
            return resolve(false);
          }
          this.listenError =
            code === 4401
              ? `The mcp-teams server on port ${this.port} rejected this server's token.`
              : forged || !challenged
                ? `Port ${this.port} is held by an mcp-teams of 0.2.0 or older (restart the other AI sessions, in Claude Code with /mcp) or by another program.`
                : `Port ${this.port} is in use by another program.`;
          return resolve(false);
        }
        if (this.hub !== ws) return;
        // The hub went away: take over the port or join whoever did.
        if (this.hubOnSocket) this.hostGoneAt = performance.now();
        this.hub = undefined;
        this.hubOnSocket = false;
        this.hubVersion = undefined;
        this.hubCapabilities = undefined;
        this.hubChecksSend = false;
        this.hubRefusals = undefined;
        this.extension = undefined;
        this.extensions = [];
        this.report("hub-closed", { code, reason: silent ? "hub-silent" : undefined });
        this.reportExtensions();
        this.role = "none";
        this.rejectAll(drained ? NOT_SENT.hubClosing : LOST_CALL.hubRestarted);
        if (!this.closed) {
          clearTimeout(this.retry);
          this.retry = setTimeout(() => void this.start(), 100 + Math.random() * 400);
          this.retry.unref();
        }
      });
    });
  }

  /**
   * A server on TCP whose config enables the native host (#123 decision 7): checks the hub socket
   * every hubPollMs. When the host serves the extension there and this server's TCP bridge has none,
   * it moves to the host. Ported from mcp-newoutlook src/bridge.ts watchHost (commit eb9d32f).
   */
  private watchHost() {
    if (!this.native.hubSocket || this.hostWatch) return;
    this.hostWatch = setInterval(() => void this.checkHost(), this.opts.hubPollMs);
    this.hostWatch.unref();
  }

  private async checkHost() {
    const socket = this.socketTransport;
    const onTcp = () => !this.closed && !this.hubOnSocket && (this.role === "hub" || this.role === "peer") && !this.connected && !this.steppingDown && !this.draining;
    if (this.checkingHost || !socket || !onTcp()) return;
    this.checkingHost = true;
    try {
      await this.join(socket, (welcome) => onTcp() && !!welcome.extension);
    } finally {
      this.checkingHost = false;
    }
  }

  /**
   * Leaves the TCP bridge to join the native host, which has the extension. As the hub it closes
   * the port and its peers, which join the host too (or, servers that don't look for it, the host's
   * TCP listener once it has the port). Nothing reached an extension here (this server had none),
   * so whatever waits fails with "try again". Ported from mcp-newoutlook src/bridge.ts leaveTcp
   * (commit eb9d32f), without its handover note, which Teams' peers don't know.
   */
  private leaveTcp() {
    if (this.role === "hub") {
      console.error(`[mcp-teams ${this.serverVersion}] the extension is on the native host; joining it`);
      this.stopServing(LOST_CALL.hubRestarted);
    } else if (this.hub) {
      const old = this.hub;
      this.hub = undefined;
      this.extension = undefined;
      this.extensions = [];
      this.rejectAll(LOST_CALL.hubRestarted);
      old.close(1000, "moving to the native host");
    }
    this.role = "none";
  }

  // ------------------------------------------------------------------ calls

  /**
   * Hub: the status of the extension calls go to now (`extension`), for server.log's background
   * read (#143). Unlike call() it never picks another browser or moves the preferred one, so a
   * read nobody asked for changes nothing; status takes no turn (UNQUEUED).
   */
  async backgroundStatus(timeoutMs: number): Promise<unknown> {
    if (this.role !== "hub" || this.draining || this.closed) throw new Error(NOT_READ.notHub);
    const open = [...this.sockets.keys()].filter((s) => s.readyState === OPEN);
    const target = this.preferred && open.includes(this.preferred) ? this.preferred : open.at(-1);
    if (!target) throw new Error(NOT_READ.notConnected);
    return this.send(target, "status", {}, timeoutMs);
  }

  /**
   * Calls the extension. Aborting `signal` withdraws the call (see withdraw). `deadline` (ms since
   * 1970) ends it earlier than timeoutMs, for a call relayed from a peer.
   */
  call<T = unknown>(method: string, params: unknown = {}, timeoutMs?: number, signal?: AbortSignal, deadline?: number): Promise<T> {
    return this.run<T>(null, method, params, timeoutMs, signal, deadline);
  }

  /** A call from `session` (null: this server's own, else the peer it came from). */
  private async run<T>(session: BridgeSocket | null, method: string, params: unknown = {}, timeoutMs = 60_000, signal?: AbortSignal, deadline?: number): Promise<T> {
    // A hub that drains before it closes starts no new call (#112), its own session's included.
    if (this.draining) throw new Error(this.refusedWhileDraining);
    const counted = this.role === "hub";
    if (counted) this.active++;
    try {
      return await this.runCall<T>(session, method, params, timeoutMs, signal, deadline);
    } finally {
      if (counted) this.active--;
    }
  }

  /**
   * On a peer: true when a call that needs `feature` must be refused here. A hub that doesn't check
   * it (`hubChecks` false: for a send, one from before #22) relays the call to a browser the peer
   * can't foresee, so every browser it reported must have the feature, and it must have reported
   * one. A hub that checks is left to do so.
   */
  private peerMustRefuse(feature: string, hubChecks: boolean): boolean {
    const everyOneHas = this.extensions.length > 0 && this.extensions.every((e) => hasFeature(e, feature));
    return !hubChecks && !everyOneHas;
  }

  private async runCall<T>(session: BridgeSocket | null, method: string, params: unknown, timeoutMs: number, signal?: AbortSignal, deadline?: number): Promise<T> {
    if (method === "reloadAll" && this.role === "hub") return this.reloadAll(timeoutMs, signal) as Promise<T>;
    const target = this.role === "hub" ? await this.pickExtension(method) : this.role === "peer" ? this.hub : undefined;
    if (!this.connected || !target) {
      const reason =
        this.role === "none"
          ? (this.listenError ?? NOT_READ.connecting)
          : `${NOT_READ.notConnected} Open Chrome or Edge with the mcp-teams extension installed (run \`npx -y mcp-teams@latest setup\`).`;
      throw new Error(reason);
    }
    // The browser the hub picked (none on a peer). It can close, or be replaced by its own
    // reconnect, while the others' status is awaited (#172, #192): take no turn for it, and say
    // it was not sent, as nothing was.
    const picked = this.role === "hub" ? this.sockets.get(target) : undefined;
    if (this.role === "hub" && (!picked || target.readyState !== OPEN)) throw new Error(NOT_SENT.gone);
    // #219: an extension below the floor answers status and reload only (so it can be updated).
    if (picked && !BELOW_FLOOR_ALLOWED.has(method) && !extensionSupported(picked)) throw new Error(NOT_SENT.extensionUnsupported(picked.version));
    // A send opens a window that must close once nobody waits for it: an extension that ignores
    // cancel would leave it open for a late click. The hub checks the extension it picked (for its
    // own sends and its peers'); a peer behind a hub from before #22 checks them all.
    if (method === "requestSend") {
      if (picked) {
        if (!closesSendWindow(picked)) throw new Error(NOT_SENT.extensionTooOld(picked.version, picked.browser));
      } else if (this.peerMustRefuse("cancelSend", this.hubChecksSend)) {
        const oldest = oldestLacking(this.extensions, "cancelSend");
        throw new Error(NOT_SENT.extensionTooOld(oldest?.version ?? "unknown", oldest?.browser));
      }
    }
    // A method only newer extensions have: the hub checks the one it picked. A hub doesn't say
    // whether it checks such a method (one from before it relays it unchecked), so a peer asks
    // every browser its hub reported to have the feature.
    const needs = METHOD_FEATURES[method];
    if (needs) {
      if (picked) {
        if (!hasFeature(picked, needs.feature)) throw new Error(NOT_SENT.extensionLacks(picked.version, picked.browser, needs.tool));
      } else if (this.role === "peer" && this.peerMustRefuse(needs.feature, false)) {
        const oldest = oldestLacking(this.extensions, needs.feature);
        throw new Error(NOT_SENT.extensionLacks(oldest?.version ?? "unknown", oldest?.browser, needs.tool));
      }
    }
    let result: T;
    if (this.role === "hub" && !UNQUEUED.has(method)) {
      // The call's time limit includes its wait for a turn.
      const end = Math.min(Date.now() + timeoutMs, deadline ?? Infinity);
      const turn: Turn = { queue: await this.takeTurn(target, session, end, signal), session, end, held: true };
      try {
        if (signal?.aborted) throw new Error(NOT_SENT.cancelled);
        if (this.switchDue) throw new Error(NOT_SENT.switching);
        // A turn that came at (or after) the call's time limit: sending now would only wait 0 ms
        // and report a lost call for a request nobody waited for (#188).
        if (end <= Date.now()) throw new Error(NOT_SENT.waitedOut(turn.queue.max));
        result = await this.send<T>(target, method, params, timeoutMs, signal, end, turn);
      } finally {
        turn.done = true;
        turn.rejoin?.abort();
        // Handed to the next waiting call, if any; a gone peer's request the extension may still
        // be running keeps it until then.
        if (turn.held && turn.stillRunning) this.keepTurn(target, turn, turn.stillRunning);
        else if (turn.held) turn.queue.release(session);
      }
    } else {
      if (this.switchDue) throw new Error(NOT_SENT.switching);
      result = await this.send<T>(target, method, params, timeoutMs, signal, deadline);
    }
    // A list call sent elsewhere for its Teams tab doesn't move the other calls with it.
    const forTab = NEEDS_TEAMS_TAB.has(method) && this.preferred !== undefined;
    if (this.role === "hub" && !forTab && this.preferred !== target && this.sockets.has(target)) {
      this.preferred = target;
      this.updateExtensions();
    }
    return result;
  }

  /**
   * Hub: waits for one of the extension's maxConcurrentCalls turns, fairly between sessions.
   * Cancelling or reaching `end` first leaves the line, and the call is never sent.
   */
  private takeTurn(target: BridgeSocket, session: BridgeSocket | null, end: number, signal?: AbortSignal): Promise<FairQueue<BridgeSocket | null>> {
    let turns = this.turns.get(target);
    if (!turns) this.turns.set(target, (turns = { queue: new FairQueue(this.opts.maxConcurrentCalls), waiting: new Set() }));
    const { queue, waiting } = turns;
    if (signal?.aborted) return Promise.reject(new Error(NOT_SENT.cancelled));
    if (queue.tryTake(session)) return Promise.resolve(queue);
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiting.delete(leave);
      };
      const leaveLine = queue.wait(session, () => (done(), resolve(queue)));
      const leave = (err: Error) => {
        if (!leaveLine()) return; // already given its turn
        done();
        reject(err);
      };
      const onAbort = () => leave(new Error(NOT_SENT.cancelled));
      const timer = setTimeout(() => leave(new Error(NOT_SENT.waitedOut(queue.max))), Math.max(0, end - Date.now()));
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.add(leave);
    });
  }

  /**
   * Hub: keeps `turn` taken after its call ended, because a gone peer's request `id` may still run
   * at the extension (#35): it is given back once the extension answers that request (see
   * onExtensionMessage) or the call's time limit, which the extension stops by too, is up. Freeing
   * it at once would let the hub send the extension more than maxConcurrentCalls at a time.
   */
  private keepTurn(socket: BridgeSocket, turn: Turn, id: string) {
    const release = () => {
      if (this.keptTurns.get(id)?.release !== release) return;
      clearTimeout(timer);
      this.keptTurns.delete(id);
      turn.queue.release(turn.session);
    };
    const timer = setTimeout(release, Math.max(0, turn.end - Date.now()));
    timer.unref?.();
    this.keptTurns.set(id, { socket, timer, release });
  }

  /** Hub: fails the calls still waiting for a turn on `socket` (every socket when not given); they were never sent. */
  private dropTurns(socket?: BridgeSocket) {
    for (const [s, { waiting }] of this.turns) {
      if (socket && s !== socket) continue;
      this.turns.delete(s);
      for (const leave of [...waiting]) leave(new Error(NOT_SENT.gone));
    }
    // Their queue is gone with the connection: nothing to give back.
    for (const [id, kept] of this.keptTurns) {
      if (socket && kept.socket !== socket) continue;
      clearTimeout(kept.timer);
      this.keptTurns.delete(id);
    }
  }

  /** Hub: asks every connected browser's extension to reload itself. */
  private async reloadAll(timeoutMs: number, signal?: AbortSignal) {
    const open = [...this.sockets.keys()].filter((s) => s.readyState === OPEN);
    if (!open.length) throw new Error(NOT_READ.notConnected);
    const results = await Promise.allSettled(open.map((s) => this.send(s, "reload", {}, timeoutMs, signal)));
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length === results.length) throw failed[0].reason;
    return { reloading: results.length - failed.length };
  }

  /** Sends one request on a connection (an extension for the hub, the hub for a peer). */
  private send<T>(target: BridgeSocket, method: string, params: unknown, timeoutMs: number, signal?: AbortSignal, deadline?: number, turn?: Turn): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    // ws doesn't throw on a closing or closed socket: the call would wait out its timer (#172).
    if (target.readyState !== OPEN) return Promise.reject(new Error(NOT_SENT.gone));
    const id = randomUUID();
    const now = Date.now();
    // Taken before the timer starts, so the timer never fires before it.
    const end = Math.min(now + timeoutMs, deadline ?? Infinity);
    // A peer waits a little longer than the hub, so the hub's own timeout message wins.
    const wait = Math.max(0, end - now) + (this.role === "peer" ? 5_000 : 0);
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => this.withdraw(id, target, cancelledError(), signal?.reason === PEER_GONE);
      const done = () => signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => this.withdraw(id, target, new Error(LOST_CALL.timedOut(method))), wait);
      this.pending.set(id, {
        resolve: (v) => (done(), resolve(v as T)),
        reject: (e) => (done(), reject(e)),
        timer,
        grace: POSTS.has(method),
        window: method === "requestSend",
        socket: this.role === "hub" ? target : undefined,
        turn,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      // deadline: when this side stops waiting (same machine, same clock), so the extension
      // sends nothing to Teams after it, however long the request took to arrive. turn: it holds
      // a turn, which it gives back while it waits out a throttle (see onExtensionMessage).
      target.send(JSON.stringify({ type: "request", id, method, params, timeoutMs, deadline: end, ...(turn ? { turn: true } : {}) }));
    });
  }

  /**
   * Withdraws a call nobody waits for any more (timed out or cancelled): tells the other side
   * to drop it with {type:"cancel", id} (sides that don't know it ignore it). A send's answer
   * still counts for cancelGraceMs. So a send the user already clicked reports its real
   * outcome, and a confirmation window that closed reports "nothing was sent". Without an
   * answer by then, the call fails with `err`.
   *
   * `peerGone`: withdrawn because its peer went away. Its turn then stays taken until the
   * extension answers it or its time limit is up (see keepTurn), not just until it fails here.
   */
  private withdraw(id: string, target: BridgeSocket, err: Error, peerGone = false) {
    const p = this.pending.get(id);
    if (!p || p.withdrawn) return;
    p.withdrawn = true;
    clearTimeout(p.timer);
    if (peerGone && p.turn && target.readyState === OPEN) p.turn.stillRunning = id;
    const fail = () => {
      if (this.pending.get(id) !== p) return;
      this.pending.delete(id);
      p.reject(err);
    };
    if (target.readyState !== OPEN) return fail();
    try {
      target.send(JSON.stringify({ type: "cancel", id }));
    } catch {
      return fail();
    }
    if (!p.grace) return fail();
    p.timer = setTimeout(fail, this.opts.cancelGraceMs);
  }

  /**
   * Has the extension reload itself from disk, then waits until it is connected again.
   * Returns its version before and after. `signal` (the tool's MCP cancellation) withdraws the
   * reload request while it is unanswered, and once it is answered ends the wait for the
   * reconnect; either way the call fails as cancelled.
   */
  async reloadExtension(timeoutMs = 30_000, signal?: AbortSignal): Promise<{ before: string | null; after: string }> {
    const before = this.extension?.version ?? null;
    await this.call("reloadAll", {}, undefined, signal);
    // The extensions reload 250 ms after answering; wait for the old connections to go,
    // then for every browser to be back. Copies with another id are turned away (4409)
    // once ours is back, so only ours count when ours is connected.
    const ours = this.extensions.filter((e) => this.isOurs(e.origin)).length;
    const count = Math.max(1, ours || this.extensions.length);
    // Waits `ms`, or fails as cancelled as soon as `signal` aborts (clearing its timer).
    const sleep = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(cancelledError());
        const onAbort = () => {
          clearTimeout(timer);
          reject(cancelledError());
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    await sleep(1_000);
    const end = Date.now() + timeoutMs;
    for (; Date.now() < end; await sleep(250)) {
      if (this.connected && this.extension && this.extensions.length >= count) return { before, after: this.extension.version };
    }
    if (this.connected && this.extension) return { before, after: this.extension.version };
    throw new Error(`The extension did not reconnect within ${timeoutMs / 1000} s. Check chrome://extensions for errors.`);
  }

  private settle(msg: { id: string; ok?: boolean; result?: unknown; error?: string }) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    // Answered (a withdrawn send within its grace): the extension is done with it.
    if (p.turn?.stillRunning === msg.id) p.turn.stillRunning = undefined;
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? "extension error"));
  }

  /** Fails the pending calls (only those sent on `socket`, when given). */
  private rejectAll(reason: string, socket?: BridgeSocket) {
    for (const [id, p] of this.pending) {
      if (socket && p.socket !== socket) continue;
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private get refusedWhileDraining() {
    return this.switching ? NOT_SENT.switching : NOT_SENT.hubClosing;
  }

  /** The native host: the versions of the relaying hosts connected to it (hosts before #123's PR 5 say none). */
  get relayingHostVersions(): string[] {
    return [...this.sockets.keys()].flatMap((s) => this.relayVersions.get(s) ?? []);
  }

  /** Hub: nothing accepted is unanswered, and the extension runs nothing for a peer that left. */
  get idle(): boolean {
    return !this.busy && !this.keptTurns.size;
  }

  /**
   * The native host drains to move to a new version (#123 decision 13): new calls get "try again",
   * calls in flight have maxWaitMs, and what still runs then is cancelled. A send is different: its
   * confirmation window is always waited for, never closed (its own time limit still applies). Then
   * the bridge closes, as drainAndClose does.
   */
  async handOver(maxWaitMs = DRAIN_MAX_WAIT_MS) {
    if (this.closed) return;
    this.draining = this.switching = true;
    const sleep = () => new Promise((r) => setTimeout(r, 25));
    const serving = () => !this.closed && this.role === "hub";
    const end = Date.now() + maxWaitMs;
    while (!this.idle && Date.now() < end && serving()) await sleep();
    if (!this.idle && serving()) {
      this.switchDue = true;
      for (const [id, p] of this.pending) {
        if (!p.window && p.socket) this.withdraw(id, p.socket, new Error(LOST_CALL.updated));
      }
      // At least one tick, so the calls just cancelled are answered to their peers.
      do await sleep();
      while ([...this.pending.values()].some((p) => p.window) && serving());
    }
    await this.drainAndClose(0);
  }

  /**
   * Closes the bridge when this server's AI session ends (#112; ported from mcp-newoutlook
   * src/bridge.ts drainAndClose, PR #108 there). A hub with calls in flight (other sessions', a
   * confirmation window) first stops taking new ones: they fail as not sent (NOT_SENT.hubClosing).
   * It waits up to maxWaitMs for the running ones to be answered, then closes as close() does: a
   * call still running fails as on any close, and a send still waiting for a click is withdrawn
   * (its window closes). A peer, and a hub with nothing in flight, close at once.
   *
   * When nothing it accepted is left unanswered, it tells its peers ({type:"drained"}) just before
   * it closes: from then on it runs nothing, so a call still on its way to it never ran, and the
   * peer fails it as not sent instead of as a lost call. Peers from before #112 ignore the note.
   */
  async drainAndClose(maxWaitMs = DRAIN_MAX_WAIT_MS) {
    if (this.closed) return;
    if (this.role === "hub") {
      this.draining = true;
      const end = Date.now() + maxWaitMs;
      while (this.busy && Date.now() < end && !this.closed && this.role === "hub") await new Promise((r) => setTimeout(r, 25));
      if (this.closed) return;
      if (this.role === "hub") {
        if (!this.busy) {
          const note = JSON.stringify({ type: "drained" });
          for (const peer of this.peers) this.sendToPeer(peer, note);
        } else {
          // The bound ran out: have the extension drop what is still running first, so an open
          // confirmation window closes rather than posting on a click before it sees the close.
          for (const [id, p] of this.pending) {
            if (p.socket?.readyState !== OPEN) continue;
            try {
              p.socket.send(JSON.stringify({ type: "cancel", id }));
            } catch {
              // closing anyway
            }
          }
        }
      }
    }
    await this.close();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.retry);
    clearTimeout(this.tcpRetry);
    clearInterval(this.hostWatch);
    this.nudging?.terminate();
    clearInterval(this.keepAlive);
    this.stopPeerBeat();
    this.dropTurns();
    this.rejectAll(LOST_CALL.shuttingDown);
    this.hub?.close();
    for (const s of this.sockets.keys()) s.close();
    for (const peer of this.peers) peer.close();
    // And those still at their challenge, as stopServing does (#242): closing the listener leaves
    // them open, for the OS to reset once the process ends.
    for (const ws of this.handshaking) ws.close();
    this.handshaking.clear();
    const listeners = this.listeners;
    this.listeners = [];
    this.tcpListener = undefined;
    await Promise.all(listeners.map((l) => l.close()));
  }
}
