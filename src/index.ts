#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { McpServer, type Transport, type TransportSendOptions } from "@modelcontextprotocol/server";
import { attachSkills, loadTeamsSkills } from "./skills.js";
import { DRAIN_MAX_WAIT_MS, ExtensionBridge } from "./bridge.js";
import { BUILD_DIR, CONFIG_DIR, CONFIG_PATH, RUNNING_BUILD, SERVER_VERSION, loadConfig } from "./config.js";
import { registerTools } from "./tools.js";
import { setup } from "./setup.js";
import { installedVersion, PACKAGED_EXTENSION_DIR, syncExtension, writePairing } from "./extension.js";
import { isNewer } from "./bridge.js";
import { reloadUntilUpdated } from "./extensionUpdate.js";
import { hubSocketPath, msFromEnv } from "./native.js";
import { diagnosticLog, watchState } from "./serverLog.js";
import { restartCheck, storeHomeFor } from "./buildInfo.js";
import { loopDelayMonitor } from "./loopDelay.js";
import { parentOfProcess, serverEnding, takeStartPpid, watchParent, watchStdout } from "./lifecycle.js";
import { forgetStart, keepRunningFresh, recordOk, rollbackCommand } from "./launch.cjs";
import { scheduleUpdateCheck } from "./autoupdate.js";
import { abandonUpdate } from "./updater.js";

const command = process.argv[2];
const printsOnly = ["token", "version", "--version", "rollback"].includes(command);

// The parent that started this server and its own parent (npm exec's AI app under npx), recorded
// first: the AI app may exit while the server starts (#234; see watchParent below).
// Under launch.cjs, the pid it read before loading this module graph (#304).
const startedBy = takeStartPpid(process.env, process.ppid);
const underNpx = process.env.npm_command === "exec";
const startedUnder = printsOnly || !underNpx ? Promise.resolve(null) : parentOfProcess(startedBy);

// Every server (not the commands that only print) keeps ~/.mcp-teams/server.log (#143): metadata
// to trace an outage after a restart. The role is the bridge's once it exists. With it, the event
// loop's delay (#182), so a slow or failed status read shows whether this process was blocked.
let roleNow = (): string => "none";
const diagnostics = printsOnly || command === "selftest" ? undefined : diagnosticLog({ version: SERVER_VERSION, role: () => roleNow(), loopDelay: loopDelayMonitor() });
let exitReason = "unknown";
diagnostics?.start({ command: ["setup", "reload-extension"].includes(command) ? command : command ? "other" : "serve" });
process.on("exit", (code) => diagnostics?.exit(exitReason, code));

// A stray error in a socket callback must not end the server (the AI app would show it
// as "failed"); log it on stderr, which isn't the MCP channel, and by name in server.log.
// #215: once a write to stderr failed (the AI app closed it), nothing more goes there. A failed
// write is an error event that, with no listener, came back here as an uncaught exception whose
// own write failed again: thousands of server.log lines, until the drain bound ended the process.
let stderrOpen = true;
process.stderr.on("error", () => (stderrOpen = false));
const toStderr = (...args: unknown[]) => {
  if (!stderrOpen) return;
  try {
    console.error(...args);
  } catch {
    stderrOpen = false; // a handler must never throw
  }
};
process.on("unhandledRejection", (err) => {
  toStderr("[mcp-teams] unhandled rejection:", err);
  diagnostics?.crash("unhandled-rejection", err);
});
process.on("uncaughtException", (err) => {
  toStderr("[mcp-teams] uncaught exception:", err);
  diagnostics?.crash("uncaught-exception", err);
});

if (command === "rollback") {
  // #304: the same as `launch.cjs rollback [v]`, for `npx mcp-teams rollback [v]`. Before loadConfig: it only touches the store.
  process.exit(rollbackCommand(process.argv.slice(3), CONFIG_DIR, (text) => process.stdout.write(text)));
}

const config = loadConfig();

if (command === "token") {
  // Printed for pasting into the extension's options page.
  console.log(config.token);
  process.exit(0);
}
if (command === "--version" || command === "version") {
  console.log(SERVER_VERSION);
  process.exit(0);
}

// The extension's icon, which ships in the package next to dist/.
const icon = (file: string, mimeType: string, sizes: string[]) => ({
  src: `data:${mimeType};base64,${readFileSync(new URL(`../extension/icons/${file}`, import.meta.url)).toString("base64")}`,
  mimeType,
  sizes,
});
const icons = [icon("icon.svg", "image/svg+xml", ["any"]), icon("icon-128.png", "image/png", ["128x128"]), icon("icon-48.png", "image/png", ["48x48"])];
// The skills in skills/ (Skills over MCP); null when they can't be loaded, and the tools serve anyway.
const skills = await loadTeamsSkills();
/** The MCP server with every tool: the same for a normal start and for selftest. */
function createServer(bridge: ExtensionBridge, era: Parameters<typeof attachSkills>[2]) {
  const server = new McpServer({ name: "mcp-teams", version: SERVER_VERSION, icons });
  registerTools(server, bridge, config, { diagnostics });
  attachSkills(server, skills, era);
  return server;
}

if (command === "selftest") {
  // The updater's check of a newly installed version (#304). It answers MCP, but never starts the
  // bridge (it could become the hub, or make the live hub step down as a newer peer), never touches
  // the extension folder and records no health. The bridge's constructor opens no socket.
  const bridge = new ExtensionBridge(config.port, config.token, SERVER_VERSION);
  const stdio = serveStdio(({ era }) => createServer(bridge, era), { onerror: (err) => toStderr("[mcp-teams] stdio:", err) });
  // #410: it is an MCP server process, so it ends like one. The bridge never started, so closing is closing stdio.
  const ending = serverEnding({
    close: () => stdio.close().catch(() => {}),
    drain: () => stdio.close().catch(() => {}),
    drainMs: 0,
    exit: (code) => process.exit(code),
    setReason: () => {},
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void ending.signal(signal));
  process.stdin.on("close", () => void ending.sessionGone("stdin-closed"));
  watchParent({ parent: startedBy, underNpx, grandparent: startedUnder, onGone: () => void ending.sessionGone("parent-gone") });
  // Accepted (#304, from the review of #410):
  // - If stdio.close() hangs after stdin closed, the backstop timers in serverEnding are unref()'d and nothing else
  //   keeps the loop alive, so the process leaves with Node's code 13 (an unsettled top-level await) instead of 0.
  //   Nothing makes close() hang here (the bridge never started), and runSelftest does not read the exit code after the
  //   answer: it closes stdin, waits for the exit and kills the process after SELFTEST_EXIT_MS.
  // - No default test reaches that hard-exit fallback: it needs a hanging close, which would take a test hook in
  //   production code. lifecycle.test.ts covers serverEnding itself.
  // - watchStdout (#215) is not wired: runSelftest reads this process's stdout and ends it itself (stdin close, then SIGKILL).
  // - The SIGTERM test has 0.5 s of slack over SIGNAL_EXIT_MS; Windows (no catchable signals) rests on reading the code.
  // Nothing below runs for a selftest: it ends when stdin closes, its parent is gone or a signal comes.
  await new Promise<never>(() => {});
}

// Keeps the extension in step with this server: once setup has installed it, a newer
// release (npx fetches it on start) updates the installed folder, never downgrading it (an
// older copy still cached somewhere). It compares the folder's extension version with the packaged
// extension's (#219: the extension has its own line). The folder also gets the pairing token, which the
// extension proves itself with. Both happen before the bridge starts, because an extension
// of 0.2.0 or older that connects is asked to reload into what is in the folder.
let extensionUpdated = false;
const installed = installedVersion();
if (installed !== null && !["token", "version", "--version"].includes(command)) {
  try {
    writePairing(config.token, undefined, { nativeHost: config.nativeHost });
    if (!isNewer(installed, installedVersion(PACKAGED_EXTENSION_DIR))) extensionUpdated = syncExtension().changed;
  } catch (err) {
    console.error(`[mcp-teams] could not update the extension folder: ${(err as Error).message}`);
  }
}

// Unless config.json says "nativeHost": false (#123, on by default), the server first
// looks for the native host on its hub socket and moves to it from TCP once it has the extension.
// Off, it never touches the socket: TCP only, as before.
const bridge = new ExtensionBridge(config.port, config.token, SERVER_VERSION, {
  ...(config.nativeHost ? { hubSocket: hubSocketPath() } : {}),
  diagnose: diagnostics?.bridge,
});
roleNow = () => bridge.role;
await bridge.start();

if (command === "setup") {
  const ready = await setup(bridge, SERVER_VERSION, { yes: process.argv.includes("--yes") });
  await bridge.close();
  exitReason = "setup-done";
  process.exit(ready ? 0 : 1);
}

if (command === "reload-extension") {
  // Used by `npm run update`: updates the installed extension folder (when setup made one),
  // then reloads the extension from disk through the running bridge.
  if (installedVersion() !== null) syncExtension();
  const end = Date.now() + 40_000; // the extension retries its connection every 30 s
  while (!bridge.connected && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
  try {
    if (!bridge.connected) throw new Error("The extension is not connected. Is Chrome open with the extension installed?");
    const { before, after } = await bridge.reloadExtension();
    // #219: the extension has its own version line; compare it with the folder it loads, not the server.
    const inFolder = installedVersion() ?? installedVersion(PACKAGED_EXTENSION_DIR);
    console.log(`Extension reloaded: ${before ?? "?"} → ${after}${inFolder === null || after === inFolder ? "" : ` (its folder has ${inFolder})`}`);
    await bridge.close();
    exitReason = "reload-done";
    process.exit(0);
  } catch (err) {
    console.error((err as Error).message);
    await bridge.close();
    exitReason = "reload-failed";
    process.exit(1);
  }
}
// stdout is the MCP channel; diagnostics go to stderr.
console.error(
  bridge.listenError
    ? `[mcp-teams ${SERVER_VERSION}] bridge unavailable: ${bridge.listenError}`
    : `[mcp-teams ${SERVER_VERSION}] bridge listening on ws://127.0.0.1:${bridge.port} (config: ${CONFIG_PATH})`,
);

// serveStdio builds the server for the protocol era the AI app opens with and passes it as `era`: a
// 2026-07-28 client also gets the skills extension, a 2025 one the same tools as before and no skills.
// #304 (ADR 0002 decision 3): under the launcher, this records that the version started. A client
// that sends initialize counts only once it sends notifications/initialized (oninitialized, as in
// mcp-newoutlook src/index.ts), so a release whose initialize result the app rejects is not marked
// good. A 2026-07-28 client sends neither: it counts on the first successful reply that is not to
// server/discover. A pinned or auto-negotiating client probes with one server before it starts the
// real one, so a session that got no request but the probe and ends cleanly takes its starting marker
// back: its good start would hide the real session's failure.
const launched = process.env.TEAMS_MCP_LAUNCHED === SERVER_VERSION;
let goodStart = false;
let sendsInitialize = false;
let probed = false;
let askedMore = false; // a request other than server/discover: the session is no mere probe
const recordGoodStart = () => {
  if (goodStart) return;
  goodStart = true;
  try {
    recordOk(CONFIG_DIR, SERVER_VERSION);
  } catch (err) {
    toStderr(`[mcp-teams] could not record a good start: ${(err as Error).message}`);
  }
  keepRunningFresh(CONFIG_DIR, SERVER_VERSION); // #432
  // #304 (ADR 0002 decision 4): once the app has its answer, the background update checks. Startup
  // never waits on them or on the network; the timers never keep the process alive.
  try {
    scheduleUpdateCheck(CONFIG_DIR, SERVER_VERSION, config);
  } catch (err) {
    toStderr(`[mcp-teams] update checks not scheduled: ${(err as Error).message}`);
  }
};
const transport = new StdioServerTransport();
if (launched) {
  const send = transport.send.bind(transport) as Transport["send"];
  transport.send = async (message: Parameters<Transport["send"]>[0], options?: TransportSendOptions) => {
    await send(message, options);
    if (sendsInitialize || !("result" in message)) return;
    if ("supportedVersions" in message.result) probed = true;
    else recordGoodStart();
  };
  // serveStdio sets onmessage before it starts the transport.
  const start = transport.start.bind(transport);
  transport.start = () => {
    const receive = transport.onmessage;
    transport.onmessage = (message) => {
      if ("method" in message && "id" in message && message.method !== "server/discover") askedMore = true;
      receive?.(message);
    };
    return start();
  };
  process.on("exit", (code) => {
    if (code !== 0 || !probed || askedMore || sendsInitialize || goodStart) return;
    try {
      forgetStart(CONFIG_DIR, SERVER_VERSION);
    } catch {
      // the marker stays and counts as a failed start unless a good one follows
    }
  });
}
const stdio = serveStdio(
  ({ era }) => {
    const server = createServer(bridge, era);
    if (launched && era === "legacy") {
      sendsInitialize = true;
      server.server.oninitialized = recordGoodStart;
    }
    return server;
  },
  { transport, onerror: (err) => toStderr("[mcp-teams] stdio:", err) },
);

// server.log stays current without tool calls (#143): every minute the hub reads the Teams state,
// and any server checks the build on disk and logs a stalled event loop (#182; each tick starts the
// next delay window). TEAMS_MCP_WATCH_MS shortens the period (tests).
if (diagnostics) {
  watchState({ bridge, diagnostics, onDisk: restartCheck(RUNNING_BUILD, BUILD_DIR, Date.now, storeHomeFor(process.env, SERVER_VERSION, CONFIG_DIR)), everyMs: msFromEnv(process.env.TEAMS_MCP_WATCH_MS) });
}

// A signal closes at once, and exits within SIGNAL_EXIT_MS even if the bridge is slow to close. When
// the AI session is gone (stdin closes, the parent that started this server is gone: #234, found as
// mcp-newoutlook #288; or stdout is closed: #215), this server takes no more MCP calls, but as the
// hub it first lets other sessions' running calls finish for a few seconds (#112, ported from
// mcp-newoutlook src/index.ts, PR #108 there); TEAMS_MCP_DRAIN_MS changes that bound (tests). The
// process exits soon after the bound even if a connection is slow to close.
const drainMsFromEnv = process.env.TEAMS_MCP_DRAIN_MS ? Number(process.env.TEAMS_MCP_DRAIN_MS) : NaN;
const drainMs = Number.isFinite(drainMsFromEnv) && drainMsFromEnv >= 0 ? drainMsFromEnv : DRAIN_MAX_WAIT_MS; // 0: no drain
// Either way of ending first abandons a running update (#304): the app may kill this process before
// it exits by itself, and npm would be left running and update/lock held.
const ending = serverEnding({
  close: () => {
    abandonUpdate();
    return bridge.close();
  },
  drain: async () => {
    abandonUpdate();
    await stdio.close().catch(() => {});
    await bridge.drainAndClose(drainMs);
  },
  drainMs,
  exit: (code) => process.exit(code),
  setReason: (reason) => void (exitReason = reason),
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void ending.signal(signal));
process.stdin.on("close", () => void ending.sessionGone("stdin-closed"));
// TEAMS_MCP_DEBUG_ANCESTOR=1 writes the ancestor poll's lookups to server.log (#399); unset, nothing more is logged.
const debugAncestor = process.env.TEAMS_MCP_DEBUG_ANCESTOR === "1" ? diagnostics?.ancestor : undefined;
watchParent({ parent: startedBy, underNpx, grandparent: startedUnder, onGone: () => void ending.sessionGone("parent-gone"), debug: debugAncestor });
watchStdout(process.stdout, (reason) => void ending.sessionGone(reason), (err) => diagnostics?.crash("uncaught-exception", err));

// After an update of the folder, reloads the extension (one of 0.2.0 or older reloads
// itself when it connects, see bridge.ts).
void (async () => {
  // #219: the version the folder now holds (the extension's own line), never the server's.
  const wanted = installedVersion();
  if (!extensionUpdated || wanted === null) return;
  // #111: retried while the hub changes hands right after the update (see reloadUntilUpdated).
  const r = await reloadUntilUpdated(bridge, wanted);
  if (r.ok) console.error(`[mcp-teams ${SERVER_VERSION}] extension updated: ${r.before ?? "?"} → ${r.after}`);
  // From 0.3.47 on, the extension also reloads itself when its folder holds a newer version.
  else console.error(`[mcp-teams] extension update needs a reload in the browser: ${r.error}`);
})();
