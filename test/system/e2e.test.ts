import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { requireBuild } from "../helpers/requireBuild.js";
// @ts-expect-error plain JS module of the extension, without types
import { CAPABILITIES } from "../../extension/features.js";

requireBuild(); // #305: says to build first when dist/ is missing

// Runs the built server (dist/) over stdio, with a fake extension on the bridge.
const VERSION: string = JSON.parse(readFileSync("package.json", "utf8")).version;
/** #219: the extension has its own version line. */
const EXTENSION_VERSION: string = JSON.parse(readFileSync("extension/manifest.json", "utf8")).version;
let PORT: number;
const home = mkdtempSync(join(tmpdir(), "mcp-teams-"));
const calls: { method: string; params: any }[] = [];
let client: Client;
let ext: WebSocket;
// Whether the fake extension's account is in no teams (its list_teams then has a note).
let inNoTeams = false;
const NO_TEAMS_NOTE = "Teams is signed in as Alex Doe (alex@contoso.example) and this account is in no teams.";
/** #350: the extension's note when find_people's query means the signed-in user (Pat Lee here). */
const SELF_NOTE = "Teams' people search doesn't list you (the signed-in account, Pat Lee), so a search for your own name or email never finds you; anyone listed is someone else.";

const fakeExtension: Record<string, (p: any) => unknown> = {
  status: () => ({ extensionVersion: VERSION, teamsTabs: 1, services: { chatsvc: "2026-10-10T08:00:00Z" } }),
  listTeams: () =>
    inNoTeams
      ? { teams: [], note: NO_TEAMS_NOTE }
      : { teams: [{ id: "T1", name: "Engineering", channels: [{ id: "19:g@thread.tacv2", name: "General", general: true }] }] },
  listChats: (p) => ({ total: 1, chats: [{ id: "19:a@unq.gbl.spaces", title: "Bo Kim", kind: "oneOnOne", query: p.query ?? null }] }),
  readMessages: (p) => {
    if (p.conversation === "nobody") throw new Error('No chat or channel matches "nobody".');
    return {
      conversation: { id: "19:g@thread.tacv2", kind: "channel", title: "Engineering/General" },
      count: 1,
      messages: [{ id: "1", text: "x".repeat(500), replies: [{ id: "2", text: "y".repeat(500) }] }],
    };
  },
  searchMessages: (p) => ({ query: p.query, total: 1, results: [{ conversationId: "19:a@unq.gbl.spaces", text: "budget" }] }),
  findPeople: (p) =>
    p.query === "Pat Lee"
      ? { count: 0, people: [], note: SELF_NOTE }
      : { count: 1, people: [{ name: "Bo Kim", email: "bo@x.com" }] },
  listMeetings: (p) => ({ total: 1, meetings: [{ id: "19:meeting_x@thread.v2", title: "Sync", transcriptOnly: p.transcriptOnly }] }),
  readTranscript: (p) => ({ meeting: "Sync", transcript: "[00:00:01] Bo Kim: hi", params: p }),
  searchTranscripts: (p) => ({ query: p.query, meetingsSearched: 0, matches: 0, results: [], params: p }),
  requestSend: () => ({ sent: false, reason: "The user declined; nothing was sent." }),
};

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

beforeAll(async () => {
  // Port 0: the server's bridge listens on a free port and keeps it; get_version reports it.
  // A port picked and freed here could be taken before the server binds it (#23).
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: "tok", port: 0 }));
  client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, TEAMS_MCP_HOME: home } as Record<string, string>,
      stderr: "ignore",
    }),
  );
  PORT = (await call("get_version")).data.port;
  expect(PORT).toBeGreaterThan(0);
  ext = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: "chrome-extension://fake" });
  await new Promise<void>((resolve) => {
    ext.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "challenge") ext.send(JSON.stringify({ type: "hello", token: "tok", version: EXTENSION_VERSION, browser: "Chrome", capabilities: { features: [...CAPABILITIES.features], maxMessageBytes: 256 * 1024 * 1024 } }));
      if (msg.type === "welcome") resolve();
      if (msg.type !== "request") return;
      calls.push({ method: msg.method, params: msg.params });
      try {
        ext.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: fakeExtension[msg.method](msg.params) }));
      } catch (err) {
        ext.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: (err as Error).message }));
      }
    });
  });
}, 20_000);

afterAll(async () => {
  ext?.close();
  await client?.close();
});

describe("MCP server end to end", () => {
  // What the AI sees. When a change to it is intended: npx vitest run test/system -u, and review the diff.
  it("keeps the tool contract: every tool's name, description and input schema", async () => {
    const { tools } = await client.listTools();
    const contract = Object.fromEntries(
      [...tools].sort((a, b) => a.name.localeCompare(b.name)).map((t) => [t.name, { description: t.description, inputSchema: t.inputSchema }]),
    );
    await expect(JSON.stringify(contract, null, 2) + "\n").toMatchFileSnapshot("__snapshots__/tools.json");
  });

  it("exposes the expected tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "api_traffic",
      "find_people",
      "get_meeting",
      "get_version",
      "list_chats",
      "list_meetings",
      "list_teams",
      "read_messages",
      "read_transcript",
      "reload_extension",
      "search_messages",
      "search_transcripts",
      "send_message",
      "send_to_self",
    ]);
  });

  it("reports versions and the Teams session", async () => {
    const { data } = await call("get_version");
    expect(data).toMatchObject({ server: VERSION, extension: EXTENSION_VERSION, extensionSupported: true, missingFeatures: [], role: "hub", teams: { teamsTabs: 1 } });
  });

  // #96: npm run build wrote dist/build.json, and the server reads its build from there.
  it("reports the build id that npm run build wrote, with no restart needed", async () => {
    const { data } = await call("get_version");
    expect(data.build).toMatch(/^[0-9a-f]{12}$/);
    expect(data.restartNeeded).toBe(false);
    expect(JSON.parse(readFileSync("dist/build.json", "utf8"))).toEqual({ version: VERSION, buildId: data.build });
  });

  it("lists teams without ids unless asked", async () => {
    expect((await call("list_teams")).data).toEqual({ teams: [{ name: "Engineering", channels: [{ name: "General", general: true }] }] });
    expect((await call("list_teams", { include_ids: true })).data.teams[0].channels[0].id).toBe("19:g@thread.tacv2");
  });

  it("passes the extension's note for an account in no teams through, with and without ids", async () => {
    inNoTeams = true;
    try {
      expect((await call("list_teams")).data).toEqual({ teams: [], note: NO_TEAMS_NOTE });
      expect((await call("list_teams", { include_ids: true })).data).toEqual({ teams: [], note: NO_TEAMS_NOTE });
    } finally {
      inNoTeams = false;
    }
  });

  it("passes chat filters through", async () => {
    await call("list_chats", { query: "bo", unread_only: true });
    expect(calls.at(-1)).toEqual({ method: "listChats", params: { query: "bo", unreadOnly: true, limit: 30 } });
  });

  it("1.4: reads messages, asks the extension to cut long texts, and cuts them itself for an extension that did not", async () => {
    const { data } = await call("read_messages", { conversation: "Engineering/General", max_length: 100, reply_to: "1" });
    expect(calls.at(-1)?.params).toEqual({ conversation: "Engineering/General", limit: 30, threadId: "1", includeSystem: false, maxLength: 100 });
    expect(data.messages[0]).toMatchObject({ text: `${"x".repeat(100)}…`, truncated: true });
    expect(data.messages[0].replies[0]).toMatchObject({ text: `${"y".repeat(100)}…`, truncated: true });
  });

  it("1.1: refuses a cursor longer than 4096 characters without asking the extension", async () => {
    const before = calls.length;
    expect((await call("read_messages", { conversation: "Engineering/General", cursor: "a".repeat(4097) })).isError).toBe(true);
    expect(calls.length).toBe(before);
  });

  it("returns extension errors as tool errors", async () => {
    expect(await call("read_messages", { conversation: "nobody" })).toEqual({ isError: true, data: 'No chat or channel matches "nobody".' });
  });

  it("searches messages and finds people", async () => {
    expect((await call("search_messages", { query: "budget" })).data.total).toBe(1);
    expect((await call("find_people", { query: "bo" })).data.people[0].email).toBe("bo@x.com");
  });

  it("#350: find_people for yourself passes the extension's note on; for a colleague, no note", async () => {
    expect(await call("find_people", { query: "Pat Lee" })).toEqual({ isError: false, data: { count: 0, people: [], note: SELF_NOTE } });
    const colleague = await call("find_people", { query: "bo" });
    expect(colleague.isError).toBe(false);
    expect(colleague.data).not.toHaveProperty("note");
  });

  it("#350: find_people's description says Teams' people search doesn't list you", async () => {
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "find_people")?.description).toMatch(/doesn't list you \(the signed-in account\)/);
  });

  it("starts a chat with people, and needs exactly one of conversation or to", async () => {
    await call("send_message", { to: ["Bo Kim", "ana@x.com"], title: "Plan", text: "Hi" });
    expect(calls.at(-1)).toEqual({ method: "requestSend", params: { to: ["Bo Kim", "ana@x.com"], title: "Plan", text: "Hi" } });
    const before = calls.length;
    expect((await call("send_message", { text: "Hi" })).isError).toBe(true);
    expect((await call("send_message", { conversation: "Bo Kim", to: ["Bo Kim"], text: "Hi" })).isError).toBe(true);
    expect(calls.length).toBe(before);
  });

  it("only requests a send; the extension asks the user", async () => {
    const { data } = await call("send_message", { conversation: "Bo Kim", text: "Hi" });
    expect(calls.at(-1)).toEqual({ method: "requestSend", params: { conversation: "Bo Kim", text: "Hi" } });
    expect(data).toEqual({ sent: false, reason: "The user declined; nothing was sent." });
  });

  it("lists meetings and reads transcripts with the extension's parameter names", async () => {
    expect((await call("list_meetings", { transcript_only: true })).data.meetings[0].transcriptOnly).toBe(true);
    const { data } = await call("read_transcript", { meeting: "Sync", from: "10:00", max_length: 5000 });
    expect(data.params).toEqual({ meeting: "Sync", from: "10:00", maxLength: 5000 });
    expect((await call("read_transcript", { meeting: "Sync", from: "ten" })).isError).toBe(true);
  });

  // #179: one search reads at most 20 meetings, so a search across them stays within its Teams request budget.
  it("search_transcripts takes at most 20 meetings", async () => {
    expect((await call("search_transcripts", { query: "budget", meetings: 20 })).data.params).toEqual({ query: "budget", meetings: 20, limit: 30 });
    expect((await call("search_transcripts", { query: "budget", meetings: 21 })).isError).toBe(true);
  });
});
