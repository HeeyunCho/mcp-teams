// #123 decision 11: get_version says when the Node the native host's launcher names no longer
// exists (nvm, fnm moved it), so the browser can't start the host: run setup again. Only with
// "nativeHost": true; off, get_version is as before. The tools against a scripted bridge, the
// registrations in a temporary home.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installNativeHost } from "../../src/nativehost.js";
import type { registerTools } from "../../src/tools.js";
import { TOKEN } from "../helpers/bridgeHarness.js";
import { getVersion } from "../helpers/getVersion.js";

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
      hint: `The native host starts ${node}, which no longer exists (moved by nvm or fnm?), so the browser can't start it and the extension uses the local port. Run \`npx mcp-teams setup\` again.`,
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
      hint: "The native host isn't registered with any browser, so the extension uses the local port. Run `npx mcp-teams setup` to register it.",
    });
  });
});
