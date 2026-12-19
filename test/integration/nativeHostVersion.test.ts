// #123 decision 11: get_version says when the Node the native host's launcher names no longer
// exists (nvm, fnm moved it), so the browser can't start the host: run setup again. Only with
// "nativeHost": true; off, get_version is as before. The tools against a scripted bridge, the
// registrations in a temporary home.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BRIDGE_OPTIONS, ExtensionBridge } from "../../src/bridge.js";
import { installNativeHost } from "../../src/nativehost.js";
import type { registerTools } from "../../src/tools.js";
import { FAST, fakeExtension, TOKEN } from "../helpers/bridgeHarness.js";
import { getVersion } from "../helpers/getVersion.js";
import { until } from "../helpers/timing.js";

let home: string;
let hub: string;
// The macOS layout on every host: it reads back the same anywhere (a .bat's paths need Windows).
const where = () => ({ home, platform: "darwin" as const });
const CHROME = ["Library", "Application Support", "Google", "Chrome"];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mcp-teams-hostversion-"));
  hub = join(home, "mcp-teams", "dist", "hub.js");
  mkdirSync(join(hub, ".."), { recursive: true });
  writeFileSync(hub, "// hub");
  mkdirSync(join(home, ...CHROME), { recursive: true });
});

afterEach(async () => {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const bridge = {
  connected: false,
  extension: null,
  extensions: [],
  listenError: null,
  role: "hub",
  port: 0,
  hubVersion: null,
  call: () => Promise.reject(new Error("No Teams tab is open.")),
} as unknown as Parameters<typeof registerTools>[1];

const version = (nativeHost: boolean, read: Parameters<typeof installNativeHost>[0] = where()) => getVersion(bridge, { port: 0, token: TOKEN, nativeHost }, { nativeHost: read });

const fakeNode = () => {
  const node = join(home, "nvm", "v20", "bin", "node");
  mkdirSync(join(node, ".."), { recursive: true });
  writeFileSync(node, "");
  return node;
};

describe("#123: get_version and the native host's registration", () => {
  it("#123: nativeHost off: no nativeHost field, whatever is registered", async () => {
    const node = fakeNode();
    installNativeHost({ ...where(), node, hubScript: hub });
    rmSync(node);
    expect(await version(false)).not.toHaveProperty("nativeHost");
  });

  it("#123: on, registered with a Node that is there: which browsers, and nothing to do", async () => {
    installNativeHost({ ...where(), node: fakeNode(), hubScript: hub });
    expect((await version(true)).nativeHost).toEqual({ registered: ["Chrome"] });
  });

  it("#123: on, the Node is gone: names it and says to run setup again", async () => {
    const node = fakeNode();
    installNativeHost({ ...where(), node, hubScript: hub });
    rmSync(node);
    expect((await version(true)).nativeHost).toEqual({
      registered: ["Chrome"],
      nodeMissing: [node],
      hint: `The native host starts ${node}, which no longer exists (moved by nvm or fnm?), so the browser can't start it and the extension uses the local port. Run \`npx -y mcp-teams@latest setup\` again.`,
    });
  });

  // #180: on Windows the HKCU keys are read through reg.exe without blocking the hub's event loop,
  // so the read answers later; get_version waits for it and reports the same.
  it("#180: on, Windows: waits for a registry read that answers later", async () => {
    const env = { USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") };
    mkdirSync(join(home, "AppData", "Local", "Google", "Chrome", "User Data"), { recursive: true });
    const keys = new Map<string, string>();
    const reg = (args: string[]) => void (args[0] === "add" && keys.set(args[1], args[6]));
    installNativeHost({ home, platform: "win32", env, node: fakeNode(), hubScript: hub, reg });
    mkdirSync(join(home, "AppData", "Local", "Microsoft", "Edge", "User Data"), { recursive: true }); // after setup: no key
    const regQuery = (key: string) => new Promise<string | null>((resolve) => setTimeout(() => resolve(keys.get(key) ?? null), 20));
    expect((await version(true, { home, platform: "win32", env, regQuery })).nativeHost).toMatchObject({ registered: ["Chrome"], keyMissing: ["Edge"] });
  });

  it("#123: on, registered nowhere: says setup registers it", async () => {
    expect((await version(true)).nativeHost).toEqual({
      registered: [],
      hint: "The native host isn't registered with any browser, so the extension uses the local port. Run `npx -y mcp-teams@latest setup` to register it.",
    });
  });
});

// #195: with no extension connected, `transport` says so ("none") rather than null, and
// configuredTransport says which one the config asks for, so "not connected" can be told apart
// from "connected by an unknown transport".
describe("#195: get_version's transport with no extension connected", () => {
  it("#195: nativeHost off: transport none, configured websocket", async () => {
    const v = await version(false);
    expect([v.transport, v.configuredTransport]).toEqual(["none", "websocket"]);
  });

  it("#195: nativeHost on: transport none, configured native", async () => {
    const v = await version(true);
    expect([v.transport, v.configuredTransport]).toEqual(["none", "native"]);
  });
});

// #195 (#123 decision 9): the native host refuses an extension on its TCP port (4403); until now
// only hub.log said so. A server of the host shows the last refusal and how many there were in
// get_version's native-host report. In-process: the host's bridge on a hub socket, a server joined
// to it there, a fake extension on the host's TCP port.
describe("#195: get_version reports the native host refusing an extension on the TCP port", () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  });

  const tempSocket = () => {
    const dir = mkdtempSync(join(tmpdir(), "mt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "hub.sock");
  };
  const started = async (b: ExtensionBridge) => (cleanups.push(() => b.close()), await b.start(), b);

  it("#195: none before a refusal; then the count and the last one's time, on a server joined on the hub socket and on the host's TCP port", async () => {
    const path = tempSocket();
    const host = await started(new ExtensionBridge(0, TOKEN, "1.0.0", { ...FAST, hostSocket: path, features: ["native"], socketNeedsProof: false }));
    await until(() => host.port > 0, 3_000, "the host's TCP listener");
    // The production join timeout, not FAST's 500 ms: a socket join with the token proof must finish
    // before the hubIsHost assertion; 500 ms is thin for it under heavy CPU load (seen with 48 busy loops, not on CI).
    const server = await started(new ExtensionBridge(host.port, TOKEN, "1.0.0", { ...FAST, hubSocket: path, joinTimeoutMs: DEFAULT_BRIDGE_OPTIONS.joinTimeoutMs }));
    expect(server.hubIsHost).toBe(true);
    const nativeOn = (b: ExtensionBridge) => getVersion(b, { port: b.port, token: TOKEN, nativeHost: true }, { nativeHost: where() });
    expect((await nativeOn(server)).nativeHost).not.toHaveProperty("refusedOnPort");

    const before = Date.now();
    await expect(fakeExtension(host.port, { reconnect: false })).rejects.toThrow(/extension refused \(4403\)/);
    await expect(fakeExtension(host.port, { reconnect: false })).rejects.toThrow(/extension refused \(4403\)/);
    await until(() => server.refusedOnPort?.count === 2, 3_000, "the server hearing of both refusals");
    const { nativeHost } = await nativeOn(server);
    expect(nativeHost.refusedOnPort).toEqual({ count: 2, last: expect.any(String), hint: expect.stringMatching(/native messaging/) });
    expect(Date.parse(nativeHost.refusedOnPort.last)).toBeGreaterThanOrEqual(before - 1_000);
    expect(Date.parse(nativeHost.refusedOnPort.last)).toBeLessThanOrEqual(Date.now());

    // A server that joins later (here: one from before the host, on its TCP port) hears of them in its peer-welcome.
    const late = await started(new ExtensionBridge(host.port, TOKEN, "1.0.0", FAST));
    expect(late.role).toBe("peer");
    expect((await nativeOn(late)).nativeHost.refusedOnPort).toMatchObject({ count: 2, last: nativeHost.refusedOnPort.last });
  });
});
