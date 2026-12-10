// Service worker: connects to the local MCP server (through the native host while config.json
// turns it on, else over WebSocket) and runs Teams requests inside an open Teams tab, with the
// session Teams itself uses.

import { NATIVE_MAX_MESSAGE_BYTES, Reassembler } from "./chunks.js";
import { CAPABILITIES } from "./features.js";
import { fitting, withinLimit } from "./sizes.js";
import * as teams from "./teams.js";

const VERSION = chrome.runtime.getManifest().version;
const DEFAULT_PORT = 47393;
const CONFIRM_TIMEOUT_MS = 5 * 60_000;
// One Teams request; below the server's own timeout.
const REQUEST_TIMEOUT_MS = 60_000;

const TEAMS_URLS = ["https://teams.cloud.microsoft/*", "https://teams.microsoft.com/*"];
const TEAMS_ORIGINS = TEAMS_URLS.map((u) => new URL(u).origin);
const DEFAULT_TEAMS_URL = "https://teams.cloud.microsoft/";

let ws = null;
let state = "disconnected"; // disconnected | connecting | connected | unauthorized
let lastError = null;
/**
 * What the popup shows while connected (#217), { text, until }: that the native host handed over a
 * pairing token this copy now keeps. Never the token itself. Shown until NOTICE_MS have passed, so a
 * popup opened a while later (or after a reconnect) still says it.
 */
let notice = null;
const NOTICE_MS = 10 * 60_000;
const noticeText = () => (notice && Date.now() < notice.until ? notice.text : null);

// ------------------------------------------------------------ session capture

/**
 * Teams authenticates each service (chat, teams list, people, search) with its own
 * token, sent in headers. We observe them on Teams' own requests, including those of
 * its workers, and replay them. They live in chrome.storage.session (memory only).
 * Only requests from the Teams page count (#122): another page calling the same service (Outlook
 * on the web searching substrate) neither marks the session as sent nor replaces it.
 */
function captureSession(details) {
  if (!teams.isTeamsOrigin(details.initiator)) return;
  const svc = teams.serviceOf(details.url);
  if (!svc) return;
  const headers = teams.pickHeaders(details.requestHeaders);
  if (!headers) return;
  // Whose session it is: the user its token was issued to (an object id is one tenant's).
  const oid = teams.tokenOid(headers) ?? svc.oid ?? null;
  const capture = { base: svc.base, region: svc.region ?? null, headers, at: Date.now(), oid };
  noteHelperSignIn(svc.service, details.tabId); // #338: a wait for csa in the background tab may end sooner
  const seq = ++webRequestSeq; // before recordRequest's for the same request: this listener is registered first
  const stored = (captureQueue = captureQueue.then(() => storeCapture(svc.service, capture, seq)).catch(() => {}));
  countTokenUser(svc.service, headers); // #335: after the capture is queued; sideloaded copy, while api_traffic records
  return stored;
}

const CAPTURED_SERVICES = ["chatsvc", "csa", "mt", "substrate"];
let captureQueue = Promise.resolve(); // one capture at a time, so a switch is seen in order
/** Whose session is stored, once the captures already queued are stored (a switch may be among them). */
async function signedInOid() {
  await captureQueue;
  return (await chrome.storage.session.get("oid")).oid;
}

/**
 * Stores a capture. One from another user than the signed-in one (the user switched Teams to
 * another tenant or account) retires the other services' sessions, which belong to the
 * previous one (or to nobody known), and the caches of what that user saw: the next request
 * to those services waits for Teams' own request as the new user.
 *
 * The same session again (same base, headers and user: every request Teams, or this worker in
 * its tab, makes with it) isn't written: it only marks the stored one as seen now (`seenAt`).
 *
 * A request Teams retries with the previous user's old token isn't a switch back (#77): see
 * isOldToken. Such a capture is dropped (not stored, nothing cleared) and counted.
 *
 * Any capture of the previous user within 30 s of the switch, whatever its `iat`, leaves it
 * unknown which account Teams shows (#77): the account is unsure until that switch's window
 * closes (see accountUnsure). The capture is still dropped or switched as above. A switch back it
 * causes starts a new window, unsure from the start, and keeps an unsure state already there
 * (its `unsureSince`). A third user's switch is a normal one.
 */
async function storeCapture(service, capture, seq = webRequestSeq) {
  const key = `capture:${service}`;
  const { [key]: held, oid: was, [SWITCH_KEY]: lastSwitch, [DROPPED_KEY]: dropped = NO_DROPS } = await chrome.storage.session.get([key, "oid", SWITCH_KEY, DROPPED_KEY]);
  if (sameSession(held, capture) && (!capture.oid || capture.oid === was)) {
    seenAt.set(service, capture.at);
    for (const f of [...captureSeen]) f(service);
    return;
  }
  const iat = teams.tokenIssuedAt(capture.headers);
  const unsure = !!capture.oid && !!was && was !== capture.oid && previousUserAgain(capture, lastSwitch);
  if (unsure && isOldToken(capture, iat, lastSwitch)) {
    await chrome.storage.session.set({
      [DROPPED_KEY]: { count: dropped.count + 1, lastAt: capture.at },
      [SWITCH_KEY]: { ...lastSwitch, unsureSince: lastSwitch.unsureSince ?? capture.at },
    });
    return;
  }
  seenAt.delete(service);
  const update = { [key]: capture };
  if (capture.oid) {
    if (was && was !== capture.oid) {
      const others = CAPTURED_SERVICES.filter((s) => s !== service).map((s) => `capture:${s}`);
      const held = await chrome.storage.session.get(others);
      const stale = others.filter((k) => held[k] && held[k].oid !== capture.oid);
      if (stale.length) await chrome.storage.session.remove(stale);
      forgetAccount(seq);
      // A switch back within the window: unsure from now, or since an unsure state it found (still on, being within the window).
      update[SWITCH_KEY] = { from: was, at: capture.at, iat, unsureSince: unsure ? (lastSwitch.unsureSince ?? capture.at) : null };
    }
    update.oid = capture.oid;
  }
  await chrome.storage.session.set(update);
  if (update.oid) {
    // #253: the hub learns this profile's account as soon as it is seen (or another one).
    seenOid = update.oid;
    void tellProfile();
  }
}

/**
 * The last switch of the signed-in user: { from (the previous user's oid), at (ms since 1970),
 * iat (of the token that switched, null without one), unsureSince (ms since 1970: since when
 * the account is unsure, null when it isn't) }. Kept in
 * chrome.storage.session like the captures, so a restart of this worker keeps it and a browser
 * restart clears it.
 */
const SWITCH_KEY = "accountSwitch";
/** Captures dropped as an old token of the previous user: { count, lastAt (ms since 1970) }, no account data. */
const DROPPED_KEY = "droppedOldCaptures";
const NO_DROPS = { count: 0, lastAt: null };
const OLD_TOKEN_WINDOW_MS = 30_000;

/**
 * Whether a capture of another user than the signed-in one is the previous user's old token (a
 * request Teams retries with it) rather than a switch: within 30 s of the switch, for the user it
 * switched from, issued before the token that switched. A token without a readable `iat` (or a
 * switch caused by one), a later one, a third user, or one after the 30 s switches as before.
 */
function isOldToken(capture, iat, lastSwitch) {
  if (!previousUserAgain(capture, lastSwitch)) return false;
  return Number.isFinite(iat) && Number.isFinite(lastSwitch.iat) && iat < lastSwitch.iat;
}

/** Whether a capture is of the user the last switch was from, within 30 s of that switch. */
function previousUserAgain(capture, lastSwitch) {
  return !!lastSwitch && lastSwitch.from === capture.oid && capture.at - lastSwitch.at < OLD_TOKEN_WINDOW_MS;
}

/**
 * Whether the account is unsure (#77): the previous user showed again within the last switch's
 * window, so Teams may show either. { since, until } (ms since 1970; until = the switch's `at` +
 * OLD_TOKEN_WINDOW_MS), or null. Read once the captures already queued are stored. Sends are
 * refused meanwhile (UNSURE_SEND); reads go on, with a note (UNSURE_READ).
 */
async function accountUnsure() {
  await captureQueue;
  const lastSwitch = (await chrome.storage.session.get(SWITCH_KEY))[SWITCH_KEY];
  if (lastSwitch?.unsureSince == null) return null;
  const until = lastSwitch.at + OLD_TOKEN_WINDOW_MS;
  return Date.now() < until ? { since: lastSwitch.unsureSince, until } : null;
}

/** A time as the user's clock shows it (HH:MM:SS, local), rounded up to the second. */
const clockTime = (ms) => {
  const d = new Date(Math.ceil(ms / 1000) * 1000);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
};
const UNSURE_SEND = (u) => `Teams switched accounts moments ago; try again after ${clockTime(u.until)}. Nothing was sent: until then it isn't certain which account Teams shows.`;
/** The refusal of a new chat's message, the chat being created already (the post before it went out). */
const UNSURE_CHAT_CREATED = (u) =>
  `The chat was created, but the message wasn't sent: Teams switched accounts moments ago, so it isn't certain which account Teams shows. After ${clockTime(u.until)}, check with list_chats and send the message to that chat.`;
const UNSURE_READ = (u) =>
  `Teams switched accounts moments ago: until ${clockTime(u.until)} it isn't certain that this answer is from the account Teams shows (signedInAs in get_version).`;

// service -> when Teams last sent the stored session again (in memory: no storage write for it)
const seenAt = new Map();
// Called with the service whenever its stored session is seen again (see waitForCapture).
const captureSeen = new Set();

const sameHeaders = (a = {}, b = {}) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};
/** Whether two captures hold the same session (when they were seen aside). */
const sameSession = (a, b) => !!a && a.base === b.base && (a.region ?? null) === (b.region ?? null) && (a.oid ?? null) === (b.oid ?? null) && sameHeaders(a.headers, b.headers);

const captureFilter = {
  urls: [
    "https://teams.cloud.microsoft/api/*",
    "https://teams.microsoft.com/api/*",
    "https://*.ng.msg.teams.microsoft.com/*",
    "https://substrate.office.com/*",
  ],
};

/**
 * Which endpoints Teams uses for meetings, recaps and files is not documented, so we log
 * the calls the Teams tab makes (method, host, path, header *names*, auth scheme) for the
 * api_traffic tool. Kept in chrome.storage.session, so a browser restart clears it (unless a recording
 * window is still open then, see below).
 * Recorded only while api_traffic turned recording on (record: true), for at most
 * TRAFFIC_RECORD_MS; when it ends is kept in chrome.storage.session too, so it survives a
 * restart of this worker. While the window is open, both are also kept in chrome.storage.local
 * (see restoreRecording), so a reload of the extension doesn't lose them (#345).
 */
const TRAFFIC_KEY = "traffic";
const TRAFFIC_UNTIL_KEY = "trafficUntil";
const TRAFFIC_RECORD_MS = 30 * 60_000;
let traffic = null;
let trafficSave = null; // { timer, storage }: the pending save, and the chrome.storage it goes to
let trafficQueue = Promise.resolve();
let trafficUntil = null; // ms since 1970 when recording ends (0: off); null until read from storage
/**
 * The order in which this worker heard the Teams tab's requests (captureSession and recordRequest
 * count on it), and per log entry (its key) the last one recorded under it: memory only, so after a
 * restart of this worker every stored entry counts as older than any switch it sees (#35).
 */
let webRequestSeq = 0;
const trafficSeqs = new Map();
/**
 * Per request in flight (Chrome's requestId), the key of its log entry (a promise), taken when it was sent (#338):
 * its tab marker names the background tab as it was then, so its status still lands on that entry if
 * the tab's run ended meanwhile. Dropped when Chrome reports it completed or failed; memory only, at
 * most MAX_TRAFFIC_IN_FLIGHT (the oldest go first).
 */
const trafficKeys = new Map();
const MAX_TRAFFIC_IN_FLIGHT = 1000;

async function recordingUntil() {
  await restoreOnce();
  trafficUntil ??= (await chrome.storage.session.get(TRAFFIC_UNTIL_KEY))[TRAFFIC_UNTIL_KEY] ?? 0;
  return trafficUntil;
}

// ------------------------------------------------------------ a recording across a reload (#345)

/**
 * Chrome reloads an unpacked extension (the Update button on chrome://extensions reloads all of them),
 * and that clears chrome.storage.session, where the recording window, the log and tokenUsers' counts
 * live. So while a window is open, and only then, they are also kept in chrome.storage.local: when it
 * ends, the log (written with the session's save, at most every half second) and the counts (written
 * when a new token counts). Only what api_traffic returns anyway: the log's entries (method, host,
 * path, status, header and query *names*, auth scheme) and the counts; never a token, a credential
 * header or a digest. But a path is kept as Teams sent it (up to 300 characters), so it can carry
 * conversation, thread or user ids, or a SharePoint personal site's path with file names, and these
 * now sit in Chrome's local storage database on disk while the window is open; if Chrome quits during
 * the window they stay there until the next browser start drops or restores them. Removed from chrome.storage.local when the window ends: on record: false, and
 * once its end has passed, at the next save of the log, api_traffic call or reconnect alarm (every
 * 30 s), or the start of the next worker. In the sideloaded copy only: the web store copy never
 * records, so it never writes them.
 *
 * A worker that finds no window in chrome.storage.session but one in chrome.storage.local comes after
 * a reload of the extension or a browser start (Chrome quit during the window, or before a removal
 * after its end ran); it can't tell which. It restores the window if it is still open, else drops it,
 * and api_traffic says which (restartedDuringWindow) until clear: true. The token digests stay in
 * memory only, so after either a token sent before it counts again.
 */
const LOCAL_UNTIL_KEY = "trafficWindow:until";
const LOCAL_TRAFFIC_KEY = "trafficWindow:traffic";
const LOCAL_TOKEN_USERS_KEY = "trafficWindow:tokenUsers";
const LOCAL_RECORDING_KEYS = [LOCAL_UNTIL_KEY, LOCAL_TRAFFIC_KEY, LOCAL_TOKEN_USERS_KEY];
/** chrome.storage.session: { at, restored } of the last worker start (after a reload or a browser start) that found a window in chrome.storage.local. */
const TRAFFIC_RESTART_KEY = "trafficRestart";
const WORKER_STARTED_AT = Date.now();
let restoreRun = null;
/** Whether chrome.storage.local may hold a window: null (not known to this worker), true or false. */
let localWindowHeld = null;

/** Recording is on, by the state already read. */
const recordingOpen = () => trafficUntil !== null && Date.now() < trafficUntil;

/** Once per worker, before the recording's state is first read: restores a window a reload cleared. */
function restoreOnce() {
  if (!COUNTS_TOKENS) return Promise.resolve(); // the web store copy never records
  return (restoreRun ??= restoreRecording().catch(() => {}));
}

async function restoreRecording() {
  // A restart of this worker: chrome.storage.session still holds the window, nothing to restore.
  if (TRAFFIC_UNTIL_KEY in (await chrome.storage.session.get(TRAFFIC_UNTIL_KEY))) return;
  const held = await chrome.storage.local.get(LOCAL_RECORDING_KEYS);
  const until = held[LOCAL_UNTIL_KEY];
  if (!until || Date.now() >= until) {
    localWindowHeld = false;
    if (Object.keys(held).length) await chrome.storage.local.remove(LOCAL_RECORDING_KEYS);
    if (until) await chrome.storage.session.set({ [TRAFFIC_RESTART_KEY]: { at: WORKER_STARTED_AT, restored: false } });
    return;
  }
  localWindowHeld = true;
  await chrome.storage.session.set({
    [TRAFFIC_UNTIL_KEY]: until,
    [TRAFFIC_KEY]: held[LOCAL_TRAFFIC_KEY] ?? [],
    ...(held[LOCAL_TOKEN_USERS_KEY] ? { [TOKEN_USERS_KEY]: held[LOCAL_TOKEN_USERS_KEY] } : {}),
    [TRAFFIC_RESTART_KEY]: { at: WORKER_STARTED_AT, restored: true },
  });
}

/** Removes the window from chrome.storage.local, unless known not to be there. */
function dropLocalWindow(storage = chrome.storage) {
  if (localWindowHeld === false) return Promise.resolve();
  localWindowHeld = false;
  return storage.local.remove(LOCAL_RECORDING_KEYS);
}

/** Once the window's end has passed, nothing of it stays in chrome.storage.local. */
async function dropEndedWindow() {
  if (!COUNTS_TOKENS) return;
  if (Date.now() < (await recordingUntil())) return;
  await dropLocalWindow();
}

/** What api_traffic says about a worker start that found a window in chrome.storage.local (`restart`: { at, restored }). */
function restartNote({ at, restored }) {
  const when = new Date(at).toISOString();
  const what = `At ${when} the extension started again after an extension reload (e.g. Update on chrome://extensions) or a browser start, which clear its session storage`;
  return restored
    ? `${what}, during a recording window; the recording, its log and tokenUsers were restored. ` +
        "Tokens are told apart in memory only, so a token the Teams tab sent before then is counted again if it sends it after: read tokenUsers as an upper bound. clear: true resets this."
    : `${what}, after the recording window had ended, so what that window recorded (the log and tokenUsers) was lost. clear: true resets this.`;
}

/** record: true opened a window (`until`): keep it in chrome.storage.local with the log and counts so far. record: false: drop it. */
async function keepWindow(until) {
  if (!until) return dropLocalWindow();
  traffic ??= (await chrome.storage.session.get(TRAFFIC_KEY))[TRAFFIC_KEY] ?? [];
  localWindowHeld = true;
  await chrome.storage.local.set({ [LOCAL_UNTIL_KEY]: until, [LOCAL_TRAFFIC_KEY]: traffic });
  // The counts in their own queue, after those already being counted, so an older read of them
  // can't land after a newer count's write and store a lower count.
  await (tokenUsersQueue = tokenUsersQueue
    .then(async () => {
      const counts = (await chrome.storage.session.get(TOKEN_USERS_KEY))[TOKEN_USERS_KEY];
      if (counts && recordingOpen()) await chrome.storage.local.set({ [LOCAL_TOKEN_USERS_KEY]: counts });
    })
    .catch(() => {}));
}

/**
 * Applies fn to the log one update at a time, so events that land together don't overwrite
 * each other (fn may return a promise: the next update waits for it). `ifRecording`: only while recording is on. `ifAccount`: the user a request's token
 * names; only while that user is the signed-in one, once the captures already queued are stored
 * (the request's own among them), so a switch it made counts and an old token of the previous
 * account Teams retries after a switch (#77) doesn't (#35). Saved only when fn changed the log.
 */
function updateTraffic(fn, { ifRecording = false, ifAccount = null } = {}) {
  trafficQueue = trafficQueue
    .then(async () => {
      // Read before any change, so the save knows whether the window is open, and doesn't take an
      // end not read yet for a closed window and remove it from chrome.storage.local (#345).
      const until = await recordingUntil();
      if (ifRecording && Date.now() >= until) return;
      if (ifAccount) {
        const signedIn = await signedInOid();
        if (signedIn && signedIn !== ifAccount) return;
      }
      traffic ??= (await chrome.storage.session.get(TRAFFIC_KEY))[TRAFFIC_KEY] ?? [];
      const next = await fn(traffic);
      if (next === traffic) return;
      traffic = next;
      // At most one save every half second, however busy the log (#345). The storage is taken now: the
      // save goes where the request was recorded, whatever `chrome` is by then (in tests, the next
      // test's fake or none).
      trafficSave ??= { storage: chrome.storage, timer: setTimeout(savePendingTraffic, 500) };
    })
    .catch(() => {});
  return trafficQueue;
}

/** Saves the log now if a save is pending (also for tests, instead of waiting half a second). */
export function savePendingTraffic() {
  if (!trafficSave) return;
  const { storage, timer } = trafficSave;
  clearTimeout(timer);
  trafficSave = null;
  storage.session.set({ [TRAFFIC_KEY]: traffic }).catch(() => {}); // kept in memory: the next change saves again
  // While the window is open, also where a reload of the extension doesn't clear it (#345); after it, not
  // at all. updateTraffic read when it ends before this save was due, so trafficUntil is known here.
  if (trafficUntil === null) return;
  if (recordingOpen()) {
    localWindowHeld = true;
    storage.local.set({ [LOCAL_TRAFFIC_KEY]: traffic }).catch(() => {});
  } else dropLocalWindow(storage).catch(() => {});
}

/**
 * Recorded for api_traffic but not a last call (#200): websocket (a WebSocket handshake, e.g.
 * trouter) and ping (navigator.sendBeacon). A trouter WebSocket opens once and stays open, and a
 * beacon is fire-and-forget, often sent as the page goes away, so neither on its own says the tab
 * is active; the last calls keep counting only the types they counted before.
 */
const TRAFFIC_ONLY_TYPES = ["websocket", "ping"];

/**
 * The traffic log hears these types too, so api_traffic shows a feature that talks over them, and
 * the wss:// URLs Chrome reports handshakes under (#200). Only the handshake or beacon is seen, never
 * what a socket carries; a handshake's onCompleted, if Chrome reports one, gives its status (101).
 * A socket opened before recording started (trouter opens at page load) is never seen: anything
 * sent over it later leaves no request here.
 */
const trafficFilter = { urls: [...teams.TRAFFIC_URLS, ...teams.TRAFFIC_WS_URLS], types: ["xmlhttprequest", "other", "media", ...TRAFFIC_ONLY_TYPES] };

/**
 * Whether the manifest requests every host the traffic log listens on (#218). The sideloaded copy's
 * (the repo's extension/manifest.json) does (#239). The web store copy's requests only the five Teams and
 * SharePoint hosts (scripts/package-extension.mjs), so api_traffic isn't available there and its
 * listeners aren't registered. Read from the manifest, synchronously, so the listeners are registered on load as MV3 needs.
 */
function holdsTrafficHosts() {
  const held = new Set(chrome.runtime.getManifest().host_permissions ?? []);
  return trafficFilter.urls.every((u) => held.has(u));
}

const TRAFFIC_UNAVAILABLE =
  "api_traffic isn't available in this build of the extension: it listens on the Microsoft hosts the Teams tab calls, " +
  "which this copy doesn't request (it requests only the Teams and SharePoint hosts it works with). " +
  "It works in the sideloaded copy (a clone of mcp-teams loaded unpacked, or the copy setup installs), " +
  "whose manifest.json holds teams.TRAFFIC_URLS and teams.TRAFFIC_WS_URLS in host_permissions; the web store copy leaves them out.";

// ------------------------------------------------------------ token users (#335, sideloaded copy only)

/**
 * How many of the tokens the Teams tab sent name a user (an `oid`, or the orgid in `skypeid`: what
 * teams.tokenOid reads) and how many don't, per service: { chatsvc, csa, mt, substrate, sharepoint },
 * each { named, unnamed }. For a read-only live check of how often real tokens name no user (#335),
 * which #325's cursors and #332's search depend on. Counts only: never a token, a claim value or an id.
 *
 * Dev-only, gated as the traffic log is: only in a copy whose manifest holds the api_traffic hosts
 * (holdsTrafficHosts: the sideloaded copy; the web store copy never counts, decodes or stores
 * anything for it), and only while api_traffic records (record: true, at most 30 minutes). Nothing is
 * decoded or hashed while recording is off. api_traffic reports it as tokenUsers. The counts are kept
 * in chrome.storage.session (a restart of this worker keeps them; while a window is open, also in
 * chrome.storage.local, so a reload of the extension keeps them too, #345) and carry across recording windows
 * until clear: true resets them, so one check can span several windows and a 401 renewal.
 *
 * What counts is a token, not a request or a change to the stored session. A token is told apart by
 * a SHA-256 digest of its credential headers only (teams.CREDENTIAL_HEADERS, not the other replay
 * headers), kept per service in memory only: never stored or returned, at most TOKEN_DIGESTS_MAX per
 * service, oldest out first. So the same token sent again (with another client version, or retried
 * as an old token, #77), or two tokens taking turns, each count once. chatsvc, csa, mt and substrate
 * count from the capture's request headers, and when recording starts each session held then counts
 * once, so a session Teams doesn't renew within the window still counts. SharePoint's tokens aren't
 * captured (the worker reads SharePoint with its cookies): they count from the traffic listener's
 * request headers. After a restart of this worker or a reload of the extension the digests are gone:
 * a token seen again counts again.
 */
const TOKEN_USERS_KEY = "tokenUsers";
const TOKEN_USER_SERVICES = [...CAPTURED_SERVICES, "sharepoint"];
const TOKEN_DIGESTS_MAX = 64;
/** Whether this copy counts at all, read once from the manifest: the web store copy does no work per request for it. */
const COUNTS_TOKENS = holdsTrafficHosts();
let tokenUsersQueue = Promise.resolve();
const tokenDigests = new Map(); // service -> Set of digests of the tokens counted (memory only)

/** Every service's counts from what is held, zero where none are. */
const withAllServices = (held = {}) => ({ ...Object.fromEntries(TOKEN_USER_SERVICES.map((s) => [s, { named: 0, unnamed: 0 }])), ...held });

/** Recording is off, by the state already read (null: not read yet, so not known here). */
const recordingKnownOff = () => trafficUntil !== null && Date.now() >= trafficUntil;

/** Counts a token of `service` once, in the sideloaded copy while api_traffic records. */
function countTokenUser(service, headers) {
  if (!COUNTS_TOKENS || recordingKnownOff()) return;
  // Whether it counts is decided as of now: a record: false right after doesn't drop a token already sent.
  const at = Date.now();
  const until = trafficUntil;
  tokenUsersQueue = tokenUsersQueue
    .then(async () => {
      await restoreOnce();
      if (at >= (until ?? (await recordingUntil()))) return;
      const credentials = teams.CREDENTIAL_HEADERS.map((h) => headers[h] ?? "").join("\n");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(credentials))).join(",");
      const seen = tokenDigests.get(service) ?? new Set();
      tokenDigests.set(service, seen);
      if (seen.has(digest)) return;
      seen.add(digest);
      if (seen.size > TOKEN_DIGESTS_MAX) seen.delete(seen.values().next().value);
      const which = teams.tokenOid(headers) ? "named" : "unnamed"; // only this is kept
      const counts = withAllServices((await chrome.storage.session.get(TOKEN_USERS_KEY))[TOKEN_USERS_KEY]);
      counts[service] = { ...counts[service], [which]: counts[service][which] + 1 };
      await chrome.storage.session.set({ [TOKEN_USERS_KEY]: counts });
      // The counts only (not the digests), and only while the window is open (#345).
      if (recordingOpen()) {
        localWindowHeld = true;
        await chrome.storage.local.set({ [LOCAL_TOKEN_USERS_KEY]: counts });
      }
    })
    .catch(() => {});
}

/** A Teams tab request to SharePoint with a token counts it; while recording is off nothing of it is read. */
function countSharepointToken(details) {
  if (!COUNTS_TOKENS || recordingKnownOff() || !SHAREPOINT_URL.test(details.url)) return;
  const headers = teams.pickHeaders(details.requestHeaders);
  if (headers) countTokenUser("sharepoint", headers);
}

/** When recording starts: each session held now counts once (unless it already has). */
async function countHeldTokens() {
  const held = await chrome.storage.session.get(CAPTURED_SERVICES.map((s) => `capture:${s}`));
  for (const s of CAPTURED_SERVICES) {
    const headers = held[`capture:${s}`]?.headers;
    if (headers) countTokenUser(s, headers);
  }
}

/** The counts so far, once the ones already queued are in; with clear, reset after reading. */
async function tokenUsers({ clear = false } = {}) {
  let counts = withAllServices();
  await (tokenUsersQueue = tokenUsersQueue
    .then(async () => {
      await restoreOnce();
      counts = withAllServices((await chrome.storage.session.get(TOKEN_USERS_KEY))[TOKEN_USERS_KEY]);
      if (clear) {
        tokenDigests.clear();
        await chrome.storage.session.remove(TOKEN_USERS_KEY);
        if (localWindowHeld !== false) await chrome.storage.local.remove(LOCAL_TOKEN_USERS_KEY);
      }
    })
    .catch(() => {}));
  return counts;
}

function recordRequest(details) {
  if (!teams.isTeamsOrigin(details.initiator)) return;
  countSharepointToken(details);
  if (recordingKnownOff()) return; // nothing of it is read while recording is off
  // #338: tab says whether the background tab sent it, as known now (#366: that may take a read of
  // chrome.storage.session, so the update is queued now, in the order Chrome reported the requests, and waits for it).
  const entry = helperTabOf(details.tabId).then((helper) => teams.summarizeRequest(details, helper));
  const key = entry.then((e) => e.key);
  key.catch(() => {}); // a failure shows where the key is awaited, if it is
  trafficKeys.delete(details.requestId); // a redirect sends it again: newest last
  trafficKeys.set(details.requestId, key);
  if (trafficKeys.size > MAX_TRAFFIC_IN_FLIGHT) trafficKeys.delete(trafficKeys.keys().next().value);
  // The user its token names, if one does: compared in memory only, never logged or stored.
  const oid = teams.tokenOid(teams.pickHeaders(details.requestHeaders) ?? {});
  const seq = ++webRequestSeq;
  return updateTraffic(
    async (list) => {
      const e = await entry;
      trafficSeqs.set(e.key, seq);
      return teams.recordTraffic(list, e);
    },
    { ifRecording: true, ifAccount: oid },
  );
}

/**
 * The hosts the extension works with, which every copy's manifest requests (#218), and the request types that count as the Teams tab's calls (not
 * a WebSocket handshake or a beacon, #200). The last calls are taken from these, with or without the
 * api_traffic hosts, so get_version's lastTeamsCall and lastSignedInCall work in every build.
 */
const callsFilter = {
  urls: [...teams.EXTENSION_HOSTS],
  types: ["xmlhttprequest", "other", "media"],
};

/**
 * Not a call from the background tab opened to recapture a session (#103): it isn't the user's tab, and
 * its signed-in calls would hide that the user's own tab is stuck at sign-in. Which tab that is, helperTabOf
 * tells (a restarted worker still knows it); the time is taken before its read. If the read fails, the call counts.
 *
 * Accepted gap: once the user switches to the helper tab, userTeamsTabs counts it as theirs, but its
 * calls are still skipped here until the run ends and forgets the tab (at most the recovery wait,
 * RECAPTURE_WAIT_MS). webRequest details don't say whether the tab is active, and a chrome.tabs.get
 * on every Teams call isn't worth that short window.
 */
async function noteTeamsCall(details) {
  if (!teams.isTeamsOrigin(details.initiator)) return;
  const at = Date.now();
  if ((await helperTabOf(details.tabId)) != null) return;
  return noteCall(details, at);
}

/**
 * When the Teams tab last made a call, and when it last made a signed-in one (with credentials, to a
 * service whose session is captured), always, whether or not api_traffic records (#103): get_version tells from them
 * a tab stuck at sign-in or asleep from a call the capture missed. Only the time and the host, never
 * a URL, header value or token. Kept in chrome.storage.session like the captures, so a restart of
 * this worker keeps them and a browser restart clears them; saved at most every half second.
 */
const CALLS_KEY = "teamsCalls";
const NO_CALLS = { lastTeamsCall: null, lastSignedInCall: null };
let calls = null; // { lastTeamsCall, lastSignedInCall }: each { at (ms since 1970), host } or null; null until read
let callsQueue = Promise.resolve();
let callsSave = null; // { timer, store }: the pending save, and the storage it goes to

function teamsCalls() {
  callsQueue = callsQueue.then(async () => {
    try {
      calls ??= (await chrome.storage.session.get(CALLS_KEY))[CALLS_KEY] ?? NO_CALLS;
    } catch {
      calls ??= NO_CALLS; // unreadable: start over rather than lose the calls from now on
    }
  });
  return callsQueue.then(() => calls);
}

function noteCall(details, at) {
  const call = { at, host: new URL(details.url).host };
  // Signed in: credentials to a service whose session a capture would store (not e.g. Graph or authsvc).
  const signedIn = !!teams.serviceOf(details.url) && !!teams.pickHeaders(details.requestHeaders);
  // A call is noted once its helper tab read is back (noteTeamsCall), so an older call may come after a
  // newer one: neither last call ever moves back in time.
  const later = (held) => (held && held.at > at ? held : call);
  return teamsCalls().then((held) => {
    calls = { lastTeamsCall: later(held.lastTeamsCall), lastSignedInCall: signedIn ? later(held.lastSignedInCall) : held.lastSignedInCall };
    if (callsSave) return;
    // The storage is taken now: the save goes where the calls were seen, whatever `chrome` is by then
    // (in tests, the next test's fake or none).
    const store = chrome.storage.session;
    callsSave = { store, timer: setTimeout(savePendingCalls, 500) };
  });
}

/** Saves the last calls now if a save is pending (also for tests, instead of waiting half a second). */
export function savePendingCalls() {
  if (!callsSave) return;
  const { store, timer } = callsSave;
  clearTimeout(timer);
  callsSave = null;
  store.set({ [CALLS_KEY]: calls }).catch(() => {});
}

const callAt = (c) => (c ? { at: new Date(c.at).toISOString(), host: c.host } : null);

/** For status: whether the account is unsure (#77), { since, until } as ISO times, or null. */
async function accountUnsureStatus() {
  const u = await accountUnsure();
  return u && { since: new Date(u.since).toISOString(), until: new Date(u.until).toISOString() };
}

/** For status: how many captures were dropped as an old token of the previous user, and when the last one was (#77). */
async function droppedOldCaptures() {
  const { count, lastAt } = (await chrome.storage.session.get(DROPPED_KEY))[DROPPED_KEY] ?? NO_DROPS;
  return { count, lastAt: lastAt == null ? null : new Date(lastAt).toISOString() };
}

function recordCompleted(details) {
  if (!teams.isTeamsOrigin(details.initiator)) return;
  if (recordingKnownOff()) { // nothing was recorded for it: no key to rebuild, no storage read
    trafficKeys.delete(details.requestId);
    return;
  }
  // The entry it was recorded under, if this worker heard it sent; else (#366: the worker restarted while
  // it was in flight) the entry its URL, method and tab name now.
  const key = trafficKeys.get(details.requestId) ?? helperTabOf(details.tabId).then((helper) => teams.summarizeRequest(details, helper).key);
  trafficKeys.delete(details.requestId);
  updateTraffic(async (list) => teams.recordStatus(list, await key, details.statusCode), { ifRecording: true });
}

/** The service's captured session; its `at` is when Teams last sent it (stored, or seen again since). */
async function getCapture(service) {
  const key = `capture:${service}`;
  const cap = (await chrome.storage.session.get(key))[key] ?? null;
  const seen = seenAt.get(service);
  return cap && seen > cap.at ? { ...cap, at: seen } : cap;
}

/** Whether Teams' chat session is held and its token names no user (it may be anyone's, #332). */
async function namelessChatSession() {
  const cap = await getCapture("chatsvc");
  return !!cap && !cap.oid;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits until Teams sends the service a session after `since` (a new one, or the stored one
 * again); null on timeout. Listens for the capture instead of asking for it. `rejected`: the
 * headers Teams refused (401); that session sent again (by Teams, or replayed by another call)
 * doesn't count, only one with other credentials. `signal`: aborting it ends the wait (null).
 */
function waitForCapture(service, since, timeoutMs, rejected = null, signal = null) {
  const key = `capture:${service}`;
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (cap) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(onChanged);
      captureSeen.delete(onSeen);
      signal?.removeEventListener("abort", onAbort);
      resolve(cap);
    };
    const onAbort = () => finish(null);
    signal?.addEventListener("abort", onAbort);
    // Run from listeners, with nobody to hear a failure: a storage read that fails is like no
    // session yet (the next capture, or the timeout, ends the wait).
    const check = async () => {
      const cap = await getCapture(service).catch(() => null);
      if (cap && cap.at > since && !(rejected && sameHeaders(cap.headers, rejected))) finish(cap);
    };
    const onChanged = (changes, area) => area === "session" && changes[key]?.newValue && check();
    const onSeen = (s) => s === service && check();
    const timer = setTimeout(() => finish(null), timeoutMs);
    chrome.storage.onChanged.addListener(onChanged);
    captureSeen.add(onSeen);
    check();
  });
}

const OPEN_TAB_WAIT_MS = 60_000;
let autoTabId = null; // the tab this extension opened, reused while it exists
let opening = null; // Promise of the tab being opened, so parallel calls open one

/**
 * With no Teams tab open, opens one in the background (pinned, not focused) and waits
 * until Teams has signed in and made its first chat request.
 */
function openTeamsTab() {
  opening ??= (async () => {
    const since = Date.now();
    let tab = autoTabId === null ? null : await chrome.tabs.get(autoTabId).catch(() => null);
    if (!tab) {
      tab = await chrome.tabs
        .create({ url: DEFAULT_TEAMS_URL, active: false, pinned: true })
        // No browser window open: open Teams in a new one, without taking focus.
        .catch(async () => (await chrome.windows.create({ url: DEFAULT_TEAMS_URL, focused: false })).tabs[0]);
      autoTabId = tab.id;
    }
    const cap = await waitForCapture("chatsvc", since, OPEN_TAB_WAIT_MS);
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (!current) throw new Error("The Teams tab that was opened was closed. Try again, or open Teams yourself.");
    if (!cap) {
      // Without the tabs permission (#218), the URL of a tab off the Teams hosts, such as Microsoft's
      // sign-in page, reads as undefined: then say which tab rather than where it is.
      const at = current.url || current.pendingUrl;
      const where = at ? `Sign in there (${at.split("/").slice(0, 3).join("/")})` : "Sign in in the Teams tab that was opened (it may show a Microsoft sign-in page or an account picker)";
      throw new Error(`Teams was opened in a background tab but isn't signed in yet. ${where}, then try again.`);
    }
    await waitForTabLoaded(tab.id);
    return current;
  })().finally(() => (opening = null));
  return opening;
}

// The tabs a request can run in: Teams, and SharePoint (transcripts), found with one lookup.
const TEAMS_TAB = /^https:\/\/(teams\.cloud\.microsoft|teams\.microsoft\.com)\//;
const TAB_URLS = [...TEAMS_URLS, "https://*.sharepoint.com/*"];

/**
 * The open Teams and SharePoint tabs. A call (`ctx`) looks them up once and reuses the list
 * (with the tabs it opened added, see knownTab); without one, every time.
 */
function openTabs(ctx) {
  if (!ctx) return chrome.tabs.query({ url: TAB_URLS });
  ctx.tabs ??= chrome.tabs.query({ url: TAB_URLS });
  return ctx.tabs;
}

/** Adds a tab the call opened (or found ready) to its list, so its next request finds it. */
function knownTab(ctx, tab) {
  if (ctx?.tabs) ctx.tabs = ctx.tabs.then((list) => [...list.filter((t) => t.id !== tab.id), tab]);
  return tab;
}

/**
 * The user's Teams tabs among `tabs`: never the background tab opened to recapture a session while
 * it is recorded (it closes soon, and a request running there would fail with it). Once the user
 * switched to it (it opens inactive, so active means they did), it is kept, so it counts like
 * any other at once, before the worker forgets it.
 */
async function userTeamsTabs(tabs) {
  const helper = await helperTabId();
  return tabs.filter((t) => TEAMS_TAB.test(t.url ?? "") && (t.id !== helper || t.active));
}

/**
 * The Teams tab to run requests in: one on the origin of the service's capture (else any), a
 * loaded and awake one first, then one still loading. Only when every tab on the capture's origin
 * is asleep (discarded) does an awake one on Teams' other origin come before them (#35). With
 * only the helper open, it opens one as with none (the helper is about to close), except for a
 * call that requireTeamsTab checked: that one fails as it would have with none open (#280).
 */
async function findTeamsTab(origin, ctx = null) {
  const tabs = await userTeamsTabs(await openTabs(ctx));
  if (!tabs.length && ctx?.neverOpenTab) throw noTeamsTab();
  if (!tabs.length) return knownTab(ctx, await openTeamsTab());
  const sameOrigin = tabs.filter((t) => origin && t.url?.startsWith(origin));
  const pool = sameOrigin.length ? sameOrigin : tabs;
  const awake = (t) => !t.discarded;
  const ready = (t) => awake(t) && t.status === "complete";
  // Teams' other origin only when every tab on the capture's is asleep (#35): one still loading
  // there is waited for (sendTo, or it calls its services by itself).
  const other = pool.every((t) => t.discarded) ? (tabs.find(ready) ?? tabs.find(awake)) : undefined;
  return pool.find(ready) ?? other ?? pool.find(awake) ?? pool[0];
}

const NO_TEAMS_TAB = "There is no Teams tab open. Open Teams in your browser, sign in, then try again.";
/**
 * The error for no Teams tab: thrown only while a call looks for the tab to run in, before
 * anything goes to Teams (a post never looks again once sent), so `noTeamsTab` means not sent.
 */
const noTeamsTab = () => Object.assign(new Error(NO_TEAMS_TAB), { noTeamsTab: true });
/** send_to_self's refusal without a Teams tab (#311): it never opens one, and nothing went out. */
const NO_TAB_NOT_SENT = "Nothing was sent: there is no Teams tab open. Open Teams in your browser, sign in, then try again.";

/**
 * For list_teams, list_chats and list_meetings (#338): with no Teams tab open, say so now rather than open one and wait.
 * The call (`ctx`) then never opens one, also when its tab closes later (findTeamsTab, #280).
 */
async function requireTeamsTab(ctx) {
  if (ctx) ctx.neverOpenTab = true;
  const tabs = await userTeamsTabs(await openTabs(ctx));
  if (!tabs.length) throw noTeamsTab();
}

// Teams keeps routing for a moment after the page has loaded.
const SETTLE_MS = 1_000;

/**
 * Waits until the tab is `ready(tab)`, listening for its updates: resolves with the tab, null
 * once it is closed, or undefined after timeoutMs.
 */
function waitForTab(tabId, ready, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(result);
    };
    const onUpdated = (id, _change, tab) => id === tabId && ready(tab) && finish(tab);
    const onRemoved = (id) => id === tabId && finish(null);
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(
      (t) => ready(t) && finish(t),
      () => finish(null),
    );
  });
}

async function waitForTabLoaded(tabId, timeoutMs = 30_000) {
  if (await waitForTab(tabId, (t) => t.status === "complete", timeoutMs)) await sleep(SETTLE_MS);
}

// service -> { promise (capture|null), waiting (calls), kept, stop }, so parallel calls for a service wait once
const refreshing = new Map();

/**
 * A captured token is lost when the extension reloads and expires after about an hour.
 * Teams' next own request to the service brings a fresh one; if none comes within
 * `quickWaitMs`, Teams is opened in a background tab (recaptureInHelperTab), whose requests
 * bring the session. The user's own Teams tab is never reloaded (a call or meeting there would
 * drop): null when the session didn't come back (the caller fails with SERVICE_HELP), or, for
 * csa, it fails with CSA_CACHED when Teams signed in there but didn't fetch its team list (#338).
 * Search (substrate) gets no background tab: Teams signs in to it only once its search box was
 * used, so a tab that just loaded wouldn't bring it. Nor does a user's tab that is still loading:
 * it calls its services by itself, so the call waits for that (at most LOADING_TAB_WAIT_MS).
 * `rejected`: the headers of a session Teams refused (401), which doesn't count as a fresh one.
 * A call (`ctx`) that is withdrawn stops waiting at once (its reason); once every call waiting
 * for the service was withdrawn, the wait itself is dropped, so the background tab doesn't stay
 * open for nobody (a call without a ctx never withdraws).
 */
function refreshSession(service, tab, { quickWaitMs = 4_000, rejected = null } = {}, ctx = null) {
  if (ctx?.cancelled) return Promise.reject(ctx.reason);
  let entry = refreshing.get(service);
  if (!entry) {
    const since = Date.now();
    const stop = new AbortController();
    const { signal } = stop;
    entry = { waiting: 0, kept: false, stop };
    const self = entry;
    entry.promise = (async () => {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current?.status === "loading") return waitForCapture(service, since, LOADING_TAB_WAIT_MS, rejected, signal);
      const quick = quickWaitMs ? await waitForCapture(service, since, quickWaitMs, rejected, signal) : null;
      if (quick) return quick;
      if (service === "substrate" || signal.aborted) return null;
      return recaptureInHelperTab(service, teamsOrigin(tab), since, rejected, signal);
    })().finally(() => refreshing.get(service) === self && refreshing.delete(service));
    refreshing.set(service, entry);
  }
  if (!ctx) {
    entry.kept = true;
    return entry.promise;
  }
  const self = entry;
  self.waiting++;
  const stopWatching = ctx.onCancel(() => {
    if (--self.waiting > 0 || self.kept) return;
    // Nobody waits for it anymore: a later call starts afresh.
    if (refreshing.get(service) === self) refreshing.delete(service);
    self.stop.abort();
  });
  self.promise.then(stopWatching, stopWatching);
  return guarded(self.promise, ctx);
}

const teamsOrigin = (tab) => {
  const url = tab?.url || tab?.pendingUrl;
  return TEAMS_TAB.test(url ?? "") ? new URL(url).origin : new URL(DEFAULT_TEAMS_URL).origin;
};

// After a reload: how long Teams' own requests get to bring the session back. Then, as after any
// missing or rejected session, how long Teams in the background tab gets to sign in.
const RECAPTURE_GRACE_MS = 15_000;
const RECAPTURE_WAIT_MS = 60_000;
// #338: Teams v2 may read its team list from its cache on a load, so the background tab can sign in
// and never ask csa. A wait for csa stops this long after Teams there signed in (its first
// signed-in chatsvc or mt request), rather than at RECAPTURE_WAIT_MS. Unverified: the one success
// seen live took about 16.5 s from the call's start, so this leaves some room over it.
const CSA_AFTER_SIGNIN_MS = 20_000;
// A call that joins the background tab late still waits at least this long (the tab stays open for it).
const RECAPTURE_JOIN_MIN_MS = 20_000;
// How long a call waits for a user's Teams tab that is still loading to bring the session.
const LOADING_TAB_WAIT_MS = 30_000;
let recapturing = null; // Promise of recaptureMissingChatSession while it runs, so a second trigger starts none
// The background tab (one at a time), kept in chrome.storage.session so a later worker can close it.
const HELPER_TAB_KEY = "recaptureHelperTab";
// The background tab's run while it is open: { since, waits (Promise<capture|null>[]), tabGone, done,
// closing, tabId (once opened), signedIn (resolves at Teams' first signed-in request there), markSignedIn }.
let helperRun = null;

/**
 * Opens Teams (`origin`) in a background tab, where it signs in and calls its services as on any
 * load, and waits until `service` is captured there (other credentials than `rejected`), at most
 * RECAPTURE_WAIT_MS from when the tab was opened, or RECAPTURE_JOIN_MIN_MS for a call that joins
 * late: the capture, or null. A wait for csa ends sooner, failing with CSA_CACHED, once Teams there
 * signed in and CSA_AFTER_SIGNIN_MS passed without a csa request (#338: it read its team list from
 * its cache). One tab at a time: a call for another service while it is open
 * waits on the same tab, which closes once every wait asked of it ended (unless the user switched
 * to it), or as soon as the user closes it. It never reloads or scripts the user's own Teams tab.
 * `signal`: aborting it ends this wait (null) when nobody waits for it anymore, so the tab closes
 * once no other wait is left.
 */
function recaptureInHelperTab(service, origin, since = Date.now(), rejected = null, signal = null) {
  if (!helperRun || helperRun.closing) {
    const run = { since: Date.now(), waits: [], closing: false, tabId: null };
    run.signedIn = new Promise((r) => (run.markSignedIn = r));
    let tabClosed;
    run.tabGone = new Promise((r) => (tabClosed = r));
    let tabId = null;
    let closed = false;
    const onRemoved = (id) => id === tabId && tabClosed();
    const previous = helperRun?.done;
    run.done = (async () => {
      await previous; // a run still closing its tab finishes first: one background tab at a time
      chrome.tabs.onRemoved.addListener(onRemoved);
      const tab = await chrome.tabs.create({ url: `${origin}/`, active: false });
      tabId = run.tabId = tab.id;
      await chrome.storage.session.set({ [HELPER_TAB_KEY]: tab.id });
      // Until every wait settled, including those that joined meanwhile, or the user closed the tab.
      for (let n = -1; n !== run.waits.length; ) {
        n = run.waits.length;
        await Promise.race([Promise.all(run.waits), run.tabGone]);
      }
      run.closing = true;
      closed = true;
      await closeHelperTab(tab.id);
    })()
      .catch(() => {})
      .finally(async () => {
        run.closing = true;
        chrome.tabs.onRemoved.removeListener(onRemoved);
        tabClosed();
        // Something failed after the tab was opened (e.g. recording it): it isn't left open.
        if (tabId !== null && !closed) await closeHelperTab(tabId).catch(() => {});
        if (helperRun === run) helperRun = null;
      });
    helperRun = run;
  }
  const run = helperRun;
  const left = Math.max(run.since + RECAPTURE_WAIT_MS - Date.now(), RECAPTURE_JOIN_MIN_MS);
  if (service !== "csa") {
    const wait = Promise.race([waitForCapture(service, since, left, rejected, signal), run.tabGone.then(() => null)]);
    run.waits.push(wait);
    return wait;
  }
  // csa: also ends CSA_AFTER_SIGNIN_MS after Teams there signed in (from when this wait saw it).
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  if (signal?.aborted) stop.abort();
  else signal?.addEventListener("abort", onAbort);
  let cutTimer = null;
  const cached = new Promise((resolve) => {
    run.signedIn.then(() => {
      if (!stop.signal.aborted) cutTimer = setTimeout(() => resolve(CSA_CACHED_RESULT), CSA_AFTER_SIGNIN_MS);
    });
  });
  const wait = Promise.race([waitForCapture(service, since, left, rejected, stop.signal), run.tabGone.then(() => null), cached]).then((cap) => {
    clearTimeout(cutTimer);
    signal?.removeEventListener("abort", onAbort);
    stop.abort(); // ends whichever wait didn't win
    if (cap === CSA_CACHED_RESULT) throw csaUnavailable(CSA_CACHED);
    return cap;
  });
  run.waits.push(wait.catch(() => null)); // the tab closes once this wait ended, failed or not
  return wait;
}

/**
 * Notes that Teams in the background tab signed in: a signed-in chatsvc or mt request from that tab (#338).
 * Only this worker's run's own tab counts, not the one helperTabOf may read from storage: that may be an older
 * run's tab still closing, whose sign-in says nothing of this run's, and a restarted worker has no run to note it for.
 */
function noteHelperSignIn(service, tabId) {
  if ((service === "chatsvc" || service === "mt") && helperRun && teams.requestTab(tabId, helperRun.tabId) === "helper") helperRun.markSignedIn();
}

/** The id of that background tab while it is recorded, else null. */
async function helperTabId() {
  const { [HELPER_TAB_KEY]: tabId } = await chrome.storage.session.get(HELPER_TAB_KEY);
  return tabId ?? null;
}

/**
 * `tabId` if a request Chrome reports from it now comes from the background tab the extension opened, else
 * null (#366): this worker's run's tab, or the one chrome.storage.session holds (helperTabId), so a restarted
 * worker, or a new run while an older run's tab is still closing, still knows it. Its read starts at once,
 * before any await, so it sees the tab as it was when Chrome reported the request. If it fails, null.
 * Not known: a request the tab makes before chrome.tabs.create has resolved.
 */
async function helperTabOf(tabId) {
  if (teams.requestTab(tabId, helperRun?.tabId ?? null) === "helper") return tabId;
  const stored = await helperTabId().catch(() => null);
  return teams.requestTab(tabId, stored) === "helper" ? tabId : null;
}

/** The Teams tabs that have loaded and are awake (not discarded or unloaded). */
async function awakeTeamsTabs() {
  return (await chrome.tabs.query({ url: TEAMS_URLS })).filter((t) => TEAMS_TAB.test(t.url ?? "") && !t.discarded && t.status === "complete");
}

/**
 * Chrome clears chrome.storage.session when the extension is reloaded or updated, and when the
 * browser restarts, so the captured sessions are gone; a Teams tab left in the background may
 * not call its services again for a long time (a tab restored at a browser start may even have
 * made its first calls before this worker listened). Unless Teams does so within
 * RECAPTURE_GRACE_MS, this gets the chat session back through the background tab
 * (recaptureInHelperTab). Nothing is done without a Teams tab that has loaded and is awake: one
 * still loading calls its services itself, and a discarded or unloaded one isn't woken.
 */
function recaptureMissingChatSession() {
  recapturing ??= (async () => {
    const since = Date.now();
    if (await getCapture("chatsvc")) return true;
    const awake = await awakeTeamsTabs();
    if (!awake.length) return false; // nothing decided: no Teams tab loaded and awake
    if (await waitForCapture("chatsvc", since, RECAPTURE_GRACE_MS)) return true;
    await recaptureInHelperTab("chatsvc", teamsOrigin(awake[0]), since);
    return true;
  })()
    .catch(() => false)
    .finally(() => (recapturing = null));
  return recapturing;
}

// Set in chrome.storage.session once this browser session's (or extension load's) check for a
// missing chat session has finished, so it runs once: a Teams tab stuck at sign-in gets one
// background tab, not one per alarm.
const START_CHECK_KEY = "startRecaptureChecked";

/**
 * After a browser start, an extension reload or update, and on each reconnect alarm: once per
 * browser session, recaptureMissingChatSession (calls while it runs share that run). The flag is
 * set only once the run has finished and decided something, so a worker suspended mid-run, or a
 * Teams tab still loading or asleep, leaves it unset: a later alarm checks again.
 * Use this, not recaptureMissingChatSession, for any new trigger.
 */
async function recaptureOnce() {
  if ((await chrome.storage.session.get(START_CHECK_KEY))[START_CHECK_KEY]) return;
  if (await recaptureMissingChatSession()) await chrome.storage.session.set({ [START_CHECK_KEY]: true });
}

/** Closes the background tab, unless the user switched to it, and forgets it. */
async function closeHelperTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && !tab.active) await chrome.tabs.remove(tabId).catch(() => {});
  if ((await helperTabId()) === tabId) await chrome.storage.session.remove(HELPER_TAB_KEY);
}

/**
 * A worker suspended while its background tab was open never closed it (Teams there may sit on
 * a sign-in page): the next worker closes it when it wakes.
 */
async function closeLeftoverHelperTab() {
  if (helperRun) return; // this worker's own run closes it
  const tabId = await helperTabId();
  if (tabId != null) await closeHelperTab(tabId);
}

// Exported for the tests: the server recognises the missing-session errors by this wording (src/sessionNote.ts).
/** A session Teams refused (401) on a call that never waits for a new one (ctx.noRefresh): it was not sent. */
const SESSION_EXPIRED = "Nothing was sent: the Teams session expired; open Teams on the PC and try again.";

/** recaptureInHelperTab's result for a csa wait that ended CSA_AFTER_SIGNIN_MS after the sign-in. */
const CSA_CACHED_RESULT = Symbol("csa cached");
/**
 * #338: Teams signed in, in the background tab, but (likely) read its team list from its cache, so csa was
 * never sent. Starts like SERVICE_HELP.csa, but the server's sessionNote doesn't replace its remedy:
 * the tab isn't stuck at sign-in, and a reload of the user's tab doesn't make Teams fetch the list
 * either (it reads the same cache).
 */
export const CSA_CACHED =
  "Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list there (it likely read it from its cache).";

/**
 * #361: the error for a csa wait that failed (SERVICE_HELP.csa once the wait for the session ended
 * without it, or CSA_CACHED), marked so that list_chats can fall back to chatsvc's conversation
 * list, and list_teams and list_meetings can say they are unavailable, without reading its text.
 */
const csaUnavailable = (message) => Object.assign(new Error(message), { csaUnavailable: true });

/** A service's session didn't come back after the wait for it: SERVICE_HELP, marked for csa (#361). */
const sessionNotBack = (service) => (service === "csa" ? csaUnavailable(SERVICE_HELP.csa) : new Error(SERVICE_HELP[service]));

export const SERVICE_HELP = {
  chatsvc: "Teams' chat session is not available. Reload the Teams tab and try again.",
  csa: "Teams' team list session is not available. Reload the Teams tab and try again.",
  mt: "Teams' people session is not available. Reload the Teams tab and try again.",
  substrate:
    "Teams' search session is not available yet. Click into the search box at the top of Teams once (that makes Teams sign in to search), then try again.",
};

/**
 * Runs inside the Teams page (MAIN world) so cookies and origin are the page's own.
 * status 0: no answer (network error, or the deadline passed). `deadline` is absolute
 * (ms since 1970): a tab that runs this only later (frozen or discarded) sends nothing after it.
 * `origins`: the pages it may send from (Teams', or the SharePoint origin it reads): a tab that
 * went elsewhere since it was looked up sends nothing, so the headers never reach another
 * page (`notHere`, #189).
 */
async function pageFetch(url, method, headers, body, deadline, origins) {
  if (!origins.includes(location.origin)) return { status: 0, text: "", notHere: true };
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) return { status: 0, text: "", error: "timeout" };
  try {
    const res = await fetch(url, {
      method,
      credentials: "include",
      headers: body == null ? headers : { ...headers, "content-type": "application/json" },
      body: body == null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, text: await res.text(), location: res.headers.get("location"), retryAfter: res.headers.get("retry-after") };
  } catch (err) {
    return { status: 0, text: "", error: err?.name === "TimeoutError" ? "timeout" : String(err?.message ?? err) };
  }
}

/** 60, 0.5: seconds for a message. */
const secondsOf = (ms) => +(ms / 1000).toFixed(1);

/** How long after its deadline a tab script may take to report back before the tab counts as frozen. */
const SCRIPT_MARGIN_MS = 1_000;

/**
 * How long a tab script may take to come back before the worker looks whether the browser
 * discarded (put to sleep) its tab: a discarded tab runs no script, so waiting longer is for nothing.
 */
const DISCARD_CHECK_MS = 1_000;
// Only for reads (see runInTab): a post into a sleeping tab isn't failed early, so this never
// reaches sendFailure, where "may have been posted" would contradict it.
const TAB_ASLEEP =
  "The Teams tab is asleep (the browser discarded it to save memory), so it didn't run this read. Switch to the Teams tab to wake it, then try again.";

/** An error after which the request may have reached Teams (no answer came): `outcomeUnknown`. */
function unanswered(message) {
  return Object.assign(new Error(message), { outcomeUnknown: true });
}

/**
 * unanswered, because of the tab: its script failed (`tabFailed: "script"`: closed, reloaded or
 * gone elsewhere; a page on another origin, where pageFetch sends nothing, is notSentHere) or
 * its fetch failed without a timeout (`"fetch"`: e.g. offline). The call's next request looks
 * the tabs up again.
 */
function tabFailed(kind, message, ctx) {
  if (ctx) ctx.tabs = null;
  return Object.assign(unanswered(message), { tabFailed: kind });
}

/**
 * The tab went to a page that isn't the request's origin, so pageFetch sent nothing: a tab
 * failure (the call's next request looks the tabs up again) that is known not to have reached
 * Teams, so a post isn't reported as maybe posted (#189).
 */
function notSentHere(ctx) {
  if (ctx) ctx.tabs = null;
  return Object.assign(new Error("The tab went to another page before the request ran there, so nothing was sent. Try again."), { tabFailed: "script" });
}

/**
 * One fetch in the tab, by REQUEST_TIMEOUT_MS or the request's deadline (ctx), whichever
 * comes first. Nothing starts once the request was withdrawn, and a tab that doesn't run
 * the script in time (frozen, discarded) fails the call instead of holding it.
 *
 * A tab the browser discarded since it was looked up runs no script at all. For a read
 * (`repeatable`), when the script hasn't come back after DISCARD_CHECK_MS the tab is looked at
 * once, and a discarded one fails as a tab failure (tabFailed "script", #35), so sendTo sends the
 * read once more in a Teams tab that is awake. The discarded tab is never woken (README "When
 * Teams has no session"). A post isn't checked: its script may still run if the user wakes the
 * tab before the deadline, so failing it early would invite a second post. It waits as before.
 */
async function runInTab(tab, url, method, headers, body, ctx = null, { repeatable = false } = {}) {
  ctx?.check();
  const start = Date.now();
  const deadline = Math.min(start + REQUEST_TIMEOUT_MS, ctx?.deadline ?? Infinity);
  const seconds = secondsOf(deadline - start);
  let timer;
  const scriptTimeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(unanswered(`The Teams tab did not run the request within ${seconds} s (it may be frozen or asleep). Reload the Teams tab and try again.`)),
      deadline - start + SCRIPT_MARGIN_MS,
    );
  });
  const run = chrome.scripting
    .executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: pageFetch,
      // executeScript can't pass undefined.
      args: [url, method, headers, body ?? null, deadline, SHAREPOINT_URL.test(url) ? [new URL(url).origin] : TEAMS_ORIGINS],
    })
    // E.g. the tab closed or reloaded while the request ran: it may have reached Teams.
    .catch((err) => {
      throw tabFailed("script", String(err?.message ?? err), ctx);
    });
  let settled = false;
  let discardCheck;
  const asleep = new Promise((_, reject) => {
    if (!repeatable) return; // a post: never failed while its script may still run
    discardCheck = setTimeout(() => {
      // Any failure to look (the tab closed: its script fails by itself) leaves the wait as it was.
      Promise.resolve()
        .then(() => chrome.tabs.get(tab.id))
        .then(
          (t) => t?.discarded && !settled && reject(tabFailed("script", TAB_ASLEEP, ctx)),
          () => {},
        );
    }, DISCARD_CHECK_MS);
  });
  asleep.catch(() => {}); // it may lose the race
  let injection;
  try {
    [injection] = await guarded(Promise.race([run, scriptTimeout, asleep]), ctx);
  } finally {
    settled = true;
    clearTimeout(timer);
    clearTimeout(discardCheck);
  }
  const res = injection?.result;
  if (!res) throw tabFailed("script", "Could not run inside the Teams tab. Reload the Teams tab and try again.", ctx);
  if (res.notHere) throw notSentHere(ctx);
  if (res.status === 0) {
    // The deadline passed: say that rather than "Teams did not answer". A fetch that timed out gave
    // up at `deadline`, even if this clock reads a moment earlier (its timer fired first, #309); when
    // that was the request's own deadline (not REQUEST_TIMEOUT_MS or a view's earlier one), it is the
    // request's time limit.
    ctx?.check(res.error === "timeout" ? deadline : undefined);
    // A fetch that failed may have been sent already (a reset connection, no answer in time).
    if (res.error === "timeout") throw unanswered(`Teams did not answer within ${seconds} s. Reload the Teams tab and try again.`);
    throw tabFailed("fetch", `Could not reach Teams: ${res.error}`, ctx);
  }
  return res;
}

// ------------------------------------------------------------ throttling

/**
 * Gate key -> when it may be sent to again (ms since 1970), after a 429. A gate is per service
 * and where it lives: its captured base for Teams' services (another region or account gets its
 * own), the origin (one tenant's OneDrive) for SharePoint.
 */
const gates = new Map();
const gateKey = (service, where) => `${service} ${where}`;

/** How long the gate `key` is still shut, in ms (0: open). */
function gatedFor(key) {
  const ms = (gates.get(key) ?? 0) - Date.now();
  if (ms > 0) return ms;
  gates.delete(key);
  return 0;
}

const busySeconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

/** The error for a call Teams throttles until `until` (ms since 1970). */
function busy(until) {
  return Object.assign(new Error(`Teams is busy (throttled) for ${busySeconds(until - Date.now())} s; try again after that.`), { throttled: true, until });
}

// A wait that would end this close to the request's deadline leaves no time for the request itself.
const GATE_MARGIN_MS = 250;

/**
 * Before anything goes to a throttled service: waits until Teams' Retry-After is over when
 * `wait` and that fits before the request's deadline, else fails at once as busy. A request
 * that holds one of the hub's turns gives it back while it waits (#35), so calls to services
 * that aren't throttled run meanwhile, and takes one again once the gate is open. With its turn
 * back it goes on only if the gate is still open; if a 429 shut it again meanwhile, it waits at
 * the gate again, the same way. Resolves with whether it waited (for the gate or for a turn back).
 */
async function passGate(key, ctx, wait) {
  let gaveBack = false;
  let waited = false;
  try {
    for (let ms = gatedFor(key); ms > 0; ms = gatedFor(key)) {
      const deadline = Math.min(ctx?.deadline ?? Infinity, Date.now() + REQUEST_TIMEOUT_MS);
      if (!wait || Date.now() + ms + GATE_MARGIN_MS > deadline) throw busy(Date.now() + ms);
      if (ctx?.turn && !gaveBack) gaveBack = (ctx.turn.giveBack(), true);
      waited = true;
      await guarded(sleep(ms), ctx);
    }
  } finally {
    // Also before a busy error: the handler may go on without this service.
    if (gaveBack && !ctx.cancelled) await guarded(ctx.turn.takeAgain(), ctx);
  }
  ctx?.check();
  // The gate may have shut again while it waited for its turn back.
  if (gaveBack && gatedFor(key) > 0) await passGate(key, ctx, wait);
  return waited;
}

const originOf = (tab) => (tab?.url ? new URL(tab.url).origin : null);

/**
 * runInTab in `tab` through the gate `key`. A 429 closes the gate for its Retry-After. Teams
 * refused that request without running it, so a read (a GET, or a POST that only reads:
 * `repeatable`) goes once more after the wait (when `wait` and it fits the deadline). Anything
 * else, such as a post, is never sent again: the caller hears that Teams is busy.
 *
 * A tab that failed under a read (see tabFailed: closed or reloaded since the call looked it up,
 * or gone to another page) is looked up again with `findTab`, and the read goes once more there,
 * by the same deadline. A fetch that failed in the same tab, still on the same page (e.g.
 * offline), isn't sent again. A post never is: it may have reached Teams.
 *
 * The two budgets are separate (one look-up again, one retry after a 429), so "once more" is
 * per budget: one read may be sent up to three times, e.g. in the first tab (which failed), in
 * the tab found again (answered 429), and there again after the wait.
 *
 * Returns pageFetch's answer with `tab`: the tab it ran in, which is not `tab` when the read
 * moved to another one (api refreshes a session refused there for that tab, #189).
 *
 * `cap`: the capture the headers come from; its `oid` is whose they are. Before they go after a
 * wait (for the gate, also on the first attempt, since another request's 429 may have shut it)
 * or again (in the other tab), that user must still be the signed-in one; otherwise the call
 * fails as account changed (#77) and the previous user's headers are never sent (again).
 *
 * `recheck`: the caller's own check (api's onCapture, e.g. asConfirmed for a post), run again
 * then too, since what it refuses (the account unsure, #77) may have begun during the wait.
 */
async function sendTo(key, tab, findTab, url, method, headers, body, ctx, { wait, repeatable = method === "GET", cap = null, recheck = null } = {}) {
  const oid = cap?.oid;
  let foundAgain = false;
  for (let attempt = 0, repeat = false; ; repeat = true) {
    const waited = await passGate(key, ctx, wait);
    if ((waited || repeat) && oid && (await signedInOid()) !== oid) {
      const what = waited || !foundAgain ? "a request waited to be sent" : "a request was about to be retried after its Teams tab closed or reloaded";
      throw new Error(ACCOUNT_CHANGED_WHILE(what, "sends it as that account"));
    }
    if (waited || repeat) await recheck?.();
    let res;
    try {
      res = await runInTab(tab, url, method, headers, body, ctx, { repeatable });
    } catch (err) {
      if (!err?.tabFailed || !repeatable || foundAgain) throw err;
      foundAgain = true;
      const found = await guarded(findTab(), ctx);
      if (err.tabFailed === "fetch" && found.id === tab.id && originOf(found) === originOf(tab)) throw err;
      // Only discarded Teams tabs are left (findTeamsTab prefers an awake one): none is woken (#35).
      if (found.discarded) throw tabFailed("script", TAB_ASLEEP, ctx);
      if (found.status === "loading") await guarded(waitForTabLoaded(found.id), ctx);
      tab = found;
      continue;
    }
    if (res.status !== 429) return { ...res, tab };
    const until = Math.max(gates.get(key) ?? 0, Date.now() + teams.retryAfterMs(res.retryAfter));
    gates.set(key, until);
    if (!repeatable || attempt++ > 0) throw busy(until);
  }
}

/**
 * One request to a Teams service. `path` is relative to the service's base URL (or a
 * full URL on it). Returns the parsed JSON (null for an empty answer). While Teams throttles
 * the service, the call waits that out if it fits the deadline; `wait: false` (for lookups
 * that can be done without) fails at once as busy instead. `repeatable`: a POST that only
 * reads (a search, a profile lookup), sent again after a 429 like a GET. `unreadable`: what a
 * 2xx answer that isn't JSON returns instead of failing; for a post that went through whatever
 * its answer says (a message), where an error would invite posting it again.
 */
async function api(service, path, { method = "GET", body, raw = false, withLocation = false, ctx = null, wait = true, repeatable = method === "GET", onCapture, unreadable } = {}) {
  ctx?.check();
  let cap = await getCapture(service);
  // A call that never waits for a session (ctx.noRefresh, send_to_self) fails at once without one.
  if (!cap && ctx?.noRefresh) throw Object.assign(new Error(`${SERVICE_HELP[service]} Nothing was sent.`), { notSent: true });
  // Opening a tab or waiting for a session can take a minute; a withdrawn request stops waiting.
  let tab = await guarded(findTeamsTab(cap ? new URL(cap.base).origin : null, ctx), ctx);
  if (!cap) {
    cap = await refreshSession(service, tab, { quickWaitMs: service === "substrate" ? 2_000 : 4_000 }, ctx);
    if (!cap) throw sessionNotBack(service);
  }
  const urlFor = (c) => teams.serviceUrl(path, c.base);
  const findTab = () => findTeamsTab(new URL(cap.base).origin, ctx);
  await onCapture?.(cap); // may refuse the session (it throws), before anything is sent
  let res = await sendTo(gateKey(service, cap.base), tab, findTab, urlFor(cap), method, cap.headers, body, ctx, { wait, repeatable, cap, recheck: onCapture && (() => onCapture(cap)) });
  if (res.status === 401) {
    // Rejected before running (expired token), so trying once more is safe. A 403 is a
    // real answer (e.g. no longer a member of that chat).
    // The session (maybe the account) is changing: lists read with it are read again. What
    // only one user may see goes when a capture shows another user (forgetAccount).
    dropSessionLists();
    // Refused before it ran, so nothing was sent: a call that never waits for a session says so.
    if (ctx?.noRefresh) throw Object.assign(new Error(SESSION_EXPIRED), { notSent: true });
    // In the tab the request ran in: sendTo may have moved it to another one (#189).
    cap = await refreshSession(service, res.tab, { quickWaitMs: 0, rejected: cap.headers }, ctx);
    if (!cap) throw sessionNotBack(service);
    // The tab may have been closed meanwhile: look the tabs up again.
    if (ctx) ctx.tabs = null;
    tab = await guarded(findTab(), ctx);
    await onCapture?.(cap);
    res = await sendTo(gateKey(service, cap.base), tab, findTab, urlFor(cap), method, cap.headers, body, ctx, { wait, repeatable, cap, recheck: onCapture && (() => onCapture(cap)) });
  }
  if (raw) return res;
  if (res.status >= 400) {
    const start = res.text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`Teams HTTP ${res.status} (${service})${start ? `: ${start}` : ""}`);
  }
  if (withLocation) {
    let json = null;
    try {
      json = res.text ? JSON.parse(res.text) : null;
    } catch {
      // The location is what matters here; a caller may say what an unreadable answer is.
      if (unreadable !== undefined) json = unreadable;
    }
    return { json, location: res.location ?? null };
  }
  if (!res.text) return null;
  try {
    return JSON.parse(res.text);
  } catch {
    if (unreadable !== undefined) return unreadable;
    throw new Error(`Teams returned something that isn't JSON (${service}, HTTP ${res.status}).`);
  }
}

// ------------------------------------------------------------ data

/** The signed-in user's MRI ("8:orgid:<guid>"), from the people service's request paths. */
async function myMri() {
  const { oid } = await chrome.storage.session.get("oid");
  return oid ? `8:orgid:${oid}` : null;
}

/**
 * Whose data a capture reads: "<base>\n<oid>", the service's base (origin and region) and the
 * user its token was issued to. An object id is one tenant's, so two tenants (or accounts) in
 * the same region still get different keys. null without a capture.
 */
const accountKey = (cap) => (cap ? `${cap.base}\n${cap.oid ?? ""}` : null);

let accountSwitches = 0; // bumped by forgetAccount: a send sees that a switch landed while it looked things up

/**
 * The user switched Teams to another account or tenant: forget what the previous one saw,
 * including the api_traffic log, whose paths can name that account's chats and people (#35).
 * Recording itself goes on until it ends. Stays: throttle gates (Teams' limits per service and
 * base, not anyone's data), and tokenUsers' counts and digests (#335): the counts are numbers
 * only, the digests never leave memory, and a check the maintainer runs on purpose may span a
 * switch; clearing the digests would count an old token of the previous account again each time
 * Teams retries it (#77).
 */
function forgetAccount(seq) {
  accountSwitches++;
  dropSessionLists();
  names.clear();
  transcripts.clear();
  myAddressCache = null;
  // What was recorded before the switching request (its webRequestSeq, `seq`) goes; that request
  // itself, recorded as the new account's, stays. Saved at once: the previous account's log mustn't
  // outlive this worker, nor stay in chrome.storage.local while recording (#345).
  void updateTraffic((list) => {
    const kept = list.filter((e) => (trafficSeqs.get(e.key) ?? 0) > seq);
    return kept.length === list.length ? list : kept;
  }).then(savePendingTraffic);
}

/**
 * Empties the lists read with a session (the chat list, the meetings' calls), so they are read
 * again: after a 401 (the token, maybe the account, is changing) and on a switch (forgetAccount).
 */
function dropSessionLists() {
  dropList();
  meetingSessionsCache.clear();
}

/** A read that a switch of the signed-in Teams account overtook: what it read, and what a retry reads. */
const ACCOUNT_CHANGED_WHILE = (what, retry) => `The signed-in Teams account changed while ${what}; it's now signed in as another account, so a retry ${retry}.`;

const LIST_CACHE_MS = 60_000;
let listCache = null; // { key: accountKey of csa, until, data: { teams, chats, meetings, namesMissing } }
let listGeneration = 0; // bumped by dropList: a read that started before a drop doesn't store its (older) list

/** Empties the list cache, also for a read under way: it can't put the list from before this back. */
function dropList() {
  listCache = null;
  listGeneration++;
}

/**
 * Teams, channels and chats (csa), with names for untitled chats. Cached for a minute for the
 * account it was read as (a 401 empties it), but
 * when names are missing (`namesMissing`: { chats, organizers }, see lookupNames) only until
 * Teams' throttle is over, or not at all after another failure, so they are looked up again.
 * A meeting whose organizer's name is missing that way has `organizerNameMissing`.
 */
async function teamsAndChats(fresh = false, ctx = null) {
  if (!fresh && listCache && Date.now() < listCache.until && listCache.key === accountKey(await getCapture("csa"))) return listCache.data;
  let readAs = null; // the session the list was read with
  const generation = listGeneration;
  const json = await api("csa", "/api/v1/teams/users/me?isPrefetch=false&enableMembershipSummary=true&enableRC2Fetch=false", { ctx, onCapture: (c) => (readAs = c) });
  const data = { teams: teams.parseTeams(json), chats: teams.parseCsaChats(json), meetings: teams.parseCsaMeetings(json) };
  const chats = await nameChats(data.chats, ctx);
  const organizers = await lookupNames(data.meetings.map((m) => m.organizer), ctx);
  for (const m of data.meetings) {
    m.organizerName = names.get(m.organizer) ?? null;
    if (!m.organizerName && organizers?.mris.has(m.organizer)) m.organizerNameMissing = organizers.mris.get(m.organizer);
  }
  data.namesMissing = { chats, organizers };
  const missing = [chats, organizers].filter(Boolean);
  const until = missing.some((x) => !x.throttled) ? 0 : missing.length ? Math.max(...missing.map((x) => x.until)) : Date.now() + LIST_CACHE_MS;
  // Filed under the account it was read as. A switch while it was read leaves nothing of the
  // old account for the new one: not cached, and not used (its chats aren't the new account's).
  const key = accountKey(readAs);
  if (key !== accountKey(await getCapture("csa"))) throw new Error(ACCOUNT_CHANGED_WHILE("the chat list was read", "reads that account's chats"));
  if (generation === listGeneration) listCache = { key, until, data };
  return data;
}

/**
 * list_teams' note for an empty list: the signed-in account (from its token: name, sign-in
 * address, tenant id; a token has no tenant name) is in no teams. Never the token itself.
 */
function noTeamsNote(account, mri) {
  const who = [account?.name, account?.address && (account.name ? `(${account.address})` : account.address)].filter(Boolean).join(" ") || mri || "the signed-in account";
  const tenant = account?.tenantId ? `, in tenant ${account.tenantId},` : "";
  return `Teams is signed in as ${who}${tenant} and this account is in no teams. If you expected teams, they may be under another account or tenant: switch accounts or organizations in the Teams tab, then list again with refresh.`;
}

/**
 * teamsAndChats for list_teams and list_meetings, whose only source is csa: when the wait for its
 * session failed, the tool says it is unavailable, with csa's reason, rather than list nothing (#361).
 */
async function csaList(tool, fresh, ctx) {
  try {
    return await teamsAndChats(fresh, ctx);
  } catch (err) {
    if (err?.csaUnavailable) throw Object.assign(new Error(`${tool} is unavailable: ${err.message}`), { csaUnavailable: true });
    throw err;
  }
}

/** list_chats' filters, sort (last message first) and limit, on chats from either source. */
function pickChats(list, { query, limit, unreadOnly }) {
  let chats = list;
  if (unreadOnly) chats = chats.filter((c) => c.unread);
  if (query) chats = chats.filter((c) => teams.matchesWords(c.title, query) || c.memberNames?.some((n) => teams.matchesWords(n, query)));
  chats = [...chats].sort((a, b) => (b.lastMessage?.time ?? "").localeCompare(a.lastMessage?.time ?? ""));
  return { total: chats.length, chats: chats.slice(0, limit) };
}

// #361: the conversation list's page size (Teams' own request asks for 100), read for at most MAX_PAGES pages.
const CHATSVC_LIST_PAGE_SIZE = 100;
const UNNAMED_CHATSVC_CHATS =
  "Some chats have no name: the chat service's list has no members, so untitled group chats (and 1:1 chats whose last message is your own) can't be named reliably.";

/** list_chats' note for chats read from chatsvc (#361): why, and how the list may differ. `reason`: csa's error. */
const chatsvcListNote = (reason) =>
  `This list came from Teams' chat service, because Teams' team list session is unavailable (Teams likely read its team list from its cache, so it sent no request the session could be taken from): ${reason} Meeting chats are left out (list_meetings lists meetings, once the team list session is back), and chats have no member count.`;

/**
 * list_chats' fallback (#361): chats from chatsvc's conversation list, read once the csa wait failed.
 * All pages by `_metadata.backwardLink` (only the list's own next page, teams.conversationListPage),
 * at most MAX_PAGES. Chats only: channels and meeting chats are left out. Named by chatTitle from
 * the topic, or for an untitled 1:1 the last message's sender; the list has no members to look up.
 * Read as one account (the session of its first page), checked after the read as teamsAndChats does;
 * never put in listCache, which is keyed by csa's account and serves the other callers.
 */
async function chatsFromChatsvc(ctx) {
  const switches = accountSwitches;
  let readAs = null; // the session the list is read with
  const changed = () => new Error(ACCOUNT_CHANGED_WHILE("the chat list was read", "reads that account's chats"));
  const sameAccount = (cap) => {
    if (readAs && accountKey(cap) !== accountKey(readAs)) throw changed();
    readAs = cap;
  };
  let path = `/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=${CHATSVC_LIST_PAGE_SIZE}`;
  const byId = new Map();
  let pages = 0;
  while (path && pages < MAX_PAGES) {
    const json = await api("chatsvc", path, { ctx, onCapture: sameAccount });
    if (switches !== accountSwitches) throw changed();
    pages++;
    for (const c of teams.parseConversations(json)) if (!byId.has(c.id)) byId.set(c.id, c);
    path = Array.isArray(json?.conversations) && json.conversations.length ? teams.conversationListPage(json?._metadata?.backwardLink) : null;
  }
  if (accountKey(readAs) !== accountKey(await getCapture("chatsvc"))) throw changed();
  const me = await myMri();
  const chats = [...byId.values()]
    .filter((c) => c.kind !== "channel" && c.kind !== "meeting")
    .map((c) => ({ ...c, title: teams.chatTitle(c, new Map(), me) }));
  return { chats, capped: !!path };
}

/** A result's note when names are missing (`missing`, see lookupNames): throttled, or why. */
function namesNote(what, missing) {
  if (!missing.throttled) return `${what} missing: some people couldn't be looked up, so they are shown without their names. Try again. The lookup failed with: ${missing.error}`;
  const wait = missing.until - Date.now();
  return `${what} missing (throttled): Teams asked to slow down, so some people couldn't be looked up and are shown without their names.${wait > 0 ? ` Try again in ${busySeconds(wait)} s.` : " Try again."}`;
}

const names = new Map(); // mri -> display name; bounded, starts over when full
const NAMES_MAX = 5000;

/**
 * Looks up display names for MRIs not seen yet (mt short profiles, 100 at a time). Returns
 * null when it could ask for all of them, else why some were left out (the caller says so):
 * { throttled: true, until } while Teams throttles mt, or { error } for another failure (an
 * error wins over a throttle: the list isn't kept then, see teamsAndChats), with `mris`: a Map
 * of those it couldn't ask for (the failed batches, and the ones a throttle left out) to their
 * own batch's reason (#189). Names are a nicety, so it doesn't wait out a throttle unless `wait`.
 */
async function lookupNames(mris, ctx = null, { wait = false } = {}) {
  const unknown = [...new Set(mris)].filter((m) => m && !names.has(m) && /^8:/.test(m));
  let error = null; // the first reason that wasn't a throttle
  let throttle = null;
  const notAsked = new Map(); // mri -> its batch's reason
  const leaveOut = (list, reason) => {
    for (const m of list) notAsked.set(m, reason);
  };
  const fetched = new Map(); // this call's names, kept when the cache starts over (#189)
  for (let i = 0; i < unknown.length; i += 100) {
    if (throttle) {
      leaveOut(unknown.slice(i), throttle);
      break;
    }
    // Names that can't be looked up are left out, but a withdrawn request ends here (and isn't cached).
    ctx?.check();
    const batch = unknown.slice(i, i + 100);
    let readAs = null; // the session the names were looked up with
    const json = await api("mt", "/beta/users/fetchShortProfile?isMailAddress=false&enableGuest=true&includeIBBarredUsers=true&skypeTeamsInfo=true", {
      method: "POST",
      body: batch,
      ctx,
      wait,
      repeatable: true,
      onCapture: (c) => (readAs = c),
    }).catch((err) => {
      ctx?.check(); // a withdrawn request ends here (and isn't cached)
      const reason = err?.throttled ? (throttle = { throttled: true, until: err.until }) : { error: err?.message ?? String(err) };
      if (!reason.throttled) error ??= reason;
      leaveOut(batch, reason);
      return null;
    });
    // Names looked up as an account that is no longer signed in aren't kept.
    if (json && accountKey(readAs) !== accountKey(await getCapture("mt"))) {
      const reason = { error: ACCOUNT_CHANGED_WHILE("names were looked up", "looks them up as that account") };
      error ??= reason;
      leaveOut(batch, reason);
      continue;
    }
    if (names.size > NAMES_MAX) {
      names.clear();
      for (const [m, name] of fetched) names.set(m, name);
    }
    for (const p of teams.parseProfiles(json)) {
      if (!p.mri || !p.name) continue;
      names.set(p.mri, p.name);
      fetched.set(p.mri, p.name);
    }
  }
  ctx?.check();
  const missing = error ?? throttle;
  return missing && { ...missing, mris: notAsked };
}

/**
 * The signed-in user's display name (`me`: their MRI) from a captured session issued to them: the
 * `name` claim of the token that names them (tokenUserName), or null. No request: for a post's
 * sender name when mt couldn't be asked (throttled, or failing), so the name isn't sent empty
 * (#35). Only a session and a token whose user is `me` count, so no other name is ever used.
 */
async function myNameFromSessions(me) {
  for (const service of CAPTURED_SERVICES) {
    const cap = await getCapture(service);
    if (!cap?.oid || `8:orgid:${cap.oid}` !== me) continue;
    const name = teams.tokenUserName(cap.headers, cap.oid);
    if (name) return name;
  }
  return null;
}

/** Names untitled chats by their members; returns why names are missing, if they are (see lookupNames). */
async function nameChats(chats, ctx = null) {
  const me = await myMri();
  const missing = await lookupNames(chats.filter((c) => !c.title).flatMap((c) => c.members), ctx);
  for (const c of chats) {
    c.memberNames = c.members.filter((m) => m !== me).map((m) => names.get(m)).filter(Boolean);
    c.title = teams.chatTitle(c, names, me);
  }
  return missing;
}

async function resolve(conversation, ctx = null) {
  const q = String(conversation ?? "").trim();
  if (!q) throw new Error("Say which chat or channel: an id, 'Team/Channel', a chat title or a person's name.");
  if (/^(19|48):/.test(q)) {
    const data = await teamsAndChats(false, ctx).catch(() => ({ teams: [], chats: [] }));
    ctx?.check();
    return describe(q.split(";messageid=")[0], data);
  }
  const data = await teamsAndChats(false, ctx);
  try {
    return teams.resolveConversation(q, data);
  } catch (err) {
    // Untitled chats are found by their members' names: without them a match can be missed.
    if (data.namesMissing?.chats) err.message += `\n${namesNote("Chat names", data.namesMissing.chats)}`;
    throw err;
  }
}

/** What we know about a conversation id from the lists. */
function describe(id, { teams: ts, chats }) {
  if (id === "48:notes") return { id, kind: "self", title: "Notes to self" };
  for (const t of ts) {
    const c = t.channels.find((x) => x.id === id);
    if (c) return { id, kind: "channel", title: `${t.name}/${c.name}`, team: t.name, channel: c.name, teamId: t.id };
  }
  const chat = chats.find((c) => c.id === id);
  if (chat) return { id, kind: chat.kind, title: chat.title };
  return { id, kind: /@thread\.(tacv2|skype)$/.test(id) ? "channel" : null, title: null };
}

/** People search as in Teams' people picker (substrate suggestions). */
async function searchPeople(query, limit, ctx = null) {
  const body = {
    EntityRequests: [{ Query: { QueryString: query, DisplayQueryString: query }, EntityType: "People", Size: limit, Fields: ["Id", "MRI", "DisplayName", "EmailAddresses", "PeopleType", "PeopleSubtype", "UserPrincipalName", "GivenName", "Surname", "JobTitle", "Department", "CompanyName", "OfficeLocation", "ExternalDirectoryObjectId"] }],
    cvid: crypto.randomUUID(),
    logicalId: crypto.randomUUID(),
    AppName: "Microsoft Teams",
    Scenario: { Name: "peoplepicker.newChat" },
  };
  return teams.parseSuggestions(await api("substrate", "/search/api/v1/suggestions?scenario=peoplepicker.newChat", { method: "POST", body, ctx, repeatable: true }));
}

/**
 * #350: Teams' people search (peoplepicker.newChat) never lists the signed-in user, so a search
 * for your own name or email finds nobody, or only others. When `query` means the signed-in user
 * (teams.queryMeansMe: their name from a captured session's token, their addresses from their
 * profile, only looked up for an email) and they aren't among `people`, a note says so; else null.
 */
async function notListedNote(query, people, ctx) {
  const me = await myMri();
  if (!me || people.some((p) => p.mri === me)) return null;
  const name = await myNameFromSessions(me);
  const addresses = String(query).includes("@") ? await myAddressesForNote(me, ctx) : [];
  if (!teams.queryMeansMe(query, { name, addresses, mri: me })) return null;
  const who = name ? `the signed-in account, ${name}` : "the signed-in account";
  return `Teams' people search doesn't list you (${who}), so a search for your own name or email never finds you; anyone listed is someone else. To message yourself, use send_to_self.`;
}

/** How long find_people waits for the signed-in user's addresses for its note, and how long it skips the lookup after one failed (#350). */
const SELF_LOOKUP_MS = 3_000;
const SELF_LOOKUP_RETRY_MS = 60_000;
let selfLookupFailed = null; // { me, at }: the last lookup of these addresses that failed, timed out or found none

/**
 * myAddresses for notListedNote, or none: a slow people service mustn't turn a search that has
 * answered into a timeout, so it waits at most SELF_LOOKUP_MS (the lookup goes on and fills the
 * cache if it answers later), and after a failure it doesn't ask again for SELF_LOOKUP_RETRY_MS.
 */
async function myAddressesForNote(me, ctx) {
  if (selfLookupFailed?.me === me && Date.now() - selfLookupFailed.at < SELF_LOOKUP_RETRY_MS) return [];
  let timer;
  const timedOut = new Promise((r) => (timer = setTimeout(() => r(null), SELF_LOOKUP_MS)));
  const addresses = await Promise.race([myAddresses(me, ctx).catch(() => null), timedOut]).finally(() => clearTimeout(timer));
  ctx?.check(); // a withdrawn request ends here
  if (addresses?.length) return addresses;
  selfLookupFailed = { me, at: Date.now() };
  return [];
}

/** Each name or address as the one person it means (see teams.pickPerson). */
async function resolvePeople(queries, me, ctx = null) {
  const people = [];
  for (const q of queries) {
    const query = String(q).trim();
    if (/^8:orgid:/i.test(query)) {
      // The window must show who it is: wait out a throttle if the deadline allows, else fail as busy.
      const missing = await lookupNames([query], ctx, { wait: true });
      if (missing?.throttled) throw busy(missing.until);
      people.push({ mri: query, name: names.get(query) ?? query, email: null });
      continue;
    }
    let found = await searchPeople(query, 10, ctx);
    // People search can miss a full name it would find by one of its words (seen with
    // "KIM MIN JUN" for "김민준(KIM MIN JUN)"): then search each word, keeping exact names.
    const words = query.split(/\s+/).filter((w) => w.length > 1);
    if (!found.length && words.length > 1) {
      for (const w of words) {
        found = (await searchPeople(w, 25, ctx)).filter((p) => teams.sameName(p.name, query));
        if (found.length) break;
      }
    }
    people.push(teams.pickPerson(query, found, me));
  }
  const unique = people.filter((p, i) => people.findIndex((x) => x.mri === p.mri) === i);
  if (unique.some((p) => p.mri === me)) throw new Error("You don't need to add yourself; you are always in the chat.");
  return unique;
}

// ------------------------------------------------------------ SharePoint (meeting recordings and transcripts)

const SHAREPOINT_URL = /^https:\/\/[a-z0-9-]+\.sharepoint\.com\//i;
const spTabs = new Map(); // origin -> id of the tab this extension opened there
const spOpening = new Map(); // origin -> Promise of that tab, so parallel calls open one

/**
 * A tab on a SharePoint origin, for requests with its cookies: transcripts live in the
 * organizer's OneDrive, which doesn't answer the Teams page across origins. Opens the
 * origin in a pinned background tab when none is open.
 */
async function sharepointTab(origin, ctx = null) {
  const open = (await openTabs(ctx)).filter((t) => !t.discarded && t.url?.startsWith(`${origin}/`));
  const ready = open.find((t) => t.status === "complete") ?? open[0];
  if (ready) return ready;
  if (!spOpening.has(origin)) {
    const p = (async () => {
      let tab = spTabs.has(origin) ? await chrome.tabs.get(spTabs.get(origin)).catch(() => null) : null;
      if (!tab) {
        const url = `${origin}/`;
        tab = await chrome.tabs
          .create({ url, active: false, pinned: true })
          .catch(async () => (await chrome.windows.create({ url, focused: false })).tabs[0]);
        spTabs.set(origin, tab.id);
      }
      // Single sign-on goes through login.microsoftonline.com and comes back.
      const t = await waitForTab(tab.id, (x) => x.status === "complete" && !!x.url?.startsWith(`${origin}/`), OPEN_TAB_WAIT_MS);
      if (t === null) throw new Error("The SharePoint tab that was opened was closed. Try again.");
      if (!t) throw new Error(`OneDrive (${origin}) was opened in a background tab but isn't signed in yet. Sign in there, then try again.`);
      return t;
    })().finally(() => spOpening.delete(origin));
    spOpening.set(origin, p);
  }
  return knownTab(ctx, await spOpening.get(origin));
}

/** A GET on SharePoint with the browser's own SharePoint session. */
async function sharepointGet(url, ctx = null) {
  if (!SHAREPOINT_URL.test(url)) throw new Error("Not a SharePoint URL");
  ctx?.check();
  const origin = new URL(url).origin;
  const findTab = () => sharepointTab(origin, ctx);
  return sendTo(gateKey("sharepoint", origin), await guarded(findTab(), ctx), findTab, url, "GET", {}, null, ctx, { wait: true });
}

// "<accountKey of chatsvc>\n<transcript URL>" -> slim transcript (teams.slimTranscript: only the
// entries' text, speaker, offsets and language, #178); a finished transcript doesn't change, but
// what one user may read isn't another's. Bounded by size: each counts the UTF-8 bytes of the
// strings it keeps plus a fixed cost per entry, about what it takes on the heap; least recently
// used out first, and one bigger than the cap isn't kept at all.
const TRANSCRIPTS_MAX_BYTES = 8 * 1024 * 1024;
const transcripts = new teams.ByteCache(TRANSCRIPTS_MAX_BYTES);

const transcriptKey = async (session) => `${accountKey(await getCapture("chatsvc")) ?? ""}\n${session.transcriptUrl}`;

/**
 * A call's transcript (Stream transcript.json) from the organizer's OneDrive. `meter`
 * ({ spent }), if given, counts the request when the transcript isn't cached. `switches`:
 * accountSwitches when the caller looked the meeting up: the SharePoint session follows the
 * signed-in account, so a switch since then fails the read, before the request (also when the
 * transcript is cached) and after it (#329).
 */
async function transcriptOf(info, session, ctx = null, { meter = null, switches = accountSwitches } = {}) {
  const key = await transcriptKey(session);
  // Before the cache too: a copy cached as the account switched to is never returned.
  if (switches !== accountSwitches) throw new Error(TRANSCRIPT_ACCOUNT_CHANGED);
  const cached = transcripts.get(key);
  if (cached) return cached;
  if (meter) meter.spent++;
  const url = session.transcriptUrl + (session.transcriptUrl.includes("?") ? "&" : "?") + "format=json";
  const res = await sharepointGet(url, ctx);
  if (switches !== accountSwitches) throw new Error(TRANSCRIPT_ACCOUNT_CHANGED);
  if (res.status === 403 || res.status === 404) {
    throw new Error(`The transcript of "${info.title}" (${session.start}) is no longer available to you (HTTP ${res.status}): the organizer may have deleted it or not shared it.`);
  }
  if (res.status >= 400) throw new Error(`OneDrive HTTP ${res.status} while reading the transcript.`);
  const { transcript, bytes } = teams.slimTranscript(JSON.parse(res.text));
  // Not kept for an account that signed in while it was read.
  if (key !== `${accountKey(await getCapture("chatsvc")) ?? ""}\n${session.transcriptUrl}`) return transcript;
  transcripts.set(key, transcript, bytes);
  return transcript;
}

/** A meeting chat by id, title or subject. */
async function resolveMeeting(meeting, ctx = null) {
  const conv = await resolve(meeting, ctx);
  const info = (await teamsAndChats(false, ctx)).meetings.find((m) => m.id === conv.id);
  if (!info) throw new Error(`"${conv.title ?? conv.id}" is not a meeting chat. list_meetings lists them.`);
  return info;
}

const SESSIONS_CACHE_MS = 60_000;
const SESSIONS_CACHE_MAX = 50;
/**
 * "<accountKey of chatsvc>\n<meeting id>" -> { at, sessions, cut, pages, maxPages }: one
 * tenant's meetings never answer another's. `cut`: the chat has older pages that weren't read
 * when it was read `maxPages` pages at most; `pages`: how many were read.
 */
const meetingSessionsCache = new Map();
const sessionsKey = (cap, id) => (cap ? `${accountKey(cap)}\n${id}` : null);

/**
 * The cached calls of a meeting chat if they answer a read of `maxPages` pages at most: a
 * whole chat answers any read, but one cut short (search_transcripts reads fewer pages) only
 * a read capped as short, so get_meeting and read_transcript never see a chat cut by a search.
 */
async function cachedSessions(info, maxPages = MAX_PAGES) {
  const key = sessionsKey(await getCapture("chatsvc"), info.id);
  const hit = key && meetingSessionsCache.get(key);
  if (!hit || Date.now() - hit.at >= SESSIONS_CACHE_MS) return null;
  return hit.cut && maxPages > hit.maxPages ? null : hit;
}

/**
 * The calls held in a meeting chat (see teams.meetingSessions), read `maxPages` pages at
 * most: { sessions, cut, pages }. Cached for a minute, so read_transcript's continueFrom pages and
 * get_meeting don't read the whole chat again. `meter` ({ spent }) counts the pages read.
 * `switches`: accountSwitches when the caller looked the meeting up, if it did (see
 * fetchMessagePages): a switch since then fails the read, also when the calls are cached (#327).
 * `requireNamedSession`: the read needs a chat session whose token names a user (see
 * fetchMessagePages), also when the calls are cached.
 */
async function meetingSessions(info, ctx = null, { maxPages = MAX_PAGES, meter = null, switches = accountSwitches, requireNamedSession = false } = {}) {
  const hit = await cachedSessions(info, maxPages);
  if (hit) {
    // No page is read, so fetchMessagePages doesn't check: a meeting looked up as one account
    // is never answered with another's cached calls.
    if (switches !== accountSwitches) throw new Error(MESSAGES_ACCOUNT_CHANGED);
    if (requireNamedSession && (await namelessChatSession())) throw new Error(MESSAGES_ACCOUNT_CHANGED);
    return hit;
  }
  const key = sessionsKey(await getCapture("chatsvc"), info.id);
  const entry = { at: 0, maxPages, ...(await readSessions(info, ctx, { maxPages, meter, switches, requireNamedSession })) };
  // Kept only when the chat was read as the account it is filed under: a session that changed
  // meanwhile (a switch, or a 401 that brought another base) may have read part of it.
  if (key && key === sessionsKey(await getCapture("chatsvc"), info.id)) {
    entry.at = Date.now();
    meetingSessionsCache.delete(key);
    if (meetingSessionsCache.size >= SESSIONS_CACHE_MAX) meetingSessionsCache.delete(meetingSessionsCache.keys().next().value);
    meetingSessionsCache.set(key, entry);
  }
  return entry;
}

/** The calls held in a meeting chat, read as far as get_meeting reads it. `switches`: see meetingSessions. */
async function sessionsOf(info, ctx = null, switches = accountSwitches) {
  return (await meetingSessions(info, ctx, { switches })).sessions;
}

async function readSessions(info, ctx = null, { maxPages = MAX_PAGES, meter = null, switches = accountSwitches, requireNamedSession = false } = {}) {
  let read;
  try {
    read = await fetchMessagePages(info.id, { limit: 2000, includeSystem: true, ctx, maxPages, meter, switches, requireNamedSession });
  } catch (err) {
    if (/HTTP 403/.test(err.message) && info.external) {
      throw new Error(`"${info.title}" was organized by another organization, and Teams no longer lets you read its meeting chat.`);
    }
    throw err;
  }
  return { sessions: teams.meetingSessions(read.raw), cut: read.next !== null, pages: read.pages };
}

const MESSAGES_VIEW = "msnp24Equivalent|supportsMessageProperties";

/**
 * Messages of a conversation, newest first, until `limit` messages (after dropping system
 * events when not wanted) or `before` is reached. Follows chatsvc's backward links.
 */
async function fetchMessages(id, opts) {
  return (await fetchMessagePages(id, opts)).raw;
}

const MAX_PAGES = 20;
// search_transcripts (#179): at most this many meetings, the newest pages of each meeting chat
// (where the latest calls are), and this many Teams requests (chat pages and transcripts not
// cached) per search across meetings. Worst case before: 50 meetings × 20 pages plus
// transcripts, about 1,000. A search of one named meeting has no request budget but a time
// limit (#241): it starts no transcript read, and waits out no throttle, that wouldn't end
// SEARCH_ANSWER_MARGIN_MS before the request's deadline (the server's 300 s), so a meeting that
// Teams throttles answers with what was read instead of timing out.
const SEARCH_MAX_MEETINGS = 20;
const SEARCH_CHAT_PAGES = 5;
const SEARCH_REQUEST_BUDGET = 100;
const SEARCH_ANSWER_MARGIN_MS = 10_000;
const MESSAGES_ACCOUNT_CHANGED = ACCOUNT_CHANGED_WHILE("messages were read", "reads them as that account");
const TRANSCRIPT_ACCOUNT_CHANGED = ACCOUNT_CHANGED_WHILE("the transcript was read", "reads it as that account");

// chrome.storage.session: the random key read_messages cursors are tagged with (#183 item 5).
// Made once and kept while the browser runs (a restart of this worker keeps it). A browser
// restart or an extension reload makes a new one, so the cursors made before are refused once.
const CURSOR_KEY_STORE = "cursorKey";
const CURSOR_REFUSED = "This cursor was made as another Teams account, or before the browser restarted; read again without a cursor.";
const CURSOR_SESSION_UNKNOWN =
  "This cursor can't be used now: Teams' current session isn't known to be the account the cursor was made as (it may be another one); read again without a cursor.";
const NO_ACCOUNT_NO_CURSOR = "Older history exists, but no Teams account is known yet, so no olderCursor was given: page on with olderBefore as before.";
/** The same, when this read has no olderBefore either (every message read was left out): nothing to page on with yet. */
const NO_ACCOUNT_NOTHING_TO_PAGE = "Older history exists, but no Teams account is known yet and this read gave no olderBefore, so there is nothing to page on with: read again shortly, once Teams has shown who is signed in.";
let cursorKeyQueue = Promise.resolve(); // one at a time, so two first reads don't make two keys

/**
 * The cursor key (see teams.isCursorKey), made if there is none yet. One that isn't a key
 * (storage corrupted) is replaced: the cursors made under it are then refused, as after a restart.
 */
function cursorKey() {
  const key = cursorKeyQueue.then(async () => {
    const held = (await chrome.storage.session.get(CURSOR_KEY_STORE))[CURSOR_KEY_STORE];
    if (teams.isCursorKey(held)) return held;
    const made = teams.newCursorKey();
    await chrome.storage.session.set({ [CURSOR_KEY_STORE]: made });
    return made;
  });
  cursorKeyQueue = key.catch(() => {});
  return key;
}

/** The conversation id chatsvc pages: the conversation, or one channel post's thread. */
const messagesTarget = (id, threadId) => (threadId ? `${id};messageid=${threadId}` : id);

/**
 * fetchMessages with where each message came from: `linkOf` (message id → the link of its
 * page), `first` (the first page's link), `next` (the backward link not followed yet, if
 * any) and `capped` (stopped after `maxPages` pages short of `limit`). Starts at the newest
 * page, or at `from` (a link from a cursor, see teams.readMessagesCursor), and takes only
 * messages older than `olderThan` ({ time, id }, see teams.compareMessageKeys) if given.
 * `meter` ({ spent }), if given, counts each page requested. `switches`: accountSwitches when
 * the read began, if before this (a caller that looked the conversation up first), so a switch
 * landing in between is caught too (#77). `account`: the oid a cursor was checked against, if
 * reading on from one (#183 item 5): a page is then read only with a session of that user, never
 * with one of another user or whose token names none (it may be anyone's). `requireNamedSession`:
 * no page is read with a chat session whose token names no user, which fails as
 * MESSAGES_ACCOUNT_CHANGED (a search across meetings while the signed-in account is known, #332).
 */
async function fetchMessagePages(id, { limit, olderThan, includeSystem, threadId, from, ctx = null, maxPages = MAX_PAGES, meter = null, switches = accountSwitches, account, requireNamedSession = false }) {
  const target = messagesTarget(id, threadId);
  const first = from ?? `/v1/users/ME/conversations/${encodeURIComponent(target)}/messages?view=${encodeURIComponent(MESSAGES_VIEW)}&pageSize=${Math.min(200, Math.max(20, limit * 2))}&startTime=1`;
  let path = first;
  const raw = [];
  const linkOf = new Map();
  let counted = 0;
  let pages = 0;
  // Every page is read as one account: the user of the first page's session (its oid; a 401
  // can bring the same user a session on another base), with no switch landing meanwhile
  // (since `switches` was taken).
  let readAs; // the oid the pages are read as, from the first session used
  const sameAccount = (cap) => {
    if (account !== undefined && (cap.oid ?? null) !== account) throw new Error(CURSOR_SESSION_UNKNOWN);
    if (requireNamedSession && !cap.oid) throw new Error(MESSAGES_ACCOUNT_CHANGED);
    if (readAs === undefined) readAs = cap.oid ?? null;
    if ((cap.oid ?? null) !== readAs) throw new Error(MESSAGES_ACCOUNT_CHANGED);
  };
  while (path) {
    if (pages === maxPages) return { raw, linkOf, first, next: path, capped: true, pages };
    if (switches !== accountSwitches) throw new Error(MESSAGES_ACCOUNT_CHANGED);
    if (meter) meter.spent++;
    const json = await api("chatsvc", path, { ctx, onCapture: sameAccount });
    if (switches !== accountSwitches) throw new Error(MESSAGES_ACCOUNT_CHANGED);
    pages++;
    const msgs = json?.messages ?? [];
    for (const m of msgs) {
      if (olderThan && teams.compareMessageKeys(teams.messageKey(m), olderThan) >= 0) continue;
      raw.push(m);
      linkOf.set(String(m.id ?? m.clientmessageid ?? ""), path);
      if (includeSystem || !/^(ThreadActivity\/|Event\/|Control\/)/i.test(m.messagetype ?? "")) counted++;
    }
    const next = msgs.length ? (json?._metadata?.backwardLink ?? null) : null;
    if (counted >= limit) return { raw, linkOf, first, next, capped: false, pages };
    path = next;
  }
  return { raw, linkOf, first, next: null, capped: false, pages };
}

// chrome.storage.local: true turns the development-only probe handler on (#218). Set by hand only.
const DEV_PROBE_KEY = "devProbe";
const PROBE_OFF =
  "probe is off: it is a development aid. To turn it on in this browser, open the extension's service worker console " +
  "(chrome://extensions, mcp-teams bridge, \"service worker\") and run chrome.storage.local.set({ devProbe: true }); " +
  "chrome.storage.local.remove(\"devProbe\") turns it off again.";

export const handlers = {
  async status() {
    const tabs = await userTeamsTabs(await chrome.tabs.query({ url: TEAMS_URLS }));
    const sessions = {};
    for (const s of ["chatsvc", "csa", "mt", "substrate"]) {
      const cap = await getCapture(s);
      sessions[s] = cap ? new Date(cap.at).toISOString() : null;
    }
    return {
      extensionVersion: VERSION,
      teamsTabs: tabs.length,
      // For the bridge's choice between browsers.
      sessions: [{ sessionCaptured: !!sessions.chatsvc }],
      services: sessions,
      region: (await getCapture("chatsvc"))?.region ?? null,
      signedInAs: await myMri(),
      ...(await teamsCalls().then((c) => ({ lastTeamsCall: callAt(c?.lastTeamsCall), lastSignedInCall: callAt(c?.lastSignedInCall) }))),
      droppedOldCaptures: await droppedOldCaptures(),
      accountUnsure: await accountUnsureStatus(),
    };
  },

  // The three lists share teamsAndChats' one-minute cache; `refresh` reads it again first.
  // `openTab`: setup, which opens Teams for a new user and waits for the sign-in.
  async listTeams({ refresh = false, openTab = false } = {}, ctx) {
    if (!openTab) await requireTeamsTab(ctx);
    const list = (await csaList("list_teams", refresh === true, ctx)).teams;
    // An empty list is easily taken for a failure: say whose it is (the list is the csa session's account's).
    if (list.length) return { teams: list };
    return { teams: list, note: noTeamsNote(teams.tokenAccount((await getCapture("csa"))?.headers), await myMri()) };
  },

  // #361: once the wait for Teams' team list session (csa) has failed, and only then, the chats come
  // from the chat service's conversation list instead (chatsFromChatsvc), never cached.
  async listChats({ query, limit = 30, unreadOnly = false, refresh = false }, ctx) {
    await requireTeamsTab(ctx);
    let data;
    try {
      data = await teamsAndChats(refresh === true, ctx);
    } catch (err) {
      if (!err?.csaUnavailable) throw err;
      ctx?.check();
      const { chats, capped } = await chatsFromChatsvc(ctx);
      const r = pickChats(chats, { query, limit, unreadOnly });
      const notes = [
        chatsvcListNote(err.message),
        capped ? `Stopped after reading ${MAX_PAGES} pages of the chat service's list (${MAX_PAGES} at most per call), so older chats may be missing.` : null,
        r.chats.some((c) => c.title === null) ? UNNAMED_CHATSVC_CHATS : null,
      ].filter(Boolean);
      return { ...r, chats: r.chats.map(({ members, memberNames, lastFrom, ...c }) => c), source: "chatsvc", note: notes.join(" ") };
    }
    const r = pickChats(data.chats, { query, limit, unreadOnly });
    return {
      ...r,
      chats: r.chats.map(({ members, memberNames, lastFrom, ...c }) => ({ ...c, memberCount: members.length || undefined })),
      ...(data.namesMissing.chats ? { note: namesNote("Chat names", data.namesMissing.chats) } : {}),
    };
  },

  async readMessages({ conversation, limit = 30, before, cursor, includeSystem = false, threadId, maxLength }, ctx) {
    if (cursor && before) throw new Error("Give either cursor or before, not both (cursor already knows where to go on).");
    // Taken before the lookup: a conversation found as one account is never read as another (#77).
    const switches = accountSwitches;
    const conv = await resolve(conversation, ctx);
    // A cursor resumes at the page that held the oldest message returned last time, and
    // only takes what is older than that message (by time, then id).
    const from = cursor ? teams.readMessagesCursor(cursor, messagesTarget(conv.id, threadId)) : null;
    // The account this read is made as, tied to its cursors by an account tag no one can read
    // it from (#183 item 5). A cursor made as another account (or under the cursor key from
    // before a browser restart, or with no tag: an older extension's) is refused before any
    // page is read, and so is any cursor while no account is known. A switch landing after
    // `switches` was taken fails the read in fetchMessagePages, and a cursor's pages are read
    // only with a session of this account. The tag is worked out once, and only when needed.
    const account = (await signedInOid()) ?? null;
    let tag;
    const thisAccountsTag = async () => (tag ??= await teams.accountTag(await cursorKey(), account));
    if (from && (!account || from.tag !== (await thisAccountsTag()))) throw new Error(CURSOR_REFUSED);
    if (from) before = from.before ?? undefined;
    const mark = from ? { time: from.before, id: from.id } : { time: before ?? null, id: null };
    const olderThan = mark.time != null || mark.id != null ? mark : null;
    const { raw, linkOf, first, next, capped, pages } = await fetchMessagePages(conv.id, { limit, olderThan, includeSystem, threadId, from: from?.path, ctx, switches, ...(from ? { account } : {}) });
    const { messages, more, oldest } = teams.newestEntries(raw, { limit, includeSystem, channel: conv.kind === "channel" && !threadId });
    // Where an olderCursor would resume: [link, time, id]. With no account known, none is handed out.
    let resumeAt = null;
    if (oldest && (more || next)) resumeAt = [linkOf.get(oldest.id) ?? first, oldest.time, oldest.id];
    else if (!oldest && next) resumeAt = [next, olderThan?.time ?? null, olderThan?.id ?? null];
    const olderCursor = resumeAt && account ? teams.messagesCursor(...resumeAt, await thisAccountsTag()) : null;
    const notes = [
      capped && messages.length < limit
        ? `Stopped after reading ${pages} pages (${MAX_PAGES} at most per call)${before ? ` without reaching all messages older than ${before}` : ""}.${olderCursor ? " Older history exists: pass olderCursor as cursor to go on." : ""}`
        : null,
      resumeAt && !account ? ((more || raw.length) && oldest?.time ? NO_ACCOUNT_NO_CURSOR : NO_ACCOUNT_NOTHING_TO_PAGE) : null,
    ].filter(Boolean);
    return {
      conversation: conv,
      count: messages.length,
      // Cut here, so long texts don't cross the bridge only to be cut by the server.
      messages: teams.capText(messages, maxLength),
      ...(more || raw.length ? { olderBefore: oldest?.time ?? null } : {}),
      ...(olderCursor ? { olderCursor } : {}),
      ...(capped && messages.length < limit ? { truncated: true } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  },

  async searchMessages({ query, limit = 25, offset = 0 }, ctx) {
    const body = {
      entityRequests: [
        {
          entityType: "Message",
          contentSources: ["Teams"],
          fields: ["Extension_SkypeSpaces_ConversationPost_Extension_FromSkypeInternalId_String", "Extension_SkypeSpaces_ConversationPost_Extension_FileData_String", "Extension_SkypeSpaces_ConversationPost_Extension_ThreadType_String"],
          propertySet: "Optimized",
          query: { queryString: query, displayQueryString: query },
          from: offset,
          size: limit,
          topResultsCount: 0,
        },
      ],
      cvid: crypto.randomUUID(),
      logicalId: crypto.randomUUID(),
      scenario: { Dimensions: [{ DimensionName: "QueryType", DimensionValue: "All" }, { DimensionName: "FormFactor", DimensionValue: "general.web.reactSearch" }], Name: "powerbar" },
    };
    const r = teams.parseSearch(await api("substrate", "/searchservice/api/v2/query", { method: "POST", body, ctx, repeatable: true }));
    return { query, ...r, results: r.results.slice(0, limit) };
  },

  async findPeople({ query, limit = 10 }, ctx) {
    const people = await searchPeople(query, limit, ctx);
    const note = await notListedNote(query, people, ctx);
    return { count: people.length, people, ...(note ? { note } : {}) };
  },

  async listMeetings({ query, limit = 20, transcriptOnly = false, refresh = false }, ctx) {
    await requireTeamsTab(ctx);
    const data = await csaList("list_meetings", refresh === true, ctx);
    let meetings = data.meetings;
    if (query) meetings = meetings.filter((m) => teams.matchesWords(m.title, query) || teams.matchesWords(m.organizerName, query));
    if (transcriptOnly) meetings = meetings.filter((m) => m.hasTranscript);
    meetings = [...meetings].sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
    return {
      total: meetings.length,
      meetings: meetings.slice(0, limit).map(({ organizer, organizerName, organizerNameMissing, joinUrl, lastJoinAt, ...m }) => ({ ...m, organizer: organizerName ?? organizer })),
      ...(data.namesMissing.organizers ? { note: namesNote("Organizer names", data.namesMissing.organizers) } : {}),
    };
  },

  async getMeeting({ meeting, limit = 10 }, ctx) {
    // Taken before the lookup: a meeting found as one account is never read as another (#327).
    const switches = accountSwitches;
    const info = await resolveMeeting(meeting, ctx);
    const sessions = await sessionsOf(info, ctx, switches);
    const { organizer, organizerName, organizerNameMissing, lastJoinAt, ...rest } = info;
    return {
      meeting: { ...rest, organizer: organizerName ?? organizer },
      sessionCount: sessions.length,
      sessions: sessions.slice(-limit).reverse().map(({ transcriptUrl, ...s }) => s),
      // Only when its own lookup failed; the list it came from isn't kept long then (teamsAndChats).
      ...(organizerNameMissing ? { note: namesNote("Organizer name", organizerNameMissing) } : {}),
    };
  },

  async readTranscript({ meeting, session, from, maxLength = 40_000 }, ctx) {
    // Taken before the lookup (#327), as in getMeeting.
    const switches = accountSwitches;
    const info = await resolveMeeting(meeting, ctx);
    const all = await sessionsOf(info, ctx, switches);
    const withTranscript = all.filter((s) => s.transcriptUrl);
    if (!withTranscript.length) {
      throw new Error(`"${info.title}" has no transcript${all.length ? ` in its ${all.length} recorded call(s)` : ""}. Teams keeps one only when transcription was turned on in the meeting.`);
    }
    let s = withTranscript.at(-1);
    if (session) {
      const key = String(session).trim();
      const matches = withTranscript.filter((x) => x.callId === key || (x.start ?? "").startsWith(key));
      if (!matches.length) {
        throw new Error(`No transcript for "${key}". Calls with a transcript: ${withTranscript.map((x) => `${x.start} (${x.callId})`).join(", ")}`);
      }
      s = matches.at(-1);
    }
    const json = await transcriptOf(info, s, ctx, { switches });
    const fromSeconds = from ? (String(from).split(":").reduce((a, x) => a * 60 + Number(x), 0) || 0) : 0;
    const lines = teams.transcriptLines(json, { fromSeconds });
    let text = "";
    let shown = 0;
    for (const l of lines) {
      if (text.length + l.length + 1 > maxLength && shown) break;
      text += (shown ? "\n" : "") + l;
      shown++;
    }
    const next = lines[shown]?.match(/^\[([\d:]+)\]/)?.[1] ?? null;
    return {
      meeting: info.title,
      session: { callId: s.callId, start: s.start, end: s.end, minutes: s.minutes },
      speakers: teams.transcriptSpeakers(json),
      language: json.entries?.find((e) => e.spokenLanguageTag)?.spokenLanguageTag ?? null,
      otherSessionsWithTranscript: withTranscript.filter((x) => x !== s).map((x) => x.start),
      ...(next ? { truncated: true, continueFrom: next } : {}),
      transcript: text,
    };
  },

  async searchTranscripts({ query, meeting, limit = 30, meetings: maxMeetings = 10 }, ctx) {
    // Taken before the meeting is looked up (#327), as in getMeeting, or before the list of
    // meetings is read: no meeting on a list read as one account is read as another (#329).
    const switches = accountSwitches;
    let list = meeting ? [await resolveMeeting(meeting, ctx)] : (await teamsAndChats(true, ctx)).meetings.filter((m) => m.hasTranscript);
    // Across meetings, once the signed-in account is known (storeCapture keeps its oid, from any
    // service's token), nothing is read with a chat session whose token names no user, which may
    // be anyone's (#332): the search stops instead, before a meeting or a transcript, and in the
    // chat read. Asked each time, so it holds from the first capture that names the account, also
    // in a search started after such a stop. A search of one meeting fails as account changed
    // instead (#327), and other reads are unchanged.
    const requireNamedSession = async () => !meeting && !!(await signedInOid());
    const accountUnknown = async () => (await requireNamedSession()) && (await namelessChatSession());
    list = [...list].sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? "")).slice(0, Math.min(maxMeetings, SEARCH_MAX_MEETINGS));
    // One named meeting's chat is read as far as get_meeting reads it; across meetings, only
    // the newest pages of each, where the latest calls are.
    const maxPages = meeting ? MAX_PAGES : SEARCH_CHAT_PAGES;
    // The request budget limits only the search across meetings: one named meeting's
    // transcripts are read until SEARCH_ANSWER_MARGIN_MS before the request's deadline (#241).
    // Its transcript reads see that earlier deadline, so a throttle wait or a fetch that would
    // run past it isn't started (passGate, runInTab).
    const budget = meeting ? Infinity : SEARCH_REQUEST_BUDGET;
    const stopAt = meeting && ctx?.deadline ? ctx.deadline - SEARCH_ANSWER_MARGIN_MS : Infinity;
    const readCtx = stopAt < Infinity ? withDeadline(ctx, stopAt) : ctx;
    const outOfTime = (err = null) => Date.now() >= stopAt || (err?.throttled === true && err.until + GATE_MARGIN_MS > stopAt);
    const meter = { spent: 0 }; // Teams requests for meeting chats and transcripts (cached ones are free)
    const left = () => budget - meter.spent;
    const results = [];
    const skipped = [];
    const chatsCut = [];
    const pagesRead = new Map(); // pages read -> titles of the chats in chatsCut read that far
    let total = 0;
    let shown = 0;
    let searched = 0;
    let stoppedBy = null;
    let transcriptsNotSearched = 0;
    // "account unknown": stopped before this meeting's chat was read (not searched; null when
    // stopped among its transcripts).
    let stoppedBefore = null;
    for (const info of list) {
      if (shown >= limit) {
        stoppedBy = "limit"; // enough matches; older meetings aren't read
        break;
      }
      ctx?.check(); // withdrawn: no more meetings are read
      // Renewed (by any read, this search's or another's) with a chat session naming no user.
      if (await accountUnknown()) {
        stoppedBy = "account unknown";
        stoppedBefore = info.title;
        break;
      }
      // A chat that isn't cached must fit in the budget with at least one transcript.
      if (!(await cachedSessions(info, maxPages)) && left() < maxPages + 1) {
        stoppedBy = "budget";
        break;
      }
      let read = null;
      let failed = null;
      for (let again = false; !read && !failed && !stoppedBy; again = true) {
        try {
          read = await meetingSessions(info, ctx, { maxPages, meter, switches, requireNamedSession: await requireNamedSession() });
        } catch (err) {
          ctx?.check();
          // Only the messages error is checked here: meetingSessions can't throw
          // TRANSCRIPT_ACCOUNT_CHANGED (transcriptOf does, caught below).
          if (err.message !== MESSAGES_ACCOUNT_CHANGED) failed = err;
          // The one meeting asked for, read as another account, fails the search (#327). Across
          // meetings, so does a switch since the list was read: no other meeting on it is read
          // as that account (#329).
          else if (meeting || switches !== accountSwitches) throw err;
          // No switch: the chat session was renewed during the read. To one naming no user
          // (#332): the search stops as before a meeting, and this one isn't searched.
          else if (await namelessChatSession()) {
            stoppedBy = "account unknown";
            stoppedBefore = info.title;
          }
          // From one naming no user (when no account was known yet) to one naming the user, as
          // between meetings: the chat is read again with it, once, if the budget allows.
          else if (again || left() < maxPages + 1) failed = err;
        }
      }
      if (stoppedBy) break;
      searched++;
      if (failed) {
        skipped.push({ meeting: info.title, reason: failed.message });
        continue;
      }
      if (read.cut) {
        chatsCut.push(info.title);
        pagesRead.set(read.pages, [...(pagesRead.get(read.pages) ?? []), info.title]);
      }
      const sessions = read.sessions.filter((s) => s.transcriptUrl);
      for (const [i, s] of sessions.reverse().entries()) {
        // As before a meeting: no transcript is read once the chat session names no user, so
        // nothing more is read (its cache key is that session's account).
        if (await accountUnknown()) {
          stoppedBy = "account unknown";
          transcriptsNotSearched = sessions.length - i;
          break;
        }
        if ((left() < 1 || outOfTime()) && !transcripts.get(await transcriptKey(s))) {
          stoppedBy = left() < 1 ? "budget" : "time";
          transcriptsNotSearched = sessions.length - i;
          break;
        }
        let json;
        try {
          json = await transcriptOf(info, s, readCtx, { meter, switches });
        } catch (err) {
          ctx?.check();
          // A transcript found as one account, read across a switch: the search fails, not skips
          // it, and nothing more is read as the account switched to (#329). Only the transcript
          // error is checked here: transcriptOf can't throw MESSAGES_ACCOUNT_CHANGED.
          if (err.message === TRANSCRIPT_ACCOUNT_CHANGED) throw err;
          // Throttled (or slowed) past the time this search may take: this transcript and the
          // older ones aren't searched.
          if (outOfTime(err)) {
            stoppedBy = "time";
            transcriptsNotSearched = sessions.length - i;
            break;
          }
          skipped.push({ meeting: info.title, session: s.start, reason: err.message });
          continue;
        }
        const hits = teams.searchTranscript(json, query);
        total += hits.length;
        if (hits.length && shown < limit) {
          const matches = hits.slice(0, limit - shown);
          shown += matches.length;
          results.push({ meeting: info.title, id: info.id, session: s.start, callId: s.callId, matches });
        }
      }
      if (stoppedBy) break;
    }
    const notSearched = list.length - searched;
    const notes = [];
    // What wasn't searched: [count, text] parts, said with a verb that agrees with them.
    const olderMeetings = (n) => [n, `${n} older meeting${n === 1 ? "" : "s"} with a transcript`];
    const olderTranscripts = () => [transcriptsNotSearched, `${transcriptsNotSearched} older transcript${transcriptsNotSearched === 1 ? "" : "s"} of "${list[searched - 1].title}"`];
    const one = (parts) => parts.length === 1 && parts[0][0] === 1;
    const notSearchedText = (parts) => `${parts.map(([, text]) => text).join(" and ")} ${one(parts) ? "wasn't" : "weren't"} searched`;
    const them = (parts) => (one(parts) ? "it" : "them");
    if (stoppedBy === "limit") {
      const parts = [olderMeetings(notSearched)];
      notes.push(`Stopped at limit: ${notSearchedText(parts)}. Raise limit to search ${them(parts)}.`);
    }
    if (stoppedBy === "time") {
      const parts = [olderTranscripts()];
      notes.push(
        `Stopped before the request's time limit, as Teams throttled (or slowed) the reads: ${notSearchedText(parts)}. To search ${them(parts)}, search again within a minute: what this search read is cached until then, so the next one gets further.`,
      );
    }
    if (stoppedBy === "budget") {
      const parts = [...(notSearched ? [olderMeetings(notSearched)] : []), ...(transcriptsNotSearched ? [olderTranscripts()] : [])];
      notes.push(
        `Stopped at ${SEARCH_REQUEST_BUDGET} Teams requests, the most one search across meetings makes: ${notSearchedText(parts)}. To search ${them(parts)}, search one meeting with \`meeting\` (list_meetings lists them), or search again within a minute: what this search read is cached until then, so the next one gets further.`,
      );
    }
    if (stoppedBy === "account unknown") {
      // Stopped before a meeting (counted in notSearched), or among a meeting's transcripts.
      const parts = stoppedBefore
        ? [[1, `"${stoppedBefore}"`], ...(notSearched > 1 ? [olderMeetings(notSearched - 1)] : [])]
        : [olderTranscripts(), ...(notSearched ? [olderMeetings(notSearched)] : [])];
      notes.push(
        `Stopped at "${stoppedBefore ?? list[searched - 1].title}": Teams' chat session now has a token that names no user, so which account it reads as is unknown, and nothing more was read with it. ${notSearchedText(parts)}. Search again once Teams has a chat session that names the account.`,
      );
    }
    if (chatsCut.length) {
      // The pages actually read: a chat served from the cache may have been read further (by
      // get_meeting), and a read stops short of maxPages at 2,000 messages.
      const [[onlyPages]] = pagesRead;
      const howFar =
        pagesRead.size === 1
          ? `the newest ${onlyPages} page${onlyPages === 1 ? "" : "s"}`
          : `the newest pages (${[...pagesRead].map(([n, titles]) => `${n} of ${titles.map((t) => `"${t}"`).join(", ")}`).join("; ")})`;
      notes.push(
        meeting
          ? `Only ${howFar} of the meeting chat were read, so calls older than those weren't searched.`
          : `Only ${howFar} of each meeting chat in chatsCut were read, so their older calls weren't searched. Search one of them with \`meeting\` to read its chat further.`,
      );
    }
    return {
      query,
      meetingsSearched: searched,
      matches: total,
      results,
      ...(skipped.length ? { skipped } : {}),
      ...(stoppedBy ? { stoppedBy } : {}),
      ...(notSearched ? { notSearched } : {}),
      ...(transcriptsNotSearched ? { transcriptsNotSearched } : {}),
      ...(chatsCut.length ? { chatsCut } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  },

  /**
   * Read-only diagnostics for development (npm run probe): a GET on a service, never its headers. Any
   * path or SharePoint URL with the user's session, so it is off unless a developer turned it on by hand
   * in this extension's own console (#218); no server or peer can set chrome.storage.local.
   */
  async probe({ service, path, url }, ctx) {
    if ((await chrome.storage.local.get(DEV_PROBE_KEY))[DEV_PROBE_KEY] !== true) throw new Error(PROBE_OFF);
    if (url) {
      const res = await sharepointGet(url, ctx);
      return { status: res.status, text: res.text.slice(0, 20_000_000) };
    }
    if (!["chatsvc", "csa", "mt", "substrate"].includes(service)) throw new Error("Unknown service");
    const res = await api(service, path, { raw: true, ctx });
    return { status: res.status, text: res.text.slice(0, 20_000_000) };
  },

  async apiTraffic({ filter, limit = 100, clear = false, record }) {
    if (!holdsTrafficHosts()) throw new Error(TRAFFIC_UNAVAILABLE);
    await restoreOnce();
    if (typeof record === "boolean") {
      // In the log's queue, so events already reported are recorded (or not) under the old setting.
      await (trafficQueue = trafficQueue.then(async () => {
        trafficUntil = record ? Date.now() + TRAFFIC_RECORD_MS : 0;
        await chrome.storage.session.set({ [TRAFFIC_UNTIL_KEY]: trafficUntil });
      }).catch((err) => {
        // Recording still follows the setting in memory; only a restart of this worker would lose it.
        // The storage's own error only: never a token, a claim value or an id.
        console.warn(`[mcp-teams] api_traffic: couldn't save when recording ends (${err?.message ?? err}); a restart of the service worker goes back to the saved setting`);
      }));
      // Where a reload of the extension doesn't clear it (#345), or gone from there.
      await (trafficQueue = trafficQueue.then(() => keepWindow(trafficUntil)).catch((err) => {
        console.warn(`[mcp-teams] api_traffic: couldn't keep the recording in local storage (${err?.message ?? err}); a reload of the extension loses it`);
      }));
      if (record) await countHeldTokens().catch(() => {});
    }
    let list;
    await updateTraffic((l) => {
      list = l;
      return clear && l.length ? [] : l;
    });
    if (clear) savePendingTraffic(); // the cleared log replaces the stored one now, on disk too (#345)
    const until = await recordingUntil();
    const recording = Date.now() < until;
    if (!recording) await dropEndedWindow().catch(() => {});
    const restart = (await chrome.storage.session.get(TRAFFIC_RESTART_KEY))[TRAFFIC_RESTART_KEY];
    if (clear && restart) await chrome.storage.session.remove(TRAFFIC_RESTART_KEY);
    const notes = [
      ...(recording ? [] : ["Recording is off. Call api_traffic with record: true, use the feature in the Teams tab, then call api_traffic again to list its requests."]),
      ...(restart ? [restartNote(restart)] : []),
    ];
    return {
      recording,
      ...(recording ? { recordingUntil: new Date(until).toISOString() } : {}),
      recorded: list.length,
      tokenUsers: await tokenUsers({ clear }),
      requests: teams.filterTraffic(list, { filter, limit }),
      ...(restart ? { restartedDuringWindow: { at: new Date(restart.at).toISOString(), restored: restart.restored } } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  },

  /**
   * Reloads the extension from disk (after an update). Refused while a send waits for
   * the user's decision, since reloading would close that window.
   */
  async reload() {
    if (pendingSends.size) throw new Error("A message is waiting for your decision in the confirmation window; reload after that.");
    if (autoSending) throw new Error("A message is being posted; reload after that.");
    setTimeout(() => chrome.runtime.reload(), 250); // after this response is sent
    return { reloading: true, version: VERSION };
  },

  async requestSend({ conversation, to, title, text, threadId, subject, autoSendTo }, ctx) {
    if (!String(text ?? "").trim()) throw new Error("The message is empty.");
    // While it isn't certain which account Teams shows, nothing is sent, nor looked up for a send.
    const unsure = await accountUnsure();
    if (unsure) return { sent: false, reason: UNSURE_SEND(unsure) };
    // Who the window (or an auto-send) is for: taken before anything is looked up for it.
    const switches = accountSwitches;
    const account = await signedInAccount();
    // The server's allowlist (config autoSendTo) only permits; whether this send goes without the
    // window is decided below from the target as resolved here (see sendsToMeAlone, isMeAlone).
    const allow = teams.normalizeAddresses(autoSendTo);
    if (to?.length) {
      if (conversation) throw new Error("Give either a conversation or people (to), not both.");
      if (threadId || subject) throw new Error("reply_to and subject are for channels; a new chat takes people and an optional title.");
      // A cold start: the chat list waits for Teams' session (at most as long as any lookup does),
      // which shows who is signed in. That account, read once, is "me" for the rest, and the send
      // goes only through the window, unless a switch landed meanwhile.
      let who = account;
      if (!who) {
        await teamsAndChats(false, ctx).catch(() => ctx?.check());
        who = await signedInAccount();
        if (switches !== accountSwitches) return { sent: false, reason: ACCOUNT_CHANGED_BEFORE };
        if (!who) throw new Error(NOT_SHOWN);
      }
      const me = `8:orgid:${who}`;
      if (allow.length && !title && (await sendsToMeAlone(to, me, allow, ctx))) {
        if (switches !== accountSwitches) return { sent: false, reason: ACCOUNT_CHANGED_BEFORE };
        const note = { conversation: NOTES_TO_SELF, text: String(text) };
        return account ? sendWithoutConfirming(note, ctx, account) : askUserToConfirm(note, ctx, who);
      }
      const people = await resolvePeople(to, me, ctx);
      if (title && people.length < 2) throw new Error("A title is only for group chats (two or more people besides you).");
      const existing = teams.findExistingChat((await teamsAndChats(true, ctx)).chats, people.map((p) => p.mri), me, title);
      const request = existing
        ? { conversation: { id: existing.id, kind: existing.kind, title: existing.title }, people, text: String(text), existingChat: true }
        : { conversation: null, newChat: { members: people.map((p) => p.mri), title: title ?? null }, people, text: String(text) };
      if (switches !== accountSwitches) return { sent: false, reason: ACCOUNT_CHANGED_BEFORE };
      return askUserToConfirm(request, ctx, who);
    }
    const conv = await resolve(conversation, ctx);
    if (threadId && conv.kind !== "channel") throw new Error("reply_to is only for channel posts; in a chat, just send the message.");
    if (subject && (conv.kind !== "channel" || threadId)) throw new Error("A subject is only for a new channel post.");
    let replyingTo = null;
    if (threadId) {
      const root = (await fetchMessages(conv.id, { limit: 1, threadId, includeSystem: false, ctx })).find((m) => String(m.id) === String(threadId));
      replyingTo = root ? teams.parseMessage(root) : { id: threadId };
    }
    const request = { conversation: conv, text: String(text), threadId: threadId ?? null, subject: subject ?? null, replyingTo };
    // Without an account known from the start, the decision to send goes to the user (the window).
    if (account) {
      const alone = allow.length && !threadId && !subject && (await isMeAlone(conv, `8:orgid:${account}`, allow, ctx));
      // Lookups that spanned a switch (even one back to this account) may have been another account's.
      if (switches !== accountSwitches) return { sent: false, reason: ACCOUNT_CHANGED_BEFORE };
      return alone ? sendWithoutConfirming(request, ctx, account) : askUserToConfirm(request, ctx, account);
    }
    // A cold start: the lookups may have shown who is signed in. The window rests on that account,
    // unless a switch landed since the send began, when they may have been another account's.
    const shown = await signedInAccount();
    if (switches !== accountSwitches) return { sent: false, reason: ACCOUNT_CHANGED_BEFORE };
    if (!shown) throw new Error(NOT_SHOWN);
    return askUserToConfirm(request, ctx, shown);
  },

  /**
   * send_to_self (#311): posts `text` to the signed-in user's notes-to-self chat (48:notes), and
   * nowhere else. Only `text` is read: whatever else the request carries (a conversation, people,
   * a thread, an allowlist) is ignored, so the target never comes from the request, and this
   * guarantee doesn't rest on the server. No window, whatever autoSendTo says. Fails at once,
   * before anything is sent, without a Teams tab, a chat session or a known account, and while
   * the account is unsure; it never opens a tab or waits for a session.
   */
  async sendToSelf(params, ctx) {
    const text = params?.text;
    if (typeof text !== "string" || !text.trim()) throw new Error("The message is empty; nothing was sent.");
    if (text.length > SELF_NOTE_MAX_CHARS) throw new Error(`The message is ${text.length} characters, more than the 4,000 characters a note to self takes; nothing was sent.`);
    await requireTeamsTab(ctx).catch((err) => {
      throw err?.noTeamsTab ? new Error(NO_TAB_NOT_SENT) : err;
    });
    if (!(await getCapture("chatsvc"))) throw new Error(`${SERVICE_HELP.chatsvc} Nothing was sent.`);
    const account = await signedInAccount();
    if (!account) throw new Error(`${NOT_SHOWN} Nothing was sent.`);
    const unsure = await accountUnsure();
    if (unsure) throw new Error(UNSURE_SEND(unsure));
    const post = postContext(ctx);
    return postWithoutWindow(async () => {
      const { answer, location } = await postMessage({ conversation: NOTES_TO_SELF, text }, account, { ctx: post, wait: false, withLocation: true, onPosting: post.posting });
      // Only a time in ms (as Teams gives it) is taken; anything else counts as unreadable.
      const at = answer && answer !== UNREADABLE ? answer.OriginalArrivalTime : null;
      const readable = at == null || /^\d+$/.test(String(at)) ? answer : UNREADABLE;
      return { ...postedAnswer(NOTES_TO_SELF, readable), id: teams.messageIdFrom(location) };
    }, account, selfFailure);
  },
};

/**
 * Creates a chat with these members and me (called only after the user clicked Send).
 * A 1:1 chat that already exists on Teams' side comes back as that chat.
 */
async function createChat({ members, title }, account) {
  const me = await myMri();
  const oneOnOne = members.length === 1;
  const body = {
    members: [me, ...members].map((id) => ({ id, role: "Admin" })),
    properties: {
      threadType: "chat",
      chatFilesIndexId: "2",
      ...(oneOnOne ? { fixedRoster: "true", uniquerosterthread: "true" } : {}),
      ...(title ? { topic: title } : {}),
    },
  };
  let answer;
  try {
    answer = await api("chatsvc", "/v1/threads", { method: "POST", body, withLocation: true, onCapture: asConfirmed(account) });
  } finally {
    // The chat list changed, or may have: without an answer the chat may exist, and the
    // list_chats the AI is told to check with must not show the list from before it.
    dropList();
  }
  const { json, location } = answer;
  const id = teams.threadIdFrom(location, json) ?? (oneOnOne ? teams.oneOnOneId(me, members[0]) : null);
  if (!id) throw new Error("Teams created no chat (its answer had no chat id).");
  return id;
}

/**
 * An onCapture check for a post confirmed as `account` (an oid; requestSend goes no further
 * without one): fails before anything is sent when the session it would go out with is
 * another account's (Teams switched since the click), or when the account is unsure (#77).
 */
const asConfirmed = (account) => async (cap) => {
  if ((cap.oid ?? (await signedInAccount())) !== account) throw Object.assign(new Error(ACCOUNT_CHANGED), { accountChanged: true });
  const unsure = await accountUnsure();
  if (unsure) throw Object.assign(new Error(UNSURE_SEND(unsure)), { accountUnsure: unsure });
};

const UNREADABLE = Symbol("unreadable answer");
const TIME_UNCONFIRMED = "Posted: Teams accepted the message, but its answer couldn't be read, so the time isn't confirmed.";

/** Posts a confirmed message; `account`: who confirmed it (see asConfirmed). */
async function sendMessage({ conversation, newChat, people, text, threadId, subject }, account) {
  if (newChat) {
    let id;
    try {
      id = await createChat(newChat, account);
    } catch (err) {
      // Without an answer the chat may exist, but the message was never sent.
      if (err.outcomeUnknown) err.chatMayExist = true;
      throw err;
    }
    const title = newChat.title ?? people.map((p) => p.name).join(", ");
    let r;
    try {
      r = await sendMessage({ conversation: { id, title }, text }, account);
    } catch (err) {
      if (err.accountChanged || err.accountUnsure) err.chatCreated = true;
      throw err;
    }
    return { ...r, newChat: true, conversationId: id };
  }
  const { answer } = await postMessage({ conversation, text, threadId, subject }, account);
  return postedAnswer(conversation, answer);
}

/**
 * Posts one message in an existing conversation as `account` (see asConfirmed). Resolves with
 * Teams' answer (UNREADABLE when it isn't JSON) and, with `withLocation`, the Location it gave.
 * `ctx`, `wait`: as for api (send_message's post has neither: once clicked, it runs to the end).
 * `onPosting`: called once the post is about to go out (after asConfirmed passed).
 */
async function postMessage({ conversation, text, threadId, subject }, account, { ctx = null, wait = true, withLocation = false, onPosting } = {}) {
  const target = threadId ? `${conversation.id};messageid=${threadId}` : conversation.id;
  const me = await myMri();
  if (me) await lookupNames([me], ctx);
  const myName = (me && (names.get(me) || (await myNameFromSessions(me)))) || "";
  const body = {
    id: "-1",
    type: "Message",
    conversationid: target,
    from: me ?? undefined,
    composetime: new Date().toISOString(),
    originalarrivaltime: new Date().toISOString(),
    content: teams.textToHtml(text),
    messagetype: "RichText/Html",
    contenttype: "Text",
    imdisplayname: myName,
    clientmessageid: teams.clientMessageId(),
    properties: { importance: "", subject: subject ?? "", title: "", cards: "[]", links: "[]", mentions: "[]", onbehalfof: null, files: "[]", policyViolation: null, formatVariant: "TEAMS" },
    postType: "Standard",
    crossPostChannels: [],
  };
  const confirmed = asConfirmed(account);
  const onCapture = onPosting ? async (cap) => (await confirmed(cap), onPosting()) : confirmed;
  const path = `/v1/users/ME/conversations/${encodeURIComponent(target)}/messages`;
  const r = await api("chatsvc", path, { method: "POST", body, ctx, wait, withLocation, onCapture, unreadable: UNREADABLE });
  dropList(); // its last message changed: a list_chats right after must not show the old one
  return withLocation ? { answer: r.json, location: r.location } : { answer: r, location: null };
}

/**
 * The answer for a posted message. Teams took it (2xx) even when its answer can't be read:
 * reported as sent, so nothing invites posting it again, with its time marked as unconfirmed.
 * The same holds when the answer's time isn't a date.
 */
function postedAnswer(conversation, r) {
  const sent = { sent: true, conversation: conversation.title ?? conversation.id };
  const at = r && r !== UNREADABLE ? r.OriginalArrivalTime : null;
  const time = teams.isoTime(at);
  if (r === UNREADABLE || (at && !time)) return { ...sent, time: null, timeNote: TIME_UNCONFIRMED };
  return { ...sent, time };
}

// ------------------------------------------------------------ auto-send to self (autoSendTo)

/**
 * With autoSendTo in the server's config, a message to the signed-in user alone is posted
 * without the confirmation window. The server only passes the allowlist; the decision is made
 * here, from the target as resolved here: Teams' notes-to-self chat (48:notes), a chat whose
 * only member is me, or `to` naming just me. And one of my own addresses (email or UPN, from
 * my profile) must be on the list. Anything else (a group, meeting or channel, other people, a
 * chat whose members aren't known, a failed lookup) gets the window as usual.
 */
const NOTES_TO_SELF = { id: "48:notes", kind: "self", title: "Notes to self" };
/** The longest text send_to_self posts (#311): a note, not a document. The server's schema has the same cap. */
const SELF_NOTE_MAX_CHARS = 4_000;
const AUTO_SENT_NOTE = "Sent without confirmation (auto-send to self): it went only to you, and your address is in autoSendTo in the mcp-teams config.";
let myAddressCache = null; // { me, addresses }
let autoSending = 0; // auto-sends being posted (reload waits for them as for a window)

/** The signed-in user's own addresses (email, UPN), from their mt short profile. */
async function myAddresses(me, ctx) {
  if (myAddressCache?.me === me) return myAddressCache.addresses;
  const json = await api("mt", "/beta/users/fetchShortProfile?isMailAddress=false&enableGuest=true&includeIBBarredUsers=true&skypeTeamsInfo=true", {
    method: "POST",
    body: [me],
    ctx,
    repeatable: true,
  });
  const addresses = teams.profileAddresses(json, me);
  if (addresses.length) myAddressCache = { me, addresses };
  return addresses;
}

/** myAddresses, or none when they can't be looked up (then the window shows). */
async function myAddressesOrNone(me, ctx) {
  return myAddresses(me, ctx).catch(() => {
    ctx?.check(); // a withdrawn request ends here
    return [];
  });
}

/**
 * `to` is just me (my MRI, or one of my own addresses), and one of my addresses is allowed.
 * `me`: the MRI of the account the send rests on, read once by requestSend (see isMeAlone).
 */
async function sendsToMeAlone(to, me, allow, ctx) {
  if (to.length !== 1) return false;
  const q = String(to[0]).trim().toLowerCase();
  const isMyMri = q === me.toLowerCase();
  if (!isMyMri && !q.includes("@")) return false; // a name is never auto-sent
  const mine = await myAddressesOrNone(me, ctx);
  if (!isMyMri && !mine.includes(q)) return false;
  return mine.some((a) => allow.includes(a));
}

/**
 * The resolved conversation reaches me alone, and one of my addresses is allowed. `me`: the MRI
 * of the account the send started with, which the judgement is for (never read again here).
 */
async function isMeAlone(conv, me, allow, ctx) {
  let alone = conv.id === NOTES_TO_SELF.id;
  if (!alone && conv.kind !== "channel" && conv.kind !== "meeting") {
    // Members from a fresh list: a chat that has anyone else in it is never auto-sent.
    const data = await teamsAndChats(true, ctx).catch(() => {
      ctx?.check();
      return null;
    });
    const chat = data?.chats.find((c) => c.id === conv.id);
    const members = [...new Set(chat?.members ?? [])];
    alone = !!chat && chat.kind !== "meeting" && chat.kind !== "channel" && members.length === 1 && members[0] === me;
  }
  return alone && (await myAddressesOrNone(me, ctx)).some((a) => allow.includes(a));
}

/**
 * Posts without the window (see above). Once started, the post runs to the end, as after a click.
 * `account`: who it was judged to reach alone; as after a click, it isn't posted as another (3.3).
 */
async function sendWithoutConfirming(request, ctx, account) {
  if (ctx?.cancelled) return WITHDRAWN;
  const r = await postWithoutWindow(() => sendMessage(request, account), account);
  return r.sent === false ? { sent: false, autoSent: true, reason: r.reason } : { ...r, autoSent: true, note: AUTO_SENT_NOTE };
}

/**
 * The core of a post without the window (an auto-send, send_to_self): `post()` runs only while
 * Teams still shows `account` and the account isn't unsure, and reload waits for it. Resolves
 * with its answer, or { sent: false, reason } (`failure`: why, from the error).
 */
async function postWithoutWindow(post, account, failure = sendFailure) {
  autoSending++;
  try {
    if ((await signedInAccount()) !== account) return { sent: false, reason: ACCOUNT_CHANGED };
    const unsure = await accountUnsure();
    if (unsure) return { sent: false, reason: UNSURE_SEND(unsure) };
    return await post();
  } catch (err) {
    return { sent: false, reason: failure(err) };
  } finally {
    autoSending--;
  }
}

/**
 * What send_to_self's post runs under (#311): it never opens a Teams tab (neverOpenTab) nor waits
 * for a session (noRefresh), and it follows `ctx`'s withdrawal until posting() says the post is
 * going out. After that it runs to the end, so its outcome is reported, as after a click.
 */
function postContext(ctx) {
  let posting = false;
  return {
    neverOpenTab: true,
    noRefresh: true,
    tabs: null,
    deadline: ctx?.deadline ?? null,
    get cancelled() {
      return !posting && !!ctx?.cancelled;
    },
    get reason() {
      return ctx?.reason ?? null;
    },
    onCancel: (f) => (ctx ? ctx.onCancel(() => !posting && f()) : () => {}),
    check() {
      if (!posting) ctx?.check();
    },
    posting() {
      if (!posting) ctx?.check(); // withdrawn before it went out: nothing is sent
      posting = true;
    },
  };
}

/** Why send_to_self posted nothing: a throttle or a refused session says so plainly; anything else as for a send. */
function selfFailure(err) {
  if (err?.throttled) return `Nothing was sent: Teams is throttling; try again in ${busySeconds(err.until - Date.now())} s.`;
  if (err?.notSent) return err.message;
  // The tab closed after the check, before the post went out (a tab failing under the post itself
  // is a tabFailed error, which says it may have been posted).
  if (err?.noTeamsTab) return NO_TAB_NOT_SENT;
  return sendFailure(err);
}

// ------------------------------------------------------------ send confirmation

/**
 * The AI can only *request* a send. The message is posted only after the user clicks
 * Send in an extension-owned window, showing exactly what will be posted where.
 */
const pendingSends = new Map();

/** How many confirmation windows wait for the user's decision. */
export function pendingSendCount() {
  return pendingSends.size;
}

const ACCOUNT_CHANGED = "The signed-in Teams account changed since this was confirmed; nothing was sent.";
const ACCOUNT_CHANGED_BEFORE = "The signed-in Teams account changed while this send was being prepared; nothing was sent. Check who is signed in, then try again.";
const NOT_SHOWN = "Teams hasn't shown who is signed in yet. Reload the Teams tab and try again.";
const CHAT_CREATED_ACCOUNT_CHANGED =
  "The chat was created, but no message was sent: the signed-in Teams account changed while it was being sent. Check with list_chats (as the account that confirmed it) before trying again.";

/**
 * The signed-in user's object id (one tenant's), or null before Teams has shown it. A send
 * window remembers it: a click after a switch to another account posts nothing.
 */
async function signedInAccount() {
  return (await chrome.storage.session.get("oid")).oid ?? null;
}

const WITHDRAWN = {
  sent: false,
  reason: "The request was withdrawn (cancelled, or the server stopped waiting), so the confirmation window was closed; nothing was sent.",
};

/**
 * Shows the confirmation window and resolves with the outcome. When the request is
 * withdrawn while the window is open (ctx: the server cancelled it, or the connection it
 * came on closed), the window closes and nothing is sent, so a late click can't post after
 * the AI was told the send failed. Once the user clicked Send, the post runs to the end
 * and its outcome is the answer.
 */
async function askUserToConfirm(request, ctx, account) {
  if (ctx?.cancelled) return WITHDRAWN;
  // Unsure since the send began (during its lookups): no window (#77).
  const unsure = await accountUnsure();
  if (unsure) return { sent: false, reason: UNSURE_SEND(unsure) };
  const id = crypto.randomUUID();
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(`confirm.html?id=${id}`),
    type: "popup",
    width: 600,
    height: 640,
    focused: true,
  });
  return new Promise((resolve) => {
    let stopWatching = () => {};
    // fromSend: the outcome of the post the user started; anything else is ignored then.
    const finish = (result, fromSend = false) => {
      const p = pendingSends.get(id);
      if (!p || (p.sending && !fromSend)) return;
      pendingSends.delete(id);
      clearTimeout(p.timer);
      stopWatching();
      chrome.windows.remove(p.windowId).catch(() => {});
      resolve(result);
    };
    const timer = setTimeout(() => finish({ sent: false, reason: "No decision within 5 minutes; nothing was sent." }), CONFIRM_TIMEOUT_MS);
    pendingSends.set(id, { request, account, windowId: win.id, timer, finish, sending: false });
    // Withdrawn while the window was opening, or later.
    if (ctx?.cancelled) finish(WITHDRAWN);
    else if (ctx) stopWatching = ctx.onCancel(() => finish(WITHDRAWN));
  });
}

/** Why a post failed, as told to the AI. */
function sendFailure(err) {
  // Without an answer the post may have gone through: saying it failed would invite a second one.
  const cause = /[.!?]$/.test(err.message) ? err.message : `${err.message}.`;
  if (err.accountUnsure) return err.chatCreated ? UNSURE_CHAT_CREATED(err.accountUnsure) : err.message;
  return err.accountChanged
    ? err.chatCreated
      ? CHAT_CREATED_ACCOUNT_CHANGED
      : ACCOUNT_CHANGED
    : err.chatMayExist
    ? `Creating the chat did not finish: ${cause} The chat may have been created, without the message: check with list_chats with refresh: true before trying again.`
    : err.outcomeUnknown
      ? `Sending did not finish: ${cause} The message may have been posted: check with read_messages before sending again.`
      : `Sending failed: ${err.message}`;
}

/** Whether two texts are the same but for their line endings (CR LF, CR or LF). */
const sameLines = (a, b) => a.replace(/\r\n?/g, "\n") === String(b).replace(/\r\n?/g, "\n");

/** The longest message send_message posts; the server's schema has the same cap. */
export const SEND_MAX_CHARS = 28_000;

/**
 * The request as the user confirmed it: `text` is what the window's message box held when Send was
 * clicked (undefined: the window had no box, as before editing existed). Only a send to other people
 * can be edited; notes to self are posted as the AI wrote them. Returns `{ request, edited }`, or
 * `{ error }` for a text that can't be sent, which the window shows while it stays open.
 */
export function editedRequest(request, text) {
  if (text === undefined) return { request, edited: false };
  if (typeof text !== "string") return { error: "The message must be text." };
  // A textarea turns CR LF and a lone CR into LF; as posted (textToHtml) they are the same line breaks.
  if (sameLines(text, request.text)) return { request, edited: false };
  if (request.conversation?.kind === "self") return { error: "A note to yourself is sent as written; it can't be edited here." };
  if (!text.trim()) return { error: "The message is empty." };
  if (text.length > SEND_MAX_CHARS) return { error: `The message is longer than ${SEND_MAX_CHARS.toLocaleString("en-US")} characters.` };
  return { request: { ...request, text }, edited: true };
}

function onWindowRemoved(windowId) {
  for (const p of pendingSends.values()) {
    if (p.windowId === windowId) p.finish({ sent: false, reason: "The user closed the confirmation window; nothing was sent." });
  }
}

function onConfirmMessage(msg, sender, sendResponse) {
  // Only our own confirmation page may decide.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("confirm.html"))) return;
  const p = pendingSends.get(msg.id);
  if (msg.type === "confirm:get") {
    sendResponse(p ? { request: p.request } : { error: "This request has expired." });
    return;
  }
  if (msg.type === "confirm:decide" && p) {
    // Clicked again while its post runs (a double click, or Send again after an edit): one post only.
    if (p.sending) {
      sendResponse({ ok: false, error: "This message is already being sent." });
      return;
    }
    (async () => {
      if (!msg.approve) {
        p.finish({ sent: false, reason: "The user declined; nothing was sent." });
        return sendResponse({ ok: true });
      }
      // The user may have edited the text (a send to others only): a refused edit leaves the window open.
      const edit = editedRequest(p.request, msg.text);
      if (edit.error) return sendResponse({ ok: false, error: edit.error, editRefused: true });
      const { request, edited } = edit;
      // What the AI is told besides the outcome: the text the user chose, which it didn't write.
      const asEdited = (r) => (edited ? { ...r, edited: true, text: request.text } : r);
      // From here on the post runs to the end: a withdrawal no longer closes the window.
      p.sending = true;
      // Confirmed as one account, clicked after Teams switched to another: its session would post it.
      if ((await signedInAccount()) !== p.account) {
        p.finish(asEdited({ sent: false, reason: ACCOUNT_CHANGED }), true);
        return sendResponse({ ok: false, error: ACCOUNT_CHANGED });
      }
      try {
        p.finish(asEdited(await sendMessage(request, p.account)), true);
        sendResponse({ ok: true });
      } catch (err) {
        p.finish(asEdited({ sent: false, reason: sendFailure(err) }), true);
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
}

// Popup lives at popup.html; it is allowed to query status too.
function onPopupMessage(msg, sender, sendResponse) {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("popup.html"))) return;
  if (msg.type === "popup:status") sendResponse({ state, lastError, notice: noticeText(), version: VERSION });
  if (msg.type === "popup:reconnect") {
    // The user asks: a native host setup or config.json turned on since is tried at once (#217).
    forgetUnpairedNativeFailure();
    reconnectNow();
    connect().then(() => sendResponse({ state, lastError }));
    return true;
  }
}

// ------------------------------------------------------------ bridge connection

function browserName() {
  const brands = navigator.userAgentData?.brands?.map((b) => b.brand) ?? [];
  if (brands.some((b) => /Edge/i.test(b))) return "Edge";
  if (brands.some((b) => /Chrome/i.test(b))) return "Chrome";
  return "Chromium";
}

let starting = false; // a connect() is between its checks and opening the socket
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 30_000;
let retryMs = RETRY_MIN_MS;
let retryTimer = null;

/**
 * The hub sends {type:"ping"} every keep-alive period (its welcome's heartbeatMs; 20 s in every
 * version). When none has come for about 2 periods (this long without heartbeatMs), the hub is
 * frozen or hung: drop its connection and connect again (or to whoever took the port over).
 */
export const HEARTBEAT_TIMEOUT_MS = 45_000;
/**
 * The watchdog never waits less: a busy machine runs timers late, and that isn't a frozen hub.
 * A peer's watchdog on the server has the same floor, MIN_HUB_SILENCE_MS in src/bridge.ts (the
 * server imports nothing from here); keep the two equal (test/integration/watchdog.test.ts
 * checks it). Exported for that test.
 */
export const MIN_HEARTBEAT_TIMEOUT_MS = 2_000;
/**
 * A watchdog that runs later than this fraction of its wait after it was due finds the worker
 * stalled. Overdue timers run before the messages that came meanwhile are read, so the hub's ping
 * may wait unread: it waits once more instead, but not twice in a row, so a frozen hub is still
 * dropped (as in src/bridge.ts).
 */
const STALL_SLACK = 0.5;

/** Whether a check that waited `waitMs` and was due at `due` ran late (see STALL_SLACK). */
function ranLate(due, waitMs) {
  return Date.now() - due > waitMs * STALL_SLACK;
}

let watchdog = null; // { socket, ms, timer } of the current connection

/** (Re)starts the watchdog of `socket`: no ping within `ms` drops it and connects again. */
function watchHeartbeat(socket, ms, afterLate = false) {
  clearTimeout(watchdog?.timer);
  const due = Date.now() + ms;
  const timer = setTimeout(() => {
    if (watchdog?.timer !== timer) return;
    watchdog = null;
    if (ws !== socket) return;
    if (!afterLate && ranLate(due, ms)) return watchHeartbeat(socket, ms, true);
    // Its close may never complete: nobody can be told the outcome of what came on it, now.
    withdrawAll(socket);
    reconnectNow();
    connect();
  }, ms);
  watchdog = { socket, ms, timer };
}

function stopWatchdog(socket) {
  if (watchdog?.socket !== socket) return;
  clearTimeout(watchdog.timer);
  watchdog = null;
}

/** Drops the current connection (even one still closing) and connects again. */
function reconnectNow() {
  const old = ws;
  ws = null;
  old?.close();
  retryMs = RETRY_MIN_MS;
}

let reconnecting = true; // false only after stopReconnecting()

/**
 * For tests only (nothing in the extension calls it): the worker never connects again, and no
 * retry or watchdog is left waiting. A test's teardown calls it before the hub's connections end
 * and its fake chrome goes, since a retry would otherwise run connect() without chrome.
 */
export function stopReconnecting() {
  reconnecting = false;
  clearTimeout(retryTimer);
  retryTimer = null;
  clearTimeout(watchdog?.timer);
  watchdog = null;
}

/**
 * This folder's pairing.json ({ token, nativeHost }), which servers and setup write into the
 * installed copy; null without one. Its token comes before a saved one (#217, see connectTo).
 * `nativeHost: true` while config.json turns the native host on (#123).
 */
async function pairingFile() {
  try {
    const res = await fetch(chrome.runtime.getURL("pairing.json"), { cache: "no-store" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** The native-messaging host (#123, ADR 0001), dist/hub.js, which setup registers. */
const NATIVE_HOST = "com.mcp_teams.hub";
/**
 * A WebSocket's readyState values (WebSocket.OPEN, WebSocket.CLOSED), which openNative's connection
 * takes too, so connect() reads both alike. Written out: a test's WebSocket stand-in may lack them.
 */
const READY_STATE = Object.freeze({ OPEN: 1, CLOSED: 3 });

/**
 * A connection to the native host over chrome.runtime.connectNative, shaped like the WebSocket
 * connect() uses: readyState, send(text, msg), close(), and onmessage({ data }) and onclose({ code })
 * (code null). It is open at once. Messages the host split into chunks (over Chrome's 1 MB) are
 * joined first. Throws when Chrome refuses at once. Ported from mcp-newoutlook
 * extension/background.js (openNative; commit df54b52).
 *
 * A response larger than the host takes (maxMessageBytes: Chrome's 64 MB, or less when the host's
 * welcome declares less) goes as a short error instead, as does one Chrome refuses to post; that
 * error is no larger than the host takes either (see fitting in sizes.js).
 */
function openNative() {
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  const chunks = new Reassembler();
  const conn = {
    transport: "native",
    readyState: READY_STATE.OPEN,
    maxMessageBytes: NATIVE_MAX_MESSAGE_BYTES,
    onmessage: null,
    onclose: null,
    /** `msg`: the message `text` is, when the caller has it (saves parsing it again). */
    send(text, msg = JSON.parse(text)) {
      if (conn.readyState !== READY_STATE.OPEN) return;
      const answer = msg?.type === "response";
      const fit = withinLimit(text, msg, conn.maxMessageBytes, "native connection");
      if (!fit) return;
      const over = fit !== msg;
      msg = fit;
      try {
        port.postMessage(msg);
      } catch (err) {
        // Chrome refused it (a disconnected port's onDisconnect follows, and the hub fails the call
        // then); on an open port, an answer still goes, short, so the call doesn't wait for nothing.
        if (!answer || over) return;
        const short = fitting(msg.id, err?.message ?? String(err), conn.maxMessageBytes, "native connection");
        try {
          if (short) port.postMessage(short);
        } catch {
          // closed meanwhile
        }
      }
    },
    close() {
      if (conn.readyState === READY_STATE.CLOSED) return;
      port.disconnect();
      closed();
    },
  };
  // Later, as a WebSocket's close event: the caller may still be setting the connection up.
  const closed = () => {
    conn.readyState = READY_STATE.CLOSED;
    chunks.clear();
    setTimeout(() => conn.onclose?.({ code: null }), 0);
  };
  port.onMessage.addListener((msg) => {
    if (conn.readyState !== READY_STATE.OPEN) return;
    if (msg?.type !== "chunk") return conn.onmessage?.({ data: JSON.stringify(msg) });
    const text = chunks.add(msg);
    if (text !== null) conn.onmessage?.({ data: text });
  });
  port.onDisconnect.addListener(() => {
    // Read even when unused: Chrome warns about an unchecked lastError otherwise.
    void chrome.runtime.lastError;
    if (conn.readyState !== READY_STATE.CLOSED) closed();
  });
  return conn;
}

let tcpRefused = false; // a TCP hub said 4403 (use native messaging), until a TCP hub welcomes us

/**
 * Whether connect() goes to the native host: pairing.json says config.json turns it on, a TCP
 * hub refused this extension with 4403 (only the native host does: ADR decision 4, #123 decision
 * 9), or this copy has no pairing.json token and either no saved token or one a TCP hub just
 * refused (a web store copy, #217), so only the native host can pair it. Never without connectNative (no nativeMessaging permission). Off,
 * everything stays on TCP. The TCP attempt that follows a native one that failed before its welcome
 * doesn't ask (see connectTo): it belongs to that attempt alone (#195).
 *
 * That last reason holds only until such an attempt fails before its welcome (the host isn't
 * registered, or "nativeHost" is off and it exits at once): then not again for
 * UNPAIRED_NATIVE_RETRY_MS, or until the pairing changes (onStorageChanged), the popup's Reconnect
 * or the extension starts anew, so a retry every 30 s doesn't start dist/hub.js (and add a hub.log
 * line) every time.
 */
function nativeFirst(pairing, secret, canNative) {
  const unpairedDue = unpairedNativeFailedAt === null || Date.now() - unpairedNativeFailedAt >= UNPAIRED_NATIVE_RETRY_MS;
  return (pairing?.nativeHost === true || tcpRefused || (unpairedCopy(pairing, secret) && unpairedDue)) && canNative;
}

/**
 * A copy only the native host can pair (#217): no token in pairing.json, and no saved token or one
 * a TCP hub refused (a stale one pasted into the popup must not keep it from pairing).
 */
const unpairedCopy = (pairing, secret) => !pairing?.token && (!secret || tcpPairingFailed);

/**
 * Both ways a copy pairs without pairing.json (#217, Q4), for the refusals that need a token: the
 * native host hands it over, or it is pasted in by hand.
 */
const PAIR_BOTH_WAYS =
  "With the native host on, `npx mcp-teams setup` registers it and the extension gets the token from it: then press Reconnect here (or reload the extension). Otherwise run `npx mcp-teams token` and paste the output into this popup under Advanced, Pairing token.";

/** A TCP hub refused this copy's saved token (4401) or failed its own proof; until a welcome proves (#217). */
let tcpPairingFailed = false;

/**
 * The token this worker itself last saved from a native welcome (#217): its storage change is not a
 * pairing change from the popup, so it doesn't drop the connection that token came on.
 */
let savedByWorker = null;

/** How long a copy without a token waits before it asks a native host that failed it again (#217). */
export const UNPAIRED_NATIVE_RETRY_MS = 60 * 60_000;
/**
 * When a native attempt of a copy without a token last failed before its welcome, or null (#217).
 * Kept in chrome.storage.session too (this key), so a worker Chrome stops and starts again
 * remembers it; an extension reload or a browser restart clears that.
 */
let unpairedNativeFailedAt = null;
const UNPAIRED_NATIVE_KEY = "unpairedNativeFailedAt";

/** A pairing change or the popup's Reconnect: a copy without a token asks the native host again (#217). Touches chrome. */
function forgetUnpairedNativeFailure() {
  unpairedNativeFailedAt = null;
  chrome.storage.session.remove(UNPAIRED_NATIVE_KEY).catch(() => {});
}

/**
 * The pairing token a native welcome hands over (`pairing: { token }`, #217), or null. Read only for
 * a welcome on the native port: a TCP one's is ignored. Never logged or shown.
 */
function handedToken(welcome) {
  const token = welcome?.pairing?.token;
  return typeof token === "string" && token.length > 0 ? token : null;
}

/**
 * What the popup says once a native welcome handed over a token other than the one this copy used
 * (`secret`; #217). A pairing.json token stays in use: the server rewrites that file.
 */
function pairingNotice(pairing, secret) {
  if (pairing?.token) return "The native host's pairing token differs from the one in setup's folder; over the local port this copy still uses that one.";
  if (secret) return "The pairing token was updated from the native host.";
  return "Paired through the native host: the pairing token is kept in this browser.";
}

/**
 * How long a connection attempt waits for its welcome (#195): a native host or a program on the
 * port that never sends one would otherwise leave the worker "connecting" for good, since the
 * heartbeat watchdog starts only with the welcome. Long enough for a native host whose Node starts
 * slowly on a busy machine (#250) and relays to the serving host (its own deadlines are 5 s each).
 * When it ends, the attempt closes and fails as any other: native falls back to TCP, TCP retries.
 */
export const WELCOME_TIMEOUT_MS = 20_000;

/**
 * This copy's profile value (#253): HMAC-SHA-256 of "profile:<oid>" keyed with the pairing token, so
 * both copies in one browser profile name the same value and the oid never leaves in clear; null
 * without an oid or a token. The hello carries it as it carries `instance`; an oid seen later goes
 * with {type:"profile"} (tellProfile), only to a hub that proved itself. Why, and how the server
 * groups by it: docs/extension-ids.md, "Two copies in one browser".
 */
const profileOf = async (secret, oid) => (secret && oid ? teams.pairingProof(secret, "profile", oid) : null);

/** The signed-in user's oid as this worker last read (connect) or stored it (storeCapture), for tellProfile. */
let seenOid = null;
/** While connected to a hub that proved itself: { socket, secret, sent (the last profile it was told) }. */
let profileLink = null;

/**
 * Tells the hub the profile of seenOid with {type:"profile"} when it differs from what the hub was
 * last told (#253). Touches no chrome API (the socket's handlers call it, see connect).
 */
async function tellProfile() {
  const link = profileLink;
  const oid = seenOid;
  if (!link) return;
  const profile = await profileOf(link.secret, oid);
  // A newer connection or oid meanwhile: its own call tells it.
  if (!profile || profileLink !== link || seenOid !== oid || profile === link.sent || link.socket.readyState !== WebSocket.OPEN) return;
  link.sent = profile;
  link.socket.send(JSON.stringify({ type: "profile", profile }));
}

/**
 * How this worker started, as its hello says it (#349): "fresh" when chrome.storage.session held no
 * LOAD_MARKER_KEY (an extension reload, an install or update, disabling and re-enabling it, or a
 * browser start, which all clear it; the worker can't tell them apart), "restart" when it did (Chrome
 * stopped an idle worker and started it again in the same browser session). Read, and the marker set, once per worker before its first
 * hello: every connect awaits it, so a reconnect later in the same worker says the same. null when
 * chrome.storage.session failed: the hello then leaves load out. Informational: the server only logs it.
 */
const LOAD_MARKER_KEY = "workerLoaded";
let loadOnce = null;
function workerLoad() {
  return (loadOnce ??= (async () => {
    if ((await chrome.storage.session.get(LOAD_MARKER_KEY))[LOAD_MARKER_KEY]) return "restart";
    await chrome.storage.session.set({ [LOAD_MARKER_KEY]: true });
    return "fresh";
  })().catch(() => null));
}

/**
 * Connects to the local MCP server. Both sides prove they know the pairing token without
 * sending it (see src/bridge.ts): the extension answers the server's challenge, and acts
 * on requests only after the server answered its own nonce. Any other program that holds
 * the port gets nothing.
 *
 * While config.json turns the native host on (#123, see nativeFirst), it connects by native
 * messaging instead: Chrome starts the host for this extension only, so hello goes at once with
 * no proof, and the welcome still has to prove the nonce. A native port that closes before its
 * welcome (no host registered, the host off or failing) falls back to the TCP port at once.
 *
 * A copy without pairing.json (a web store copy, #217) gets the pairing token from the native host:
 * its welcome hands it over, the worker keeps it in chrome.storage.local.token (where the popup keeps
 * a pasted one, which it replaces) and uses it for the proofs of every later connection, native or
 * TCP. pairing.json's token comes first: the server rewrites that file.
 */
function connect() {
  return connectTo(null);
}

/**
 * connect(), or with `fallback` ({ nativeFailure }) the TCP attempt that a native attempt which
 * failed before its welcome starts at once (#195): that choice belongs to the failed attempt, so a
 * connect() of anyone else (a popup Reconnect meanwhile) still goes native first. nativeFailure:
 * why that attempt failed (a proof that didn't check out, no welcome in time), or null; when the
 * TCP attempt fails too, the popup's error names both, not only the TCP one.
 */
async function connectTo(fallback) {
  if (!reconnecting || starting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return;
  clearTimeout(retryTimer);
  retryTimer = null;
  starting = true;
  let token, port, instance, pairing, secret, profile, load;
  try {
    // Before anything is sent: the first hello can't go out before the marker was checked (#349).
    load = await workerLoad();
    ({ token, port, instance } = await chrome.storage.local.get(["token", "port", "instance"]));
    unpairedNativeFailedAt ??= (await chrome.storage.session.get(UNPAIRED_NATIVE_KEY))[UNPAIRED_NATIVE_KEY] ?? null;
    pairing = await pairingFile();
    // Identifies this copy of the extension to the server across reconnects (Chrome and Edge,
    // or two profiles, can be connected at the same time).
    if (!instance) {
      instance = crypto.randomUUID();
      await chrome.storage.local.set({ instance });
    }
    // One secret for both the proofs and the profile's hash: pairing.json's (the server rewrites
    // that file), else the saved one: handed over by the native host, or pasted into the popup (#217).
    secret = pairing?.token || token || null;
    seenOid = (await signedInOid()) ?? null;
    profile = await profileOf(secret, seenOid);
  } finally {
    starting = false;
  }
  // stopReconnecting() may have run while the storage read was waiting.
  if (ws || !reconnecting) return;
  state = "connecting";
  // Read once, here: the socket's handlers below never touch chrome (#99: a test's teardown removes
  // it while a connection may still be closing).
  const canNative = typeof chrome.runtime.connectNative === "function";
  // Where a token the native host hands over is kept, and when a native attempt of a copy without
  // a token failed (#217): taken here for the same reason.
  const { local, session } = chrome.storage;
  // Native only because this copy has no usable token (#217): a failure of that attempt is remembered.
  const pairsOnlyByNative = unpairedCopy(pairing, secret);
  let socket = null;
  if (!fallback && nativeFirst(pairing, secret, canNative)) {
    try {
      socket = openNative();
    } catch {
      // Chrome refused at once: the TCP port.
    }
  }
  const native = socket !== null;
  socket ??= new WebSocket(`ws://127.0.0.1:${port || DEFAULT_PORT}`);
  ws = socket;
  const nonce = crypto.randomUUID();
  // What both hellos (TCP and native) say besides their proof.
  const helloFields = () => ({ nonce, version: VERSION, browser: browserName(), instance, ...(profile ? { profile } : {}), ...(load ? { load } : {}), capabilities: CAPABILITIES });
  // Both ways a copy without pairing.json pairs (#217): the native host hands the token over, or it is pasted in by hand.
  const noPairing =
    `This copy of the extension has no pairing token. ${PAIR_BOTH_WAYS}`;
  const who = native ? "The native host" : `The program on port ${port || DEFAULT_PORT}`;
  let challenged = false;
  let authed = false;
  let opened = false;
  // Why this attempt gave up before its welcome (refuse(), the welcome deadline); null otherwise.
  let failure = null;
  // The popup's error. After a native attempt that failed, a TCP error keeps that failure in front (#195).
  const nativeFailure = fallback?.nativeFailure ?? null;
  const setError = (error) => (lastError = nativeFailure && error !== nativeFailure ? `${nativeFailure} Over the local port then: ${error}` : error);
  // The welcome's proof is checked asynchronously, and the server may send requests right behind
  // it: they wait for the check (in the order they came) instead of being dropped.
  let checking = null;
  // WebSocket only: the largest message the hub's welcome declares it takes (#193).
  let hubMax = null;
  const sendToHub = (text, reply) => {
    if (native) return socket.send(text, reply);
    const fit = withinLimit(text, reply, hubMax, "WebSocket connection");
    if (fit) socket.send(fit === reply ? text : JSON.stringify(fit));
  };
  socket.onopen = () => (opened = true);
  const refuse = (error) => {
    socket.close();
    if (ws !== socket) return; // replaced meanwhile: the newer connection's state stays
    failure = error;
    state = "unauthorized";
    setError(error);
  };
  // No welcome in time (#195): close, and the close fails it as any attempt before its welcome.
  // A native port's close is at once; a WebSocket's waits for its closing handshake.
  const welcomeTimer = setTimeout(() => {
    if (authed || ws !== socket) return;
    failure = `${who} didn't welcome the extension in time (${WELCOME_TIMEOUT_MS / 1000} s).`;
    // It didn't even send a challenge: possibly a server of 0.2.0 or before, which waits for a token hello.
    if (!challenged) failure += " If the mcp-teams server is older than this extension (0.2.0 or before), restart your AI app, in Claude Code with /mcp.";
    setError(failure);
    socket.close();
  }, WELCOME_TIMEOUT_MS);
  socket.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (checking) await checking;
    // Closed or replaced meanwhile: nobody could be told the outcome (its requests were withdrawn).
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    if (!authed) {
      if (msg.type === "challenge" && !challenged && typeof msg.nonce === "string") {
        challenged = true;
        if (!secret) return refuse(noPairing);
        const proof = await teams.pairingProof(secret, "client", msg.nonce);
        if (ws !== socket || socket.readyState !== WebSocket.OPEN) return; // closed or replaced meanwhile: nobody to say hello to
        socket.send(JSON.stringify({ type: "hello", proof, ...helloFields() }));
      } else if (msg.type === "welcome" && !checking) {
        const notProven = () => {
          // A TCP hub that doesn't prove this copy's token: it may be stale (#217).
          if (!native) tcpPairingFailed = true;
          refuse(`${who} could not prove it is your mcp-teams server, so the extension doesn't answer it.`);
        };
        // #217: only the native port may hand over the pairing token (Chrome opened it to the host its
        // manifest names, for this extension alone); one in a TCP welcome is ignored. The welcome still
        // has to prove the nonce, with the token it hands over.
        const nativeToken = native ? handedToken(msg) : null;
        // The token the welcome's proof is checked with, and this connection's from then on.
        const provenToken = nativeToken ?? secret;
        checking = (async () => {
          if (!provenToken || msg.proof !== (await teams.pairingProof(provenToken, "server", nonce))) return notProven();
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return; // a newer connection's state stays
          authed = true;
          clearTimeout(welcomeTimer);
          // Kept for the next connections, native or TCP (#217), replacing a saved one (pasted or handed
          // over before); a pairing.json token stays first.
          tcpPairingFailed = false;
          if (nativeToken && nativeToken !== secret) {
            notice = { text: pairingNotice(pairing, secret), until: Date.now() + NOTICE_MS };
            if (!pairing?.token) {
              savedByWorker = nativeToken;
              // Marked as the native host's: the popup leaves it out of its field (and so never writes it back).
              local.set({ token: nativeToken, tokenFrom: "native" }).catch(() => {});
            }
          }
          // #253: an oid seen since the hello was sent goes now; later ones as they come. `sent` was
          // keyed with the token the hello knew, so a new token makes tellProfile send the profile again.
          profileLink = { socket, secret: provenToken, sent: profile };
          void tellProfile();
          state = "connected";
          lastError = null;
          retryMs = RETRY_MIN_MS;
          if (!native) tcpRefused = false;
          // The native host takes no more than it declares, and Chrome passes it no more than 64 MB.
          const hostMax = Number(msg.capabilities?.maxMessageBytes);
          if (native && hostMax > 0) socket.maxMessageBytes = Math.min(NATIVE_MAX_MESSAGE_BYTES, hostMax);
          // Over WebSocket the hub takes no more than it declares either (#193); none declared: no check.
          if (!native) hubMax = hostMax > 0 ? hostMax : null;
          const heartbeatMs = Number(msg.heartbeatMs);
          watchHeartbeat(socket, heartbeatMs > 0 ? Math.max(MIN_HEARTBEAT_TIMEOUT_MS, Math.round(2.25 * heartbeatMs)) : HEARTBEAT_TIMEOUT_MS);
        })().catch(notProven);
        await checking;
      }
      return;
    }
    if (msg.type === "ping") {
      if (watchdog?.socket === socket) watchHeartbeat(socket, watchdog.ms);
      return;
    }
    // The reply object goes along for a native connection (a WebSocket ignores it). Over WebSocket,
    // an answer over the hub's limit goes as a short error (#193), as on the native connection.
    await dispatch(msg, (reply) => socket.readyState === WebSocket.OPEN && sendToHub(JSON.stringify(reply), reply), socket);
  };
  socket.onclose = (ev) => {
    if (profileLink?.socket === socket) profileLink = null;
    // Nobody can be told the outcome of what came on this connection: withdraw it
    // (an open confirmation window closes; nothing is sent).
    withdrawAll(socket);
    stopWatchdog(socket);
    clearTimeout(welcomeTimer);
    if (ws && ws !== socket) return; // replaced by a newer connection (reconnectNow)
    // Dropped by reconnectNow (a popup Reconnect, the watchdog), whose caller connects again.
    const dropped = ws === null;
    ws = null;
    if (native && !authed) {
      // Dropped: no fallback of its own; the attempt that dropped it decides (#195). Its connect()
      // is usually under way already, which makes this one do nothing.
      if (dropped) return void connect();
      // No native host here, or it failed before its welcome: the TCP port, at once (native is
      // tried again on the next connect; for a copy without a token, not for a while: #217).
      if (pairsOnlyByNative) {
        unpairedNativeFailedAt = Date.now();
        session.set({ [UNPAIRED_NATIVE_KEY]: unpairedNativeFailedAt }).catch(() => {});
      }
      clearTimeout(retryTimer);
      retryTimer = null;
      return void connectTo({ nativeFailure: failure });
    }
    // When a server session ends, another one takes over the port within a second:
    // retry soon, backing off to the alarm's pace.
    clearTimeout(retryTimer);
    retryTimer = reconnecting ? setTimeout(connect, retryMs) : null;
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    if (ev.code === 4403) {
      // The native host holds the port and takes extensions only by native messaging (#123
      // decision 9): the retry goes there, backing off as above.
      tcpRefused = true;
      state = "disconnected";
      setError(
        canNative
          ? "The mcp-teams native host holds the port and refuses extensions there; connecting to it by native messaging."
          : "The mcp-teams native host holds the port and refuses extensions there, and this copy of the extension can't use native messaging (no nativeMessaging permission).",
      );
    } else if (failure && !authed) {
      // refuse() or the welcome deadline said why.
      if (state !== "unauthorized") state = "disconnected";
    } else if (opened && !challenged) {
      state = "unauthorized";
      setError("The mcp-teams server is older than this extension (0.2.0 or before). Restart your AI app, in Claude Code with /mcp.");
    } else if (ev.code === 4401) {
      // The hub refused this copy's token: it may be stale, so the native host may pair it (#217).
      tcpPairingFailed = true;
      state = "unauthorized";
      setError(`The MCP server refused this extension's pairing token. ${PAIR_BOTH_WAYS}`);
    } else {
      state = "disconnected";
    }
  };
  socket.onerror = () => {
    // A close by refuse() or the welcome deadline can come as an error: keep what they said.
    if (!failure) setError("MCP server not reachable (is your AI client running mcp-teams?)");
  };
  if (native) {
    // Chrome vouches for this extension to its native host (allowed_origins): hello goes at once,
    // without waiting for (or answering) a challenge. A relaying host adds its own proof. Also
    // without a token of its own (#217): the welcome hands it over, and still has to prove the nonce.
    challenged = true;
    socket.send(JSON.stringify({ type: "hello", ...helloFields() }));
  }
}

/** Requests being run, by id, so they can be withdrawn (a cancel from the server, or their connection closed). */
const running = new Map();

/** True when version a is newer than b (x.y.z; anything else never counts as newer), as isNewer in src/bridge.ts. */
function isNewerVersion(a, b) {
  const parse = (v) => (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// chrome.storage.local: { version, at } of the last reload into a newer version found on disk.
const SELF_UPDATE_KEY = "selfUpdateTried";
/** A reload into the same version on disk is tried again only after this long (no reload loop). */
export const SELF_UPDATE_RETRY_MS = 10 * 60_000;

/** The version in this extension's folder on disk (read fresh, not the one loaded), or null. */
async function versionOnDisk() {
  try {
    const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    return res.ok ? ((await res.json()).version ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * #111: a server updated this extension's folder (syncExtension) but its reload never got
 * through, e.g. the hub restarted while it asked, or that server's session ended first. The
 * old code then kept running against the new files until someone reloaded the extension by
 * hand. On each reconnect alarm, the extension compares its folder with what it runs and
 * reloads itself into a newer version, without any server. Never while it runs a request (a
 * send's confirmation window would close), and the same version at most every
 * SELF_UPDATE_RETRY_MS, so a version Chrome fails to load can't make it reload on every alarm.
 */
export async function reloadIfUpdatedOnDisk(now = Date.now()) {
  const onDisk = await versionOnDisk();
  if (!isNewerVersion(onDisk, VERSION)) return false;
  if (running.size || pendingSends.size || autoSending) return false; // the next alarm looks again
  const tried = (await chrome.storage.local.get(SELF_UPDATE_KEY))[SELF_UPDATE_KEY];
  if (tried?.version === onDisk && now - tried.at < SELF_UPDATE_RETRY_MS) return false;
  await chrome.storage.local.set({ [SELF_UPDATE_KEY]: { version: onDisk, at: now } });
  // Again: a request may have come in during the storage calls.
  if (running.size || pendingSends.size || autoSending) return false;
  chrome.runtime.reload();
  return true;
}

/**
 * What a handler gets besides its params: whether the request was withdrawn (by the server,
 * its connection closing, or its deadline passing), onCancel(f) (returns a stop function),
 * check() (throws once withdrawn) and its absolute `deadline` (null without timeoutMs). Helpers
 * also keep per-call state on it: `tabs` (openTabs) and `neverOpenTab` (requireTeamsTab: this call
 * never opens a Teams tab, #280).
 */
function requestContext(conn, timeoutMs, sentDeadline) {
  const listeners = new Set();
  let timer = null;
  // The server's own deadline when it sends one (newer servers): it stopped waiting then, and the
  // request may have taken a moment to arrive.
  const arrived = Date.now();
  const deadline = timeoutMs > 0 ? Math.min(arrived + timeoutMs, sentDeadline > 0 ? sentDeadline : Infinity) : null;
  // The time it was allowed here (#188): less than timeoutMs when the server waited first (for a turn).
  const limitReached = () => `The request's time limit (${secondsOf(Math.max(0, deadline - arrived))} s) passed before Teams answered.`;
  const ctx = {
    conn,
    cancelled: false,
    reason: null,
    deadline,
    cancel(reason = "The request was withdrawn.") {
      if (ctx.cancelled) return;
      ctx.cancelled = true;
      ctx.reason = new Error(reason);
      clearTimeout(timer);
      for (const f of [...listeners]) f();
    },
    onCancel(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    /** `at`: the moment to judge the deadline at, never earlier than now (a fetch that gave up at its deadline: then, #309). */
    check(at = Date.now()) {
      // The deadline counts even before its timer fired (e.g. a server deadline that passed on the way).
      if (!ctx.cancelled && deadline !== null && Math.max(at, Date.now()) >= deadline) ctx.cancel(limitReached());
      if (ctx.cancelled) throw ctx.reason;
    },
    /** The request ended: its deadline no longer matters. */
    end() {
      clearTimeout(timer);
    },
  };
  if (deadline) timer = setTimeout(() => ctx.cancel(limitReached()), Math.max(0, deadline - Date.now()));
  return ctx;
}

/**
 * A view of ctx with an earlier `deadline`, for the calls it is passed to: they start no throttle
 * wait (passGate) or fetch (runInTab) that wouldn't end by then. Everything else is read through
 * to ctx: withdrawal, check() (which still goes by the request's own deadline, so the request
 * can answer after this one) and the hub's turn. Writes stay on the view: what a call sets on it
 * (e.g. `tabs = null` in tabFailed, notSentHere, the knownTab update) shadows ctx's own value
 * for the calls given the view, and ctx itself doesn't see it.
 */
function withDeadline(ctx, deadline) {
  return Object.create(ctx, { deadline: { value: Math.min(deadline, ctx.deadline ?? Infinity), enumerable: true } });
}

/** `promise`, unless the request (ctx) is withdrawn first: then its reason. The promise itself goes on (others may share it). */
function guarded(promise, ctx) {
  if (!ctx) return promise;
  if (ctx.cancelled) return Promise.reject(ctx.reason);
  return new Promise((resolve, reject) => {
    const stop = ctx.onCancel(() => reject(ctx.reason));
    promise.then(resolve, reject).finally(stop);
  });
}

/**
 * The hub's turn a request holds (newer hubs say so with `turn: true`): giveBack() lets other
 * calls have it ({type:"gate-wait"}), takeAgain() asks for one ({type:"gate-open"}) and resolves
 * when the hub's {type:"turn"} comes (given()).
 *
 * It holds one turn, so it is handed out once (#35): giving it back again, or asking again while
 * it waits for it (or still holds it), sends nothing more; every takeAgain meanwhile goes on with
 * that one turn, and a turn the hub gives unasked is ignored. Exported for the tests.
 */
export function hubTurn(id, send) {
  let held = true;
  let back = null; // the wait for the turn back: { promise, resume }
  return {
    giveBack() {
      if (!held) return;
      held = false;
      send({ type: "gate-wait", id });
    },
    takeAgain() {
      if (held) return Promise.resolve();
      if (back) return back.promise;
      let resume;
      const promise = new Promise((resolve) => (resume = resolve));
      back = { promise, resume };
      send({ type: "gate-open", id }); // the turn may come back before send returns
      return promise;
    },
    given() {
      if (!back) return;
      held = true;
      back.resume();
      back = null;
    },
  };
}

/** Withdraws the requests that came on `conn`: their answers can no longer arrive. */
function withdrawAll(conn) {
  for (const ctx of running.values()) if (ctx.conn === conn) ctx.cancel();
}

/** The handlers that read Teams for the AI: their answers carry a note while the account is unsure (#77). */
export const READS = new Set(["listTeams", "listChats", "readMessages", "searchMessages", "findPeople", "listMeetings", "getMeeting", "readTranscript", "searchTranscripts", "probe"]);
/** The other handlers: no note. Every handler is in exactly one of the two (test/unit/readsList.test.ts, #183). */
export const NOT_READS = new Set(["status", "apiTraffic", "reload", "requestSend", "sendToSelf"]);

/**
 * Runs one request from the server with its handler and sends back the response.
 * {type:"cancel", id} withdraws a running request that came on the same connection (`conn`);
 * an unknown one is ignored, as is any other message.
 */
export async function dispatch(msg, send, conn = null) {
  if (msg.type === "cancel" || msg.type === "turn") {
    const ctx = running.get(msg.id);
    if (ctx?.conn !== conn) return;
    if (msg.type === "cancel") ctx.cancel();
    else ctx.turn?.given();
    return;
  }
  if (msg.type !== "request") return;
  const ctx = requestContext(conn, Number(msg.timeoutMs), Number(msg.deadline));
  if (msg.turn === true) ctx.turn = hubTurn(msg.id, send);
  running.set(msg.id, ctx);
  const handler = Object.hasOwn(handlers, msg.method) ? handlers[msg.method] : null;
  try {
    if (!handler) throw new Error(`Unknown method ${msg.method}`);
    let result = await handler(msg.params ?? {}, ctx);
    // A read while the account is unsure (#77) goes on, and says so.
    const unsure = READS.has(msg.method) && result && typeof result === "object" ? await accountUnsure() : null;
    if (unsure) result = { ...result, accountNote: UNSURE_READ(unsure) };
    send({ type: "response", id: msg.id, ok: true, result });
  } catch (err) {
    send({ type: "response", id: msg.id, ok: false, error: err?.message ?? String(err) });
  } finally {
    ctx.end();
    if (running.get(msg.id) === ctx) running.delete(msg.id);
  }
}

function onStorageChanged(changes, area) {
  if (area === "local" && (changes.token || changes.port)) {
    // The token a native welcome just handed over, saved by this worker: already in use (#217).
    if (!changes.port && savedByWorker !== null && changes.token.newValue === savedByWorker) {
      savedByWorker = null;
      return;
    }
    forgetUnpairedNativeFailure();
    tcpPairingFailed = false;
    state = "disconnected";
    reconnectNow();
    connect();
  }
}

/** Registers the worker's chrome event listeners (no connection; see below). */
export function registerListeners() {
  chrome.webRequest.onBeforeSendHeaders.addListener(captureSession, captureFilter, ["requestHeaders", "extraHeaders"]);
  chrome.webRequest.onBeforeSendHeaders.addListener(noteTeamsCall, callsFilter, ["requestHeaders", "extraHeaders"]);
  if (holdsTrafficHosts()) {
    chrome.webRequest.onBeforeSendHeaders.addListener(recordRequest, trafficFilter, ["requestHeaders", "extraHeaders"]);
    chrome.webRequest.onCompleted.addListener(recordCompleted, trafficFilter);
    chrome.webRequest.onErrorOccurred.addListener((details) => void trafficKeys.delete(details.requestId), trafficFilter);
  }
  chrome.windows.onRemoved.addListener(onWindowRemoved);
  chrome.runtime.onMessage.addListener(onConfirmMessage);
  chrome.runtime.onMessage.addListener(onPopupMessage);
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name !== "reconnect") return;
    reloadIfUpdatedOnDisk().catch(() => {});
    connect();
    closeLeftoverHelperTab().catch(() => {});
    recaptureOnce().catch(() => {});
    dropEndedWindow().catch(() => {}); // #345: an api_traffic window that ended leaves nothing in chrome.storage.local
  });
  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  // The captured sessions were cleared (see recaptureMissingChatSession).
  chrome.runtime.onStartup.addListener(() => recaptureOnce().catch(() => {}));
  // A browser update (reason "chrome_update") isn't a reload: the sessions are still there.
  chrome.runtime.onInstalled.addListener((d) => (d?.reason === "install" || d?.reason === "update") && recaptureOnce().catch(() => {}));
}

// In the browser: listen and connect synchronously on load, as MV3 needs for its listeners
// to wake the worker. Tests import this module under a fake chrome, where neither happens.
const IN_EXTENSION = typeof ServiceWorkerGlobalScope === "function" && globalThis instanceof ServiceWorkerGlobalScope;
if (IN_EXTENSION) {
  registerListeners();
  chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
  connect();
  closeLeftoverHelperTab().catch(() => {});
  dropEndedWindow().catch(() => {}); // restores an api_traffic window a reload cleared, or drops an ended one (#345)
}
