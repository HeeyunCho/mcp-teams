// New for Teams (Outlook has no such test).
// #304: the background update, end to end. The built launch.cjs starts the repository as the
// current version; after initialize the server asks npm (a fake, see helpers/fakeNpmPreload.mjs),
// installs the newer "release" (a copy of the build under another version), selftests it for real,
// and switches the pointer. Every home is temporary; nothing reaches a registry.
import { cpSync, existsSync, readFileSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { LAUNCHER_FILE, LAUNCHER_FORMAT, packageDir, readPointer, writePointer } from "../../src/launch.cjs";
import { makeStore, removeTempDirs, seedRealVersion, tempDir } from "../helpers/launcherStore.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { until } from "../helpers/timing.js";

requireBuild(); // #305

const RELEASE = "999.0.0";
/** How long the check (5 s after initialize), the fake install and the real selftest may take. */
const UPDATE_MS = 90_000;

/**
 * The fake npm: `view` answers RELEASE; `install --prefix <p> mcp-teams@<v>` copies the built
 * package there as version <v>, with the repository's node_modules linked in. Calls go to calls.json.
 */
const FAKE_NPM = `
const { appendFileSync, cpSync, readFileSync, symlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "calls.json"), JSON.stringify(args) + "\\n");
if (args[0] === "view") { writeFileSync(join(__dirname, "view-cwd"), process.cwd()); console.log(JSON.stringify(${JSON.stringify(RELEASE)})); process.exit(0); }
const prefix = args[args.indexOf("--prefix") + 1];
const v = args.find((a) => a.startsWith("mcp-teams@")).slice("mcp-teams@".length);
const root = process.env.MT_FAKE_NPM_ROOT;
const dir = join(prefix, "node_modules", "mcp-teams");
for (const entry of ["package.json", "dist", "extension", "skills"]) cpSync(join(root, entry), join(dir, entry), { recursive: true });
for (const file of ["package.json", join("dist", "build.json")]) {
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: v }));
}
symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
`;

let clients: Client[] = [];
let links: string[] = [];
afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
  clients = [];
  // The links into the repository first: each link itself, never what it points to.
  for (const link of links.splice(0)) {
    if (!existsSync(link)) continue;
    if (process.platform === "win32") rmdirSync(link);
    else unlinkSync(link);
  }
  removeTempDirs();
});

function setup() {
  const home = makeStore();
  const running = seedRealVersion(home);
  writePointer(home, { format: LAUNCHER_FORMAT, version: running, previous: null });
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: "tok", port: 0, nativeHost: false }));
  const npm = tempDir("mt-npm-");
  writeFileSync(join(npm, "npm-cli.cjs"), FAKE_NPM);
  writeFileSync(join(npm, "calls.json"), "");
  links.push(join(packageDir(home, RELEASE), "node_modules"), join(packageDir(home, `${RELEASE}.tmp`), "node_modules"));
  const { npm_command: _, TEAMS_MCP_NO_UPDATE: __, TEAMS_MCP_LAUNCHED: ___, ...inherited } = process.env;
  const env = {
    ...inherited,
    TEAMS_MCP_HOME: home,
    TEAMS_MCP_HUB_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\${home.replace(/[^A-Za-z0-9]/g, "-")}` : join(home, "hub.sock"),
    MT_FAKE_NPM: join(npm, "npm-cli.cjs"),
    MT_FAKE_NPM_ROOT: resolve("."),
    // Should the fake ever be bypassed, the real npm has nowhere to go.
    npm_config_registry: "http://127.0.0.1:9/",
  } as Record<string, string>;
  const calls = () => readFileSync(join(npm, "calls.json"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
    // Where an AI app starts a server: a project with its own registry, which the check must not read.
  const project = tempDir("mt-project-");
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(project, ".npmrc"), "registry=http://project.invalid/\n");
  const viewCwd = () => readFileSync(join(npm, "view-cwd"), "utf8");
  return { home, running, env, calls, project, viewCwd };
}

async function connect(launcher: string, env: Record<string, string>, cwd?: string) {
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  const preload = pathToFileURL(resolve("test/helpers/fakeNpmPreload.mjs")).href;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", preload, launcher], env, cwd, stderr: "ignore" }), { timeout: 30_000 });
  return client;
}

const version = async (client: Client) => {
  const r = (await client.callTool({ name: "get_version", arguments: {} })) as { content: { text: string }[] };
  return JSON.parse(r.content[0].text);
};

describe("#304: the background update", { timeout: 150_000 }, () => {
  it("#304: a launcher-started server installs a newer release, which the next start runs", async () => {
    const { home, running, env, calls, project, viewCwd } = setup();
    const client = await connect(resolve("dist/launch.cjs"), env, project);
    expect((await version(client)).updates).toBe("on");
    await until(() => readPointer(home)?.version === RELEASE, UPDATE_MS, "the pointer to name the release");
    expect(readPointer(home)?.previous).toBe(running);
    expect(calls().map((c) => c[0])).toEqual(["view", "install"]);
    expect(viewCwd()).toBe(realpathSync(home));
    expect(calls()[1]).toEqual(["install", "--prefix", join(home, "versions", `${RELEASE}.tmp`), `mcp-teams@${RELEASE}`, "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"]);
    expect(existsSync(join(home, "versions", `${RELEASE}.tmp`))).toBe(false);
    // Neither the check nor the selftest made an extension folder (ADR 0002 decision 7).
    expect(existsSync(join(home, "extension"))).toBe(false);
    // The running server keeps its version; the launcher the release brought starts the new one.
    expect((await version(client)).server).toBe(running);
    expect(statSync(join(home, LAUNCHER_FILE)).isFile()).toBe(true);
    const next = await connect(join(home, LAUNCHER_FILE), { ...env, TEAMS_MCP_NO_UPDATE: "1" });
    expect(next.getServerVersion()?.version).toBe(RELEASE);
    expect((await version(next)).updates).toBe("TEAMS_MCP_NO_UPDATE");
  });
});
