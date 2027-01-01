import type { McpServer, RegisteredTool, StandardSchemaWithJSON, ToolAnnotations, ToolCallback } from "@modelcontextprotocol/server";
import { z } from "zod";
import { extensionSupported, isLostCall, missingFeatures, unsupportedExtension, type Capabilities, type ExtensionBridge, type ExtensionInfo } from "./bridge.js";
import type { Config } from "./config.js";
import { readBuildInfo, restartCheck, restartHint, storeHomeFor } from "./buildInfo.js";
import { BUILD_DIR, CONFIG_DIR, RUNNING_BUILD } from "./config.js";
import { updateStatus } from "./autoupdate.js";
import { browsersWithTwoCopies, twoCopiesNote, type ExtensionIds } from "./extension.js";
import { nativeHostReport } from "./nativehost.js";
import { failedCallNote, isMissingSession, sessionNote, type TeamsStatus } from "./sessionNote.js";
import type { DiagnosticLog } from "./serverLog.js";

/** Sending waits for the user's click in the confirmation window (5 minutes at most). */
const SEND_TIMEOUT_MS = 6 * 60_000;
/** Reading follows paging links, and the first call may open a Teams tab. */
const READ_TIMEOUT_MS = 120_000;
/** A note to self waits for no click: one post, plus a throttle wait if Teams asks for one. */
const SELF_TIMEOUT_MS = 60_000;
/** The longest send_to_self text (#311); the extension checks the same cap (SELF_NOTE_MAX_CHARS). */
const SELF_NOTE_MAX_CHARS = 4_000;

const noteOf = (note: string | null) => (note ? { note } : {});

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

/** A tool error; `hint` (a restart is needed) goes on a line of its own after the message. */
const fail = (err: unknown, hint: string | null) => {
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: hint ? `${message}\n${hint}` : message }] };
};

/** What a handler gets besides its arguments: `signal` aborts when the AI app cancels the call. */
type Extra = { signal?: AbortSignal };

/** What the MCP SDK (v2) passes a tool besides its arguments; `mcpReq.signal` is the call's abort signal. */
type ToolContext = { mcpReq?: { signal?: AbortSignal } };

/**
 * Makes `safe`, which wraps a handler so thrown errors become MCP tool errors instead of protocol errors,
 * each with `hint()`'s line when it has one. `explain` may give an error's message in place of its own
 * (null keeps it). Handlers pass extra.signal to bridge.call, so cancelling a tool withdraws its
 * extension call.
 */
function safeWith(hint: () => string | null, explain: (err: unknown, extra: Extra) => Promise<string | null>, failed?: (result: object, err: unknown) => void) {
  return <A>(fn: (args: A, extra: Extra) => Promise<ReturnType<typeof text>>) =>
    async (args: A, ctx: ToolContext) => {
      const extra: Extra = { signal: ctx?.mcpReq?.signal };
      try {
        return await fn(args, extra);
      } catch (err) {
        const result = fail((await explain(err, extra).catch(() => null)) ?? err, hint());
        failed?.(result, err);
        return result;
      }
    };
}

/**
 * `server.registerTool` as v2 has it without its @deprecated raw-shape overload: `inputSchema` is a
 * schema such as `z.object({...})`, never a plain `{ field: z.string() }` record, and the handler
 * gets the schema's parsed arguments.
 */
type RegisterTool = <InputArgs extends StandardSchemaWithJSON | undefined = undefined>(
  name: string,
  config: { title?: string; description?: string; inputSchema?: InputArgs; annotations?: ToolAnnotations },
  cb: ToolCallback<InputArgs>,
) => RegisteredTool;

/**
 * `server.registerTool`, with each call's end told to `diagnostics` (server.log, #143): its tool,
 * how long it took, and for a failed one the error `errorOf` has for its result. Logging never
 * delays or changes the call's answer.
 */
function loggedRegister(server: McpServer, diagnostics: DiagnosticLog | undefined, errorOf: (result: object) => unknown): RegisterTool {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, cb: (...a: any[]) => Promise<any>) => any;
  if (!diagnostics) return register as RegisterTool;
  const note = (name: string, started: number, err: unknown) => {
    try {
      diagnostics.toolCall(name, performance.now() - started, err);
    } catch {
      // logging never stops a call
    }
  };
  return ((name: string, config: unknown, cb: (...a: any[]) => Promise<any>) =>
    register(name, config, async (...args: any[]) => {
      const started = performance.now();
      try {
        const result = await cb(...args);
        note(name, started, result?.isError ? (errorOf(result) ?? new Error("tool error")) : undefined);
        return result;
      } catch (err) {
        note(name, started, err);
        throw err;
      }
    })) as RegisterTool;
}

const conversation = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Which chat or channel: its id from list_chats/list_teams (19:…), 'Team/Channel' (e.g. 'Engineering/General'), a chat title, or a person's name for your 1:1 chat with them. A name must match exactly one conversation, otherwise the matches are listed.",
  );

type Message = { text: string; truncated?: boolean; replies?: Message[] };

/** The first `n` UTF-16 units of `text`, one fewer if the last would be half a surrogate pair (extension/teams.js cutAt). */
function cutAt(text: string, n: number): string {
  const code = text.charCodeAt(n - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/**
 * Cuts long message texts (pasted logs, long mails) so a conversation stays readable. The
 * extension cuts them already (maxLength); this cuts for older extensions that don't, and
 * leaves a text it cut alone.
 */
function capText<T extends Message>(messages: T[], maxLength: number): T[] {
  const cut = (m: Message): Message => {
    const r = !m.truncated && m.text.length > maxLength ? { ...m, text: `${cutAt(m.text, maxLength)}…`, truncated: true } : m;
    return r.replies ? { ...r, replies: r.replies.map(cut) } : r;
  };
  return messages.map(cut) as T[];
}

/** What the tools use from the config; autoSendTo may be left out (no auto-send). */
export type ToolsConfig = Omit<Config, "autoSendTo" | "nativeHost" | "autoUpdate"> & { autoSendTo?: string[]; nativeHost?: boolean; autoUpdate?: boolean };

/**
 * For tests. build: a dist/ folder whose build.json is taken as the running build (read now) and as the
 * one on disk (read again on demand), and the clock for reusing that read and for get_version's session
 * note (#103). Left out: this code's own dist/ and Date.now. nativeHost: where get_version looks for
 * the native host's registrations (a temporary home); left out, this computer's.
 */
export interface ToolsOptions {
  build?: { dir: string; now?: () => number };
  /** server.log (#143): failed and slow calls, the Teams state from each status read, restartNeeded once seen. */
  diagnostics?: DiagnosticLog;
  nativeHost?: Parameters<typeof nativeHostReport>[0];
  /** The extension ids counted as ours for get_version's twoCopies (#216); left out, EXTENSION_IDS. */
  trustedExtensionIds?: ExtensionIds;
  /** The store, env and npm get_version's `updates` is read from (#304); left out, this process's. */
  launcher?: { home: string; env: NodeJS.ProcessEnv; npmCli: string | null };
}

/**
 * How long a failed call waits for the status its note is made from (#103). The call has failed
 * already, so a stuck worker mustn't hold its error back for the bridge's default minute.
 */
const NOTE_STATUS_TIMEOUT_MS = 3_000;

/** What an extension declared (#115); one from before #115, or seen through a hub from before it, has no features. */
const declaredBy = (e: ExtensionInfo): Capabilities => e.capabilities ?? { features: [], maxMessageBytes: null };

/**
 * #219: whether this server works with the extension (it is at least MIN_EXTENSION), and which of the
 * features the server checks it lacks; null with no extension. The extension has its own version
 * line, so its version is never compared with the server's.
 */
const supportOf = (e: ExtensionInfo | undefined) =>
  e ? { extensionSupported: extensionSupported(e), missingFeatures: missingFeatures(e) } : { extensionSupported: null };

/**
 * #195 (#123 decision 9): the native host refused an extension on its TCP port: how often, when
 * last, and what that means. Nothing before the first refusal, or with a hub that isn't the host.
 */
const refusedOnPort = (bridge: ExtensionBridge) => {
  const r = bridge.refusedOnPort;
  if (!r) return {};
  return {
    refusedOnPort: {
      ...r,
      hint: "The native host holds the local port and refused the extension there: extensions connect to it by native messaging. The extension goes back to native messaging on its own; if it keeps coming back to the port, its native connection fails (see hub.log), or this copy can't use native messaging.",
    },
  };
};

export function registerTools(server: McpServer, bridge: ExtensionBridge, config: ToolsConfig, options: ToolsOptions = {}) {
  const running = options.build ? readBuildInfo(options.build.dir) : RUNNING_BUILD;
  // The version of the code that runs (its build.json), not package.json's.
  const serverVersion = running.version;
  // Read on demand only (get_version, a failed call): no timers, no watchers.
  const diagnostics = options.diagnostics;
  // A server the launcher started (it set TEAMS_MCP_LAUNCHED, #304) asks the store what the entry would start now.
  const storeHome = storeHomeFor(options.launcher?.env ?? process.env, running.version, options.launcher?.home ?? CONFIG_DIR);
  const checkDisk = restartCheck(running, options.build?.dir ?? BUILD_DIR, options.build?.now, storeHome);
  const onDisk = () => {
    const state = checkDisk();
    if (state.restartNeeded) diagnostics?.restartNeeded(state.onDisk.version);
    return state;
  };
  // Every status read: server.log keeps the Teams state when it changed, and how long the read took
  // when it was slow or failed (#153: get_version's read may take up to the bridge's default minute).
  // Such a line's eld/eldMax/elu (#182) cover the time since the background watch's last tick
  // (up to a period, a minute by default), not only this read: the watch's tick starts each window.
  const status = (timeoutMs: number | undefined, signal: AbortSignal | undefined) => {
    const started = performance.now();
    return bridge.call("status", {}, timeoutMs, signal).then(
      (st) => (diagnostics?.teamsStatus(st, { ms: performance.now() - started }), st),
      (err) => (diagnostics?.teamsStatus(null, { ms: performance.now() - started, error: err, aborted: signal?.aborted }), Promise.reject(err)),
    );
  };
  const failures = new WeakMap<object, unknown>(); // a failed call's result → its error, for server.log
  const register = loggedRegister(server, diagnostics, (result) => failures.get(result));
  const now = options.build?.now ?? (() => Date.now());
  // A call that failed for a missing session says why, as get_version's note does (#103), from the
  // extension's status, read only for such a failure.
  const explain = async (err: unknown, extra: Extra) => {
    const message = err instanceof Error ? err.message : String(err);
    if (!isMissingSession(message) || !bridge.connected) return null;
    const st = await status(NOTE_STATUS_TIMEOUT_MS, extra.signal);
    return failedCallNote(message, st as TeamsStatus | null, now());
  };
  const safe = safeWith(() => restartHint(running, onDisk()), explain, (result, err) => failures.set(result, err));
  const autoSendTo = config.autoSendTo ?? [];
  register(
    "get_version",
    {
      title: "Version and connection status",
      description:
        "Shows the mcp-teams server version and build, the browser extension version (it has its own version line) and whether this server works with it (extensionSupported, and the missingFeatures it lacks), and whether Teams is reachable (which of its services have a session). transport: how that extension reaches the server (native or websocket), or none when no extension is connected; configuredTransport: the one the config asks for (native or websocket). restartNeeded: true means mcp-teams was updated on disk while this server still runs the old code (under the launcher: the next start would run another version, nextStart): the user should reconnect it (in Claude Code: /mcp), and reload the extension if it changed too. updates: on when this server installs new releases in the background (they run from the next start), otherwise why not; updatesHint, when present: what the user should run to turn them on.",
      inputSchema: z.object({}),
    },
    safe(async (_, extra) => {
      let teams: unknown = null;
      if (bridge.connected) {
        teams = await status(undefined, extra.signal).catch((e: Error) => ({ error: e.message }));
        // #77: whether the account is unsure after a switch; an extension from before it doesn't say (null).
        if (teams && typeof teams === "object" && !("error" in teams)) teams = { ...teams, accountUnsure: (teams as TeamsStatus).accountUnsure ?? null };
      }
      const twoCopies = twoCopiesNote(browsersWithTwoCopies(bridge.extensions, options.trustedExtensionIds));
      return text({
        server: serverVersion,
        build: running.buildId,
        ...onDisk(),
        // #304: whether this server updates itself in the background, or why not.
        ...updateStatus(options.launcher?.home ?? CONFIG_DIR, options.launcher?.env ?? process.env, config, options.launcher?.npmCli),
        extension: bridge.extension?.version ?? null,
        browser: bridge.extension?.browser ?? null,
        // With several browsers connected, calls go to the one shown above (list_teams and
        // list_chats: to one with a Teams tab open, if that one has none).
        ...(bridge.extensions.length > 1
          ? { browsers: bridge.extensions.map((e) => ({ browser: e.browser ?? null, version: e.version, capabilities: declaredBy(e) })) }
          : {}),
        // #216: one browser with both the sideloaded copy and a web store copy: suggest removing the sideloaded one.
        ...(twoCopies ? { twoCopies } : {}),
        ...supportOf(bridge.extension),
        bridge: bridge.listenError ?? (bridge.connected ? "connected" : "waiting for extension"),
        // #111: what the user can do; the extension tries to connect every 30 s on its own.
        ...(bridge.connected || bridge.listenError
          ? bridge.extension && !extensionSupported(bridge.extension)
            ? { hint: `Calls are refused: ${unsupportedExtension(bridge.extension.version)}` }
            : {}
          : {
              hint: "No browser extension is connected. Open Chrome or Edge (the extension connects within 30 s). If it stays disconnected, open chrome://extensions, reload mcp-teams and look for errors there; then reload the Teams tab.",
            }),
        // hub: this session owns the port; peer: it forwards through another session's server.
        role: bridge.role,
        ...(bridge.role === "peer" ? { hubServer: bridge.hubVersion } : {}),
        // #115: what each side declared in the handshake. hub: only on a peer; extension: the one calls go to.
        capabilities: {
          server: bridge.capabilities,
          ...(bridge.role === "peer" && bridge.hubCapabilities ? { hub: bridge.hubCapabilities } : {}),
          ...(bridge.extension ? { extension: declaredBy(bridge.extension) } : {}),
        },
        // How the extension shown above (the one calls go to) reaches the hub (#123): native messaging
        // or the WebSocket; "none" with no extension (#195). A hub from before #123 doesn't say, and
        // had only the WebSocket. configuredTransport: what config.json asks for, connected or not.
        transport: bridge.extension ? (bridge.extension.transport ?? "websocket") : "none",
        configuredTransport: config.nativeHost ? "native" : "websocket",
        // #123 decision 11: with "nativeHost": true, which browsers have the host registered, and
        // whether the Node its launcher starts has gone (nvm, fnm): then setup must run again; and
        // (#195, decision 9) whether the host refused an extension on the TCP port.
        ...(config.nativeHost ? { nativeHost: { ...(await nativeHostReport(options.nativeHost)), ...refusedOnPort(bridge) } } : {}),
        // The port the bridge uses (with port 0 configured, the free one it got).
        port: bridge.port,
        teams,
        // No session: with a Teams tab, which case it looks like and what to do (#103); without one, that none is open (#352).
        ...noteOf(sessionNote(teams as TeamsStatus | null, now())),
      });
    }),
  );

  register(
    "reload_extension",
    {
      title: "Reload the browser extension",
      description:
        "Reloads the mcp-teams browser extension from disk, e.g. after an update changed it, and waits until it is connected again. Returns the extension version before and after. Refused while a send confirmation window is open.",
      inputSchema: z.object({}),
    },
    safe(async (_, extra) => {
      const r = await bridge.reloadExtension(undefined, extra.signal);
      return text({ ...r, server: serverVersion, ...supportOf(bridge.extension) });
    }),
  );

  register(
    "api_traffic",
    {
      title: "Show the Teams web app's API calls (diagnostic)",
      description:
        "Lists the API endpoints the open Teams tab called while recording was on: method, host, path, status, which headers were sent (names only, never values), the auth scheme, and tab: which tab sent it (helper: the background tab the extension opened to recapture a session; worker: no tab, i.e. Teams' service or shared worker, Chrome's tabId -1; user: any other tab). The same request from two kinds of tab is listed once per tab. Whether Teams in the background tab signed in from that tab, which is what lets a wait for the team list there end early, shows only as a chatsvc or mt request with tab: helper and an auth other than none. tab: worker settles nothing: Chrome gives tabId -1 to every Teams service or shared worker, the one behind the user's own tab too, and an entry adds up the requests with the same method, host, path and tab whenever they came, so a signed-in worker entry doesn't say which tab's worker sent it. Used to find out which API Teams uses for a feature. Recording is off until you turn it on: first call with record: true, then click through the feature in Teams, then call again to list what it called. Recording stops after 30 minutes or with record: false; what was recorded stays until clear. tokenUsers counts, per service (chatsvc, csa, mt, substrate, sharepoint), the distinct tokens the Teams tab sent while recording (and the sessions held when recording starts) that name a user (named) and that don't (unnamed): counts only, never a token or an id. They carry across record: true calls until clear, so a check can span several windows and a 401 renewal. A reload of the extension (e.g. Update on chrome://extensions) or a browser start during a recording window keeps the recording, its log and tokenUsers, which the extension also keeps in its local storage while a window is open; the answer then has restartedDuringWindow: { at, restored } until clear, restored false if the window had ended by then and what it recorded was lost. After either, a token the tab sent before it counts again. Records only in the sideloaded copy of the extension, whose manifest holds the Microsoft hosts the Teams tab calls; the web store copy (Chrome Web Store, Edge Add-ons) answers that it isn't available in this build.",
      inputSchema: z.object({
        record: z.boolean().optional().describe("true: start recording the Teams tab's API calls (for 30 minutes); false: stop recording. Leave out to only list"),
        filter: z.string().optional().describe("Only requests whose host or path contains this text"),
        limit: z.number().int().min(1).max(400).default(100),
        clear: z.boolean().default(false).describe("Clear the recorded traffic, and reset tokenUsers, after returning them"),
      }),
    },
    safe(async (args, extra) => text(await bridge.call("apiTraffic", args, undefined, extra.signal))),
  );

  // list_teams, list_chats and list_meetings share one list, which the extension keeps for a minute.
  const refresh = z
    .boolean()
    .default(false)
    .describe("Read the list from Teams again instead of reusing the one from the last minute: e.g. right after a chat was created or joined elsewhere, or for the current unread state");
  /** The bridge param: sent only when asked, so a call without it reads as before. */
  const refreshParam = (r: boolean) => (r ? { refresh: true } : {});

  register(
    "list_teams",
    {
      title: "List teams and channels",
      description:
        "Lists the teams you are a member of, each with its channels. Group chats and meeting chats are not teams, even when they are named like one: list_chats lists those. Use 'Team/Channel' or a channel id as the conversation parameter of other tools, such as read_messages. The list may be up to a minute old (see refresh). Needs a Teams tab open in the browser: without one it fails at once. When Teams' team list session can't be had (Teams may read its team list from its cache and never ask for it), it fails with \"list_teams is unavailable\" and the reason; it never returns an empty list then.",
      inputSchema: z.object({
        include_ids: z.boolean().default(false).describe("Also return team and channel ids (long; 'Team/Channel' names are enough to address channels)"),
        refresh,
      }),
    },
    safe(async ({ include_ids, refresh }, extra) => {
      type Team = { id: string; name: string; channels: { id: string; name: string }[] };
      // `note`: an empty list says whose it is (the signed-in account and tenant).
      const r = await bridge.call<{ teams: Team[]; note?: string }>("listTeams", refreshParam(refresh), READ_TIMEOUT_MS, extra.signal);
      return text(
        include_ids
          ? r
          : { ...r, teams: r.teams.map(({ id, channels, ...t }) => ({ ...t, channels: channels.map(({ id: _, ...c }) => c) })) },
      );
    }),
  );

  register(
    "list_chats",
    {
      title: "List chats",
      description:
        "Lists your chats (1:1, group and meeting chats), most recent first, with their title (or the other members' names), the last message and whether it is unread. Returns ids for the conversation parameter of other tools, such as read_messages. The list may be up to a minute old, so the last message and unread state can lag; pass refresh: true for the current ones. Needs a Teams tab open in the browser: without one it fails at once. When Teams' team list session can't be had (Teams may read its team list from its cache), the list is read from Teams' chat service instead, after the wait for that session: the result then has source: \"chatsvc\" and a note, leaves meeting chats out (list_meetings lists them), has no member counts, and an untitled group chat has title null (an untitled 1:1 is named after the sender of its last message).",
      inputSchema: z.object({
        query: z.string().optional().describe("Only chats whose title or a member's name contains these words"),
        unread_only: z.boolean().default(false),
        limit: z.number().int().min(1).max(200).default(30),
        refresh,
      }),
    },
    safe(async ({ query, unread_only, limit, refresh }, extra) =>
      text(await bridge.call("listChats", { query, unreadOnly: unread_only, limit, ...refreshParam(refresh) }, READ_TIMEOUT_MS, extra.signal)),
    ),
  );

  register(
    "read_messages",
    {
      title: "Read a chat or channel",
      description:
        "Reads the latest messages of a chat or channel, oldest first: sender, time, text (formatting removed), files shared and reactions. In channels, replies are nested under their post (a reply whose post is on an older page comes on its own, with replyTo). To read further back, pass the returned olderCursor as `cursor` (with the same conversation and reply_to); it is there whenever older history exists, so keep paging while it is returned. A page usually costs one or two Teams requests, but one call reads at most 20 pages of Teams history: it may then return fewer messages than asked, even none, with `truncated: true`, a note and an olderCursor to go on. `before` (a time) also works but re-reads from the newest message each call, so it hits that limit sooner. Give cursor or before, not both. With reply_to, reads one channel post's whole thread.",
      inputSchema: z.object({
        conversation,
        limit: z.number().int().min(1).max(200).default(30).describe("How many messages (channel: posts, each with its replies)"),
        cursor: z.string().max(4096).optional().describe("Continue from olderCursor of a previous call on the same conversation (opaque; pass it exactly as returned). It works only as the Teams account it was read as, until the browser restarts; if it is refused, read again without a cursor"),
        before: z.string().optional().describe("Only messages older than this time (ISO 8601, e.g. olderBefore from a previous call). Prefer cursor for paging"),
        reply_to: z.string().optional().describe("Channel only: the id of a post, to read its thread"),
        include_system: z.boolean().default(false).describe("Also return events such as members added or calls started"),
        max_length: z.number().int().min(100).max(100_000).default(4_000).describe("Maximum length of each message's text"),
      }),
    },
    safe(async ({ conversation, limit, cursor, before, reply_to, include_system, max_length }, extra) => {
      const r = await bridge.call<{ messages: Message[] }>(
        "readMessages",
        { conversation, limit, cursor, before, threadId: reply_to, includeSystem: include_system, maxLength: max_length },
        READ_TIMEOUT_MS,
        extra.signal,
      );
      return text({ ...r, messages: capText(r.messages, max_length) });
    }),
  );

  const meeting = z
    .string()
    .trim()
    .min(1)
    .describe("Which meeting: its chat id from list_meetings (19:meeting_…) or its title. A title must match exactly one meeting chat.");

  register(
    "list_meetings",
    {
      title: "List Teams meetings",
      description:
        "Lists your Teams meetings (each scheduled meeting or recurring series has a meeting chat), most recent activity first: subject, scheduled time (for a series, its first occurrence), organizer, whether a transcript exists, and whether another organization hosted it (`external`: its chat and recordings are usually no longer readable afterwards). The list may be up to a minute old (see refresh). Use get_meeting for the calls held and who attended, read_transcript for what was said, read_messages for the meeting chat. When Teams' team list session can't be had (Teams may read its team list from its cache), it fails with \"list_meetings is unavailable\" and the reason; it never returns an empty list then.",
      inputSchema: z.object({
        query: z.string().optional().describe("Only meetings whose subject or organizer contains these words"),
        transcript_only: z.boolean().default(false).describe("Only meetings with a transcript"),
        limit: z.number().int().min(1).max(200).default(20),
        refresh,
      }),
    },
    safe(async ({ query, transcript_only, limit, refresh }, extra) =>
      text(await bridge.call("listMeetings", { query, transcriptOnly: transcript_only, limit, ...refreshParam(refresh) }, READ_TIMEOUT_MS, extra.signal)),
    ),
  );

  register(
    "get_meeting",
    {
      title: "Get a meeting's calls and attendance",
      description:
        "One meeting with the calls held in it, newest first (a recurring meeting has one per occurrence): when it started and ended, who joined, the recording's link, and whether there is a transcript.",
      inputSchema: z.object({
        meeting,
        limit: z.number().int().min(1).max(100).default(10).describe("Most recent calls to return"),
      }),
    },
    safe(async (args, extra) => text(await bridge.call("getMeeting", args, READ_TIMEOUT_MS, extra.signal))),
  );

  register(
    "read_transcript",
    {
      title: "Read a meeting transcript",
      description:
        "What was said in a meeting, from its Teams transcript: lines '[hh:mm:ss] Speaker: text', plus how long each speaker talked. Reads the latest call with a transcript unless `session` names another. Long transcripts are cut at max_length; pass the returned continueFrom as `from` to read on. Transcripts are stored in the organizer's OneDrive, so this may open OneDrive in a background tab.",
      inputSchema: z.object({
        meeting,
        session: z.string().optional().describe("Which call: its callId from get_meeting, or its start date/time prefix (e.g. '2026-10-06')"),
        from: z.string().regex(/^\d{1,2}(:\d{1,2}){0,2}$/).optional().describe("Start at this point of the meeting, 'hh:mm:ss' or 'mm:ss'"),
        max_length: z.number().int().min(1000).max(200_000).default(40_000).describe("Most characters of transcript to return"),
      }),
    },
    safe(async ({ meeting, session, from, max_length }, extra) =>
      text(await bridge.call("readTranscript", { meeting, session, from, maxLength: max_length }, READ_TIMEOUT_MS, extra.signal)),
    ),
  );

  register(
    "search_transcripts",
    {
      title: "Search meeting transcripts",
      description:
        "Finds what was said in meetings: the transcript lines containing all words of the query, each with the line before it, from the most recent meetings with a transcript (or one meeting). Then read_transcript with `from` reads around a match. A search that stops early returns the matches found so far, with `stoppedBy` (\"limit\", \"budget\", \"time\", or \"account unknown\" when Teams' chat session has a token naming no user) and a `note` saying what wasn't searched.",
      inputSchema: z.object({
        query: z.string().trim().min(1).describe("Words that must all appear in a line (case-insensitive)"),
        meeting: meeting.optional(),
        meetings: z.number().int().min(1).max(20).default(10).describe("How many of the most recent meetings with a transcript to search"),
        limit: z.number().int().min(1).max(200).default(30).describe("Most matching lines to return"),
      }),
    },
    safe(async (args, extra) => text(await bridge.call("searchTranscripts", args, 300_000, extra.signal))),
  );

  register(
    "search_messages",
    {
      title: "Search messages",
      description:
        "Searches all your Teams chats and channels with Microsoft Search, like the search box in Teams. Returns matching messages with their conversation id (for read_messages), sender, time and a highlighted excerpt.",
      inputSchema: z.object({
        query: z.string().trim().min(1).describe("Words to search for; Teams search syntax such as from:alice or \"exact phrase\" works too"),
        limit: z.number().int().min(1).max(50).default(25),
        offset: z.number().int().min(0).default(0),
      }),
    },
    safe(async (args, extra) => text(await bridge.call("searchMessages", args, READ_TIMEOUT_MS, extra.signal))),
  );

  register(
    "find_people",
    {
      title: "Find people",
      description:
        "Looks people up by name or email in your organization (and people you work with), as in Teams' people picker: name, email, job title, department, office. Teams' people search doesn't list you (the signed-in account): a search for your own name or email doesn't find you, and the result may have a `note` saying so. To message yourself, use send_to_self.",
      inputSchema: z.object({
        query: z.string().trim().min(1),
        limit: z.number().int().min(1).max(50).default(10),
      }),
    },
    safe(async (args, extra) => text(await bridge.call("findPeople", args, READ_TIMEOUT_MS, extra.signal))),
  );

  register(
    "send_message",
    {
      title: "Send a message (needs your click)",
      description:
        "Asks to post a message in an existing chat or channel (conversation), to reply to a channel post, or to start a chat with people (to): one person for a 1:1 chat, several for a group chat. If a chat with exactly those people already exists, the message goes there. The extension shows a confirmation window with the message, where it goes and who is in a new chat; nothing is posted, and no chat is created, unless the user clicks Send there. The user may edit the message there before sending (not a note to themselves): the result then says edited: true, and text holds the user's version, not what you wrote. That is what was posted when sent is true; if it wasn't sent and you send again, send the user's text, not your original. Returns whether it was sent, and when Teams recorded it (time). A sent result can have time: null with a timeNote when Teams accepted the message but its answer, or the time in it, couldn't be read: it was still posted, so don't send it again. Plain text; line breaks are kept and links become clickable." +
        // Only with autoSendTo set, so the default description (and the tool contract) stays as it is.
        (autoSendTo.length
          ? " Exception set in the user's config (autoSendTo): a message to the user alone (their notes-to-self chat, or to: their own address) is posted without the window; the result then says autoSent."
          : ""),
      inputSchema: z.object({
        conversation: conversation.optional(),
        to: z
          .array(z.string().trim().min(1))
          .min(1)
          .max(250)
          .optional()
          .describe(
            "Instead of conversation: the people to chat with, by name or email (e.g. ['김민준', 'ana@example.com']). Each must match exactly one person in your organization, otherwise the matches are listed.",
          ),
        title: z.string().trim().min(1).max(255).optional().describe("With to (two or more people): a title for the new group chat"),
        text: z.string().min(1).max(28_000).describe("The message"),
        reply_to: z.string().optional().describe("Channel only: the id of the post to reply to (from read_messages). Without it, a new post is started."),
        subject: z.string().optional().describe("Channel only: a subject for a new post"),
      }),
    },
    // A cancelled call withdraws the send: the confirmation window closes and nothing is sent.
    safe(async ({ conversation, to, title, text: message, reply_to, subject }, extra) => {
      if (!conversation === !to) throw new Error("Give either conversation (an existing chat or channel) or to (people to start a chat with).");
      try {
        // The allowlist travels with each request rather than in the connection's hello: a peer's
        // call is relayed through the hub, so only the request carries the config of the server
        // that made it. It is only a permission: the extension posts without the window only
        // after resolving the target itself to the signed-in user alone, with an allowed address.
        const params = { conversation, to, title, text: message, threadId: reply_to, subject, ...(autoSendTo.length ? { autoSendTo } : {}) };
        return text(await bridge.call("requestSend", params, SEND_TIMEOUT_MS, extra.signal));
      } catch (err) {
        const message = (err as Error).message;
        // The bridge lost the call after it was sent (its own messages, also as relayed by a hub):
        // the user may have clicked Send just before, so retrying blindly could post twice.
        if (!isLostCall(message)) throw err;
        const self = autoSendTo.length ? " (or, to the user alone, without asking: autoSendTo)" : "";
        // A new chat (to) has no id to read yet: the chat itself may be what was created (#188).
        if (to) throw new Error(`${message} The chat (and the message in it) may have been created if the user had just clicked Send${self}: check with list_chats with refresh: true before sending again.`);
        throw new Error(`${message} The message may have been posted if the user had just clicked Send${self}: check with read_messages before sending again.`);
      }
    }),
  );

  register(
    "send_to_self",
    {
      title: "Send a note to yourself",
      description:
        "Posts a note to your own notes-to-self chat in Teams, and nowhere else: it has no recipient, chat or channel to choose, so it can't reach anyone else, and it posts at once, without a confirmation window. Plain text up to 4,000 characters; line breaks are kept and links become clickable. Returns the posted message's id and time (time: null with a timeNote when Teams accepted it but its answer couldn't be read: it was still posted, so don't send it again). Fails at once, without waiting, when no Teams tab is open, Teams has no session, or Teams switched accounts moments ago.",
      inputSchema: z.object({
        text: z.string().min(1).max(SELF_NOTE_MAX_CHARS).regex(/\S/, "The note is empty.").describe("The note, plain text (at most 4,000 characters)"),
      }),
    },
    safe(async ({ text: note }, extra) => {
      let r: { sent?: boolean; reason?: string };
      try {
        // Only the text: the extension posts to 48:notes whatever else a request carries.
        r = await bridge.call("sendToSelf", { text: note }, SELF_TIMEOUT_MS, extra.signal);
      } catch (err) {
        const message = (err as Error).message;
        if (isLostCall(message)) throw new Error(`${message} The note may have been posted: check your notes to self (read_messages with conversation 48:notes) before sending it again.`);
        throw err;
      }
      if (r?.sent === false) throw new Error(r.reason ?? "Nothing was sent.");
      return text(r);
    }),
  );
}
