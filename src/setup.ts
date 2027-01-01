/**
 * `npx -y mcp-teams@latest setup`: everything installation needs, in one command that can be run
 * again at any time. It registers the server with the local AI apps (after asking),
 * installs the extension folder, walks the user through the one manual step per browser
 * (Load unpacked) and waits until Teams answers.
 */
import { execFileSync, spawn, type ExecFileSyncOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionBridge } from "./bridge.js";
import { applyPlan, planClients, type Plan, type ServerCommand } from "./clients.js";
import { browsersWithTwoCopies, EXTENSION_IDS, installedVersion, isTrustedOrigin, syncExtension, twoCopiesNote, writePairing, type ExtensionIds } from "./extension.js";
import { CONFIG_DIR, loadConfig } from "./config.js";
import { installNativeHost, type InstallResult, type NativeHostOptions } from "./nativehost.js";
import { acquireLock, compareVersions, installedVersions, isValidVersion, LAUNCHER_FILE, nextStart, readPointer } from "./launch.cjs";
import { findNpmCli, installVersion, switchTo } from "./updater.js";

const SERVER_SCRIPT = fileURLToPath(new URL("./index.js", import.meta.url));
const EXTENSION_WAIT_MS = 10 * 60_000;
const TEAMS_WAIT_MS = 120_000;

const ok = (text: string) => console.log(`✓ ${text}`);
const todo = (text: string) => console.log(`→ ${text}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One argument of a command printed for the user to paste into their shell. To run a
 * command through cmd.exe, see cmdQuote. No double-quoted form is safe in both cmd and
 * PowerShell: inside the quotes, %VAR% still expands in cmd and $x in PowerShell.
 */
export function quote(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return /[\s&%$`';]/.test(arg) ? `"${arg}"` : arg;
  return /[^A-Za-z0-9_@%+=:,./-]/.test(arg) ? `'${arg.replace(/'/g, "'\\''")}'` : arg;
}

/**
 * A command printed for the user to paste. On Windows, a quoted first word gets
 * PowerShell's call operator, `& "C:\Program Files\nodejs\node.exe" x`: PowerShell (the
 * default terminal) reads a quoted first word as a string, not a command, and fails with
 * "Unexpected token". cmd.exe refuses the `&` ("& was unexpected at this time.") and runs
 * nothing, so wherever this can start with `&`, say so with powershellNote. (A command
 * that starts with `claude` never gets it.)
 */
const commandLine = (parts: string[], platform: NodeJS.Platform) => {
  const line = parts.map((part) => quote(part, platform)).join(" ");
  return platform === "win32" && line.startsWith('"') ? `& ${line}` : line;
};

/** Before a command line that may start with PowerShell's `&` (see commandLine). */
const powershellNote = (line: string) => (line.startsWith("& ") ? " (PowerShell; in cmd.exe, leave out the leading &)" : "");

/** The package from npm, always the latest release (npx keeps it cached). */
export const NPX_COMMAND: ServerCommand = { command: "npx", args: ["-y", "mcp-teams@latest"] };

/**
 * How AI apps start this server without the store. Installed from npm (`npx -y mcp-teams@latest
 * setup`, or a global install): through npx; setup registers the launcher instead once the store is
 * ready (prepareStore, #304). A clone (a developer copy): this Node and this copy.
 */
export const serverCommand = (script = SERVER_SCRIPT): ServerCommand =>
  script.includes(`${sep}node_modules${sep}`) ? NPX_COMMAND : { command: process.execPath, args: [script] };

// ------------------------------------------------------------------ the store (#304)

export type PrepareResult =
  | { ok: true; command: ServerCommand | null }
  | { ok: false; error: string };

export interface PrepareDeps {
  /** npm's cli script (default: found next to this Node); null: not found. */
  npmCli?: string | null;
  /** installVersion with the selftest (default); tests replace npm. */
  install?: (home: string, version: string, npmCli: string) => Promise<void>;
  /** Runs `node <launcher> version` and returns what it printed (default); tests replace it. */
  verify?: (launcher: string) => string;
}

/**
 * ADR 0002 decision 8, before any app is moved to the launcher: for an installed copy (not a clone),
 * fills the store through npm (installVersion, selftest included), points `current` at the running
 * release unless a newer one is current already, and proves that `node <home>/launch.cjs version` prints
 * the version the store would start. Under the update lock. Returns the entry to register
 * (`node <home>/launch.cjs`), null for a clone (it keeps `node` and its own script), or why it stopped:
 * then nothing in any app or the host has been touched.
 */
export async function prepareStore(home: string, running: { script: string; version: string }, deps: PrepareDeps = {}): Promise<PrepareResult> {
  if (serverCommand(running.script) !== NPX_COMMAND) return { ok: true, command: null };
  const npmCli = deps.npmCli !== undefined ? deps.npmCli : findNpmCli();
  if (!npmCli && !isValidVersion(home, running.version)) return { ok: false, error: "npm was not found next to this Node, so the versioned launcher cannot be installed. Nothing in your AI apps or the native host was changed." };
  const release = acquireLock(home);
  if (!release) return { ok: false, error: "another update is in progress; run setup again in a moment." };
  try {
    try {
      if (!isValidVersion(home, running.version)) await (deps.install ?? ((h, v, cli) => installVersion(h, v, { npmCli: cli })))(home, running.version, npmCli!);
      // Never to an older version than the one current names, or, with no usable pointer, than any installed one.
      const pointer = readPointer(home);
      const current = pointer && isValidVersion(home, pointer.version) ? pointer.version : null;
      const best = current ?? installedVersions(home)[0] ?? null;
      const target = best !== null && compareVersions(best, running.version) >= 0 ? best : running.version;
      if (target !== current) switchTo(home, target);
    } catch (err) {
      return { ok: false, error: `could not install mcp-teams ${running.version} into ${home}: ${(err as Error).message}. Nothing in your AI apps or the native host was changed.` };
    }
    const launcher = join(home, LAUNCHER_FILE);
    const expected = nextStart(home);
    let printed: string;
    try {
      printed = (deps.verify ?? runLauncherVersion)(launcher).trim();
    } catch (err) {
      printed = `(failed: ${(err as Error).message})`;
    }
    if (printed !== expected) return { ok: false, error: `${launcher} did not answer \`version\` as expected (wanted ${expected}, got ${printed}). Nothing in your AI apps or the native host was changed.` };
    return { ok: true, command: { command: process.execPath, args: [launcher] } };
  } finally {
    release();
  }
}

/**
 * What setup registers after prepareStore: the apps' entry (undefined: the usual one), the host's options, whether
 * the store failed, and whether to register at all. When it failed nothing is registered: an app or the host that
 * is on the launcher already must never go back to npx (ADR 0002 decision 8), and setup cannot tell which are.
 */
export function entriesFor(prep: PrepareResult): { app: ServerCommand | undefined; host: Pick<NativeHostOptions, "hubScript" | "hubArgs">; failed: boolean; register: boolean } {
  if (!prep.ok) return { app: undefined, host: {}, failed: true, register: false };
  if (!prep.command) return { app: undefined, host: {}, failed: false, register: true };
  return { app: prep.command, host: { hubScript: prep.command.args[0], hubArgs: ["hub"] }, failed: false, register: true };
}

const runLauncherVersion = (launcher: string): string => execFileSync(process.execPath, [launcher, "version"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });

// ------------------------------------------------------------------ AI apps

interface ClaudeCode {
  status: "unchanged" | "added" | "updated" | "foreign";
  scope?: string;
}

/** What to start for `program args`: the file, its arguments and the extra spawn options. */
export interface Invocation {
  file: string;
  args: string[];
  /** execFileSync passes windowsVerbatimArguments on to spawn (its types omit it). */
  options: ExecFileSyncOptions & { windowsVerbatimArguments?: boolean };
}

/**
 * One argument for a program started through `cmd.exe /s /c`: quoted for the program's
 * own parser (CommandLineToArgvW / a .cmd file's %*), then every character cmd treats
 * specially escaped with ^, quotes included, so cmd never sees a quoted region and
 * neither splits (&, |), redirects (<, >) nor expands (%VAR%, !VAR!) anything in it.
 */
export function cmdQuote(arg: string): string {
  // A .cmd file re-parses %*: an inner quote would expose what follows to cmd. Windows
  // paths can't contain quotes or line breaks, so nothing we pass ever does.
  if (/["\r\n]/.test(arg)) throw new Error(`Cannot pass ${JSON.stringify(arg)} to a Windows command safely`);
  const quoted = `"${arg.replace(/(\\+)$/, "$1$1")}"`;
  return quoted.replace(/[()[\]%!^"`<>&|;, *?]/g, "^$&");
}

/**
 * How to start a command-line program found on PATH. On Windows through cmd.exe: npm
 * installs CLIs as .cmd files, which neither execFile finds nor (since Node 18.20.2 /
 * 20.12.2) runs without a shell; cmd finds a .exe or a .cmd alike (PATHEXT).
 */
export function commandInvocation(
  program: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string | undefined = process.env.ComSpec,
): Invocation {
  if (platform !== "win32") return { file: program, args, options: {} };
  const line = [program, ...args.map(cmdQuote)].join(" ");
  return {
    file: comspec || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
}

/**
 * Why `claude mcp get teams` failed: no Claude Code ("missing"), no "teams" server
 * ("not-registered"), or a CLI that could not be started at all ("broken").
 */
export function claudeLookupFailure(err: unknown): "missing" | "not-registered" | "broken" {
  const e = err as NodeJS.ErrnoException;
  // Windows: a missing claude is caught earlier, by windowsHas.
  if (e.code === "ENOENT") return "missing";
  // A code is set only when the process could not be started (EINVAL, EACCES, …).
  if (typeof e.code === "string") return "broken";
  return "not-registered";
}

/**
 * Windows: whether `program` (a .exe, .cmd, …) is on PATH. Asked of where.exe, because
 * cmd's exit code for an unknown command isn't reliable when started with /s /c.
 */
export function windowsHas(program: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    execFileSync("where.exe", [program], { stdio: "ignore", windowsHide: true, env });
    return true;
  } catch {
    return false;
  }
}

function claude(args: string[], options: ExecFileSyncOptions): string {
  const inv = commandInvocation("claude", args);
  return execFileSync(inv.file, inv.args, { ...inv.options, ...options }) as string;
}

/** The command that registers this server with Claude Code, to run by hand. */
export const claudeAddCommand = (cmd: ServerCommand, platform: NodeJS.Platform = process.platform) =>
  commandLine(["claude", "mcp", "add", "--scope", "user", "teams", "--", cmd.command, ...cmd.args], platform);

/** What to do when no AI app was found: register the server by hand. */
export const noAppHint = (cmd: ServerCommand, platform: NodeJS.Platform = process.platform) => {
  const line = commandLine([cmd.command, ...cmd.args], platform);
  return `No AI app found. Register this stdio server with yours${powershellNote(line)}: ${line}`;
};

/** Claude Code is configured through its CLI: null if it isn't installed, "broken" if its CLI won't start. */
function planClaudeCode(cmd: ServerCommand): ClaudeCode | "broken" | null {
  if (process.platform === "win32" && !windowsHas("claude")) return null;
  let out: string;
  try {
    out = claude(["mcp", "get", "teams"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const failure = claudeLookupFailure(err);
    if (failure !== "broken") return failure === "not-registered" ? { status: "added" } : null;
    todo(`Claude Code: could not run its CLI (${(err as Error).message}). Register by hand: ${claudeAddCommand(cmd)}`);
    return "broken";
  }
  if (out.includes(cmd.command) && cmd.args.every((a) => out.includes(a))) return { status: "unchanged" };
  if (!out.includes("mcp-teams")) return { status: "foreign" };
  // Ours, from another copy or version: replace it in the same scope.
  const scope = /Scope:\s*(\w+)/i.exec(out)?.[1]?.toLowerCase();
  return { status: "updated", scope: scope === "user" || scope === "local" || scope === "project" ? scope : "user" };
}

function applyClaudeCode(plan: ClaudeCode, cmd: ServerCommand) {
  const scope = plan.scope ?? "user";
  if (plan.status === "updated") claude(["mcp", "remove", "teams", "-s", scope], { stdio: "ignore" });
  claude(["mcp", "add", "--scope", scope, "teams", "--", cmd.command, ...cmd.args], { stdio: "ignore" });
}

const STATUS_TEXT: Record<string, string> = {
  added: "will add",
  updated: "will update",
  unchanged: "registered",
  foreign: 'has another "teams" server: left alone',
  unreadable: "config file not plain JSON: left alone (add it by hand)",
};

async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    todo("Not asked (no terminal). Run setup in a terminal, or with --yes, to make these changes.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
  rl.close();
  return answer === "" || answer === "y" || answer === "yes";
}

const claudeChanges = (c: ClaudeCode | "broken" | null): c is ClaudeCode =>
  typeof c === "object" && (c?.status === "added" || c?.status === "updated");

/**
 * What registering does next: nothing found, nothing to change, ask before changing, or
 * stop (Claude Code's CLI won't start, its hint is printed, and nothing else to change).
 */
export function registerNext(claudeCode: ClaudeCode | "broken" | null, plans: Pick<Plan, "text">[]): "none-found" | "up-to-date" | "ask" | "stop" {
  if (!claudeCode && !plans.length) return "none-found";
  if (claudeChanges(claudeCode) || plans.some((p) => p.text)) return "ask";
  return claudeCode === "broken" ? "stop" : "up-to-date";
}

/** Shows what registering would change in each AI app, asks once, then does it. */
export async function registerApps(yes: boolean, entry?: ServerCommand) {
  const cmd = entry ?? serverCommand();
  const claudeCode = planClaudeCode(cmd);
  const plans: Plan[] = planClients(cmd);
  const width = Math.max(15, ...plans.map((p) => p.client.name.length));
  const rows = plans.map((p) => `  ${p.client.name.padEnd(width)} ${STATUS_TEXT[p.status]}`);
  if (claudeCode && claudeCode !== "broken") rows.unshift(`  ${"Claude Code".padEnd(width)} ${STATUS_TEXT[claudeCode.status]}`);
  if (rows.length) console.log("AI apps on this computer:");
  for (const row of rows) console.log(row);
  const next = registerNext(claudeCode, plans);
  if (next === "none-found") todo(noAppHint(cmd));
  if (next === "up-to-date") ok("Registered with every AI app found");
  if (next !== "ask") return;
  if (!(await confirm("Add mcp-teams to these apps?", yes))) return;
  const changes = plans.filter((p) => p.text);
  const done: string[] = [];
  if (claudeChanges(claudeCode)) {
    try {
      applyClaudeCode(claudeCode, cmd);
      done.push("Claude Code");
    } catch (err) {
      todo(`Claude Code: ${(err as Error).message}`);
    }
  }
  for (const p of changes) {
    try {
      applyPlan(p);
      done.push(p.client.name);
    } catch (err) {
      todo(`${p.client.name}: ${(err as Error).message}`);
    }
  }
  if (done.length) ok(`Registered with ${done.join(", ")}. Restart those apps (in Claude Code: /mcp) to load it.`);
}

// ------------------------------------------------------------------ browsers

export interface Browser {
  name: "Chrome" | "Edge";
  /** Windows: the browser's exe, started directly. */
  exe?: string;
  page: string;
  /** Where Developer mode is on that page. */
  devMode: string;
}

/** Chrome and Edge, if installed. */
function installedBrowsers(): Browser[] {
  const chrome: Browser = { name: "Chrome", page: "chrome://extensions", devMode: "top right" };
  const edge: Browser = { name: "Edge", page: "edge://extensions", devMode: "in the left sidebar" };
  const has = (paths: string[]) => paths.some((p) => p && existsSync(p));
  const find = (paths: string[]) => paths.find((p) => existsSync(p));
  const which = (bin: string) => {
    try {
      execFileSync("which", [bin], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  if (process.platform === "darwin") {
    return [
      has(["/Applications/Google Chrome.app", join(process.env.HOME ?? "", "Applications/Google Chrome.app")]) && chrome,
      has(["/Applications/Microsoft Edge.app", join(process.env.HOME ?? "", "Applications/Microsoft Edge.app")]) && edge,
    ].filter((b): b is Browser => !!b);
  }
  if (process.platform === "win32") {
    const pf = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    const chromeExe = find(pf.map((d) => join(d, "Google", "Chrome", "Application", "chrome.exe")));
    const edgeExe = find(pf.map((d) => join(d, "Microsoft", "Edge", "Application", "msedge.exe")));
    const found: Browser[] = [];
    if (chromeExe) found.push({ ...chrome, exe: chromeExe });
    if (edgeExe) found.push({ ...edge, exe: edgeExe });
    return found;
  }
  return [
    (which("google-chrome") || which("google-chrome-stable") || which("chromium")) && chrome,
    (which("microsoft-edge") || which("microsoft-edge-stable")) && edge,
  ].filter((b): b is Browser => !!b);
}

/**
 * What to start to open a folder, or a browser's internal page in that browser; null if
 * nothing can. On Windows nothing goes through cmd, which would split a path at & or
 * expand %…%: explorer.exe opens folders, the browser's own exe opens its page.
 */
export function openCommand(target: string, browser?: Browser, platform: NodeJS.Platform = process.platform): [string, string[]] | null {
  if (platform === "darwin") {
    const app = { Chrome: "Google Chrome", Edge: "Microsoft Edge" };
    return ["open", browser ? ["-a", app[browser.name], target] : [target]];
  }
  if (platform === "win32") {
    if (!browser) return ["explorer.exe", [target]];
    return browser.exe ? [browser.exe, [target]] : null;
  }
  return [browser ? (browser.name === "Edge" ? "microsoft-edge" : "google-chrome") : "xdg-open", [target]];
}

/** Opens a folder, or a browser's internal page in that browser. Best effort. */
function open(target: string, browser?: Browser) {
  const command = openCommand(target, browser);
  if (!command) return;
  try {
    spawn(command[0], command[1], { stdio: "ignore", detached: true }).unref();
  } catch {
    // The instructions printed alongside say where to go.
  }
}

/** Our extension's connections: any id in the trusted list (#216), a web store install too. */
const ours = (bridge: ExtensionBridge, ids: ExtensionIds) => bridge.extensions.filter((e) => isTrustedOrigin(e.origin, ids));

async function waitFor(cond: () => boolean, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (cond()) return true;
  return cond();
}

/** Installs or updates the extension folder and waits until the extension connects. */
async function connectExtension(bridge: ExtensionBridge, serverVersion: string, ids: ExtensionIds): Promise<boolean> {
  const { changed, dir } = syncExtension();
  const config = loadConfig();
  writePairing(config.token, dir, { nativeHost: config.nativeHost });
  ok(`Extension ${installedVersion(dir)} ${changed ? "installed in" : "up to date in"} ${dir}`);

  // An installed extension connects within seconds (it retries every 30 s).
  await waitFor(() => ours(bridge, ids).length > 0 && bridge.connected, 3_000);
  const browsers = installedBrowsers();
  const connected = () => ours(bridge, ids).map((e) => e.browser ?? "browser");
  if (connected().length) {
    if (changed) {
      const { after } = await bridge.reloadExtension();
      ok(`Extension reloaded (${after})`);
    }
    ok(`Extension connected in ${connected().join(" and ")}`);
    const twice = twoCopiesNote(browsersWithTwoCopies(ours(bridge, ids), ids));
    if (twice) todo(twice);
    const missing = browsers.filter((b) => !connected().includes(b.name));
    for (const b of missing) {
      todo(`To use Teams in ${b.name} too: in ${b.page}, turn on Developer mode (${b.devMode}) and click Load unpacked: ${dir}`);
    }
    return true;
  }

  const targets = browsers.length ? browsers : [{ name: "Chrome", page: "chrome://extensions", devMode: "top right" } as Browser];
  for (const b of targets) open(b.page, b);
  open(dir);
  console.log(`
→ One step in ${targets.map((b) => b.name).join(" or ")} (the browser you use Teams in), on the Extensions page that just opened:
    1. Turn on "Developer mode" (${targets.map((b) => `${b.name}: ${b.devMode}`).join("; ")}).
    2. Click "Load unpacked" and choose this folder (also opened for you):
         ${dir}
    If an older "mcp-teams bridge" is listed, remove it.

  Waiting for the extension…`);
  if (bridge.role === "peer" && bridge.hubVersion !== serverVersion) {
    console.log(`
→ Another AI session runs mcp-teams ${bridge.hubVersion}, which can't connect the new extension.
  Run /mcp in your open Claude Code sessions (or restart those AI apps); setup continues as soon as they do.`);
  }
  if (!(await waitFor(() => ours(bridge, ids).length > 0 && bridge.connected, EXTENSION_WAIT_MS))) {
    console.log("\n✗ The extension did not connect. Run setup again once it is loaded.");
    return false;
  }
  ok(`Extension connected in ${connected().join(" and ")}`);
  return true;
}

// ------------------------------------------------------------------ native host

/**
 * #217: the other way a web store copy (no pairing.json) pairs, when the native host, which would
 * hand it the token, isn't registered.
 */
export const TOKEN_FALLBACK =
  "Without the native host, a web store copy of the extension gets no pairing token by itself: run `npx mcp-teams token` and paste the output into the extension's popup (Advanced, Pairing token).";

/** What setup says about a native host registration (#123): done (ok) and still to do (todo). */
export function describeNativeHost({ installed, failed = [], missingHub, nonAsciiPath }: InstallResult, node: string = process.execPath): { ok: string[]; todo: string[] } {
  const port = "The extension uses the local port.";
  // Anything not registered: a web store copy then pairs by hand (#217).
  const withFallback = (todo: string[]) => (todo.length ? [...todo, TOKEN_FALLBACK] : todo);
  if (missingHub) return { ok: [], todo: withFallback([`Native host not registered: dist/hub.js is missing (build first: npm run build). ${port}`]) };
  if (nonAsciiPath !== undefined) return { ok: [], todo: withFallback([`Native host not registered: ${nonAsciiPath} has characters a Windows .bat can't hold. ${port}`]) };
  const todos = failed.map((f) => `Native host for ${f.browser} not registered (${f.error}). The extension uses the local port there.`);
  if (!installed.length && !failed.length) todos.push(`Native host not registered: no Chrome or Edge profile found. ${port}`);
  const okLines = installed.map((i) => {
    const moved = [
      ...(i.nodeWasMissing !== undefined ? [` (it started ${i.nodeWasMissing}, which no longer exists; now ${node})`] : []),
      ...(i.hubWasMissing !== undefined ? [` (it ran ${i.hubWasMissing}, which no longer exists)`] : []),
    ].join("");
    return `Native host ${i.changed ? "registered" : "up to date"} for ${i.browser}: ${i.registryKey ?? i.manifest}${moved}`;
  });
  return { ok: okLines, todo: withFallback(todos) };
}

/**
 * Registers the native host (ADR 0001) with the browsers found, so the extension can reach the hub
 * without the TCP port, which stays as the fallback. On by default (#123); with
 * "nativeHost": false, setup leaves native messaging alone.
 */
function registerNativeHost(options: NativeHostOptions) {
  const said = describeNativeHost(installNativeHost(options), options.node);
  for (const line of said.ok) ok(line);
  for (const line of said.todo) todo(line);
  console.log("");
}

// ------------------------------------------------------------------ setup

/**
 * yes: make the changes without asking. nativeHost: where the native host's registration looks and
 * what it registers (tests: a temporary dist/hub.js); left out, this computer and this copy.
 * trustedExtensionIds: the ids counted as our extension (#216; tests add a fictional web store id);
 * left out, EXTENSION_IDS.
 */
export async function setup(
  bridge: ExtensionBridge,
  serverVersion: string,
  { yes = false, nativeHost = {}, trustedExtensionIds = EXTENSION_IDS, store }: { yes?: boolean; nativeHost?: NativeHostOptions; trustedExtensionIds?: ExtensionIds; store?: () => Promise<PrepareResult> } = {},
): Promise<boolean> {
  console.log(`mcp-teams ${serverVersion} setup\n`);
  // #304: the store first. Only once it is ready and its launcher answers are the apps and the host moved to it.
  const prep = await (store ?? (() => prepareStore(CONFIG_DIR, { script: SERVER_SCRIPT, version: serverVersion })))();
  if (!prep.ok) todo(prep.error);
  const entries = entriesFor(prep);
  if (entries.register) {
    await registerApps(yes, entries.app);
    console.log("");
    if (loadConfig().nativeHost) registerNativeHost({ ...nativeHost, ...entries.host });
  }
  if (!(await connectExtension(bridge, serverVersion, trustedExtensionIds))) return false;

  // Opens Teams in a background tab if none is open, and waits for its session.
  try {
    // refresh: really ask Teams, not a list cached a minute ago.
    const { teams, note } = await bridge.call<{ teams: unknown[]; note?: string }>("listTeams", { refresh: true, openTab: true }, TEAMS_WAIT_MS);
    ok(`Teams reachable (${teams.length} teams)`);
    // No teams: whose account it is, in case the user's teams are under another one.
    if (note) console.log(`  ${note}`);
  } catch (err) {
    console.log(`\n✗ Teams: ${(err as Error).message}\n  Sign in to Teams in your browser, then run setup again.`);
    return false;
  }

  console.log("\nReady. Ask your AI app about your Teams chats (restart it first if setup just registered it).");
  if (entries.failed) {
    console.log("\n✗ The versioned launcher was not set up (see above). Nothing was changed in your AI apps or the native host. Fix that and run setup again.");
    return false;
  }
  return true;
}
