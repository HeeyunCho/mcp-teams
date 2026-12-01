// #311: send_to_self { text } posts only to the signed-in user's notes-to-self chat (48:notes),
// without the confirmation window and whatever autoSendTo says. It has no target parameter, and
// the extension's own handler ignores any target it is given, so the server is not the only guard.
// The real worker (extension/background.js) under a fake chrome; the tool against a scripted
// bridge; the feature gate against a real hub with fake extensions.
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTools } from "../../src/tools.js";
import { bridgeHarness, TOKEN, type BridgeHarness } from "../helpers/bridgeHarness.js";
import { createFakeChrome, loadWorker, ME_OID, openedSockets, type FakeChrome, type SentRequest, type Worker } from "../helpers/fakeChrome.js";
import { until } from "../helpers/timing.js";

const ME = `8:orgid:${ME_OID}`;
const ALEX = "8:orgid:00000000-0000-4000-8000-00000000000a";
const GROUP = "19:contoso-launch@thread.v2";
const POSTED_AT = Date.parse("2026-12-01T09:00:00Z");

let h: BridgeHarness | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  openedSockets.length = 0;
  await h?.cleanup();
  h = undefined;
});

const csa = () => ({
  teams: [],
  chats: [
    { id: "48:notes", title: null, chatType: "chat", members: [{ mri: ME }] },
    { id: GROUP, title: "Contoso launch", chatType: "chat", members: [{ mri: ME }, { mri: ALEX }] },
  ],
});
const mt = (req: SentRequest) => (/fetchShortProfile/.test(req.path) ? [{ mri: ME, displayName: "Pat Lee", email: "pat.lee@contoso.example" }] : undefined);
const chatsvc = (req: SentRequest) => (req.method === "POST" ? { OriginalArrivalTime: POSTED_AT } : undefined);

/** Every POST the worker sent to Teams, by service and path. */
const allPosts = (fake: FakeChrome) => fake.sent.filter((r) => r.method === "POST" && !/fetchShortProfile/.test(r.path)).map((r) => `${r.service} ${decodeURIComponent(r.path)}`);

async function setup(options: Parameters<typeof createFakeChrome>[0] = {}) {
  const fake = createFakeChrome({ services: { csa, mt, chatsvc }, ...options });
  const worker = await loadWorker(fake);
  worker.registerListeners();
  return { fake, worker };
}

/** Runs one request as the bridge sends it; resolves with the worker's response and how long it took. */
async function request(worker: Worker, method: string, params: object) {
  const start = Date.now();
  const replies: any[] = [];
  await worker.dispatch({ type: "request", id: "r1", method, params, timeoutMs: 120_000 }, (r) => replies.push(r));
  return { reply: replies[0], ms: Date.now() - start };
}

describe("send_to_self in the extension", () => {
  it("posts to 48:notes, makes no other post, opens no window, and answers with the message's id and time", async () => {
    const { fake, worker } = await setup();
    const { reply } = await request(worker, "sendToSelf", { text: "Remember the slides" });
    expect(reply).toMatchObject({ ok: true, result: { sent: true, id: String(POSTED_AT), time: new Date(POSTED_AT).toISOString() } });
    expect(allPosts(fake)).toEqual(["chatsvc /v1/users/ME/conversations/48:notes/messages"]);
    expect(fake.spies.windowsCreate).not.toHaveBeenCalled();
    const body = fake.sent.find((r) => r.method === "POST" && r.service === "chatsvc")!.body as { content: string; properties: { mentions: string; files: string } };
    expect(body.content).toContain("Remember the slides");
    expect(body.properties.mentions).toBe("[]");
    expect(body.properties.files).toBe("[]");
  });

  it("ignores any target it is given: a conversation, people, a thread or an allowlist still posts only to 48:notes", async () => {
    const { fake, worker } = await setup();
    const { reply } = await request(worker, "sendToSelf", {
      text: "Note",
      conversation: GROUP,
      to: [ALEX],
      threadId: "1700000000000",
      subject: "Hi",
      autoSendTo: ["alex.doe@contoso.example"],
    });
    expect(reply).toMatchObject({ ok: true, result: { sent: true } });
    expect(allPosts(fake)).toEqual(["chatsvc /v1/users/ME/conversations/48:notes/messages"]);
    expect(fake.spies.windowsCreate).not.toHaveBeenCalled();
  });

  it("text over 4,000 characters is refused, with nothing posted", async () => {
    const { fake, worker } = await setup();
    const { reply } = await request(worker, "sendToSelf", { text: "x".repeat(4_001) });
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/4,000 characters.*nothing was sent/i) });
    expect(allPosts(fake)).toEqual([]);
    expect(fake.spies.windowsCreate).not.toHaveBeenCalled();
  });

  it("empty or non-text text is refused, with nothing posted", async () => {
    const { fake, worker } = await setup();
    for (const text of ["", "   ", undefined, 42]) {
      const { reply } = await request(worker, "sendToSelf", { text });
      expect(reply).toMatchObject({ ok: false });
    }
    expect(allPosts(fake)).toEqual([]);
  });

  it("with no Teams tab open, fails at once: opens no tab and sends nothing", async () => {
    const { fake, worker } = await setup({ teamsTab: false });
    const { reply, ms } = await request(worker, "sendToSelf", { text: "Note" });
    expect(reply).toMatchObject({ ok: false, error: expect.stringContaining("no Teams tab open") });
    expect(ms).toBeLessThan(1_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.sent).toHaveLength(0);
  });

  it("with no chat session captured, fails at once: opens no tab and sends nothing", async () => {
    const { fake, worker } = await setup({ captured: ["csa", "mt", "substrate"] });
    const { reply, ms } = await request(worker, "sendToSelf", { text: "Note" });
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/chat session is not available/) });
    expect(ms).toBeLessThan(1_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(fake.sent).toHaveLength(0);
  });

  it("before Teams showed who is signed in, fails at once and sends nothing", async () => {
    const { fake, worker } = await setup();
    fake.session.delete("oid");
    const { reply, ms } = await request(worker, "sendToSelf", { text: "Note" });
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/hasn't shown who is signed in/) });
    expect(ms).toBeLessThan(1_000);
    expect(fake.sent).toHaveLength(0);
  });

  it("while the account is unsure (#77), is refused and posts nothing", async () => {
    const { fake, worker } = await setup();
    fake.session.set("accountSwitch", { at: Date.now(), unsureSince: Date.now() });
    const { reply } = await request(worker, "sendToSelf", { text: "Note" });
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/switched accounts moments ago.*Nothing was sent/) });
    expect(allPosts(fake)).toEqual([]);
    expect(fake.spies.windowsCreate).not.toHaveBeenCalled();
  });
});

/** A server with the tools, over a scripted bridge that answers sendToSelf with `answer`. */
async function toolsWith(answer: (params: unknown) => Promise<unknown>, autoSendTo?: string[]) {
  const calls: { method: string; params: any }[] = [];
  const bridge = {
    call: (method: string, params: unknown) => (calls.push({ method, params }), method === "sendToSelf" ? answer(params) : Promise.reject(new Error(`unexpected ${method}`))),
  } as unknown as Parameters<typeof registerTools>[1];
  const server = new McpServer({ name: "mcp-teams", version: "0.0.0" });
  registerTools(server, bridge, { port: 0, token: TOKEN, ...(autoSendTo ? { autoSendTo } : {}) });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, calls };
}

type ToolResult = { isError?: boolean; content: { text: string }[] };

describe("the send_to_self tool", () => {
  it("its schema has only text: no conversation, people, channel or thread", async () => {
    for (const autoSendTo of [undefined, ["pat.lee@contoso.example"]]) {
      const { client } = await toolsWith(async () => ({}), autoSendTo);
      const tool = (await client.listTools()).tools.find((t) => t.name === "send_to_self")!;
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["text"]);
      expect(tool.inputSchema.required).toEqual(["text"]);
      expect(tool.description).not.toMatch(/autoSendTo/);
      await client.close();
    }
  });

  it("sends only the text to the extension, and answers with the message's id and time", async () => {
    const answer = { sent: true, conversation: "Notes to self", id: "1764579600000", time: "2026-12-01T09:00:00.000Z" };
    const { client, calls } = await toolsWith(async () => answer, ["pat.lee@contoso.example"]);
    const r = (await client.callTool({ name: "send_to_self", arguments: { text: "Note" } })) as ToolResult;
    await client.close();
    expect(calls).toEqual([{ method: "sendToSelf", params: { text: "Note" } }]);
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text)).toMatchObject({ sent: true, id: "1764579600000", time: "2026-12-01T09:00:00.000Z" });
  });

  it("text over 4,000 characters is refused before anything reaches the extension", async () => {
    const { client, calls } = await toolsWith(async () => ({ sent: true }));
    const r = (await client.callTool({ name: "send_to_self", arguments: { text: "x".repeat(4_001) } })) as ToolResult;
    await client.close();
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("an answer that says nothing was sent is a tool error with its reason", async () => {
    const { client } = await toolsWith(async () => ({ sent: false, reason: "Sending failed: Teams HTTP 403 (chatsvc)" }));
    const r = (await client.callTool({ name: "send_to_self", arguments: { text: "Note" } })) as ToolResult;
    await client.close();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Teams HTTP 403/);
  });

  it("a lost call says the note may have been posted, so it is checked before sending again", async () => {
    const { client } = await toolsWith(async () => {
      throw new Error("Extension call 'sendToSelf' timed out");
    });
    const r = (await client.callTool({ name: "send_to_self", arguments: { text: "Note" } })) as ToolResult;
    await client.close();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/may have been posted.*48:notes/);
  });

  it("send_message's schema stays as it was", async () => {
    const { client } = await toolsWith(async () => ({}));
    const tool = (await client.listTools()).tools.find((t) => t.name === "send_message")!;
    await client.close();
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(["conversation", "reply_to", "subject", "text", "title", "to"]);
  });
});

describe("read tools stand alone (#311)", () => {
  it("no tool but send_message itself names send_message in its description", async () => {
    for (const autoSendTo of [undefined, ["pat.lee@contoso.example"]]) {
      const { client } = await toolsWith(async () => ({}), autoSendTo);
      const naming = (await client.listTools()).tools.filter((t) => t.name !== "send_message" && /send_message/.test(t.description ?? "")).map((t) => t.name);
      await client.close();
      expect(naming).toEqual([]);
    }
  });
});

describe("send_to_self and the extension's features (ADR 0003)", () => {
  /** send_to_self through `bridge`'s tools: whether it failed, and its text. */
  async function sendToSelf(bridge: Parameters<typeof registerTools>[1]) {
    const server = new McpServer({ name: "mcp-teams", version: "0.0.0" });
    registerTools(server, bridge, { port: h!.port, token: TOKEN });
    const client = new Client({ name: "test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = (await client.callTool({ name: "send_to_self", arguments: { text: "Note" } })) as ToolResult;
    await client.close();
    return { isError: !!r.isError, text: r.content[0].text };
  }
  const answers = (req: { method: string }) => (req.method === "sendToSelf" ? { sent: true, id: "1", time: "2026-12-01T09:00:00.000Z" } : { ok: true });

  it("an extension that doesn't declare sendToSelf gets nothing: the error says to update it", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const ext = await h.extension({ version: "1.2.5", capabilities: { features: ["cancelSend", "sizeCheck"], maxMessageBytes: 64 * 1024 * 1024 }, handle: answers });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    const r = await sendToSelf(hub);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Nothing was sent/);
    expect(r.text).toMatch(/send_to_self/);
    expect(r.text).toMatch(/reload_extension/);
    expect(ext.requests().filter((q) => q.method === "sendToSelf")).toEqual([]);
  });

  it("an extension from before declared features (0.3.79 and older) gets nothing either", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const ext = await h.extension({ version: "0.3.79", handle: answers });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    const r = await sendToSelf(hub);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/reload_extension/);
    expect(ext.requests().filter((q) => q.method === "sendToSelf")).toEqual([]);
  });

  it("an extension that declares sendToSelf gets the call, with only the text", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const ext = await h.extension({ version: "1.3.0", capabilities: { features: ["cancelSend", "sizeCheck", "sendToSelf"], maxMessageBytes: 64 * 1024 * 1024 }, handle: answers });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    const r = await sendToSelf(hub);
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ sent: true, id: "1" });
    expect(ext.requests().filter((q) => q.method === "sendToSelf").map((q) => q.params)).toEqual([{ text: "Note" }]);
  });
});
