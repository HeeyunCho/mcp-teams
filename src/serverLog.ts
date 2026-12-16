/**
 * Every server's diagnostic log (#143): ~/.mcp-teams/server.log, 0600 in a 0700 folder, moved to
 * server.log.1 once it passes 1 MB (hubLog's rotation, which is safe with many processes appending
 * at once). It is what is left to trace an outage after a restart: when the server started and
 * stopped, its role, the extension coming and going, the Teams state it reported, failed and slow
 * tool calls, and crashes.
 *
 * Metadata only: event names and values this code chose, versions as version characters, errors by
 * name and code. Never message text, names, tokens, chat ids, regions or the signed-in account (only
 * whether it changed). Every value is cut to a few safe characters, so nothing can forge a line;
 * the one exception is handshake-closed's reason, written quoted, and only as one of the bridge's own
 * fixed close reasons (CLOSE_REASONS) or "other" (#156).
 * States are logged when they change, not on every status read. Logging never throws.
 */
import { join } from "node:path";
import { CLOSE_REASONS, isLostCall, LOST_CALL, NOT_READ, NOT_SENT } from "./bridge.js";
import { CONFIG_DIR } from "./config.js";
import { errorFields, hubLog, logVersion, type Log, type LogFields } from "./hubLog.js";
import type { RestartState } from "./buildInfo.js";
import type { LoopDelay, LoopDelayMonitor } from "./loopDelay.js";
import { isMissingSession, STUCK_MS } from "./sessionNote.js";

/** Where every server logs: next to config.json (TEAMS_MCP_HOME moves both, for tests). */
export const SERVER_LOG_FILE = join(CONFIG_DIR, "server.log");

/**
 * A watch period whose longest event-loop delay reaches this is logged as loop-delay (#182): a
 * second is far beyond the loop's normal few ms, and short of the 2.5 s that makes a read slow.
 */
export const LOOP_DELAY_LOG_MS = 1_000;

/** A tool call that takes longer than this is logged even when it succeeds. */
export const SLOW_TOOL_MS = 20_000;

/**
 * A status read that takes longer than this is logged even when the state didn't change (#153).
 * The extension answers status in milliseconds when it is well, so 2.5 s is clearly unwell: the
 * background read's slow answers show long before its 15 s limit, and get_version's reads (up to a
 * minute) long before a tool counts as slow (20 s).
 */
export const SLOW_STATUS_MS = 2_500;

export interface DiagnosticLog {
  start(fields?: LogFields): void;
  exit(reason: string, code?: number): void;
  /** The bridge's events (BridgeOptions.diagnose): role, handover, extension, extension-closed, extension-dropped, peer-dropped, hub-closed. */
  bridge(event: string, fields?: LogFields): void;
  /** A status the extension answered (null or {error} when it couldn't be read), and how its read went. */
  teamsStatus(status: unknown, read?: StatusRead): void;
  /** A tool call that ended: logged when it failed (err) or took longer than slowToolMs. */
  toolCall(name: string, ms: number, err?: unknown): void;
  restartNeeded(onDiskVersion: string): void;
  /** The ancestor poll's debug lines (#399), written only when index.ts passes this as watchParent's debug (TEAMS_MCP_DEBUG_ANCESTOR=1). */
  ancestor(event: string, fields: LogFields): void;
  /**
   * Ends the loop-delay window (#182, the watch's tick): logs loop-delay when the loop stalled for
   * loopDelayLogMs or more, then starts a new window. Nothing without a monitor.
   */
  loopDelayTick(): void;
  /** An uncaught exception or unhandled rejection, by its name and code only; an EPIPE only the first time (#215). */
  crash(kind: "uncaught-exception" | "unhandled-rejection", err: unknown): void;
}

/** How a status read went (#153). */
export interface StatusRead {
  /** How long it took. */
  ms?: number;
  /** Why it failed: only its kind is logged, from a fixed set, never its message. */
  error?: unknown;
  /** The caller cancelled it (get_version's signal): that says nothing about Teams. */
  aborted?: boolean;
}

export interface DiagnosticLogOptions {
  file?: string;
  version: string;
  /** The server's role now, written on every line. */
  role: () => string;
  slowToolMs?: number;
  slowStatusMs?: number;
  maxBytes?: number;
  /**
   * This server's event-loop delay (#182): a failed or slow status read's line gives it for the
   * window since the watch's last tick (watchState resets it there). For the watch's own read that
   * is the read itself; for get_version's read, the time since the last tick, up to a period.
   */
  loopDelay?: LoopDelayMonitor;
}

/** A value as server.log writes it: word characters and `.,:-` only, at most 48. */
const safe = (v: string | number) => String(v).replace(/[^\w.,:-]/g, "").slice(0, 48) || "-";

/** A version, or "unknown": x.y.z with at most a short suffix, so no other text passes as one. */
const strictVersion = (v: unknown) => (/^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-.][\w]{1,12})?$/.test(logVersion(v)) ? logVersion(v) : "unknown");

/** Field → how its value is checked (undefined: the field is left out). A field not listed is never written: callers can't add free text. */
const WORD = (v: string) => (/^[a-z][\w-]{0,31}$/i.test(v) ? v : "-");
const FIELDS: Record<string, (v: string) => string | undefined> = {
  role: WORD,
  via: WORD,
  transport: (v) => (/^[a-z][a-z,]{0,47}$/.test(v) ? v : "-"), // one, or several joined by commas
  reason: WORD,
  command: WORD,
  kind: WORD,
  status: WORD,
  captured: WORD,
  account: WORD,
  ok: WORD,
  slow: WORD,
  name: WORD, // a tool's name, from this code's own list
  services: (v) => (/^[a-z,]{1,64}$/.test(v) ? v : "-"),
  node: (v) => (/^v\d+\.\d+\.\d+$/.test(v) ? v : "-"),
  stale: WORD,
  ext: strictVersion, // the extension's version, for version skew (#96, #111)
  hub: strictVersion,
  to: strictVersion,
  onDisk: strictVersion,
  version: strictVersion,
  code: (v) => (/^(?:\d{1,5}|[A-Z][A-Z0-9_]{1,31})$/.test(v) ? v : "-"),
  error: (v) => (/^(?:[A-Za-z]{0,24}(?:Error|Exception)|string|number|object|undefined|boolean|symbol|bigint|function)$/.test(v) ? v : "other"),
  ms: (v) => (/^\d{1,9}$/.test(v) ? v : "-"),
  tabs: (v) => (/^\d{1,4}$/.test(v) ? v : "-"),
  count: (v) => (/^\d{1,4}$/.test(v) ? v : "-"),
  failures: (v) => (/^\d{1,9}$/.test(v) ? v : "-"), // status reads in a row that failed (#153)
  after: (v) => (/^\d{1,9}$/.test(v) ? v : "-"), // the failures before the read that recovered
  load: (v) => (v === "fresh" || v === "restart" ? v : undefined), // how an extension's worker started (#349): only these two words
  hello: (v) => (v === "hello" || v === "peer-hello" || v === "none" ? v : "-"), // the hello a refused handshake sent (#156)
  port: (v) => (/^\d{1,5}$/.test(v) ? v : "-"), // the TCP port a refused handshake came from (#156)
  eld: (v) => (/^\d{1,9}$/.test(v) ? v : "-"), // event-loop delay, p99 ms (#182)
  eldMax: (v) => (/^\d{1,9}$/.test(v) ? v : "-"), // event-loop delay, max ms
  elu: (v) => (/^\d{1,3}$/.test(v) ? v : "-"), // event-loop utilisation, %
  start: (v) => (/^(?:\d{1,9}|null)$/.test(v) ? v : "-"), // the ancestor poll's start value (#399)
  look: (v) => (/^(?:\d{1,9}|null|rejected)$/.test(v) ? v : "-"), // an ancestor lookup's result (#399)
};

/**
 * A refused handshake's reason (#156): one of the bridge's own close reasons, quoted (they have
 * spaces), or other. Checked on the value as given, since safe() would drop the spaces.
 */
const handshakeReason = (v: string | number) => (CLOSE_REASONS.has(String(v)) ? `"${v}"` : "other");

/** A refused handshake's fields that differ on every retry: left out when judging whether it changed. */
const PER_ATTEMPT = new Set(["ms", "port"]);

/**
 * Failed status reads in a row, and slow ones, are logged at the 1st and then every this many (#153):
 * with the hub's read every minute, a line every 10 minutes while it stays so.
 */
const REPEAT_EVERY = 10;

/** Teams services the extension captures sessions for (extension/background.js). */
const SERVICES = new Set(["chatsvc", "csa", "mt", "substrate", "sharepoint"]);

/** An event name: lowercase words joined by dashes (anything else is written as "other"). */
const EVENT = /^[a-z][a-z-]{0,31}$/;

/** Tools whose long calls wait for the user, not for Teams: never logged as slow. */
const WAITS_FOR_USER = new Set(["send_message"]);

/**
 * Whether the Teams session looks stale (yes/no), as get_version's note judges "stuck at sign-in"
 * (sessionNote.ts): the tab keeps calling but made no signed-in call for STUCK_MS. captured=yes
 * survives an expired token, so this is the sign that it went bad. Unknown (left out) for an
 * extension from before #103, which reports no calls.
 */
function staleOf(st: any): "yes" | "no" | undefined {
  if (!("lastTeamsCall" in st)) return undefined;
  const last = Date.parse(st.lastTeamsCall?.at);
  const signedIn = Date.parse(st.lastSignedInCall?.at);
  if (!Number.isFinite(last)) return "no";
  return !Number.isFinite(signedIn) || last - signedIn > STUCK_MS ? "yes" : "no";
}

/**
 * The worker's error when Teams signed in, in its background tab, but didn't fetch its team list
 * (CSA_CACHED in extension/background.js, #338), also after list_teams' or list_meetings' "<tool> is
 * unavailable: " (#361). Not a missing session for sessionNote: the tab did sign in.
 */
const CSA_CACHED = /^(?:list_(?:teams|meetings) is unavailable: )?Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list/;

/**
 * What a failed tool call's error was, from a fixed set: its message is never logged. csa-cached:
 * Teams signed in, in the background tab, but didn't fetch its team list (#338).
 */
function errorKind(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (isLostCall(message)) return "lost-call";
  if (isMissingSession(message)) return "no-session";
  if (CSA_CACHED.test(message)) return "csa-cached";
  if (/extension is not connected/i.test(message)) return "not-connected";
  if (/timed out|timeout/i.test(message)) return "timeout";
  return "other";
}

/**
 * Why a status read failed (#153), from a fixed set; its message is never logged. timeout: no
 * answer in time. closed: the connection went while it waited. not-connected: no extension to ask.
 * not-hub: this server can't read it in the background. aborted: withdrawn. error: anything else,
 * such as the extension's own error answer.
 */
function readFailureKind(err: unknown): "timeout" | "closed" | "not-connected" | "not-hub" | "aborted" | "error" {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (message === LOST_CALL.withdrawn || message === NOT_SENT.cancelled) return "aborted";
  if (message.startsWith(TIMED_OUT[0]) && message.endsWith(TIMED_OUT[1])) return "timeout";
  if (message.startsWith(NOT_READ.notHub)) return "not-hub";
  if (isLostCall(message) || message === NOT_SENT.gone || message === NOT_SENT.hubClosing || message === NOT_SENT.switching) return "closed";
  if (message.startsWith(NOT_READ.notConnected) || message.startsWith(NOT_READ.connecting)) return "not-connected";
  return "error";
}

/** A loop-delay window as server.log's fields (#182). */
const delayFields = (d: LoopDelay): LogFields => ({ eld: d.p99Ms, eldMax: d.maxMs, elu: d.elu });

/** LOST_CALL.timedOut's text before and after the method's name. */
const TIMED_OUT = LOST_CALL.timedOut("\u0000").split("\u0000") as [string, string];

export function diagnosticLog(options: DiagnosticLogOptions): DiagnosticLog {
  const append: Log = hubLog(options.file ?? SERVER_LOG_FILE, options.maxBytes);
  const version = logVersion(options.version);
  const slowToolMs = options.slowToolMs ?? SLOW_TOOL_MS;
  const write = (event: string, fields: LogFields = {}) => {
    try {
      const out: LogFields = { v: version, role: safe(options.role()) };
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined || !Object.hasOwn(FIELDS, k)) continue;
        const checked = event === "handshake-closed" && k === "reason" ? handshakeReason(v) : FIELDS[k](safe(v));
        if (checked !== undefined) out[k] = checked;
      }
      append(EVENT.test(event) ? event : "other", out);
    } catch {
      // logging must never stop the server
    }
  };
  const last = new Map<string, string>(); // event → its last fields, to log a state only when it changes
  const onChange = (event: string, fields: LogFields, ignore?: ReadonlySet<string>) => {
    const key = JSON.stringify(ignore ? Object.fromEntries(Object.entries(fields).filter(([k]) => !ignore.has(k))) : fields);
    if (last.get(event) === key) return;
    last.set(event, key);
    write(event, fields);
  };
  let account: { id?: string; signedIn: boolean } = { signedIn: false }; // id: the last account seen (#153)
  let failures = 0; // status reads in a row that failed (#153)
  let reconnected = false; // an extension connected or the role changed since the last status read
  let slowReads = 0; // successful status reads in a row slower than slowStatusMs
  const slowStatusMs = options.slowStatusMs ?? SLOW_STATUS_MS;
  let restartSeen = false;
  let stalledTicks = 0; // watch periods in a row whose loop stalled (#182)
  let brokenPipeLogged = false; // #215: an EPIPE crash is logged once; its repeats say nothing new
  const fieldsOf = (err: unknown) => {
    try {
      return errorFields(err);
    } catch {
      return { name: "unreadable", code: undefined }; // a getter that throws must not reach an exception handler
    }
  };
  const kindOf = (err: unknown) => {
    try {
      return errorKind(err);
    } catch {
      return "other";
    }
  };
  const readKindOf = (err: unknown) => {
    try {
      return readFailureKind(err);
    } catch {
      return "error";
    }
  };
  // The loop's delay since the watch's last tick, without starting a new window (#182).
  const loopDelayNow = (): LogFields => {
    try {
      return options.loopDelay ? delayFields(options.loopDelay.read()) : {};
    } catch {
      return {};
    }
  };

  return {
    start: (fields = {}) => write("start", { ...fields, node: process.version }),
    exit: (reason, code) => write("exit", { reason, code }),
    ancestor: (event, fields) => write(event, fields),
    bridge(event, fields = {}) {
      // The first failed read after a reconnect or a role change is logged at once (#153 review):
      // it is a new connection's, not more of the same run.
      if (event === "role" || event === "extension-connected") reconnected = true;
      if (event === "role" || event === "extensions") return onChange(event, fields);
      // An extension with a bad token retries every 30 s: its refusal is logged when it changes,
      // and again after something connected. Its time open and port differ on every try (#156).
      if (event === "handshake-closed") return onChange(event, fields, PER_ATTEMPT);
      if (event === "extension-connected") last.delete("handshake-closed");
      write(event, fields);
    },
    teamsStatus(status, read = {}) {
      try {
        const st = status as any;
        const ms = read.ms === undefined || !Number.isFinite(read.ms) ? undefined : Math.max(0, Math.round(read.ms));
        if (read.aborted) {
          if (last.get("teams") === "aborted") return;
          last.set("teams", "aborted");
          return write("teams", { status: "aborted", ms });
        }
        if (!st || typeof st !== "object" || "error" in st) {
          // Failures in a row are counted: the 1st, every REPEAT_EVERY-th and one of a new kind are
          // logged, so a long outage shows without a line every minute.
          failures++;
          slowReads = 0;
          const error = read.error ?? (st && typeof st === "object" ? st.error : undefined);
          const kind = error === undefined ? undefined : readKindOf(error);
          const key = `unreadable ${kind}`;
          const logged = failures === 1 || failures % REPEAT_EVERY === 0 || last.get("teams") !== key || reconnected;
          last.set("teams", key);
          reconnected = false;
          if (logged) write("teams", { status: "unreadable", kind, ms, failures, ...loopDelayNow() });
          return;
        }
        const after = failures || undefined; // the read that recovers says how many failed before it
        failures = 0;
        reconnected = false;
        const services = st.services && typeof st.services === "object" ? Object.keys(st.services).filter((k) => SERVICES.has(k) && st.services[k]) : [];
        const id = typeof st.signedInAs === "string" && st.signedInAs ? st.signedInAs : undefined;
        // The account itself stays in memory: the log says only whether it changed.
        const accountField = !id ? "none" : !account.id ? "first" : account.id === id ? "same" : "changed";
        const state = {
          tabs: Number.isFinite(Number(st.teamsTabs)) ? Number(st.teamsTabs) : "-",
          captured: Array.isArray(st.sessions) && st.sessions.some((x: any) => x?.sessionCaptured) ? "yes" : "no",
          services: services.length ? services.join(",") : "none",
          stale: staleOf(st),
        };
        // An account is known once one was seen (#153): no account, then one, is its first, not a
        // switch. Signing out (an account, then none) is logged; the account seen last is kept.
        const changedAccount = id ? account.id !== id || !account.signedIn : account.signedIn;
        const key = JSON.stringify(state);
        account = id ? { id, signedIn: true } : { ...account, signedIn: false };
        // A slow read is logged even when nothing changed: the 1st of a run of them, and every REPEAT_EVERY-th.
        const slow = ms !== undefined && ms > slowStatusMs;
        slowReads = slow ? slowReads + 1 : 0;
        const slowLine = slow && (slowReads === 1 || slowReads % REPEAT_EVERY === 0);
        if (last.get("teams") === key && !changedAccount && !after && !slowLine) return;
        last.set("teams", key);
        write("teams", { ...state, account: accountField, ms, slow: slow ? "yes" : undefined, after, ...(slow ? loopDelayNow() : {}) });
      } catch {
        // a status of an unexpected shape is not worth a crash
      }
    },
    toolCall(name, ms, err) {
      // send_message waits for the user's click in its confirmation window: a long wait isn't slow.
      const slow = ms > slowToolMs && !WAITS_FOR_USER.has(name);
      if (err === undefined && !slow) return;
      const e = err === undefined ? undefined : fieldsOf(err);
      write("tool", { name, ok: err === undefined ? "yes" : "no", ms: Math.round(ms), error: e?.name, code: e?.code, kind: err === undefined ? undefined : kindOf(err), slow: slow ? "yes" : undefined });
    },
    restartNeeded(onDiskVersion) {
      if (restartSeen) return;
      restartSeen = true;
      write("restart-needed", { onDisk: logVersion(onDiskVersion) });
    },
    loopDelayTick() {
      try {
        if (!options.loopDelay) return;
        const d = options.loopDelay.read();
        options.loopDelay.reset();
        // A run of stalled periods is logged like the other runs: the 1st and every REPEAT_EVERY-th.
        stalledTicks = d.maxMs >= LOOP_DELAY_LOG_MS ? stalledTicks + 1 : 0;
        if (stalledTicks === 1 || (stalledTicks > 0 && stalledTicks % REPEAT_EVERY === 0)) write("loop-delay", delayFields(d));
      } catch {
        // a monitor that fails is no reason to stop watching
      }
    },
    crash(kind, err) {
      const e = fieldsOf(err);
      if (e.code === "EPIPE") {
        if (brokenPipeLogged) return;
        brokenPipeLogged = true;
      }
      write(kind, { error: e.name, code: e.code });
    },
  };
}

/** How often the background watch reads the Teams state and the build on disk. */
export const WATCH_MS = 60_000;
/**
 * How long the background watch waits for the extension's status. It runs once a minute and blocks
 * nothing; at 5 s, healthy answers that took ~5.1 s were logged as timeouts (#153), now they show
 * as slow (SLOW_STATUS_MS).
 */
const WATCH_STATUS_TIMEOUT_MS = 15_000;

export interface WatchStateOptions {
  bridge: { readonly role: string; readonly connected: boolean; backgroundStatus(timeoutMs: number): Promise<unknown> };
  diagnostics: DiagnosticLog;
  /** Whether the code on disk is newer than the running one (restartCheck). */
  onDisk: () => RestartState;
  everyMs?: number;
}

/**
 * Keeps server.log current while no tool is called (#143: the overnight outage had no calls, so
 * nothing read the Teams state). Every period, the hub with an extension reads its status (logged
 * when it changed), and any server checks the build on disk (restart-needed, once). The timer is
 * unref'd, a read never overlaps the last one, and nothing here throws. Returns a stop function.
 */
export function watchState({ bridge, diagnostics, onDisk, everyMs = WATCH_MS }: WatchStateOptions): () => void {
  let reading = false;
  const tick = () => {
    try {
      const state = onDisk();
      if (state.restartNeeded) diagnostics.restartNeeded(state.onDisk.version);
    } catch {
      // a build.json it can't read is no reason to stop watching
    }
    // Any role, any state (#182): a peer's or an idle server's stall shows too. A running read's
    // window isn't ended, so its teams line covers all of it; the next tick after it does.
    if (!reading) diagnostics.loopDelayTick();
    if (reading || bridge.role !== "hub" || !bridge.connected) return;
    reading = true;
    const started = performance.now();
    const ms = () => performance.now() - started;
    Promise.resolve()
      .then(() => bridge.backgroundStatus(WATCH_STATUS_TIMEOUT_MS))
      .then(
        (st) => diagnostics.teamsStatus(st, { ms: ms() }),
        (error) => diagnostics.teamsStatus(null, { ms: ms(), error }),
      )
      .catch(() => {})
      .finally(() => (reading = false));
  };
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
