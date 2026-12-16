import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readBuildInfo, type BuildInfo } from "./buildInfo.js";

/** The folder this code was loaded from (dist/), which holds its build.json. */
export const BUILD_DIR = fileURLToPath(new URL(".", import.meta.url));

/**
 * The build this server runs, read once at start from the build.json next to the code, not from
 * package.json: a `git pull` bumps package.json before `npm run build` changes the code (#96).
 */
export const RUNNING_BUILD: BuildInfo = readBuildInfo(BUILD_DIR);

export const SERVER_VERSION: string = RUNNING_BUILD.version;

export interface Config {
  port: number;
  token: string;
  /**
   * Addresses (the user's own email or UPN) that send_message may post to without the
   * confirmation window: only when the message goes to the signed-in user alone, which the
   * extension checks itself. Trimmed and lowercased; empty (the default) keeps the window for
   * every send.
   */
  autoSendTo: string[];
  /**
   * Whether this server looks for the native host on the hub socket, and whether the native host
   * (dist/hub.js) runs at all (#123, ADR 0001). On unless config.json says `"nativeHost": false`,
   * the way back to TCP only.
   */
  nativeHost: boolean;
  /**
   * Whether a server the launcher started checks npm for a newer release and installs it (#304,
   * ADR 0002 decision 4). On unless config.json says `"autoUpdate": false`.
   */
  autoUpdate: boolean;
}

export const CONFIG_DIR = process.env.TEAMS_MCP_HOME ?? join(homedir(), ".mcp-teams");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * `autoSendTo` from config.json: a list of email addresses, trimmed, lowercased and without
 * duplicates. Missing (or null) is an empty list. Anything else that isn't a list of addresses
 * is an error, so a mistyped allowlist is noticed rather than quietly ignored.
 */
export function parseAutoSendTo(value: unknown): string[] {
  if (value == null) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) throw new Error(`autoSendTo in ${CONFIG_FILE} must be a list of email addresses.`);
  const out: string[] = [];
  for (const v of list) {
    const address = typeof v === "string" ? v.trim().toLowerCase() : "";
    if (!EMAIL.test(address)) throw new Error(`autoSendTo in ${CONFIG_FILE}: ${JSON.stringify(v)} is not an email address.`);
    if (!out.includes(address)) out.push(address);
  }
  return out;
}

/** Loads ~/.mcp-teams/config.json, creating it (with a fresh pairing token) on first run. */
export function loadConfig(): Config {
  let stored: Partial<Config> = {};
  if (existsSync(CONFIG_FILE)) {
    stored = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  }
  if (!stored.token) {
    stored.token = randomBytes(24).toString("base64url");
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_FILE, JSON.stringify(stored, null, 2), { mode: 0o600 });
  }
  return {
    port: Number(process.env.TEAMS_MCP_PORT ?? stored.port ?? 47393),
    token: stored.token,
    autoSendTo: parseAutoSendTo(stored.autoSendTo),
    nativeHost: stored.nativeHost !== false,
    autoUpdate: stored.autoUpdate !== false,
  };
}

export const CONFIG_PATH = CONFIG_FILE;

/**
 * What the updater sets for `index.js selftest` (#304): a temporary home, port 0 and an unused hub
 * socket, so that the check can't reach the user's own, and no updates. Selftest never starts the
 * bridge; the port and the socket are there for a version without the command, which would.
 */
export const SELFTEST_ENV = ["TEAMS_MCP_HOME", "TEAMS_MCP_PORT", "TEAMS_MCP_HUB_SOCKET", "TEAMS_MCP_NO_UPDATE"] as const;
