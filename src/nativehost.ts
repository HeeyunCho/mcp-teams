/**
 * The native host's registration (#123 PR 4, ADR 0001): for each browser found, a host manifest
 * naming a host launcher that starts the Node that ran setup with this copy's dist/hub.js
 * (decision 4; the launcher of ADR 0002 replaces this in 0.5.0). macOS and Linux read the manifest
 * from a NativeMessagingHosts folder per browser, with the host launcher next to it; Windows reads
 * one manifest in %LOCALAPPDATA%\mcp-teams through an HKCU key per browser. Chrome then starts the
 * host only for our extension (allowed_origins).
 *
 * Ported from mcp-newoutlook src/nativehost.ts (commit 7c48bce), without the launcher entry
 * (launch.cjs hub) and refreshNativeHosts; batPath with the .bat fixes of 302a2d6 and ace7f02.
 * New here: hostNodeCheck, which reports a registration whose Node has gone (decision 11).
 */
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EXTENSION_IDS, trustedOrigins, type ExtensionIds } from "./extension.js";

export const HOST_NAME = "com.mcp_teams.hub";
const MANIFEST_FILE = `${HOST_NAME}.json`;
/** The host entry built next to this file. */
export const HUB_SCRIPT = fileURLToPath(new URL("./hub.js", import.meta.url));

export type HostBrowser = "Chrome" | "Chromium" | "Edge";

/** Where to look and what to write; each defaults to this computer (tests pass temporary ones). */
export interface NativeHostOptions {
  home?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** The Node the host launcher starts (default: the one running now, which ran setup). */
  node?: string;
  /** The dist/hub.js it runs (default: this copy's), or the store's launch.cjs with hubArgs ["hub"] (#304). */
  hubScript?: string;
  /** Words between the script and the arguments Chrome passes: ["hub"] for launch.cjs. Plain words (/^\w+$/) only. */
  hubArgs?: string[];
  /** Runs `reg` with these arguments (Windows). */
  reg?: (args: string[]) => void;
  /**
   * Reads an HKCU key's default value, null when there is none (Windows; read-only). Async, so
   * reg.exe doesn't block the event loop of a hub serving every session (#180).
   */
  regQuery?: (key: string) => Promise<string | null>;
}

interface Target {
  browser: HostBrowser;
  /** The browser counts as found when this folder (its user data) exists (decision 3). */
  profileDir: string;
  /** Where the manifest and host launcher go. */
  dir: string;
  registryKey?: string;
}

export interface HostInstall {
  browser: HostBrowser;
  manifest: string;
  hostLauncher: string;
  registryKey?: string;
  /** Whether a file or the registry was written (false: all already up to date). */
  changed: boolean;
  /** The Node the host launcher named before, which no longer exists (nvm, fnm: decision 11). */
  nodeWasMissing?: string;
  /** The dist/hub.js it ran before, which no longer exists (a pruned npx cache, a moved clone). */
  hubWasMissing?: string;
}

/** A registration found on this computer, and whether what its host launcher starts is still there. */
export interface RegisteredHost {
  browser: HostBrowser;
  /** null (with hub): the host launcher names nothing this code can read back (edited by hand). */
  node: string | null;
  nodeExists: boolean | null;
  hub: string | null;
  hubExists: boolean | null;
  /** Windows: the manifest is there, but this browser's HKCU key is missing or names another file. */
  keyMissing?: true;
}

export interface InstallResult {
  installed: HostInstall[];
  /** Browsers whose registration failed, and why. */
  failed?: { browser: HostBrowser; error: string }[];
  /** dist/hub.js isn't there (not built): nothing was written. */
  missingHub?: true;
  /** A path the .bat can't hold (decision 11): nothing was written. */
  nonAsciiPath?: string;
}

/** A string in double quotes for /bin/sh: \, ", $ and ` escaped. */
const shQuote = (s: string) => `"${s.replace(/[\\"$`]/g, "\\$&")}"`;

/** The folders a .bat may name through their variables, which cmd expands when it runs. */
export type BatEnv = { USERPROFILE?: string; LOCALAPPDATA?: string; APPDATA?: string };

/** A path a .bat can't hold: non-ASCII left over that no folder variable covers. */
export class NonAsciiBatPathError extends Error {
  constructor(readonly path: string) {
    super(`path has characters cmd.exe can't read: ${path}`);
    this.name = "NonAsciiBatPathError";
  }
}

const BAT_FOLDERS = ["USERPROFILE", "LOCALAPPDATA", "APPDATA"] as const;

/**
 * A path in double quotes for a .bat file. cmd.exe reads a .bat in the OEM code page (949 on
 * Korean Windows), not UTF-8, so a home like C:\Users\홍길동 written into it comes out garbled.
 * The longest of %LOCALAPPDATA%, %APPDATA% and %USERPROFILE% the path is in (case-insensitive)
 * is named by its variable instead; cmd expands it to the real, Unicode path when it runs. The
 * rest has % doubled, so cmd doesn't expand it as a variable. Throws NonAsciiBatPathError when
 * non-ASCII is left: such a path can't be written in a .bat at all.
 */
export function batPath(path: string, env: BatEnv = process.env): string {
  // cmd wants backslashes; a path may come with forward slashes (or from a POSIX join in tests).
  const p = path.replace(/\//g, "\\");
  let best: { name: string; length: number } | undefined;
  for (const name of BAT_FOLDERS) {
    const dir = env[name]?.replace(/\//g, "\\").replace(/\\+$/, "");
    if (!dir || p.length < dir.length || p.slice(0, dir.length).toLowerCase() !== dir.toLowerCase()) continue;
    // A whole folder only: C:\Users\ana is not in C:\Users\an.
    if (p.length > dir.length && p[dir.length] !== "\\") continue;
    if (!best || dir.length > best.length) best = { name, length: dir.length };
  }
  const rest = best ? p.slice(best.length) : p;
  if (!/^[\x20-\x7e]*$/.test(rest)) throw new NonAsciiBatPathError(path);
  return `"${best ? `%${best.name}%` : ""}${rest.replace(/%/g, "%%")}"`;
}

/**
 * The host launcher's text: starts `node` with dist/hub.js, passing on Chrome's arguments (the
 * caller's origin, and on Windows --parent-window). On Windows the paths go through batPath, with
 * env the variables cmd will expand.
 */
export function hostLauncherScript(platform: NodeJS.Platform, node: string, hubScript: string, env: BatEnv = process.env, hubArgs: string[] = []): string {
  // hubArgs go between the script and Chrome's arguments: `launch.cjs hub` (ADR 0002 decision 8). Plain words only.
  const words = hubArgs.map((a) => ` ${a}`).join("");
  if (platform === "win32") return `@echo off\r\n${batPath(node, env)} ${batPath(hubScript, env)}${words} %*\r\n`;
  return `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(hubScript)}${words} "$@"\n`;
}

/** Where each browser this platform may have reads the host manifest from. */
function targets(home: string, platform: NodeJS.Platform, env: Record<string, string | undefined>): Target[] {
  const hosts = (profileDir: string) => join(profileDir, "NativeMessagingHosts");
  const perBrowser = (list: { browser: HostBrowser; profileDir: string }[]) => list.map((t) => ({ ...t, dir: hosts(t.profileDir) }));
  if (platform === "darwin") {
    const support = join(home, "Library", "Application Support");
    return perBrowser([
      { browser: "Chrome", profileDir: join(support, "Google", "Chrome") },
      { browser: "Edge", profileDir: join(support, "Microsoft Edge") },
    ]);
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    const dir = join(local, "mcp-teams");
    const key = (vendor: string) => `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${HOST_NAME}`;
    return [
      { browser: "Chrome", profileDir: join(local, "Google", "Chrome", "User Data"), dir, registryKey: key("Google\\Chrome") },
      { browser: "Edge", profileDir: join(local, "Microsoft", "Edge", "User Data"), dir, registryKey: key("Microsoft\\Edge") },
    ];
  }
  const config = join(home, ".config");
  return perBrowser([
    { browser: "Chrome", profileDir: join(config, "google-chrome") },
    { browser: "Chromium", profileDir: join(config, "chromium") },
    { browser: "Edge", profileDir: join(config, "microsoft-edge") },
  ]);
}

/** The host manifest; allowed_origins lists every trusted extension id (#216), so Chrome starts the host for each. */
export function hostManifest(hostLauncher: string, ids: ExtensionIds = EXTENSION_IDS): string {
  const manifest = {
    name: HOST_NAME,
    description: "mcp-teams hub: connects the browser extension with the mcp-teams MCP servers",
    path: hostLauncher,
    type: "stdio",
    allowed_origins: trustedOrigins(ids).map((origin) => `${origin}/`),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Writes `text` unless the file already holds it; returns whether it wrote. */
function writeIfChanged(path: string, text: string, mode?: number): boolean {
  const same = existsSync(path) && readFileSync(path, "utf8") === text;
  if (!same) writeFileSync(path, text, mode === undefined ? undefined : { mode });
  // Also when unchanged: a host launcher must stay executable for its owner only.
  if (mode !== undefined) chmodSync(path, mode);
  return !same;
}

/**
 * reg.exe by its full path: a bare "reg" is looked up by libuv in the current folder first, where
 * a planted reg.exe would run.
 */
export function regExe(env: Record<string, string | undefined> = process.env): string {
  const root = (env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows").replace(/[\\/]+$/, "");
  return `${root}\\System32\\reg.exe`;
}

const defaultReg = (args: string[]) => void execFileSync(regExe(), args, { stdio: "ignore", windowsHide: true });

/**
 * A key's default value from the .reg file `reg export` writes (UTF-16LE, with a byte-order mark):
 * the `@="…"` line, its \\ and \" undone; null when there is none or it isn't a plain string
 * (`@=hex(2):…`). Read from the file, not from `reg query`'s output, which comes in the console's
 * OEM code page (949 on Korean Windows) and garbles a Hangul path.
 */
export function regExportDefaultValue(file: Buffer): string | null {
  const bom = file[0] === 0xff && file[1] === 0xfe ? 2 : 0;
  const text = file.subarray(bom).toString("utf16le");
  for (const line of text.split(/\r?\n/)) {
    const m = /^@="((?:[^"\\]|\\.)*)"\s*$/.exec(line);
    if (m) return m[1].replace(/\\(.)/g, "$1");
  }
  return null;
}

const execFileAsync = promisify(execFile);

/** How long one `reg export` may take before the key counts as unreadable (antivirus, a hung reg.exe). */
const REG_TIMEOUT_MS = 10_000;

/**
 * Reads a key's default value through `reg export` into a temporary file, deleted after; null
 * when the key or its value is missing, or reg.exe takes over 10 s. The registry itself is only
 * read. Async (#180): get_version calls it on the hub, whose event loop serves every session.
 */
export async function readRegDefault(key: string): Promise<string | null> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "mcp-teams-reg-"));
    const file = join(dir, "key.reg");
    await execFileAsync(regExe(), ["export", key, file, "/y"], { windowsHide: true, timeout: REG_TIMEOUT_MS });
    return regExportDefaultValue(await readFile(file));
  } catch {
    return null;
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const hostLauncherName = (platform: NodeJS.Platform) => (platform === "win32" ? "mcp-teams-hub.bat" : "mcp-teams-hub");

/**
 * The Node and dist/hub.js a host launcher starts, read back from its text (hostLauncherScript's
 * output); null if it names them in no such form. A .bat's folder variables are expanded with env
 * and its doubled % undone, as cmd would; a POSIX one has its shell escapes undone.
 */
export function launcherPaths(text: string, platform: NodeJS.Platform, env: Record<string, string | undefined> = process.env): { node: string; hub: string } | null {
  if (platform === "win32") {
    const m = /^@echo off\r?\n"([^"]*)" "([^"]*)"/.exec(text);
    if (!m) return null;
    const unbat = (s: string) =>
      s.replace(/%%|%(\w+)%/g, (all, name?: string) => {
        if (name === undefined) return "%";
        const dir = (BAT_FOLDERS as readonly string[]).includes(name) ? env[name] : undefined;
        return dir ? dir.replace(/\//g, "\\").replace(/\\+$/, "") : all;
      });
    return { node: unbat(m[1]), hub: unbat(m[2]) };
  }
  const m = /^#!\/bin\/sh\nexec "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"/.exec(text);
  const unsh = (s: string) => s.replace(/\\(.)/g, "$1");
  return m ? { node: unsh(m[1]), hub: unsh(m[2]) } : null;
}

const resolveOptions = (o: NativeHostOptions) => ({
  home: o.home ?? homedir(),
  platform: o.platform ?? process.platform,
  env: o.env ?? process.env,
});

type ReadOptions = Pick<NativeHostOptions, "home" | "platform" | "env" | "regQuery">;

/**
 * Each registration found (a browser whose profile folder and our manifest are there) and what its
 * host launcher starts, from files only: setup reads this synchronously before it writes.
 */
function readRegistrations(o: Pick<NativeHostOptions, "home" | "platform" | "env">): (RegisteredHost & { target: Target; manifest: string })[] {
  const { home, platform, env } = resolveOptions(o);
  const found: (RegisteredHost & { target: Target; manifest: string })[] = [];
  for (const target of targets(home, platform, env)) {
    const manifest = join(target.dir, MANIFEST_FILE);
    if (!existsSync(target.profileDir) || !existsSync(manifest)) continue;
    let text = "";
    try {
      text = readFileSync(join(target.dir, hostLauncherName(platform)), "utf8");
    } catch {
      // No host launcher: it names nothing.
    }
    const paths = launcherPaths(text, platform, env);
    found.push({
      target,
      manifest,
      browser: target.browser,
      node: paths?.node ?? null,
      nodeExists: paths ? existsSync(paths.node) : null,
      hub: paths?.hub ?? null,
      hubExists: paths ? existsSync(paths.hub) : null,
    });
  }
  return found;
}

/**
 * The host registrations on this computer, and whether what each starts is still there (decision
 * 11): get_version and setup say "run setup again" when the Node or dist/hub.js has gone, or a
 * browser's HKCU key is missing. Reads files and (Windows) the registry; writes nothing.
 */
export async function registeredHosts(o: ReadOptions = {}): Promise<RegisteredHost[]> {
  const regQuery = o.regQuery ?? readRegDefault;
  return Promise.all(
    readRegistrations(o).map(async ({ target, manifest, ...host }) => {
      // Windows: the browser's HKCU key must name our manifest (read without blocking: #180).
      const keyMissing = target.registryKey !== undefined && (await regQuery(target.registryKey))?.toLowerCase() !== manifest.toLowerCase();
      return { ...host, ...(keyMissing ? { keyMissing: true as const } : {}) };
    }),
  );
}

/** What get_version shows about the native host's registration (with "nativeHost": true). */
export interface NativeHostReport {
  /** The browsers whose registration is complete (Windows: their HKCU key names our manifest). */
  registered: HostBrowser[];
  /** The Nodes registrations start that no longer exist. */
  nodeMissing?: string[];
  /** The dist/hub.js files registrations run that no longer exist. */
  hubMissing?: string[];
  /** Windows: browsers with our manifest but no HKCU key naming it. */
  keyMissing?: HostBrowser[];
  hint?: string;
}

const gonePaths = (hosts: RegisteredHost[], pick: (h: RegisteredHost) => [string | null, boolean | null]) => [
  ...new Set(
    hosts.flatMap((h) => {
      const [path, exists] = pick(h);
      return path !== null && exists === false ? [path] : [];
    }),
  ),
];

/** get_version's view of the registrations: which browsers, and what to do when one can't start. */
export async function nativeHostReport(o: ReadOptions = {}): Promise<NativeHostReport> {
  const hosts = await registeredHosts(o);
  const registered = hosts.filter((h) => !h.keyMissing).map((h) => h.browser);
  if (!hosts.length) {
    return { registered, hint: "The native host isn't registered with any browser, so the extension uses the local port. Run `npx -y mcp-teams@latest setup` to register it." };
  }
  const nodeMissing = gonePaths(hosts, (h) => [h.node, h.nodeExists]);
  const hubMissing = gonePaths(hosts, (h) => [h.hub, h.hubExists]);
  const keyMissing = hosts.filter((h) => h.keyMissing).map((h) => h.browser);
  const why = [
    ...(nodeMissing.length ? [`The native host starts ${nodeMissing.join(" and ")}, which no longer exists (moved by nvm or fnm?)`] : []),
    ...(hubMissing.length ? [`The native host runs ${hubMissing.join(" and ")}, which no longer exists (an npx cache cleared, or the copy moved)`] : []),
    ...(keyMissing.length ? [`${keyMissing.join(" and ")} ${keyMissing.length > 1 ? "have" : "has"} no registry key for the native host (installed after setup?)`] : []),
  ];
  if (!why.length) return { registered };
  return {
    registered,
    ...(nodeMissing.length ? { nodeMissing } : {}),
    ...(hubMissing.length ? { hubMissing } : {}),
    ...(keyMissing.length ? { keyMissing } : {}),
    hint: `${why.join("; ")}, so the browser can't start it and the extension uses the local port. Run \`npx -y mcp-teams@latest setup\` again.`,
  };
}

/** Registers the host for every browser whose profile folder exists (setup). */
export function installNativeHost(o: NativeHostOptions = {}): InstallResult {
  const { home, platform, env } = resolveOptions(o);
  const node = o.node ?? process.execPath;
  const hubScript = o.hubScript ?? HUB_SCRIPT;
  const hubArgs = o.hubArgs ?? [];
  if (!hubArgs.every((a) => /^\w+$/.test(a))) throw new Error(`hubArgs must be plain words: ${hubArgs.join(" ")}`);
  const reg = o.reg ?? defaultReg;
  if (!existsSync(hubScript)) return { installed: [], missingHub: true };
  // What the registrations started before (to say what had gone); their keys don't matter here.
  const before = new Map(readRegistrations(o).map((r) => [r.browser, r] as const));
  const found = targets(home, platform, env).filter((t) => existsSync(t.profileDir));
  if (!found.length) return { installed: [] };
  let script: string;
  try {
    script = hostLauncherScript(platform, node, hubScript, env, hubArgs);
  } catch (err) {
    // A path the .bat can't hold: nothing is written, and the extension keeps the TCP port.
    if (err instanceof NonAsciiBatPathError) return { installed: [], nonAsciiPath: err.path };
    throw err;
  }
  const result: InstallResult = { installed: [] };
  for (const t of found) {
    const manifest = join(t.dir, MANIFEST_FILE);
    const hostLauncher = join(t.dir, hostLauncherName(platform));
    try {
      mkdirSync(t.dir, { recursive: true });
      let changed = writeIfChanged(hostLauncher, script, platform === "win32" ? undefined : 0o700);
      changed = writeIfChanged(manifest, hostManifest(hostLauncher)) || changed;
      if (t.registryKey) {
        reg(["add", t.registryKey, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"]);
        changed = true;
      }
      const was = before.get(t.browser);
      result.installed.push({
        browser: t.browser,
        manifest,
        hostLauncher,
        ...(t.registryKey ? { registryKey: t.registryKey } : {}),
        changed,
        ...(was?.node != null && was.nodeExists === false ? { nodeWasMissing: was.node } : {}),
        ...(was?.hub != null && was.hubExists === false ? { hubWasMissing: was.hub } : {}),
      });
    } catch (err) {
      (result.failed ??= []).push({ browser: t.browser, error: (err as Error).message });
    }
  }
  return result;
}
