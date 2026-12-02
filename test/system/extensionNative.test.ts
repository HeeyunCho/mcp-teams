// #123 (ADR 0001): the real extension worker (extension/background.js, under a fake chrome) and the
// real native host (dist/hub.js), joined as Chrome joins them: connectNative starts the host, and
// messages pass in Chrome's framing. Servers join the host over the hub socket. Runs the built
// file (`npm run build` first).
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOKEN } from "../helpers/bridgeHarness.js";
import { createFakeChrome, loadWorker, NativeWebSocket, openedSockets, stopWorkers, type FakeChrome } from "../helpers/fakeChrome.js";
import { chromeNativeHost, nativeHarness, REAL_HEARTBEAT } from "../helpers/nativeHost.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { until } from "../helpers/timing.js";

requireBuild(); // #305: says to build first when dist/ is missing

let h: Awaited<ReturnType<typeof nativeHarness>> | undefined;
let hosts: ReturnType<typeof chromeNativeHost> | undefined;
afterEach(async () => {
  stopWorkers();
  await hosts?.kill();
  await h?.cleanup();
  h = hosts = undefined;
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

/**
 * A worker whose pairing.json turns the native host on (pairingFile false: none, as a store install,
 * #217), connected through dist/hub.js. Its hosts
 * keep the real heartbeat (20 s): these tests don't check pings, and at the harness's 200 ms a host
 * busy for two of them on a loaded machine drops a connection the test still uses (#145, #149).
 */
async function nativeWorker(harness: NonNullable<typeof h>, { pairingFile = true }: { pairingFile?: boolean } = {}): Promise<FakeChrome> {
  hosts = chromeNativeHost(harness.home, harness.socket, REAL_HEARTBEAT);
  // Without pairing.json (a store install, #217), a TCP fallback must not reach a real mcp-teams
  // on the default port: port 1, where nothing listens.
  const fake = createFakeChrome({ nativeHost: hosts.attach, ...(pairingFile ? {} : { local: { port: 1 } }) });
  const worker = await loadWorker(fake);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url !== "chrome-extension://fake-extension-id/pairing.json" || !pairingFile) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ token: TOKEN, nativeHost: true }), { status: 200 });
    }),
  );
  worker.registerListeners();
  vi.stubGlobal("WebSocket", NativeWebSocket);
  for (const l of fake.chrome.runtime.onStartup.listeners) l();
  await vi.waitFor(async () => expect(await fake.pageMessage("popup.html", { type: "popup:status" })).toMatchObject({ state: "connected" }), { timeout: 8_000 });
  return fake;
}

describe("#123: the extension worker and the native host", { timeout: 30_000 }, () => {
  it("connect by native messaging; a server's calls reach the worker, one over 1 MB in chunks", async () => {
    h = await nativeHarness();
    const fake = await nativeWorker(h);
    expect(openedSockets).toEqual([]);
    const server = await h.server();
    await until(() => server.connected, 5_000, "the server sees the extension");
    expect(server.extension?.transport).toBe("native");
    await expect(server.call("status", {}, 5_000)).resolves.toEqual(expect.any(Object));
    const text = "Hallo Sam, 안녕하세요! ".repeat(80_000); // about 2 MB of UTF-8: the host splits it
    await expect(server.call("noSuchMethod", { text }, 10_000)).rejects.toThrow(/Unknown method noSuchMethod/);
    expect(fake.nativePorts).toHaveLength(1);
  });

  it("connect through a relaying host: the welcome proves the worker's own nonce", async () => {
    h = await nativeHarness();
    // Another browser's host serves; the worker's host relays to it. The serving host pings the
    // relayed connection, so it keeps the real heartbeat too (#149).
    await h.host({ browser: "Edge", instance: "profile-2", env: REAL_HEARTBEAT });
    await nativeWorker(h);
    const server = await h.server();
    await until(() => server.extensions.length === 2, 5_000, "both browsers");
    expect(server.extensions.map((e) => e.transport)).toEqual(["native", "native"]);
  });
});

describe("#217: a copy without pairing.json gets the pairing token from the real native host", { timeout: 30_000 }, () => {
  it("#217: served directly: the worker connects natively, keeps the token, and hub.log never holds it", async () => {
    h = await nativeHarness();
    const fake = await nativeWorker(h, { pairingFile: false });
    expect(fake.local.get("token")).toBe(TOKEN);
    expect(openedSockets).toEqual([]);
    const server = await h.server();
    await until(() => server.connected, 5_000, "the server sees the extension");
    await expect(server.call("status", {}, 5_000)).resolves.toEqual(expect.any(Object));
    expect(h.logText()).not.toContain(TOKEN);
    expect(JSON.stringify(await fake.pageMessage("popup.html", { type: "popup:status" }))).not.toContain(TOKEN);
  });

  it("#217: relayed: the relaying host hands the token over with the welcome it passes on", async () => {
    h = await nativeHarness();
    await h.host({ browser: "Edge", instance: "profile-2", env: REAL_HEARTBEAT });
    const fake = await nativeWorker(h, { pairingFile: false });
    expect(fake.local.get("token")).toBe(TOKEN);
    const server = await h.server();
    await until(() => server.extensions.length === 2, 5_000, "both browsers");
    expect(server.extensions.map((e) => e.transport)).toEqual(["native", "native"]);
    expect(h.logText()).not.toContain(TOKEN);
  });
});
