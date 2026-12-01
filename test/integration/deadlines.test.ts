// Every call has a deadline and can be cancelled: a frozen Teams tab or a Teams that never
// answers holds a call no longer than its timeout, and a withdrawn call stops sending
// requests. The real worker (extension/background.js) runs under a fake chrome; the MCP
// tools (src/tools.ts) run against a real hub.
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTools } from "../../src/tools.js";
import { bridgeHarness, TOKEN, type BridgeHarness } from "../helpers/bridgeHarness.js";
import { until } from "../helpers/timing.js";
import { connectWorker, createFakeChrome, loadWorker, never, openedSockets, stopWorkers, timedOut, type Worker } from "../helpers/fakeChrome.js";

const csa = () => ({ teams: [], chats: [{ id: "19:contoso-launch@thread.v2", title: "Contoso launch", chatType: "chat", members: [] }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let h: BridgeHarness | undefined;
let link: { disconnect: () => Promise<void> } | undefined;

afterEach(async () => {
  await link?.disconnect();
  // No retry may wait to run after the test, without its fake chrome (#99).
  stopWorkers();
  link = undefined;
  await h?.cleanup();
  h = undefined;
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

/** Runs one request as the bridge sends it; resolves with the worker's response and how long it took. */
async function request(worker: Worker, method: string, params: object, timeoutMs: number) {
  const start = Date.now();
  const replies: any[] = [];
  await worker.dispatch({ type: "request", id: "r1", method, params, timeoutMs }, (r) => replies.push(r));
  return { reply: replies[0], ms: Date.now() - start };
}

describe("deadlines", () => {
  it("2.1: a call to a frozen Teams tab answers with an error at its deadline (timeoutMs)", async () => {
    const fake = createFakeChrome({ services: { csa } });
    fake.freezeTab(1);
    const worker = await loadWorker(fake);
    const { reply, ms } = await Promise.race([request(worker, "listChats", {}, 300), sleep(2_000).then(() => ({ reply: null, ms: Infinity }))]);
    expect(reply).toMatchObject({ id: "r1", ok: false });
    expect(ms).toBeLessThan(1_500);
  });

  it("2.1: a frozen tab that wakes after the deadline sends nothing", async () => {
    const fake = createFakeChrome({ services: { csa } });
    fake.freezeTab(1);
    const worker = await loadWorker(fake);
    void request(worker, "listChats", {}, 300);
    await sleep(500);
    fake.wake(1);
    await sleep(100);
    expect(fake.sent).toHaveLength(0);
  });

  it("2.1: Teams not answering fails the call at its deadline, not after the page's own 60 s", async () => {
    const fake = createFakeChrome({ services: { csa: () => never() } });
    const worker = await loadWorker(fake);
    const { reply, ms } = await Promise.race([request(worker, "listChats", {}, 300), sleep(2_000).then(() => ({ reply: null, ms: Infinity }))]);
    expect(reply).toMatchObject({ id: "r1", ok: false });
    expect(ms).toBeLessThan(1_500);
    expect(fake.count("csa")).toBe(1);
  });

  it("2.1: a request whose deadline (sent by the server) has already passed sends nothing and says so", async () => {
    const fake = createFakeChrome({ services: { csa } });
    const worker = await loadWorker(fake);
    const replies: any[] = [];
    await worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 60_000, deadline: Date.now() - 1 }, (r) => replies.push(r));
    expect(replies).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(/time limit/) })]);
    expect(fake.sent).toHaveLength(0);
  });

  it("#188: the time limit a request names is the time it was allowed (to the server's deadline), not its full timeoutMs", async () => {
    const fake = createFakeChrome({ services: { csa: () => never() } });
    const worker = await loadWorker(fake);
    const replies: any[] = [];
    // The server waited elsewhere first (for a turn): 400 ms of the call's 60 s are left.
    await worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 60_000, deadline: Date.now() + 400 }, (r) => replies.push(r));
    expect(replies).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(/time limit \(0\.[34] s\)/) })]);
    expect(replies[0].error).not.toMatch(/60 s/);
  });

  it("#309: a fetch that gives up at the request's deadline names the time limit, even if the worker's clock reads a moment earlier", async () => {
    // The page's fetch timer and the worker's deadline timer end at the same moment, and either may
    // fire first (a slow Windows runner). Here the page's fetch gives up at once, as if its timer
    // had fired first, while the worker's clock is still before the deadline.
    const fake = createFakeChrome({ services: { csa: () => timedOut() } });
    const worker = await loadWorker(fake);
    const replies: any[] = [];
    await worker.dispatch({ type: "request", id: "r1", method: "listChats", params: {}, timeoutMs: 60_000, deadline: Date.now() + 400 }, (r) => replies.push(r));
    expect(replies).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(/time limit \(0\.[34] s\)/) })]);
    expect(replies[0].error).not.toMatch(/60 s/);
  });

  it("2.1: the hub passes a peer's deadline on to the extension, not a later one of its own", async () => {
    h = await bridgeHarness();
    await h.session();
    const ext = await h.extension({ silent: true });
    const peer = await h.session();
    await until(() => peer.connected, 3_000, "peer sees the extension");
    // The peer's call has 300 ms left of its 1 s (as if it had waited elsewhere first).
    const toHub = (peer as unknown as { hub: { send: (data: string) => void } }).hub;
    const send = toHub.send.bind(toHub);
    const deadline = Date.now() + 300;
    toHub.send = (data: string) => send(JSON.stringify({ ...JSON.parse(data), deadline }));
    peer.call("listChats", {}, 1_000).catch(() => {});
    await until(() => ext.requests().length === 1, 3_000, "the call reaches the extension");
    expect((ext.requests()[0] as { deadline?: number }).deadline).toBe(deadline);
  });

  it("2.1: a call to a frozen tab through the hub fails at its timeout; nothing stays in flight and the tab sends nothing on waking", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const fake = createFakeChrome({ services: { csa }, local: { token: TOKEN, port: h.port } });
    fake.freezeTab(1);
    const worker = await loadWorker(fake);
    worker.registerListeners();
    link = await connectWorker(fake, () => hub.connected);
    // The hub's timeout and the worker's deadline are the same moment: either may answer.
    await expect(hub.call("listChats", {}, 500)).rejects.toThrow(/timed out|time limit/);
    expect(hub.inFlight).toEqual({ pending: 0, peerCalls: 0 });
    fake.wake(1);
    await sleep(100);
    expect(fake.sent).toHaveLength(0);
  });
});

describe("cancellation from the AI app", () => {
  // Each tool and the extension method it calls, with arguments that pass its schema.
  const TOOLS: [string, string, Record<string, unknown>][] = [
    ["get_version", "status", {}],
    ["api_traffic", "apiTraffic", {}],
    ["list_teams", "listTeams", {}],
    ["list_chats", "listChats", {}],
    ["read_messages", "readMessages", { conversation: "Contoso launch" }],
    ["list_meetings", "listMeetings", {}],
    ["get_meeting", "getMeeting", { meeting: "Contoso review" }],
    ["read_transcript", "readTranscript", { meeting: "Contoso review" }],
    ["search_transcripts", "searchTranscripts", { query: "budget" }],
    ["search_messages", "searchMessages", { query: "budget" }],
    ["find_people", "findPeople", { query: "Alex" }],
    ["reload_extension", "reload", {}],
  ];

  it.each(TOOLS)("2.1: cancelling %s withdraws its extension call (%s)", async (tool, method, args) => {
    h = await bridgeHarness();
    const hub = await h.session();
    const ext = await h.extension({ silent: true });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    const server = new McpServer({ name: "mcp-teams", version: "0.0.0" });
    registerTools(server, hub, { port: h.port, token: TOKEN });
    const client = new Client({ name: "test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const abort = new AbortController();
    const call = client.callTool({ name: tool, arguments: args }, { signal: abort.signal });
    call.catch(() => {});
    await until(() => ext.requests().some((r) => r.method === method), 3_000, `${method} reaches the extension`);
    const id = ext.requests().find((r) => r.method === method)!.id;
    abort.abort();
    await until(() => ext.received.some((m) => m.type === "cancel" && m.id === id), 2_000, `${method} is cancelled`);
    expect(hub.inFlight.pending).toBe(0);
    await client.close();
  });

  // The extension answered the reload and went away; the call now waits (up to 30 s) for it to be
  // back. A cancel then ends that wait: in the first second, and in the polling after it (#188).
  it.each([
    ["in the first second", 0],
    ["while it polls", 1_300],
  ])("#188: cancelling reload_extension after the extension answered ends its wait for the reconnect (%s)", async (_, after) => {
    h = await bridgeHarness();
    const hub = await h.session();
    let ext: Awaited<ReturnType<BridgeHarness["extension"]>> | undefined;
    // Like chrome.runtime.reload(): it answers, then goes away (and doesn't come back here).
    ext = await h.extension({ reconnect: false, handle: () => (setTimeout(() => void ext!.close(), 50), { reloading: true }) });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    const abort = new AbortController();
    const reload = hub.reloadExtension(30_000, abort.signal);
    reload.catch(() => {});
    await until(() => !hub.connected, 3_000, "the extension answered and went away");
    await sleep(after);
    const start = Date.now();
    abort.abort();
    await expect(Promise.race([reload, sleep(3_000).then(() => "still waiting")])).rejects.toThrow(/Cancelled/);
    expect(Date.now() - start).toBeLessThan(1_000);
  }, 10_000);
});
