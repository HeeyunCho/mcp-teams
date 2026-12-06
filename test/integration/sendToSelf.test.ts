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
import { BASES, createFakeChrome, loadWorker, ME_OID, never, openedSockets, reply, TEAMS_ORIGIN, type FakeChrome, type SentRequest, type Worker } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";
import { until } from "../helpers/timing.js";

const ME = `8:orgid:${ME_OID}`;
const ALEX = "8:orgid:00000000-0000-4000-8000-00000000000a";
const OTHER_OID = "00000000-0000-4000-8000-0000000000bb";
const GROUP = "19:contoso-launch@thread.v2";
const POSTED_AT = Date.parse("2026-12-01T09:00:00Z");
/** The posted message's id, as Teams' Location header names it (not the same number as its time here). */
const MESSAGE_ID = "1796115600123";
const LOCATION = `${BASES.chatsvc}/v1/users/ME/conversations/48:notes/messages/${MESSAGE_ID}`;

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
const chatsvc = (req: SentRequest) => (req.method === "POST" ? reply(201, { OriginalArrivalTime: POSTED_AT }, { location: LOCATION }) : undefined);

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
    expect(reply).toMatchObject({ ok: true, result: { sent: true, id: MESSAGE_ID, time: new Date(POSTED_AT).toISOString() } });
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
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/^Nothing was sent: there is no Teams tab open/) });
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

// #35 Q2: a post carries the sender's display name (imdisplayname), which the worker looked up in
// mt. While mt is throttled that lookup is skipped (names are a nicety), and the name went out empty.
describe("#35 Q2: the sender's name on a post while Teams throttles the people service (mt)", () => {
  const mtThrottled = (req: SentRequest) => (/fetchShortProfile/.test(req.path) ? reply(429, { message: "Too many requests" }, { headers: { "retry-after": "60" } }) : undefined);
  const profileLookups = (fake: FakeChrome) => fake.sent.filter((r) => /fetchShortProfile/.test(r.path)).length;
  const postedName = (fake: FakeChrome, i: number) => (chatPosts(fake)[i].body as { imdisplayname: string }).imdisplayname;
  /** The captured sessions carry a token for `oid` that names `name`, as Teams' AAD tokens do. */
  const sessionsNaming = (fake: FakeChrome, oid: string, name: string) => {
    for (const s of ["chatsvc", "csa", "mt", "substrate"]) {
      const cap = fake.session.get(`capture:${s}`) as object;
      fake.session.set(`capture:${s}`, { ...cap, headers: { authorization: `Bearer ${fakeJwt({ oid, name })}` }, oid });
    }
  };

  it("#35 Q2: the name comes from the signed-in user's own session token, and no more mt lookups are made while mt is throttled", async () => {
    const { fake, worker } = await setup({ services: { csa, mt: mtThrottled, chatsvc } });
    sessionsNaming(fake, ME_OID, "Pat Lee");
    expect((await request(worker, "sendToSelf", { text: "First" })).reply).toMatchObject({ ok: true });
    expect((await request(worker, "sendToSelf", { text: "Second" })).reply).toMatchObject({ ok: true });
    expect(postedName(fake, 0)).toBe("Pat Lee");
    expect(postedName(fake, 1)).toBe("Pat Lee");
    // The first post's lookup met the 429; the second one, inside the Retry-After, asks mt nothing.
    expect(profileLookups(fake)).toBe(1);
  });

  it("#35 review: sessions whose user isn't the signed-in one never lend their name: the name goes out empty", async () => {
    const { fake, worker } = await setup({ services: { csa, mt: mtThrottled, chatsvc } });
    // The chat session stays the signed-in user's (it posts); the others' tokens name someone else.
    for (const s of ["csa", "mt", "substrate"]) {
      const cap = fake.session.get(`capture:${s}`) as object;
      fake.session.set(`capture:${s}`, { ...cap, headers: { authorization: `Bearer ${fakeJwt({ oid: OTHER_OID, name: "Sam Other" })}` }, oid: OTHER_OID });
    }
    expect((await request(worker, "sendToSelf", { text: "Note" })).reply).toMatchObject({ ok: true });
    expect(postedName(fake, 0)).toBe("");
  });

  it("#35 review: the name comes only from the token that names the signed-in user, not from another token of the same session", async () => {
    const { fake, worker } = await setup({ services: { csa, mt: mtThrottled, chatsvc } });
    for (const s of ["chatsvc", "csa", "mt", "substrate"]) {
      const cap = fake.session.get(`capture:${s}`) as object;
      // The first token names a name but no user; the user's own token has no name.
      const headers = { authorization: `Bearer ${fakeJwt({ name: "Shared Desk" })}`, "x-skypetoken": fakeJwt({ skypeid: `orgid:${ME_OID}` }) };
      fake.session.set(`capture:${s}`, { ...cap, headers, oid: ME_OID });
    }
    expect((await request(worker, "sendToSelf", { text: "Note" })).reply).toMatchObject({ ok: true });
    expect(postedName(fake, 0)).toBe("");
  });
});

// #35 review: a post is never sent twice. A post's script in a tab the browser discarded may still
// run if the user wakes the tab before its deadline, so it isn't failed early (send_to_self's
// caller would post again) and isn't sent again in another tab: it waits as before.
describe("#35 review: send_to_self into a Teams tab the browser discards just as the post runs", () => {
  it("#35 review: the post isn't failed by the discarded-tab check, isn't sent in the other tab, and is sent once when the tab wakes", async () => {
    const { fake, worker } = await setup();
    fake.tabs.push({ id: 2, url: `${TEAMS_ORIGIN}/v2/`, status: "complete" });
    const run = fake.spies.executeScript.getMockImplementation()!;
    fake.spies.executeScript.mockImplementation(async (opts) => {
      if (opts.args[1] === "POST" && /\/messages$/.test(String(opts.args[0])) && opts.target.tabId === 1) fake.discardTab(1);
      return run(opts);
    });
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "r1", method: "sendToSelf", params: { text: "Note" }, timeoutMs: 120_000 }, (r) => replies.push(r));
    await until(() => fake.tabs.find((t) => t.id === 1)!.discarded === true, 3_000, "the post to reach the tab as it is discarded");
    await new Promise((r) => setTimeout(r, 2_500)); // well past the 1 s a read waits before it looks at the tab
    expect(replies, "the post was failed while its tab slept").toEqual([]);
    fake.wake(1);
    await done;
    expect(replies[0]).toMatchObject({ ok: true, result: { sent: true } });
    expect(chatPosts(fake).map((r) => r.tabId)).toEqual([1]);
  });

  it("#35 review: a send whose name lookup (a read) finds its only tab asleep still posts once, and its answer never says asleep", async () => {
    const { fake, worker } = await setup();
    const run = fake.spies.executeScript.getMockImplementation()!;
    fake.spies.executeScript.mockImplementation(async (opts) => {
      // The browser discards the tab as the sender's name is looked up (an mt read).
      if (/fetchShortProfile/.test(String(opts.args[0])) && !fake.tabs[0].discarded) fake.discardTab(1);
      return run(opts);
    });
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "r1", method: "sendToSelf", params: { text: "Note" }, timeoutMs: 120_000 }, (r) => replies.push(r));
    // The lookup gives up on the sleeping tab (a name is a nicety); the post then waits in that tab.
    const postTried = () => fake.spies.executeScript.mock.calls.some(([o]) => o.args[1] === "POST" && /\/messages$/.test(String(o.args[0])));
    await until(postTried, 5_000, "the post to wait for the sleeping tab after the name lookup gave up");
    expect(replies).toEqual([]);
    fake.wake(1);
    await done;
    expect(replies[0]).toMatchObject({ ok: true, result: { sent: true } });
    expect(JSON.stringify(replies[0])).not.toMatch(/asleep/i);
    expect(chatPosts(fake)).toHaveLength(1);
  });
});

/** Why a send_to_self request posted nothing: its error, or the reason of a sent: false answer. */
const failure = (r: { ok: boolean; result?: { sent?: boolean; reason?: string }; error?: string }) => (r.ok ? (r.result?.sent === false ? r.result.reason : undefined) : r.error);
const chatPosts = (fake: FakeChrome) => fake.sent.filter((r) => r.service === "chatsvc" && r.method === "POST");

describe("send_to_self never opens a tab or waits (review of #311)", () => {
  it("the message id comes from the Location header; a Location or time that isn't a number gives null, not a made-up id", async () => {
    const odd = (req: SentRequest) => (req.method === "POST" ? reply(201, { OriginalArrivalTime: "soon" }, { location: `${BASES.chatsvc}/v1/users/ME/conversations/48:notes/messages/abc` }) : undefined);
    const { worker } = await setup({ services: { csa, mt, chatsvc: odd } });
    const { reply: r } = await request(worker, "sendToSelf", { text: "Note" });
    expect(r).toMatchObject({ ok: true, result: { sent: true, id: null, time: null } });
  });

  it("an expired session (Teams answers 401): fails at once, says nothing was sent, opens no tab and doesn't post again", async () => {
    const expired = (req: SentRequest) => (req.method === "POST" ? reply(401, { message: "Unauthorized" }) : undefined);
    const { fake, worker } = await setup({ services: { csa, mt, chatsvc: expired } });
    const { reply: r, ms } = await request(worker, "sendToSelf", { text: "Note" });
    expect(failure(r)).toMatch(/^Nothing was sent: the Teams session expired; open Teams on the PC and try again/);
    expect(ms).toBeLessThan(1_000);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(chatPosts(fake)).toHaveLength(1); // the one Teams refused, never sent again
  });

  it("the Teams tab closes between the check and the post: no tab is opened and nothing is posted", async () => {
    let closed = false;
    const closing = (req: SentRequest) => {
      if (!closed && /fetchShortProfile/.test(req.path)) {
        closed = true;
        fake.closeTab(1);
      }
      return mt(req);
    };
    const { fake, worker } = await setup({ services: { csa, mt: closing, chatsvc } });
    const { reply: r } = await request(worker, "sendToSelf", { text: "Note" });
    expect(closed).toBe(true);
    expect(failure(r)).toMatch(/^Nothing was sent: there is no Teams tab open/);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(chatPosts(fake)).toEqual([]);
  });

  it("the Teams tab closes while the post runs: it may have been posted, so the answer says so and nothing is sent again", async () => {
    let posting = () => {};
    const started = new Promise<void>((r) => (posting = r));
    const hanging = (req: SentRequest) => {
      if (req.method !== "POST") return undefined;
      posting();
      return never();
    };
    const { fake, worker } = await setup({ services: { csa, mt, chatsvc: hanging } });
    const result = request(worker, "sendToSelf", { text: "Note" });
    await started;
    fake.closeTab(1);
    const { reply: r } = await result;
    expect(failure(r)).toMatch(/may have been posted/);
    expect(failure(r)).not.toMatch(/^Nothing was sent/);
    expect(fake.spies.tabsCreate).not.toHaveBeenCalled();
    expect(chatPosts(fake)).toHaveLength(1);
  });

  it("withdrawn before the post goes out: nothing is posted afterwards", async () => {
    let held = () => {};
    const looking = new Promise<void>((r) => (held = r));
    const holding = (req: SentRequest) => {
      if (!/fetchShortProfile/.test(req.path)) return mt(req);
      held();
      return never();
    };
    const { fake, worker } = await setup({ services: { csa, mt: holding, chatsvc } });
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "r1", method: "sendToSelf", params: { text: "Note" }, timeoutMs: 120_000 }, (m) => replies.push(m));
    await looking;
    await worker.dispatch({ type: "cancel", id: "r1" }, () => {});
    await done;
    expect(replies[0]).toMatchObject({ id: "r1" });
    expect(failure(replies[0])).toBeTruthy();
    expect(chatPosts(fake)).toEqual([]);
  });

  it("Teams throttles: fails at once saying nothing was sent and when to retry, and the next call doesn't wait out the throttle", async () => {
    const throttled = (req: SentRequest) => (req.method === "POST" ? reply(429, { message: "Too many requests" }, { headers: { "retry-after": "30" } }) : undefined);
    const { fake, worker } = await setup({ services: { csa, mt, chatsvc: throttled } });
    const first = await request(worker, "sendToSelf", { text: "Note" });
    expect(failure(first.reply)).toMatch(/^Nothing was sent: Teams is throttling; try again in 30 s/);
    const second = await request(worker, "sendToSelf", { text: "Note" });
    expect(failure(second.reply)).toMatch(/^Nothing was sent: Teams is throttling; try again in \d+ s/);
    expect(second.ms).toBeLessThan(1_000);
    expect(chatPosts(fake)).toHaveLength(1);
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

  it("whitespace-only text is refused before anything reaches the extension", async () => {
    const { client, calls } = await toolsWith(async () => ({ sent: true }));
    const r = (await client.callTool({ name: "send_to_self", arguments: { text: "  \n " } })) as ToolResult;
    await client.close();
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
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

  it("a peer's call to an extension without sendToSelf is refused too, before it reaches the extension", async () => {
    h = await bridgeHarness();
    const hub = await h.session();
    const ext = await h.extension({ version: "1.2.5", capabilities: { features: ["cancelSend", "sizeCheck"], maxMessageBytes: 64 * 1024 * 1024 }, handle: answers });
    await until(() => hub.connected, 3_000, "the hub sees the extension");
    const peer = await h.session();
    await until(() => peer.connected, 3_000, "the peer sees the extension");
    const r = await sendToSelf(peer);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/too old for send_to_self/);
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
