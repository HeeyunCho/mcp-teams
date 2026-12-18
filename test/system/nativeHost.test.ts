// #123 (ADR 0001): the native host (dist/hub.js) as Chrome starts it, with a fake extension on its
// stdin/stdout (Chrome's 4-byte framing) and servers joining it over the hub socket. Runs the
// built file, so it lives with the system tests (`npm run build` first).
// Ported from mcp-newoutlook test/system/nativehost.test.ts (commit c18139c).
import { statSync } from "node:fs";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BRIDGE_OPTIONS, NOT_SENT, PRE_WELCOME_MAX_BYTES, proof, socketTransport, type BridgeSocket } from "../../src/bridge.js";
import { SERVER_VERSION } from "../../src/config.js";
import { SIDELOADED_ORIGIN, trustedOrigins } from "../../src/extension.js";
import { fakeExtension, TOKEN } from "../helpers/bridgeHarness.js";
import { getVersion } from "../helpers/getVersion.js";
import { copyBuild, nativeHarness, REAL_HEARTBEAT } from "../helpers/nativeHost.js";
import { keyedProfile } from "../helpers/profile.js";
import { requireBuild } from "../helpers/requireBuild.js";
import { stall, until } from "../helpers/timing.js";

requireBuild(); // #305: says to build first when dist/ is missing

let h: Awaited<ReturnType<typeof nativeHarness>> | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const unixOnly = it.skipIf(process.platform === "win32");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("#123: the native host", { timeout: 30_000 }, () => {
  it("#123: answers the extension's hello with welcome, declaring native, and pings it", async () => {
    h = await nativeHarness();
    const ext = await h.host();
    expect(ext.welcome).toMatchObject({ type: "welcome", serverVersion: SERVER_VERSION, capabilities: { features: expect.arrayContaining(["native"]) } });
    // The extension's heartbeat watchdog still gets pings on the native port.
    await until(() => ext.received.some((m) => m.type === "ping"), 3_000, "a ping");
  });

  // #210: a refused host never sends a welcome, so no wait for one (host()'s 8 s wait gives up
  // when a loaded Mac takes that long to start the host's node process, as in #250).
  // ext.exited is bounded by the test's timeout. The same goes for the nativeHost-off test below.
  it("#123: refuses a caller other than our extension, before reading anything", async () => {
    h = await nativeHarness();
    const ext = await h.host({ origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/" }, false);
    expect(await ext.exited).not.toBe(0);
    expect(ext.received).toEqual([]);
    expect(h.logText()).toMatch(/ refused reason=unknown caller origin/);
  });

  it("#216: serves every trusted extension id (sideload and web store ids), and records which one connected", async () => {
    for (const trusted of trustedOrigins()) {
      h = await nativeHarness();
      // As Chrome passes it on Windows: the origin with its slash, then --parent-window.
      const ext = await h.host({ origin: `${trusted}/`, args: ["--parent-window=0"] });
      expect(ext.welcome).toMatchObject({ type: "welcome" });
      const server = await h.server();
      await until(() => server.connected, 5_000, "the peer seeing the extension");
      expect(server.extensions.map((e) => e.origin)).toEqual([trusted]);
      await h.cleanup();
      h = undefined;
    }
  });

  // #250: one test per origin, so each host start has the whole budget, and no wait for a welcome
  // the refused host never sends: host()'s 8 s welcome-or-exit wait gave up when a loaded Mac took
  // that long to start the host's node process. ext.exited is bounded by the test's timeout.
  it.each([
    ["an id that isn't trusted", "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/"],
    ["one that only starts like a trusted one", `${SIDELOADED_ORIGIN}x/`],
    ["a trusted one in capitals", `${SIDELOADED_ORIGIN.toUpperCase()}/`],
  ])("#216: still refuses %s", async (_, origin) => {
    h = await nativeHarness();
    const ext = await h.host({ origin }, false);
    expect(await ext.exited).not.toBe(0);
    expect(ext.received).toEqual([]);
    expect(h.logText()).toMatch(/ refused reason=unknown caller origin/);
  });

  it("#123: with nativeHost off in config.json it does nothing and exits, so the extension stays on TCP", async () => {
    h = await nativeHarness(undefined, { nativeHost: false });
    const ext = await h.host({}, false);
    expect(await ext.exited).not.toBe(0);
    expect(ext.received).toEqual([]);
    expect(h.logText()).toMatch(/ disabled reason=nativeHost is off/);
  });

  it("#123: a server joins it on the hub socket and its calls are answered; it also holds a TCP port, for peers only", async () => {
    h = await nativeHarness();
    await h.host({ env: REAL_HEARTBEAT, handle: (req) => ({ chats: [{ id: "19:alex-doe@contoso.example" }], method: req.method }) });
    // These two servers must finish a whole connect/challenge/peer-hello/peer-welcome join before the
    // role assertions below, so they keep the production join window, not the harness's 500 ms (it
    // flaked once on windows-latest, CI run 50319259194).
    const server = await h.server(undefined, { joinTimeoutMs: DEFAULT_BRIDGE_OPTIONS.joinTimeoutMs });
    expect(server.role).toBe("peer");
    expect(server.hubIsHost).toBe(true);
    await until(() => server.connected);
    await expect(server.call("listChats", {}, 3_000)).resolves.toEqual({ chats: [{ id: "19:alex-doe@contoso.example" }], method: "listChats" });
    const port = await h.hostPort();
    // An extension there is refused (decision 9); a server from before the host joins there as a peer.
    await expect(fakeExtension(port, { reconnect: false })).rejects.toThrow(/extension refused \(4403\)/);
    const old = await h.server("0.3.52", { hubSocket: undefined, joinTimeoutMs: DEFAULT_BRIDGE_OPTIONS.joinTimeoutMs }, port);
    expect(old.role).toBe("peer");
    await expect(old.call("listChats", {}, 3_000)).resolves.toMatchObject({ method: "listChats" });
    expect(h.logText()).toMatch(/ refused reason=extension on the TCP port/);
  });

  it("#123: a call the AI client cancels is cancelled at the extension", async () => {
    h = await nativeHarness();
    const ext = await h.host({ env: REAL_HEARTBEAT, silentFor: ["searchMessages"] });
    const server = await h.server();
    await until(() => server.connected);
    const abort = new AbortController();
    const call = server.call("searchMessages", { query: "offer" }, 10_000, abort.signal);
    await until(() => ext.requests().some((r) => r.method === "searchMessages"), 3_000, "the request");
    abort.abort();
    await expect(call).rejects.toThrow(/Cancelled/);
    const id = ext.requests().find((r) => r.method === "searchMessages")!.id;
    await until(() => ext.received.some((m) => m.type === "cancel" && m.id === id), 3_000, "the cancel");
  });

  it("#123: a request over 1 MB reaches the extension in chunks of at most 512 KB, every frame under 1 MB", async () => {
    h = await nativeHarness();
    const ext = await h.host({ env: REAL_HEARTBEAT, handle: (req) => ({ size: req.params.text.length }) });
    const server = await h.server();
    await until(() => server.connected);
    const text = "Hallo Sam, 안녕하세요! ".repeat(80_000); // about 2 MB of UTF-8
    await expect(server.call("requestSend", { chatId: "19:sam-roe@contoso.example", text }, 10_000)).resolves.toEqual({ size: text.length });
    expect(ext.chunks.length).toBeGreaterThanOrEqual(4);
    for (const c of ext.chunks) expect(Buffer.byteLength(c.data)).toBeLessThanOrEqual(512 * 1024);
    for (const n of ext.frameSizes) expect(n).toBeLessThanOrEqual(1024 * 1024);
    expect(ext.requests().find((r) => r.method === "requestSend")!.params.text).toBe(text);
  });

  it("#123 decision 5: keeps serving for the linger time after the extension disconnects, then exits; its servers fall back to TCP", async () => {
    h = await nativeHarness();
    const ext = await h.host({ lingerMs: 1_500, env: REAL_HEARTBEAT });
    const server = await h.server();
    await until(() => server.connected);
    ext.disconnect();
    const gone = Date.now();
    await until(() => !server.connected, 3_000, "the extension gone");
    await sleep(600);
    // Still there: an extension reconnecting now keeps the servers where they are.
    expect(ext.exitCode).toBeUndefined();
    expect(server.hubIsHost).toBe(true);
    expect(await ext.exited).toBe(0);
    expect(Date.now() - gone).toBeGreaterThanOrEqual(1_400);
    await until(() => server.role === "hub" && !server.hubIsHost, 5_000, "the server as the TCP hub");
    expect(h.logText()).toMatch(/ exit reason=no extension lingerMs=1500/);
    if (process.platform !== "win32") expect(h.socketExists()).toBe(false);
  });

  it("#123 decision 5: an extension that reconnects within the linger (a new host, relaying) keeps the host serving", async () => {
    h = await nativeHarness();
    // Long enough for a second node process to start well within it, on a busy machine too.
    const lingerMs = 5_000;
    // Two hosts and a relay for about 6 s, and no pings needed (#149).
    const first = await h.host({ lingerMs, env: REAL_HEARTBEAT });
    const server = await h.server();
    await until(() => server.connected);
    first.disconnect();
    const gone = Date.now();
    await until(() => !server.connected, 3_000, "the extension gone");
    const again = await h.host({ lingerMs, env: REAL_HEARTBEAT, handle: () => ({ via: "relay" }) });
    expect(again.welcome?.capabilities.features).toContain("native");
    // It came in as a relaying host, within the first one's linger.
    expect(h.logText()).toMatch(new RegExp(` pid=${again.child.pid} relay version=`));
    expect(Date.now() - gone).toBeLessThan(lingerMs);
    await sleep(gone + lingerMs + 800 - Date.now()); // past the first host's linger
    expect(first.exitCode).toBeUndefined();
    expect(server.hubIsHost).toBe(true);
    await expect(server.call("listChats", {}, 3_000)).resolves.toEqual({ via: "relay" });
  });

  it("#123: a second host (another browser) relays its extension to the first, which serves both", async () => {
    h = await nativeHarness();
    await h.host({ browser: "Chrome", instance: "profile-1", env: REAL_HEARTBEAT, handle: (r) => (r.method === "status" ? { teamsTabs: 0 } : { from: "chrome" }) });
    const edge = await h.host({
      browser: "Edge",
      env: REAL_HEARTBEAT,
      instance: "profile-2",
      handle: (r) => (r.method === "status" ? { teamsTabs: 1, sessions: [{ sessionCaptured: true }] } : { from: "edge" }),
    });
    // The welcome came from the first host, through the relay (proven on a Windows pipe).
    expect(edge.welcome.capabilities.features).toContain("native");
    const server = await h.server();
    await until(() => server.extensions.length === 2, 3_000, "both browsers");
    expect(server.extensions.map((e) => e.browser).sort()).toEqual(["Chrome", "Edge"]);
    // Teams is signed in in Edge, so calls go there, through the relay.
    await expect(server.call("readMessages", {}, 3_000)).resolves.toEqual({ from: "edge" });
    expect(edge.requests().some((r) => r.method === "readMessages")).toBe(true);
  });

  it("#123: the welcome proves the extension's own nonce, served directly and relayed (the relay keeps the extension's nonce)", async () => {
    h = await nativeHarness();
    const chrome = await h.host({ browser: "Chrome", instance: "profile-1", nonce: "chrome-nonce", env: REAL_HEARTBEAT });
    expect(chrome.welcome.proof).toBe(proof(TOKEN, "server", "chrome-nonce"));
    const edge = await h.host({ browser: "Edge", instance: "profile-2", nonce: "edge-nonce", env: REAL_HEARTBEAT });
    expect(h.logText()).toMatch(new RegExp(` pid=${edge.child.pid} relay version=`));
    expect(edge.welcome.proof).toBe(proof(TOKEN, "server", "edge-nonce"));
  });

  it("#123: get_version on a server of the host says the extension came by native messaging, served directly and relayed", async () => {
    h = await nativeHarness();
    await h.host({ browser: "Chrome", instance: "profile-1", env: REAL_HEARTBEAT });
    const server = await h.server();
    await until(() => server.connected);
    expect((await getVersion(server)).transport).toBe("native");
    await h.host({ browser: "Edge", instance: "profile-2", env: REAL_HEARTBEAT });
    await until(() => server.extensions.length === 2, 3_000, "both browsers");
    expect(server.extensions.map((e) => e.transport)).toEqual(["native", "native"]);
  });

  it("#123: when the serving host goes away, the relaying host takes over the hub socket", async () => {
    h = await nativeHarness();
    // The kill closes the hub socket, which the relaying host and the server see at once: the
    // takeover needs no pings (#149).
    const chrome = await h.host({ browser: "Chrome", instance: "profile-1", env: REAL_HEARTBEAT });
    const edge = await h.host({ browser: "Edge", instance: "profile-2", env: REAL_HEARTBEAT, handle: () => ({ from: "edge" }) });
    const server = await h.server();
    await until(() => server.extensions.length === 2, 3_000, "both browsers");
    await chrome.kill(); // a crash: on macOS and Linux the socket file stays behind
    await until(() => server.connected && server.extensions.length === 1 && server.extension?.browser === "Edge", 8_000, "the server on the new host");
    expect(server.hubIsHost).toBe(true);
    await expect(server.call("readMessages", {}, 3_000)).resolves.toEqual({ from: "edge" });
    expect(edge.exitCode).toBeUndefined();
    // #149: the relaying host logged its relay closing, with the code, before it took over.
    expect(h.logText()).toMatch(new RegExp(` pid=${edge.child.pid} relay-closed code=\\d+\n(.*\n)*.* pid=${edge.child.pid} host version=`));
  });

  it("#288: a server on the hub socket and a relaying host take 300 KB from the serving host once welcomed", async () => {
    h = await nativeHarness();
    const pad = "x".repeat(300 * 1024);
    await h.host({ browser: "Chrome", instance: "profile-1", env: REAL_HEARTBEAT, handle: (r) => (r.method === "status" ? { teamsTabs: 0 } : { from: "chrome" }) });
    // Teams is signed in in Edge, so the call goes there: from the serving host through the relay.
    const edge = await h.host({
      browser: "Edge",
      instance: "profile-2",
      env: REAL_HEARTBEAT,
      handle: (r) => (r.method === "status" ? { teamsTabs: 1, sessions: [{ sessionCaptured: true }] } : { got: r.params.pad.length, text: pad }),
    });
    expect(h.logText()).toMatch(new RegExp(` pid=${edge.child.pid} relay version=`));
    const server = await h.server();
    expect(server.hubIsHost).toBe(true);
    await until(() => server.extensions.length === 2, 3_000, "both browsers");
    // 300 KB from the serving host to the relaying host (the request), and to the server (the answer).
    await expect(server.call("readMessages", { pad }, 10_000)).resolves.toEqual({ got: pad.length, text: pad });
  });

  it("#253: a relaying host passes its extension's profile on, and names it again to the hub it moves to", async () => {
    h = await nativeHarness();
    const PROFILE = keyedProfile(TOKEN, "00000000-0000-4000-8000-000000000001");
    const chrome = await h.host({ browser: "Chrome", instance: "profile-1", env: REAL_HEARTBEAT });
    const edge = await h.host({ browser: "Edge", instance: "profile-2", env: REAL_HEARTBEAT });
    const server = await h.server();
    await until(() => server.extensions.length === 2, 3_000, "both browsers");
    // Edge's copy saw its Teams account after its welcome.
    edge.send({ type: "profile", profile: PROFILE });
    await until(() => server.extensions.find((e) => e.browser === "Edge")?.profile === PROFILE, 3_000, "Edge's profile, relayed");
    await chrome.kill();
    await until(() => server.connected && server.extensions.length === 1 && server.extension?.browser === "Edge", 8_000, "the server on the new host");
    // The new hub got the hello again (sent before the profile was known) and the profile after it.
    await until(() => server.extension?.profile === PROFILE, 3_000, "Edge's profile on the new hub");
  });

  // Another local user can create the Windows pipe while no host runs; the next host then relays to it.
  const squatters: Record<string, (hello: any) => object[]> = {
    "sends a request at once, with no welcome": () => [{ type: "request", id: "r1", method: "requestSend", params: { chatId: "19:x", text: "posted by a squatter" } }],
    "welcomes without a proof": () => [{ type: "welcome", serverVersion: "9.9.9" }, { type: "request", id: "r2", method: "readMessages", params: {} }],
    "welcomes with a wrong proof": (hello) => [
      { type: "welcome", serverVersion: "9.9.9", proof: proof("not-the-token", "server:socket", String(hello.nonce)) },
      { type: "request", id: "r3", method: "readMessages", params: {} },
    ],
    "welcomes with a proof made for the TCP port": (hello) => [
      { type: "welcome", serverVersion: "9.9.9", proof: proof(TOKEN, "server", String(hello.nonce)) },
      { type: "request", id: "r4", method: "readMessages", params: {} },
    ],
  };
  for (const [what, answer] of Object.entries(squatters)) {
    it(`#123: a relaying host checks the pipe holder is the serving host: one that ${what} gets nothing through, and the host exits`, async () => {
      h = await nativeHarness();
      const hellos: any[] = [];
      const squatter = await socketTransport({ path: h.socket, maxMessageBytes: 1 << 20 }).listen({
        connection: (conn) => {
          conn.send(JSON.stringify({ type: "challenge", nonce: "squat" }));
          conn.on("message", (raw: Buffer) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type !== "hello") return;
            hellos.push(msg);
            for (const m of answer(msg)) conn.send(JSON.stringify(m));
          });
        },
        error: () => {},
      });
      try {
        const ext = await h.host({}, false);
        expect(await ext.exited).toBe(1);
        expect(hellos).toHaveLength(1);
        // It asked the holder to prove itself ...
        expect(typeof hellos[0].nonce).toBe("string");
        // ... and passed nothing of the holder's to the extension.
        expect(ext.received.filter((m) => m.type === "request" || m.type === "welcome")).toEqual([]);
        expect(h.logText()).toMatch(/ exit reason=the hub socket's holder failed its proof/);
      } finally {
        await squatter.close();
      }
    });
  }

  /**
   * A holder of the hub socket that does what `onConnection` says and records what it got. It takes
   * at most PRE_WELCOME_MAX_BYTES from a connection until `onConnection` calls its `welcomed`, then
   * `maxMessageBytes`, as a serving host does.
   */
  const squatOn = async (socket: string, onConnection: (conn: BridgeSocket, got: any[], welcomed: () => void) => void, maxMessageBytes = 1 << 20) => {
    const got: any[] = [];
    const listener = await socketTransport({ path: socket, maxMessageBytes }).listen({
      connection: (conn, from) => {
        conn.on("message", (raw: Buffer) => got.push(JSON.parse(raw.toString())));
        onConnection(conn, got, () => void from.welcomed?.());
      },
      error: () => {},
    });
    return { got, close: () => listener.close() };
  };
  // Short for the test; the host uses the serving host's authTimeoutMs (5 s) otherwise. The tests
  // that shorten it run the real heartbeat (#210): only the deadline is short.
  const AUTH_MS = 600;

  it("#123: a relaying host whose hub socket holder never sends a challenge exits within the auth timeout", async () => {
    h = await nativeHarness();
    const squatter = await squatOn(h.socket, () => {});
    try {
      const ext = await h.host({ env: { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: String(AUTH_MS) } }, false);
      const started = Date.now();
      expect(await ext.exited).toBe(1);
      expect(Date.now() - started).toBeLessThan(AUTH_MS + 4_000); // the deadline, plus a node start on a busy machine
      expect(ext.received).toEqual([]);
      expect(squatter.got).toEqual([]);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder sent no challenge in time/);
    } finally {
      await squatter.close();
    }
  });

  it("#123: a relaying host whose hub socket holder sends a challenge, then no welcome, exits within the auth timeout", async () => {
    h = await nativeHarness();
    const squatter = await squatOn(h.socket, (conn) => conn.send(JSON.stringify({ type: "challenge", nonce: "squat" })));
    try {
      const ext = await h.host({ env: { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: String(AUTH_MS) } }, false);
      // The hello reached the holder (with this host's nonce): the deadline runs from then.
      await until(() => squatter.got.some((m) => m.type === "hello"), 8_000, "the relayed hello");
      const helloAt = Date.now();
      expect(await ext.exited).toBe(1);
      expect(Date.now() - helloAt).toBeLessThan(AUTH_MS + 1_500);
      expect(ext.received).toEqual([]);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder sent no proven welcome in time/);
    } finally {
      await squatter.close();
    }
  });

  it("#123: a relaying host whose holder challenges before the extension's hello, then goes quiet, still exits within the auth timeout", async () => {
    h = await nativeHarness();
    let challengedAt = 0;
    const squatter = await squatOn(h.socket, (conn) => {
      conn.send(JSON.stringify({ type: "challenge", nonce: "squat" }));
      challengedAt = Date.now();
    });
    try {
      // The extension holds its hello back: the challenge comes first, and nothing follows.
      const ext = await h.host({ noHello: true, env: { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: String(AUTH_MS) } }, false);
      expect(await ext.exited).toBe(1);
      expect(challengedAt).toBeGreaterThan(0);
      // From the challenge: not sooner (the deadline starts there), and not much later.
      expect(Date.now() - challengedAt).toBeGreaterThanOrEqual(AUTH_MS - 50);
      expect(Date.now() - challengedAt).toBeLessThan(AUTH_MS + 1_500);
      expect(ext.received).toEqual([]);
      expect(squatter.got).toEqual([]);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder sent no proven welcome in time/);
    } finally {
      await squatter.close();
    }
  });

  it("#123: a hello that comes after the holder's challenge restarts the relay's deadline from the hello", async () => {
    h = await nativeHarness();
    // Longer here, so the restart is easy to tell from a deadline still running from the challenge.
    const AUTH = 1_500;
    let challengedAt = 0;
    const squatter = await squatOn(h.socket, (conn) => {
      conn.send(JSON.stringify({ type: "challenge", nonce: "squat" }));
      challengedAt = Date.now();
    });
    try {
      const ext = await h.host({ noHello: true, env: { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: String(AUTH) } }, false);
      await until(() => challengedAt > 0, 8_000, "the holder's challenge");
      // A third of the deadline after the challenge, the extension's hello comes.
      await sleep(AUTH / 3 - (Date.now() - challengedAt));
      ext.send({ type: "hello", version: SERVER_VERSION, browser: "Chrome", instance: "late", capabilities: { maxMessageBytes: 256 * 1024 * 1024, features: [] } });
      await until(() => squatter.got.some((m) => m.type === "hello"), 5_000, "the relayed hello");
      const helloAt = Date.now();
      expect(await ext.exited).toBe(1);
      // A deadline still running from the challenge would end about AUTH / 3 sooner.
      expect(Date.now() - helloAt).toBeGreaterThanOrEqual(AUTH - 250);
      expect(Date.now() - helloAt).toBeLessThan(AUTH + 1_500);
      expect(ext.received).toEqual([]);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder sent no proven welcome in time/);
    } finally {
      await squatter.close();
    }
  });

  it("#123: once the serving host has proved itself, the relay's deadline is off: calls go through long after it", async () => {
    h = await nativeHarness();
    const { logText } = h;
    /** A failure message with hub.log, which names the deadline when it ends the relay (its exit reason). */
    const withLog = (what: string) => `${what}; hub.log:\n${logText()}`;
    // Only the deadline is short. The serving host's heartbeats keep their real period (#145): at
    // the harness's 200 ms, a relaying host busy for two of them on a loaded machine has its relayed
    // connection cut, and the call in flight fails with "Browser extension disconnected" as if the
    // deadline had ended the relay (a session cut the same way fails with "hub restarted", and its
    // own watchdog with "hub stopped responding"). hub.log shows no line for such a cut. h.server()
    // still runs at FAST, but as a peer its watchdog follows the hub's declared heartbeat (20 s).
    const env = { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: String(AUTH_MS) };
    await h.host({ env, browser: "Chrome", instance: "profile-1", handle: (r) => (r.method === "status" ? { teamsTabs: 0 } : { from: "chrome" }) });
    const edge = await h.host({ env, browser: "Edge", instance: "profile-2", handle: (r) => (r.method === "status" ? { teamsTabs: 1, sessions: [{ sessionCaptured: true }] } : { from: "edge" }) });
    expect(edge.welcome?.capabilities.features).toContain("native");
    const t0 = Date.now();
    const server = await h.server();
    await until(() => server.extensions.length === 2, 3_000, "both browsers");
    // Well past the deadline (more than three of them) ...
    await until(() => Date.now() > t0 + 2_000, 5_000, "two seconds after the welcome");
    // ... the relaying host still runs and passes calls both ways.
    expect(edge.exitCode, withLog("the relaying host exited")).toBeUndefined();
    const call = server.call("readMessages", {}, 3_000);
    // This whole test process (the session and both fake extensions, not the relaying host) blocks
    // for longer than AUTH_MS while the call is on its way through the relay, as on a busy machine:
    // a deadline that restarted with relayed traffic would end the relay here. At the harness's
    // 200 ms pings this also got the session dropped (#145).
    stall(AUTH_MS + 400);
    // A failed call becomes its message with hub.log, so toEqual shows why it failed.
    expect(await call.catch((err: Error) => withLog(`failed: ${err.message}`))).toEqual({ from: "edge" });
    expect(edge.requests().some((r) => r.method === "readMessages")).toBe(true);
  });

  it("#123: a relaying host holds at most 64 frames of its extension's before the welcome, then exits rather than grow", async () => {
    h = await nativeHarness();
    const squatter = await squatOn(h.socket, (conn) => conn.send(JSON.stringify({ type: "challenge", nonce: "squat" })));
    try {
      // A long deadline, so only the cap can end it.
      const ext = await h.host({ env: { TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "60000" } }, false);
      await until(() => squatter.got.some((m) => m.type === "hello"), 8_000, "the relayed hello");
      // An extension that keeps sending (200 frames) before any welcome: the host ends it at the cap,
      // long before the 60 s deadline would.
      const sent = Date.now();
      for (let i = 0; i < 200; i++) ext.send({ type: "response", id: `held-${i}`, ok: true, result: {} });
      expect(await ext.exited).toBe(1);
      expect(Date.now() - sent).toBeLessThan(10_000);
      expect(h.logText()).toMatch(/ exit reason=the extension sent too much before the hub socket's holder proved itself/);
      // Nothing but the hello went to the holder.
      expect(squatter.got.map((m) => m.type)).toEqual(["hello"]);
      expect(ext.received).toEqual([]);
    } finally {
      await squatter.close();
    }
  });

  // An answer of about 1.2 MB: over the relay's 1 MB pre-welcome cap (MAX_HELD_BYTES), well under
  // the 64 MiB an extension may send its host.
  const bigAnswer = (id: string) => ({ type: "response", id, ok: true, result: { text: "Hallo Sam, 안녕하세요! ".repeat(48_000) } });

  it("#195: before its first welcome a relaying host still holds at most 1 MB of its extension's, then exits", async () => {
    h = await nativeHarness();
    const squatter = await squatOn(h.socket, (conn) => conn.send(JSON.stringify({ type: "challenge", nonce: "squat" })));
    try {
      const ext = await h.host({ env: { TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "60000" } }, false);
      await until(() => squatter.got.some((m) => m.type === "hello"), 8_000, "the relayed hello");
      ext.send(bigAnswer("first-relay"));
      expect(await ext.exited).toBe(1);
      expect(h.logText()).toMatch(/ exit reason=the extension sent too much before the hub socket's holder proved itself/);
    } finally {
      await squatter.close();
    }
  });

  it("#195: a relaying host keeps an answer over 1 MB that comes while it moves to another holder, and passes it on once that one proves itself", async () => {
    h = await nativeHarness();
    // The first connection to the hub socket's holder is welcomed (a serving host), then goes away;
    // the relaying host can't take the socket (the holder still listens) and relays to it again. That
    // second holder keeps its welcome until the test sends it.
    let connections = 0;
    let second: { conn: BridgeSocket; nonce: string } | undefined;
    const squatter = await squatOn(
      h.socket,
      (conn, _got, welcomed) => {
        const n = ++connections;
        conn.send(JSON.stringify({ type: "challenge", nonce: `squat-${n}` }));
        conn.on("message", (raw: Buffer) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type !== "hello") return;
          // As a serving host that took the hello: what follows may be large.
          welcomed();
          if (n > 1) return void (second = { conn, nonce: msg.nonce });
          conn.send(JSON.stringify({ type: "welcome", serverVersion: SERVER_VERSION, proof: proof(TOKEN, "server:socket", msg.nonce) }));
          setTimeout(() => conn.close(1001, "going away"), 100);
        });
      },
      8 * 1024 * 1024,
    );
    let ext: Awaited<ReturnType<NonNullable<typeof h>["host"]>> | undefined;
    try {
      ext = await h.host({ env: { TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "60000" } });
      expect(ext.welcome).toMatchObject({ type: "welcome" });
      await until(() => second !== undefined, 8_000, "the hello again, at the second holder");
      // An answer to a request of the holder that went away, then a small one, before the welcome.
      ext.send(bigAnswer("from-the-first-holder"));
      ext.send({ type: "response", id: "small", ok: true, result: {} });
      await sleep(500);
      expect(ext.exitCode, h.logText()).toBeUndefined();
      second!.conn.send(JSON.stringify({ type: "welcome", serverVersion: SERVER_VERSION, proof: proof(TOKEN, "server:socket", second!.nonce) }));
      await until(() => squatter.got.some((m) => m.id === "small"), 8_000, "the held answers, passed on");
      expect(squatter.got.filter((m) => m.type === "response").map((m) => m.id)).toEqual(["from-the-first-holder", "small"]);
      expect(ext.exitCode).toBeUndefined();
    } finally {
      // The relaying host still runs (and would relay to the holder again): end it first, so the
      // holder's listener can close.
      await ext?.kill();
      await squatter.close();
    }
  });

  it("#195 review: once it moves to another holder a relaying host still holds at most one answer of MAX_FROM_EXTENSION_BYTES (plus 1 MB), then exits", { timeout: 60_000 }, async () => {
    h = await nativeHarness();
    // As above: welcomed by the first holder, then a second one that never sends its welcome.
    let connections = 0;
    let second = false;
    const squatter = await squatOn(h.socket, (conn) => {
      const n = ++connections;
      conn.send(JSON.stringify({ type: "challenge", nonce: `squat-${n}` }));
      conn.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== "hello") return;
        if (n > 1) return void (second = true);
        conn.send(JSON.stringify({ type: "welcome", serverVersion: SERVER_VERSION, proof: proof(TOKEN, "server:socket", msg.nonce) }));
        setTimeout(() => conn.close(1001, "going away"), 100);
      });
    });
    let ext: Awaited<ReturnType<NonNullable<typeof h>["host"]>> | undefined;
    try {
      ext = await h.host({ env: { TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "60000" } });
      await until(() => second, 8_000, "the hello again, at the second holder");
      // Nine answers of 8 MiB each (72 MiB, 9 frames): past 64 MiB + 1 MB, far under the frame cap.
      const eight = { type: "response", id: "big", ok: true, result: { text: "x".repeat(8 * 1024 * 1024) } };
      for (let i = 0; i < 9 && ext.exitCode === undefined; i++) ext.send({ ...eight, id: `big-${i}` });
      expect(await ext.exited).toBe(1);
      expect(h.logText()).toMatch(/ exit reason=the extension sent too much before the hub socket's holder proved itself/);
    } finally {
      await ext?.kill();
      await squatter.close();
    }
  });

  it("#123: a relaying host whose hub socket holder starts with anything but a challenge exits", async () => {
    h = await nativeHarness();
    const squatter = await squatOn(h.socket, (conn) => conn.send(JSON.stringify({ type: "welcome", serverVersion: "9.9.9" })));
    try {
      const ext = await h.host({ env: { TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "60000" } }, false);
      expect(await ext.exited).toBe(1);
      expect(ext.received).toEqual([]);
      expect(squatter.got).toEqual([]);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder failed its proof/);
    } finally {
      await squatter.close();
    }
  });

  it("#123: a relaying host whose hub socket holder sends something that isn't JSON exits", async () => {
    h = await nativeHarness();
    const squatter = await squatOn(h.socket, (conn) => conn.send("not json"));
    try {
      const ext = await h.host({ env: { TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "60000" } }, false);
      expect(await ext.exited).toBe(1);
      expect(ext.received).toEqual([]);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder failed its proof/);
    } finally {
      await squatter.close();
    }
  });

  // #288: until the holder's welcome is proven, the relaying host takes at most PRE_WELCOME_MAX_BYTES from it.
  it("#288: a relaying host whose holder sends a frame over the pre-welcome limit closes it with 1009 on its header alone, and exits", async () => {
    h = await nativeHarness();
    const closes: number[] = [];
    const squatter = await squatOn(h.socket, (conn, got) => {
      conn.on("close", (code: number) => closes.push(code));
      conn.send(JSON.stringify({ type: "challenge", nonce: "squat" }));
      // In place of the welcome: a header declaring one byte over the limit, and never its payload.
      // A host that waited to buffer the payload would exit only at its deadline.
      conn.on("message", () => {
        if (got.length !== 1) return;
        const head = Buffer.alloc(10);
        head[0] = 0x81; // FIN, text
        head[1] = 127; // unmasked (a server's frame), 64-bit length
        head.writeBigUInt64BE(BigInt(PRE_WELCOME_MAX_BYTES + 1), 2);
        (conn as unknown as { _socket: Socket })._socket.write(head);
      });
    });
    try {
      const ext = await h.host({ env: { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_AUTH_TIMEOUT_MS: "5000" } }, false);
      expect(await ext.exited).toBe(1);
      expect(h.logText()).toMatch(/ exit reason=the hub socket's holder sent too much before proving itself/);
      await until(() => closes.length > 0, 3_000, "the holder's connection to close");
      // 1009, or 1006 where the host exits before its close frame is written (a Windows named
      // pipe writes asynchronously): the exit reason above is what shows the limit was hit.
      expect([1009, 1006]).toContain(closes[0]);
      expect(squatter.got.map((m) => m.type)).toEqual(["hello"]);
      expect(ext.received).toEqual([]);
    } finally {
      await squatter.close();
    }
  });

  it("#288: once the holder's welcome is proven, a relaying host passes its 300 KB request on (the limit is MAX_MESSAGE_BYTES again)", async () => {
    h = await nativeHarness();
    const pad = "x".repeat(300 * 1024);
    const squatter = await squatOn(h.socket, (conn, got) => {
      conn.send(JSON.stringify({ type: "challenge", nonce: "squat" }));
      conn.on("message", () => {
        const hello = got.at(-1);
        if (hello?.type !== "hello") return;
        conn.send(JSON.stringify({ type: "welcome", serverVersion: SERVER_VERSION, capabilities: { features: ["native"] }, proof: proof(TOKEN, "server:socket", String(hello.nonce)) }));
        // At once after the welcome: the host reads it with the raised limit.
        conn.send(JSON.stringify({ type: "request", id: "big", method: "readMessages", params: { pad }, timeoutMs: 10_000 }));
      });
    });
    const ext = await h.host({ env: REAL_HEARTBEAT }, false);
    try {
      await until(() => ext.requests().length > 0 || ext.exitCode !== undefined, 8_000, "the relayed request");
      expect(ext.exitCode).toBeUndefined();
      expect(ext.welcome).toMatchObject({ type: "welcome", serverVersion: SERVER_VERSION });
      expect(ext.requests()[0]).toMatchObject({ id: "big", params: { pad } });
      // The extension's answer went back to the holder.
      await until(() => squatter.got.some((m) => m.type === "response" && m.id === "big"), 3_000, "the answer at the holder");
    } finally {
      // The holder's listener closes once its connections have: the host's first.
      await ext.kill();
      await squatter.close();
    }
  });

  for (const code of [4401, 4409]) {
    it(`#123: a relaying host the serving host refuses (${code}) exits, so the extension connects again`, async () => {
      h = await nativeHarness();
      // Something holding the hub socket that refuses the relayed hello.
      const refusing = await socketTransport({ path: h.socket, maxMessageBytes: 1 << 20 }).listen({
        connection: (conn) => {
          conn.send(JSON.stringify({ type: "challenge", nonce: "n" }));
          conn.on("message", () => conn.close(code, "refused"));
        },
        error: () => {},
      });
      try {
        const ext = await h.host({}, false);
        expect(await ext.exited).toBe(1);
        expect(h.logText()).toMatch(new RegExp(` exit reason=refused by the host code=${code}`));
      } finally {
        await refusing.close();
      }
    });
  }

  it("#123: a frame from the extension over the size limit is skipped unread, logged by its size, and the port stays open", async () => {
    h = await nativeHarness();
    const ext = await h.host({ env: REAL_HEARTBEAT, handle: () => ({ fine: true }) });
    const server = await h.server();
    await until(() => server.connected);
    // A 300 MB frame's header and its first bytes: the host must not wait for (or keep) the rest.
    const head = Buffer.alloc(4);
    head.writeUInt32LE(300 * 1024 * 1024, 0);
    ext.child.stdin.write(Buffer.concat([head, Buffer.alloc(64 * 1024, 0x61)]));
    await until(() => / oversize bytes=314572800/.test(h!.logText()), 3_000, "the oversize line");
    expect(ext.exitCode).toBeUndefined();
    // The rest of that frame (one reused 1 MB buffer, written as the pipe drains), then calls go on.
    const slab = Buffer.alloc(1024 * 1024, 0x61);
    for (let left = 300 * 1024 * 1024 - 64 * 1024; left > 0; left -= slab.length) {
      const piece = left >= slab.length ? slab : slab.subarray(0, left);
      if (!ext.child.stdin.write(piece)) await new Promise((r) => ext.child.stdin.once("drain", r));
    }
    await expect(server.call("listChats", {}, 10_000)).resolves.toEqual({ fine: true });
  }, 60_000);

  unixOnly("#123: the hub socket and hub.log are owner-only (folder 0700, socket and log 0600)", async () => {
    h = await nativeHarness();
    await h.host();
    await until(() => h!.logText().length > 0, 3_000, "hub.log");
    expect(statSync(h.home).mode & 0o777).toBe(0o700);
    expect(statSync(h.socket).mode & 0o777).toBe(0o600);
    expect(statSync(h.log).mode & 0o777).toBe(0o600);
  });

  it("#123 decision 6: hub.log has message types, methods, ok, sizes and times, never message text or tokens", async () => {
    h = await nativeHarness();
    await h.host({
      env: REAL_HEARTBEAT,
      handle: (r) => {
        if (r.method === "searchMessages") throw new Error("Chat with Sam Roe not found");
        return { messages: [{ text: "Contoso merger: confidential" }] };
      },
    });
    const server = await h.server();
    await until(() => server.connected);
    await server.call("readMessages", { chatId: "19:secret-chat@thread.v2" }, 3_000);
    await expect(server.call("searchMessages", { query: "budget" }, 3_000)).rejects.toThrow();
    const responses = () => h!.logText().split("\n").filter((l) => / from-extension type=response /.test(l));
    await until(() => responses().length >= 2, 3_000, "both answers in the log");
    expect(h.logText()).toMatch(/ to-extension type=request method=readMessages bytes=\d+/);
    expect(responses()[0]).toMatch(/ ok=true bytes=\d+ ms=\d+/);
    expect(responses()[1]).toMatch(/ ok=false bytes=\d+ ms=\d+/);
    expect(h.logText()).toMatch(/ host version=\S+ /);
    expect(h.logText()).not.toMatch(/Contoso|secret-chat|Sam Roe|not found|budget|test-token/);
  });
});

// The version switch (#123 decisions 5, 12 and 13), on a copy of the build whose build.json the
// test rewrites. The waits are shortened by env; the host's own are 60 s, 10 s, 10 min and 5 s.
describe("#123: the native host moves to another build", { timeout: 30_000 }, () => {
  let builds: ReturnType<typeof copyBuild>[] = [];
  const build = () => {
    const b = copyBuild();
    builds.push(b);
    return b;
  };
  afterEach(async () => {
    // Before the outer cleanup removes the hosts' home: they run from these folders.
    await h?.cleanup();
    h = undefined;
    for (const b of builds.splice(0)) b.cleanup();
  });

  const STABLE_MS = 1_000;
  const env = (more: Record<string, string> = {}) => ({ ...REAL_HEARTBEAT, TEAMS_MCP_HUB_CHECK_MS: "200", TEAMS_MCP_HUB_STABLE_MS: String(STABLE_MS), ...more });
  const SEND = { conversation: "19:sam-roe@contoso.example", text: "Hi Sam" };
  const sendable = { version: "0.3.56" };

  it("#123 decision 12: an idle serving host exits once the new build.json has settled; the next one stays", async () => {
    h = await nativeHarness();
    const b = build();
    const ext = await h.host({ hub: b.hub, env: env() });
    const server = await h.server();
    await until(() => server.connected, 5_000, "the peer seeing the extension");

    const written = performance.now();
    b.write({ buildId: "0000000000ff" });
    expect(await ext.exited).toBe(0);
    expect(performance.now() - written).toBeGreaterThanOrEqual(STABLE_MS - 100);
    expect(h.logText()).toMatch(/ switch reason=build .*build=0000000000ff drain=no/);
    expect(h.logText()).toMatch(/ exit reason=new build/);
    expect(h.logText()).not.toMatch(/port closed by the hub/);

    // Chrome starts the host again: the new build, which the server joins, and which stays.
    const next = await h.host({ hub: b.hub, env: env() });
    await until(() => server.hubIsHost && server.connected, 8_000, "the server on the new host");
    await expect(server.call("listChats", {}, 5_000)).resolves.toEqual({ ok: true });
    await sleep(STABLE_MS + 500);
    expect(next.exitCode).toBeUndefined();
  });

  it("#123 decision 12: a server of a newer version joining makes it look at build.json at once, not at the next minute", async () => {
    h = await nativeHarness();
    const b = build();
    const ext = await h.host({ hub: b.hub, env: { ...REAL_HEARTBEAT, TEAMS_MCP_HUB_STABLE_MS: String(STABLE_MS) } });
    b.write({ buildId: "0000000000ff" });
    await h.server("999.0.0");
    // With the check every 60 s alone, this would outlast the test's timeout.
    expect(await ext.exited).toBe(0);
    expect(h.logText()).toMatch(/ switch reason=build /);
  });

  it("#123 decision 13: a send window that is open outlasts the drain: never cancelled, its answer delivered, then the host exits", async () => {
    h = await nativeHarness();
    const b = build();
    let click!: (v: unknown) => void;
    const clicked = new Promise((r) => (click = r));
    const ext = await h.host({ ...sendable, hub: b.hub, env: env({ TEAMS_MCP_HUB_IDLE_LIMIT_MS: "500", TEAMS_MCP_HUB_DRAIN_MS: "300" }), handle: (req) => (req.method === "requestSend" ? clicked : { ok: true }) });
    const server = await h.server();
    await until(() => server.connected, 5_000, "the peer seeing the extension");
    const send = server.call("requestSend", SEND, 60_000);
    await until(() => ext.requests().some((r) => r.method === "requestSend"), 5_000, "the send window");

    b.write({ buildId: "0000000000ff" });
    await until(() => / switch reason=build .*drain=yes/.test(h!.logText()), 8_000, "the drain");
    await expect(server.call("listChats", {}, 5_000)).rejects.toThrow(NOT_SENT.switching);
    await sleep(1_000); // well past the drain bound
    expect(ext.exitCode).toBeUndefined();
    expect(ext.received.filter((m) => m.type === "cancel")).toEqual([]);

    click({ sent: true });
    await expect(send).resolves.toEqual({ sent: true });
    expect(await ext.exited).toBe(0);
    expect(ext.received.filter((m) => m.type === "cancel")).toEqual([]);
  });

  it("#123 decision 5: a serving host hands over to a relaying host of a newer version", async () => {
    h = await nativeHarness();
    const older = build();
    older.write({ version: "0.0.1", buildId: "000000000001" });
    const first = await h.host({ hub: older.hub, env: env() });
    const second = await h.host({ instance: "profile-2", browser: "Edge", env: env() });
    expect(await first.exited).toBe(0);
    expect(h.logText()).toMatch(/ switch reason=newer-host /);
    await until(() => h!.logText().split(" role=serving").length === 3, 8_000, "the newer host serving");
    expect(second.exitCode).toBeUndefined();
    const server = await h.server();
    await until(() => server.connected, 8_000, "the peer seeing the extension");
    await expect(server.call("listChats", {}, 5_000)).resolves.toEqual({ ok: true });
  });

  it("#123: a relaying host moves to a new build too, but not while its own send window is open", async () => {
    h = await nativeHarness();
    const b = build();
    const first = await h.host({ env: env() });
    let click!: (v: unknown) => void;
    const clicked = new Promise((r) => (click = r));
    const relaying = await h.host({ ...sendable, instance: "profile-2", browser: "Edge", hub: b.hub, env: env({ TEAMS_MCP_HUB_IDLE_LIMIT_MS: "500", TEAMS_MCP_HUB_DRAIN_MS: "300" }), handle: (req) => (req.method === "requestSend" ? clicked : { ok: true }) });
    // Only the relaying host's browser is left, so the calls go there.
    first.disconnect();
    const server = await h.server();
    await until(() => server.connected && server.extensions.length === 1, 8_000, "the relayed extension alone");
    const send = server.call("requestSend", SEND, 60_000);
    await until(() => relaying.requests().some((r) => r.method === "requestSend"), 5_000, "the send window");

    b.write({ buildId: "0000000000ff" });
    await until(() => / switch reason=build .*drain=yes/.test(h!.logText()), 8_000, "the relaying host's drain");
    await expect(server.call("listChats", {}, 5_000)).rejects.toThrow(NOT_SENT.switching);
    await sleep(1_000);
    expect(relaying.exitCode).toBeUndefined();
    expect(relaying.received.filter((m) => m.type === "cancel")).toEqual([]);

    // Over the 64 KB a relaying host parses: it must still see the send as answered.
    const answer = { sent: true, note: "x".repeat(100_000) };
    click(answer);
    await expect(send).resolves.toEqual(answer);
    expect(await relaying.exited).toBe(0);
    expect(first.exitCode).toBeUndefined();
  });

  it("#123: a relaying host doesn't wait for ever for a send its extension never answers: its time limit ends the wait", async () => {
    h = await nativeHarness();
    const b = build();
    const first = await h.host({ env: env() });
    const relaying = await h.host({ ...sendable, instance: "profile-2", browser: "Edge", hub: b.hub, env: env({ TEAMS_MCP_HUB_IDLE_LIMIT_MS: "500", TEAMS_MCP_HUB_DRAIN_MS: "300" }), silentFor: ["requestSend"] });
    first.disconnect();
    const server = await h.server();
    await until(() => server.connected && server.extensions.length === 1, 8_000, "the relayed extension alone");
    const send = expect(server.call("requestSend", SEND, 3_000)).rejects.toThrow(/timed out/);
    await until(() => relaying.requests().some((r) => r.method === "requestSend"), 5_000, "the send window");
    b.write({ buildId: "0000000000ff" });
    await send;
    expect(await relaying.exited).toBe(0);
  });
});
