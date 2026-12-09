// A fake `chrome` for running the extension's service worker (extension/background.js) in
// tests, shaped like a browser with Teams open. The worker's requests run in a Teams tab
// through chrome.scripting.executeScript(pageFetch). Here pageFetch runs from its source, as
// Chrome runs it, with a fetch that goes to scripted fake services (chatsvc, csa, mt,
// substrate, and SharePoint for transcripts), and the test sees each request.
import { readFileSync } from "node:fs";
import { expect, vi } from "vitest";
import WsWebSocket from "ws";
// @ts-expect-error plain JS extension module without types
import { NATIVE_MAX_MESSAGE_BYTES } from "../../extension/chunks.js";
// @ts-expect-error plain JS script without types
import { webStoreManifest } from "../../scripts/package-extension.mjs";
import { fakeJwt } from "./jwt.js";

export type Service = "chatsvc" | "csa" | "mt" | "substrate" | "sharepoint";
export const TEAMS_SERVICES = ["chatsvc", "csa", "mt", "substrate"] as const;

type Manifest = { version: string; permissions: string[]; host_permissions: string[] };
/**
 * The real extension/manifest.json, the sideloaded copy's (with the api_traffic hosts, #239), and the web
 * store copy's that scripts/package-extension.mjs makes from it (only the five hosts). The fake grants
 * what the one it runs requests, as Chrome does.
 */
const MANIFEST: Manifest = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
const WEB_STORE_MANIFEST: Manifest = webStoreManifest(MANIFEST);

/** The worker reports its manifest's version, as in the browser (on its own line since #219; sends need the cancelSend it declares). */
export const EXTENSION_VERSION: string = MANIFEST.version;

/** What a fake service answers: a JSON body (HTTP 200) or reply(status, ...), maybe later. */
export interface Reply {
  status: number;
  body?: unknown;
  /** Sent as text as is (e.g. HTML or nothing); otherwise body is sent as JSON. */
  text?: string;
  location?: string | null;
  /** Response headers (e.g. { "retry-after": "2" }). */
  headers?: Record<string, string>;
}
const REPLY = Symbol("reply");
export const reply = (status: number, body: unknown = {}, extra: Omit<Reply, "status" | "body"> = {}): Reply => ({ status, body, ...extra, [REPLY]: true }) as Reply;
const isReply = (x: unknown): x is Reply => !!x && typeof x === "object" && REPLY in x;

/** What the in-page pageFetch (extension/background.js) returns when fetch gets no answer. */
interface NoAnswer {
  status: 0;
  text: "";
  error: string;
}
const NO_ANSWER = Symbol("no answer");
const isNoAnswer = (x: unknown): x is NoAnswer => !!x && typeof x === "object" && NO_ANSWER in x;
/** The page's fetch failed (e.g. offline): pageFetch's { status: 0, text: "", error: message }. */
export const networkError = (message = "Failed to fetch"): NoAnswer => ({ status: 0, text: "", error: message, [NO_ANSWER]: true }) as NoAnswer;
/** The page's fetch hit its timeout: pageFetch's { status: 0, text: "", error: "timeout" }. */
export const timedOut = (): NoAnswer => networkError("timeout");

/** A promise that never settles: Teams never answers (the page's fetch waits until its own timeout). */
export const never = <T = never>() => new Promise<T>(() => {});

/** One request the worker sent to a Teams service. */
export interface SentRequest {
  service: Service;
  method: string;
  /** Path below the service's base URL (with its query); the full URL for SharePoint. */
  path: string;
  url: string;
  body: any;
  headers: Record<string, string>;
  tabId: number;
}

/** A fake service: answers each request (a body, reply(), networkError(), timedOut() or never()); undefined → 404. */
export type Answer = (req: SentRequest) => unknown;

export const TEAMS_ORIGIN = "https://teams.cloud.microsoft";
/** Where the worker records the background (helper) tab it opened to recapture a session (chrome.storage.session). */
export const HELPER_TAB_KEY = "recaptureHelperTab";
/** The signed-in user (fictional). */
export const ME_OID = "00000000-0000-4000-8000-000000000001";
/** Where each service lives, as Teams' own requests show it (captured session). */
export const BASES: Record<(typeof TEAMS_SERVICES)[number], string> = {
  chatsvc: `${TEAMS_ORIGIN}/api/chatsvc/emea`,
  csa: `${TEAMS_ORIGIN}/api/csa/emea`,
  mt: `${TEAMS_ORIGIN}/api/mt/emea`,
  substrate: "https://substrate.office.com",
};
export const SHAREPOINT_ORIGIN = "https://contoso-my.sharepoint.com";

export interface FakeChromeOptions {
  /** The fake services; a service left out answers 404. */
  services?: Partial<Record<Service, Answer>>;
  /** Services with a captured session at start (default: all four). */
  captured?: (typeof TEAMS_SERVICES)[number][];
  /** A Teams tab is open (default true). */
  teamsTab?: boolean;
  /** chrome.storage.local at start (token, port, instance). */
  local?: Record<string, unknown>;
  /**
   * The worker's own requests (pageFetch in the Teams tab) reach its webRequest listeners, as in
   * Chrome, where they are requests of the tab like Teams' own (default false: they don't).
   */
  seesOwnRequests?: boolean;
  /**
   * The sessions captured at start carry a token naming the signed-in user (ME_OID), as Teams'
   * real ones do, so a read_messages cursor pages on with them (#183 item 5). Default false:
   * "Bearer fake", which names nobody.
   */
  namedSessions?: boolean;
  /**
   * A reloaded or newly opened tab is "loading" for this long, then "complete", which
   * chrome.tabs.onUpdated reports (default: complete at once, no event).
   */
  loadMs?: number;
  /**
   * The extension has the nativeMessaging permission: chrome.runtime.connectNative exists, and each
   * port it opens is handed to this as the host's side (#123). Left out: no connectNative.
   */
  nativeHost?: (host: FakeNativeHost) => void;
  /**
   * The size over which a native port's postMessage throws, as Chrome's does over its 64 MiB
   * (default: that, NATIVE_MAX_MESSAGE_BYTES). Lower, a test shows Chrome's refusal without
   * allocating 64 MB.
   */
  nativeRefusesOver?: number;
  /**
   * Run the sideloaded copy, whose manifest (the repo's) also requests the api_traffic patterns (#239).
   * Default false: the web store copy's manifest, with the five hosts only (#218).
   */
  trafficHosts?: boolean;
  /**
   * The manifest's permissions (default: the real manifest's). Without "tabs", as in Chrome, a tab's
   * url, pendingUrl and title are undefined unless its URL is on a held host, and a tabs.query by url
   * finds only tabs whose URL it may see.
   */
  permissions?: string[];
}

/**
 * The native host's side of one port the worker opened with chrome.runtime.connectNative. Messages
 * go both ways as objects, later (as in Chrome), in order.
 */
export interface FakeNativeHost {
  /** The host name the worker asked for. */
  name: string;
  /** What the worker posted, in order. */
  received: any[];
  /** Called with each message the worker posts (after it is recorded). */
  onPost?: (msg: any) => void;
  /** Called when the worker disconnects the port. */
  onClose?: () => void;
  /** Sends a message to the worker. */
  send(msg: unknown): void;
  /** The port closes from the host's side (or Chrome's, with `error` as chrome.runtime.lastError's message). */
  disconnect(error?: string): void;
  readonly open: boolean;
}

interface Tab {
  id: number;
  url: string;
  pendingUrl?: string;
  title?: string;
  status: "loading" | "complete";
  discarded?: boolean;
  pinned?: boolean;
  active?: boolean;
  audible?: boolean;
}

type Fn = (...args: any[]) => unknown;
const event = <F extends Fn = Fn>() => {
  const listeners: F[] = [];
  return { listeners, addListener: (fn: F) => void listeners.push(fn), removeListener: (fn: F) => void listeners.splice(listeners.indexOf(fn) >>> 0, 1) };
};
const patternToRegExp = (p: string) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/** A port of chrome.runtime.connectNative, joined to the `host` side it returns with it. */
function fakeNativePort(runtime: { lastError?: { message: string } }, name: string, refusesOver: number) {
  const onMessage = event();
  const onDisconnect = event();
  let open = true;
  // Chrome passes messages on later, never inside postMessage, and in order.
  let queue = Promise.resolve();
  const later = (f: () => void) => void (queue = queue.then(f));
  const port = {
    name,
    onMessage,
    onDisconnect,
    postMessage(msg: unknown) {
      if (!open) throw new Error("Attempting to use a disconnected port object");
      // As Chrome: a message to a native host over 64 MiB is refused, and the port stays open.
      if (Buffer.byteLength(JSON.stringify(msg)) > refusesOver) throw new Error("Message length exceeded maximum allowed length.");
      const copy = structuredClone(msg);
      later(() => {
        host.received.push(copy);
        host.onPost?.(copy);
      });
    },
    // As in Chrome, the side that disconnects gets no onDisconnect.
    disconnect() {
      if (!open) return;
      open = false;
      later(() => host.onClose?.());
    },
  };
  const host: FakeNativeHost = {
    name,
    received: [],
    send(msg) {
      const copy = structuredClone(msg);
      later(() => open && onMessage.listeners.forEach((l) => l(copy, port)));
    },
    disconnect(error) {
      later(() => {
        if (!open) return;
        open = false;
        runtime.lastError = error === undefined ? undefined : { message: error };
        try {
          onDisconnect.listeners.forEach((l) => l(port));
        } finally {
          runtime.lastError = undefined;
        }
      });
    },
    get open() {
      return open;
    },
  };
  return { port, host };
}

export function createFakeChrome({
  services = {},
  captured = [...TEAMS_SERVICES],
  teamsTab = true,
  local: localInit = {},
  seesOwnRequests = false,
  namedSessions = false,
  loadMs,
  nativeHost,
  nativeRefusesOver = NATIVE_MAX_MESSAGE_BYTES,
  trafficHosts = false,
  permissions = MANIFEST.permissions,
}: FakeChromeOptions = {}) {
  const base = trafficHosts ? MANIFEST : WEB_STORE_MANIFEST;
  const hostPermissions = [...base.host_permissions];
  const manifest = { ...base, permissions: [...permissions], host_permissions: hostPermissions };
  const heldHosts = hostPermissions.map(patternToRegExp);
  /** Whether the extension holds a host permission for `url` (Chrome's match patterns, as patternToRegExp reads them). */
  const holds = (url: string | undefined) => !!url && heldHosts.some((p) => p.test(url));
  /** A tab as the extension sees it: without "tabs", no url, pendingUrl or title unless its URL is on a held host. */
  const seen = (t: Tab): Tab => (permissions.includes("tabs") || holds(t.url) ? { ...t } : ({ ...t, url: undefined, pendingUrl: undefined, title: undefined } as unknown as Tab));
  const sent: SentRequest[] = [];
  const session = new Map<string, unknown>();
  const local = new Map<string, unknown>(Object.entries(localInit));
  const presetHeaders = namedSessions ? { authorization: `Bearer ${fakeJwt({ oid: ME_OID })}` } : { authorization: "Bearer fake" };
  for (const s of captured) session.set(`capture:${s}`, { base: BASES[s], region: s === "substrate" ? null : "emea", headers: presetHeaders, at: 1, ...(namedSessions ? { oid: ME_OID } : {}) });
  session.set("oid", ME_OID);

  const tabs: Tab[] = teamsTab ? [{ id: 1, url: `${TEAMS_ORIGIN}/v2/`, status: "complete" }] : [];
  let nextTabId = 100;
  let nextWindowId = 500;

  const storageChanged = event<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void>();
  const changed = (area: string, key: string, oldValue: unknown, newValue: unknown) => {
    const change = { [key]: { ...(oldValue === undefined ? {} : { oldValue }), ...(newValue === undefined ? {} : { newValue }) } };
    // Chrome delivers changes later, not inside set().
    void Promise.resolve().then(() => storageChanged.listeners.forEach((l) => l(change, area)));
  };
  const storageArea = (name: string, map: Map<string, unknown>) => ({
    get: vi.fn(async (keys?: string | string[] | null) => {
      if (keys == null) return Object.fromEntries(map);
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => map.has(k)).map((k) => [k, map.get(k)]));
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        const old = map.get(k);
        map.set(k, v);
        changed(name, k, old, v);
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        const old = map.get(k);
        if (map.delete(k)) changed(name, k, old, undefined);
      }
    }),
  });

  const routeOf = (url: string): { service: Service; path: string } | null => {
    if (url.startsWith(`${SHAREPOINT_ORIGIN}/`) || /^https:\/\/[a-z0-9-]+\.sharepoint\.com\//i.test(url)) return { service: "sharepoint", path: url };
    for (const s of TEAMS_SERVICES) {
      // The default base, or whatever base the test captured for the service (another region or tenant).
      const captured = (session.get(`capture:${s}`) as { base?: string } | undefined)?.base;
      for (const base of [BASES[s], captured]) if (base && url.startsWith(`${base}/`)) return { service: s, path: url.slice(base.length) };
    }
    return null;
  };

  /** The page's fetch: sends the request to its fake service, and gives up when `signal` aborts, as fetch does. */
  const fakeFetch = (tabId: number) => async (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => {
    const route = routeOf(url);
    if (!route) throw new Error(`fakeChrome: no fake service for ${url}`);
    init.signal?.throwIfAborted();
    const req: SentRequest = { ...route, method: init.method, url, body: init.body == null ? null : JSON.parse(init.body), headers: init.headers, tabId };
    sent.push(req);
    // Chrome reports the request to webRequest listeners without waiting for them.
    if (seesOwnRequests) void fireWebRequest("beforeSendHeaders", { url, method: init.method, requestHeaders: Object.entries(init.headers ?? {}).map(([name, value]) => ({ name, value })) });
    const answer = services[route.service];
    const r = await new Promise((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      Promise.resolve(answer ? answer(req) : undefined).then(resolve, reject);
    });
    if (isNoAnswer(r)) throw r.error === "timeout" ? new DOMException("The operation timed out.", "TimeoutError") : new TypeError(r.error);
    if (r === undefined) return new Response("", { status: 404 });
    const { status, body, text, location = null, headers = {} } = isReply(r) ? r : { status: 200, body: r, text: undefined, location: null, headers: {} };
    return new Response(text ?? (body === undefined ? "" : JSON.stringify(body)), { status, headers: { ...headers, ...(location ? { location } : {}) } });
  };
  /** Tabs whose scripts wait (a frozen or discarded tab), and the wake-up of each waiting script. */
  const frozen = new Map<number, (() => void)[]>();
  /** Scripts running in each tab, by the function that fails them (the tab closed under them). */
  const runningScripts = new Map<number, Set<(err: Error) => void>>();

  const windowRemoved = event<(windowId: number) => void>();
  const runtimeMessage = event<(msg: any, sender: any, sendResponse: (r: unknown) => void) => unknown>();
  /** A webRequest listener: its URL patterns and, if its filter gives them, the request types it hears (#200). */
  type WebRequestListener = { fn: Fn; urls: string[]; patterns: RegExp[]; types?: string[] };
  const webRequestBefore: WebRequestListener[] = [];
  const webRequestCompleted: WebRequestListener[] = [];
  const webRequestError: WebRequestListener[] = [];
  // Chrome's requestId: the last one given per method and URL, for a completed or errorOccurred fired without one.
  const lastRequestIds = new Map<string, string>();
  let requestSeq = 0;
  const webRequestListener = (fn: Fn, filter: { urls: string[]; types?: string[] }): WebRequestListener => ({ fn, urls: filter.urls, patterns: filter.urls.map(patternToRegExp), types: filter.types });
  type WebRequestDetails = {
    url: string;
    method?: string;
    type?: string;
    initiator?: string;
    /** The tab that made the request (default 1, the user's Teams tab). */
    tabId?: number;
    /**
     * Chrome's id for the request, the same in each of its events. Left out, beforeSendHeaders gives a
     * new one and a later completed or errorOccurred for the same method and URL takes it.
     */
    requestId?: string;
    requestHeaders?: { name: string; value: string }[];
    statusCode?: number;
  };
  /**
   * Reports a request, as Chrome does, only on a host the extension holds (#218), and only to listeners
   * whose filter matches its URL and its type (when the filter gives types).
   */
  /**
   * Reports a request to the worker's listeners, one after another, each awaited before the next.
   * `{ asChrome: true }` calls them all at once, without waiting for one before the next, as Chrome
   * does, so what one listener queues can land after the next has run (#35); it resolves once all are done.
   */
  async function fireWebRequest(kind: "beforeSendHeaders" | "completed" | "errorOccurred", details: WebRequestDetails, { asChrome = false }: { asChrome?: boolean } = {}) {
    const list = kind === "completed" ? webRequestCompleted : kind === "errorOccurred" ? webRequestError : webRequestBefore;
    const sameRequest = `${details.method ?? "GET"} ${details.url}`;
    let requestId = details.requestId;
    if (requestId == null && kind === "beforeSendHeaders") lastRequestIds.set(sameRequest, (requestId = `fake-${++requestSeq}`));
    requestId ??= lastRequestIds.get(sameRequest) ?? `fake-${++requestSeq}`;
    const full = { method: "GET", requestHeaders: [], type: "xmlhttprequest", initiator: TEAMS_ORIGIN, tabId: 1, ...details, requestId };
    if (!holds(full.url)) return;
    const hearing = list.filter((l) => l.patterns.some((p) => p.test(full.url)) && (!l.types || l.types.includes(full.type)));
    if (asChrome) return void (await Promise.all(hearing.map((l) => l.fn(full))));
    for (const l of hearing) await l.fn(full);
  }

  const tabUpdated = event<(tabId: number, change: { status?: string; url?: string }, tab: Tab) => void>();
  const tabRemoved = event<(tabId: number, info: { isWindowClosing: boolean }) => void>();
  /** Sets a tab's status (and url), and reports the change through tabs.onUpdated, later, as Chrome does. */
  const updateTab = (t: Tab, change: { status?: Tab["status"]; url?: string }) => {
    Object.assign(t, change);
    const snapshot = seen(t);
    // Without "tabs", a new URL off the held hosts isn't reported either.
    const reported = change.url === undefined || snapshot.url !== undefined ? change : { ...change, url: undefined };
    void Promise.resolve().then(() => tabUpdated.listeners.forEach((l) => l(t.id, reported, snapshot)));
  };
  /** With `loadMs`: the tab loads (from now) for that long, then is complete. */
  const startLoading = (t: Tab) => {
    if (loadMs === undefined) return;
    updateTab(t, { status: "loading" });
    setTimeout(() => tabs.includes(t) && updateTab(t, { status: "complete" }), loadMs);
  };

  /** A tab closes: it is no longer found, a script can't run in it, one running there fails, and tabs.onRemoved reports it, as in Chrome. */
  function closeTab(tabId: number) {
    const i = tabs.findIndex((t) => t.id === tabId);
    if (i >= 0) {
      tabs.splice(i, 1);
      void Promise.resolve().then(() => tabRemoved.listeners.forEach((l) => l(tabId, { isWindowClosing: false })));
    }
    for (const fail of runningScripts.get(tabId) ?? []) fail(new Error("The tab was closed."));
  }

  const spies = {
    executeScript: vi.fn(async ({ target, func, args }: { target: { tabId: number }; world?: string; func: Function; args: any[] }) => {
      if (func.name !== "pageFetch") throw new Error(`fakeChrome: unexpected tab script ${func.name}`);
      // Like Chrome: a tab that doesn't exist (or was closed) runs nothing.
      if (!tabs.some((t) => t.id === target.tabId)) throw new Error(`No tab with id: ${target.tabId}.`);
      const waiting = frozen.get(target.tabId);
      if (waiting) await new Promise<void>((wake) => waiting.push(wake));
      // Chrome runs the function from its source in the page, so it can use nothing of the worker:
      // only the page's fetch and its location (from the tab's URL as it is when the script runs).
      const url = tabs.find((t) => t.id === target.tabId)?.url;
      const location = url ? new URL(url) : undefined;
      const script = new Function("fetch", "location", `return (${func.toString()})`)(fakeFetch(target.tabId), location);
      const scripts = runningScripts.get(target.tabId) ?? new Set();
      runningScripts.set(target.tabId, scripts);
      return new Promise((resolve, reject) => {
        scripts.add(reject);
        script(...args)
          .then((result: unknown) => resolve([{ result }]), reject)
          .finally(() => scripts.delete(reject));
      });
    }),
    tabsQuery: vi.fn(async ({ url }: { url?: string | string[] } = {}) => {
      const patterns = (url === undefined ? [] : Array.isArray(url) ? url : [url]).map(patternToRegExp);
      // A url query finds only tabs whose URL the extension may see.
      return tabs.map(seen).filter((t) => !patterns.length || (t.url !== undefined && patterns.some((p) => p.test(t.url))));
    }),
    tabsGet: vi.fn(async (id: number) => {
      const t = tabs.find((x) => x.id === id);
      if (!t) throw new Error(`No tab with id: ${id}.`);
      return seen(t);
    }),
    tabsCreate: vi.fn(async ({ url, pinned, active = true }: { url: string; active?: boolean; pinned?: boolean }) => {
      const t: Tab = { id: nextTabId++, url, status: "complete", pinned, active };
      tabs.push(t);
      startLoading(t);
      return seen(t);
    }),
    tabsReload: vi.fn(async (id: number) => {
      const t = tabs.find((x) => x.id === id);
      if (t) startLoading(t);
    }),
    tabsRemove: vi.fn(async (id: number) => {
      if (!tabs.some((t) => t.id === id)) throw new Error(`No tab with id: ${id}.`);
      closeTab(id);
    }),
    windowsCreate: vi.fn(async ({ url }: { url?: string; type?: string; focused?: boolean } = {}) => {
      const t: Tab = { id: nextTabId++, url: url ?? "about:blank", status: "complete" };
      tabs.push(t);
      startLoading(t);
      return { id: nextWindowId++, tabs: [seen(t)] };
    }),
    windowsRemove: vi.fn(async (_id: number) => {}),
    runtimeReload: vi.fn(() => {}),
  };

  /** The host's side of every native port the worker opened, in order. */
  const nativePorts: FakeNativeHost[] = [];
  const connectNative = nativeHost
    ? vi.fn((name: string) => {
        const { port, host } = fakeNativePort(chrome.runtime, name, nativeRefusesOver);
        nativePorts.push(host);
        nativeHost(host);
        return port;
      })
    : undefined;

  const chrome = {
    runtime: {
      /** Set while onDisconnect listeners run for a port Chrome closed with an error. */
      lastError: undefined as { message: string } | undefined,
      ...(connectNative ? { connectNative } : {}),
      id: "fake-extension-id",
      getManifest: () => structuredClone(manifest),
      getURL: (p: string) => `chrome-extension://fake-extension-id/${p}`,
      reload: spies.runtimeReload,
      onMessage: runtimeMessage,
      onStartup: event(),
      onInstalled: event(),
    },
    webRequest: {
      onBeforeSendHeaders: { addListener: (fn: Fn, filter: { urls: string[]; types?: string[] }) => void webRequestBefore.push(webRequestListener(fn, filter)) },
      onCompleted: { addListener: (fn: Fn, filter: { urls: string[]; types?: string[] }) => void webRequestCompleted.push(webRequestListener(fn, filter)) },
      onErrorOccurred: { addListener: (fn: Fn, filter: { urls: string[]; types?: string[] }) => void webRequestError.push(webRequestListener(fn, filter)) },
    },
    storage: { session: storageArea("session", session), local: storageArea("local", local), onChanged: storageChanged },
    tabs: { query: spies.tabsQuery, get: spies.tabsGet, create: spies.tabsCreate, reload: spies.tabsReload, remove: spies.tabsRemove, onUpdated: tabUpdated, onRemoved: tabRemoved },
    windows: { create: spies.windowsCreate, remove: spies.windowsRemove, onRemoved: windowRemoved },
    scripting: { executeScript: spies.executeScript },
    alarms: { create: vi.fn(), onAlarm: event() },
  };

  return {
    chrome,
    /** Every request the worker sent to a fake service, in order. */
    sent,
    session,
    local,
    tabs,
    spies,
    /** chrome.runtime.connectNative (with the nativeHost option), to look at its calls. */
    connectNative,
    /** The host's side of every native port the worker opened, in order. */
    nativePorts,
    /** How many requests went to `service` (whose path matches `path`, if given). */
    count: (service: Service, path?: RegExp) => sent.filter((r) => r.service === service && (!path || path.test(r.path))).length,
    /** The user closes a tab: it is no longer found, a script can't run in it, one running there fails, and tabs.onRemoved reports it, as in Chrome. */
    closeTab,
    /** The tab stops running scripts (frozen or discarded): executeScript waits until wake(). */
    freezeTab(tabId: number) {
      if (!frozen.has(tabId)) frozen.set(tabId, []);
    },
    /** A frozen tab wakes: the scripts that waited run now. A discarded tab is no longer discarded. */
    wake(tabId: number) {
      const t = tabs.find((x) => x.id === tabId);
      if (t?.discarded) t.discarded = false;
      const waiting = frozen.get(tabId) ?? [];
      frozen.delete(tabId);
      for (const w of waiting) w();
    },
    /** The browser discards (puts to sleep) a tab: `discarded` in what tabs.get and tabs.query report, and it runs no scripts until wake(). */
    discardTab(tabId: number) {
      const t = tabs.find((x) => x.id === tabId);
      if (!t) throw new Error(`fakeChrome: no tab ${tabId}`);
      t.discarded = true;
      if (!frozen.has(tabId)) frozen.set(tabId, []);
    },
    /** Chrome reports that the user closed a window. */
    closeWindow: (windowId: number) => windowRemoved.listeners.forEach((l) => l(windowId)),
    /** A tab goes to another URL (e.g. a sign-in page), reported through tabs.onUpdated as in Chrome. */
    navigate(tabId: number, url: string) {
      const t = tabs.find((x) => x.id === tabId);
      if (!t) throw new Error(`fakeChrome: no tab ${tabId}`);
      updateTab(t, { url });
    },
    /** Runs the worker's webRequest listeners whose URL filter matches, as Chrome would. */
    fire: fireWebRequest,
    /** A message from one of the extension's pages (e.g. "confirm.html?id=…"); resolves with the worker's answer. */
    pageMessage(page: string, msg: object) {
      return new Promise((resolve) => {
        let pending = false;
        const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL(page) };
        for (const l of runtimeMessage.listeners) if (l(msg, sender, resolve) === true) pending = true;
        if (!pending) setTimeout(() => resolve(undefined), 0);
      });
    },
    /** The number of listeners the worker registered on each chrome event (0 until registerListeners()). */
    listenerCounts: () => ({
      onMessage: runtimeMessage.listeners.length,
      windowsOnRemoved: windowRemoved.listeners.length,
      storageOnChanged: storageChanged.listeners.length,
      webRequest: webRequestBefore.length + webRequestCompleted.length + webRequestError.length,
      onAlarm: chrome.alarms.onAlarm.listeners.length,
    }),
    /** The URL patterns of every webRequest listener the worker registered (onBeforeSendHeaders, onCompleted and onErrorOccurred). */
    webRequestUrls: () => [...new Set([...webRequestBefore, ...webRequestCompleted, ...webRequestError].flatMap((l) => l.urls))],
    /**
     * The worker stops (Chrome suspends it): its listeners go with it, chrome.storage stays. Load
     * the next one with loadWorker(fake) and call its registerListeners().
     */
    stopWorker() {
      webRequestBefore.length = 0;
      webRequestCompleted.length = 0;
      webRequestError.length = 0;
      for (const e of [runtimeMessage, windowRemoved, storageChanged, tabUpdated, tabRemoved, chrome.runtime.onStartup, chrome.runtime.onInstalled, chrome.alarms.onAlarm]) e.listeners.length = 0;
    },
    /**
     * Chrome reloads the extension (the Update button on chrome://extensions, #345): the worker stops,
     * and chrome.storage.session is cleared; chrome.storage.local stays. Load the next one with
     * loadWorker(fake) and call its registerListeners().
     */
    reloadExtension() {
      this.stopWorker();
      session.clear();
    },
    reset() {
      sent.length = 0;
      for (const s of Object.values(spies)) s.mockClear();
    },
  };
}

export type FakeChrome = ReturnType<typeof createFakeChrome>;

/** The service worker's exports (extension/background.js). */
export interface Worker {
  /** Each handler; the bridge's requests also pass a request context (see dispatch). */
  handlers: Record<string, (params: any, ctx?: unknown) => Promise<any>>;
  /** Runs a request as the bridge sends it ({ timeoutMs, deadline, turn }), or a { type: "cancel" | "turn", id }. */
  dispatch: (msg: { type: string; id?: string; method?: string; params?: unknown; timeoutMs?: number; deadline?: number; turn?: boolean }, send: (reply: object) => void) => Promise<void>;
  registerListeners: () => void;
  /** How many confirmation windows wait for the user's decision. */
  pendingSendCount: () => number;
  /** How long the worker waits for a ping from a hub whose welcome declares no heartbeatMs. */
  HEARTBEAT_TIMEOUT_MS: number;
  /** The least the watchdog waits for a ping, whatever the welcome's heartbeatMs (src/bridge.ts has the same floor, #35). */
  MIN_HEARTBEAT_TIMEOUT_MS: number;
  /** How long a connection attempt waits for its welcome before it counts as failed (#195). */
  WELCOME_TIMEOUT_MS: number;
  /** The worker never connects again and leaves no retry waiting (tests only; see stopWorkers). */
  stopReconnecting: () => void;
  /**
   * Saves the Teams tab's last calls now if a save is pending (#103), instead of waiting the half
   * second. Not needed for teardown: a pending save goes to the fake chrome the call was made in.
   */
  savePendingCalls: () => void;
  /** The error a call fails with when a service's session is missing, per service. */
  SERVICE_HELP: Record<"chatsvc" | "csa" | "mt" | "substrate", string>;
  /** The error a csa wait fails with when Teams in the background tab signed in but didn't fetch its team list (#338). */
  CSA_CACHED: string;
  /**
   * Saves the api_traffic log now if a save is pending, instead of waiting the half second. Not
   * needed for teardown either: a pending save goes to the fake chrome the request was recorded in.
   */
  savePendingTraffic: () => void;
  /** Reloads the extension when its folder on disk holds a newer version (#111); true when it did. */
  reloadIfUpdatedOnDisk: (now?: number) => Promise<boolean>;
  /** How long a reload into the same version on disk waits before it is tried again. */
  SELF_UPDATE_RETRY_MS: number;
  /**
   * The hub's turn a request holds (#35), as dispatch makes it for a request with `turn: true`:
   * giveBack() sends {type:"gate-wait"}, takeAgain() sends {type:"gate-open"} and resolves on given().
   */
  hubTurn: (id: string, send: (msg: { type: string; id: string }) => void) => { giveBack: () => void; takeAgain: () => Promise<void>; given: () => void };
}

/** Every worker loadWorker loaded that stopWorkers hasn't stopped yet. */
const loadedWorkers: Worker[] = [];

/**
 * Stops every worker loaded since the last call from connecting again: no retry is left waiting
 * that would run after the test, without its fake chrome. Call it in afterEach after disconnect()
 * (which needs the worker to reconnect) and before the hub's connections end or globals are unstubbed.
 */
export function stopWorkers() {
  for (const w of loadedWorkers.splice(0)) w.stopReconnecting();
}

/** WebSockets the worker opened while loaded by loadWorker (none expected outside Chrome). */
export const openedSockets: string[] = [];

/**
 * The browser WebSocket API, taken before any test stubs it: Node's own (Node 22+), else
 * the ws package's, which implements the same API (Node 20, as in CI, has no global one).
 */
export const NativeWebSocket = globalThis.WebSocket ?? (WsWebSocket as unknown as typeof globalThis.WebSocket);

/** Stands in for WebSocket: records the URL and never connects. */
class InertWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 0;
  constructor(url: string) {
    openedSockets.push(url);
  }
  send() {}
  close() {}
}

/**
 * Loads a fresh copy of the service worker against `fake` (module state such as caches
 * starts over). Outside a real extension the worker registers no listeners and opens no
 * connection; a test that needs the listeners calls worker.registerListeners().
 */
export async function loadWorker(fake: FakeChrome): Promise<Worker> {
  vi.resetModules();
  vi.stubGlobal("chrome", fake.chrome);
  vi.stubGlobal("WebSocket", InertWebSocket);
  // As in Chrome's service worker; Node 20 (CI) has no navigator, Node 21+ one without brands.
  vi.stubGlobal("navigator", { userAgentData: { brands: [{ brand: "Google Chrome", version: "130" }] } });
  // @ts-expect-error plain JS service worker without types
  const worker: Worker = await import("../../extension/background.js");
  loadedWorkers.push(worker);
  return worker;
}

/** A worker's answer to a request (see dispatch). */
export interface WorkerResponse {
  ok: boolean;
  result?: any;
  error?: string;
}

/**
 * Runs `method` as a hub that hands out turns sends it (`turn: true`, #35, with a deadline), so a test sees when it
 * waits at a throttle gate: `atGate` resolves once the request gives its turn back to wait (the
 * gate is shut, and it hasn't sent since). Its turn is given back as soon as it asks.
 * `response` is its answer.
 */
export function requestWithTurn(worker: Worker, id: string, method: string, params: unknown = {}) {
  let waiting!: () => void;
  const atGate = new Promise<void>((r) => (waiting = r));
  const response = new Promise<WorkerResponse>((resolve) => {
    // As the bridge sends it: a time limit, and the deadline it ends at.
    void worker.dispatch({ type: "request", id, method, params, timeoutMs: 60_000, deadline: Date.now() + 60_000, turn: true }, (m) => {
      const msg = m as { type: string } & WorkerResponse;
      if (msg.type === "gate-wait") waiting();
      else if (msg.type === "gate-open") void worker.dispatch({ type: "turn", id }, () => {});
      else if (msg.type === "response") resolve(msg);
    });
  });
  return { atGate, response };
}

/**
 * Connects a loaded worker (listeners registered) to a real bridge hub, as in the browser:
 * `fake` holds the pairing token and port in chrome.storage.local. Resolves once
 * `connected()` holds (e.g. () => hub.connected) and the worker says it is connected. Call disconnect() before the test ends:
 * it leaves the worker with a socket that never connects, so it stops retrying.
 */
export async function connectWorker(fake: FakeChrome, connected: () => boolean) {
  vi.stubGlobal("WebSocket", NativeWebSocket);
  for (const l of fake.chrome.runtime.onStartup.listeners) l();
  await vi.waitFor(() => expect(connected()).toBe(true), { timeout: 3_000 });
  // The hub counts it connected once it sent its welcome; the worker is connected only after
  // it checked the welcome's proof (asynchronously).
  await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "connected" }), { timeout: 3_000 });
  return {
    /** A pairing change makes the worker reconnect, here to a socket that never opens. */
    async disconnect() {
      const before = openedSockets.length;
      vi.stubGlobal("WebSocket", InertWebSocket);
      await fake.chrome.storage.local.set({ token: `${String(fake.local.get("token"))}-changed` });
      await vi.waitFor(() => expect(openedSockets.length).toBeGreaterThan(before));
    },
  };
}
