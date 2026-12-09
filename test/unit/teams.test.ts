import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the extension
import * as teams from "../../extension/teams.js";
import { fakeJwt } from "../helpers/jwt.js";

const OID = "99999999-8888-4777-8666-555555555555";

describe("session capture", () => {
  it("knows each Teams service and its base URL", () => {
    expect(teams.serviceOf("https://teams.cloud.microsoft/api/chatsvc/kr/v1/users/ME/properties")).toEqual({
      service: "chatsvc",
      base: "https://teams.cloud.microsoft/api/chatsvc/kr",
      region: "kr",
    });
    expect(teams.serviceOf(`https://teams.cloud.microsoft/api/mt/apac/beta/users/${OID}/profilepicturev2/8:orgid:x`)).toEqual({
      service: "mt",
      base: "https://teams.cloud.microsoft/api/mt/apac",
      region: "apac",
      oid: OID,
    });
    expect(teams.serviceOf("https://teams.microsoft.com/api/csa/emea/api/v1/teams/users/me")?.base).toBe(
      "https://teams.microsoft.com/api/csa/emea",
    );
    expect(teams.serviceOf("https://kr.ng.msg.teams.microsoft.com/v1/users/ME/conversations")).toMatchObject({
      service: "chatsvc",
      base: "https://kr.ng.msg.teams.microsoft.com",
    });
    expect(teams.serviceOf("https://substrate.office.com/search/api/v1/suggestions")).toEqual({
      service: "substrate",
      base: "https://substrate.office.com",
    });
    expect(teams.serviceOf("https://teams.cloud.microsoft/v2/")).toBeNull();
    expect(teams.serviceOf("not a url")).toBeNull();
  });

  it("keeps only the credential headers, and only from requests that carry credentials", () => {
    const h = (name: string, value: string) => ({ name, value });
    expect(teams.pickHeaders([h("Authorization", "Bearer x"), h("Cookie", "c"), h("x-ms-client-version", "1")])).toEqual({
      authorization: "Bearer x",
      "x-ms-client-version": "1",
    });
    expect(teams.pickHeaders([h("Authentication", "skypetoken=y")])).toEqual({ authentication: "skypetoken=y" });
    expect(teams.pickHeaders([h("x-ms-client-version", "1")])).toBeNull();
  });

  it("moves chatsvc paging links onto the base we send requests to", () => {
    expect(
      teams.rebase("https://kr.ng.msg.teams.microsoft.com/v1/users/ME/conversations/19%3Aa/messages?syncState=s", "https://teams.cloud.microsoft/api/chatsvc/kr"),
    ).toBe("https://teams.cloud.microsoft/api/chatsvc/kr/v1/users/ME/conversations/19%3Aa/messages?syncState=s");
  });
});

describe("message content", () => {
  it("turns message HTML into readable text", () => {
    const html =
      '<p>Hi <span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="0">Ana</span>,</p><p>see <a href="https://x.com/doc">the doc</a> &amp; <a href="https://x.com">https://x.com</a> <img alt="😀" src="e.png"></p><ul><li>one</li><li>two</li></ul>';
    expect(teams.htmlToText(html)).toBe("Hi Ana,\n\nsee the doc (https://x.com/doc) & https://x.com 😀\n\n• one\n• two");
  });

  it("shows a quoted reply as > lines", () => {
    const html = '<blockquote itemtype="http://schema.skype.com/Reply"><strong>Bo</strong><p>original</p></blockquote><p>answer</p>';
    expect(teams.htmlToText(html)).toBe("> Bo\n> original\n\nanswer");
  });

  it("leaves plain text alone and decodes entities", () => {
    expect(teams.htmlToText("  plain  ")).toBe("plain");
    expect(teams.decodeEntities("&lt;a&gt; &#39;b&#x27; &nbsp;")).toBe("<a> 'b'  ");
  });

  it("writes text as escaped HTML paragraphs with clickable links", () => {
    expect(teams.textToHtml("a < b & c\n\nhttps://x.com/p?q=1.")).toBe(
      '<p>a &lt; b &amp; c</p><p>&nbsp;</p><p><a href="https://x.com/p?q=1">https://x.com/p?q=1</a>.</p>',
    );
  });

  it("makes 19-digit client message ids", () => {
    expect(teams.clientMessageId()).toMatch(/^[1-9]\d{18}$/);
  });
});

const msg = (id: string, time: string, extra: Record<string, unknown> = {}) => ({
  id,
  originalarrivaltime: time,
  messagetype: "RichText/Html",
  content: `<p>m${id}</p>`,
  imdisplayname: "Ana Lee",
  from: `https://kr.ng.msg.teams.microsoft.com/v1/users/ME/contacts/8:orgid:${OID}`,
  ...extra,
});

describe("messages", () => {
  it("parses a message with files, reactions, edits", () => {
    const m = teams.parseMessage(
      msg("1", "2026-10-10T08:00:00.000Z", {
        properties: {
          edittime: "1791631460008",
          files: JSON.stringify([{ fileName: "plan.xlsx", fileType: "xlsx", fileInfo: { shareUrl: "https://sp/plan" } }]),
          emotions: [{ key: "like", users: [{ mri: "8:orgid:a" }, { mri: "8:orgid:b" }] }, { key: "heart", users: [] }],
        },
      }),
    );
    expect(m).toEqual({
      id: "1",
      time: "2026-10-10T08:00:00.000Z",
      from: { name: "Ana Lee", mri: `8:orgid:${OID}` },
      text: "m1",
      edited: new Date(1791631460008).toISOString(),
      files: [{ name: "plan.xlsx", url: "https://sp/plan", type: "xlsx" }],
      reactions: [{ reaction: "like", count: 2 }],
    });
  });

  it("empties deleted messages and marks system events", () => {
    expect(teams.parseMessage(msg("2", "2026-10-10T08:00:00Z", { properties: { deletetime: "1" } }))).toMatchObject({ text: "", deleted: true });
    expect(teams.parseMessage(msg("3", "2026-10-10T08:00:00Z", { messagetype: "ThreadActivity/AddMember", content: "<addmember/>" })).system).toBe(
      "ThreadActivity/AddMember",
    );
  });

  it("orders a chat oldest first and drops system events unless asked", () => {
    const raw = [
      msg("3", "2026-10-10T10:00:00Z"),
      msg("2", "2026-10-10T09:00:00Z", { messagetype: "Event/Call" }),
      msg("1", "2026-10-10T08:00:00Z"),
    ];
    expect(teams.buildConversation(raw).map((m: { id: string }) => m.id)).toEqual(["1", "3"]);
    expect(teams.buildConversation(raw, { includeSystem: true }).map((m: { id: string }) => m.id)).toEqual(["1", "2", "3"]);
  });

  it("nests channel replies under their post, and keeps replies whose post wasn't read", () => {
    const ch = "19:abc@thread.tacv2";
    const raw = [
      msg("30", "2026-10-10T10:00:00Z", { conversationLink: `x/${ch};messageid=10` }),
      msg("20", "2026-10-10T09:00:00Z", { conversationLink: `x/${ch};messageid=5` }),
      msg("10", "2026-10-10T08:00:00Z", { conversationLink: `x/${ch};messageid=10` }),
      msg("11", "2026-10-10T08:30:00Z", { conversationLink: `x/${ch}` }),
    ];
    const posts = teams.buildConversation(raw, { channel: true });
    expect(posts.map((p: { id: string }) => p.id)).toEqual(["10", "11", "20"]);
    expect(posts[0].replies.map((r: { id: string }) => r.id)).toEqual(["30"]);
    expect(posts[2].replyTo).toBe("5");
  });
});

describe("teams and chats", () => {
  it("parses teams with their channels", () => {
    const json = {
      teams: [
        {
          id: "19:t@thread.tacv2",
          displayName: "Engineering",
          channels: [
            { id: "19:g@thread.tacv2", displayName: "General", isGeneral: true },
            { id: "19:p@thread.tacv2", displayName: "Secret", membershipType: "private" },
            { id: "19:d@thread.tacv2", displayName: "Gone", isDeleted: true },
          ],
        },
      ],
    };
    expect(teams.parseTeams(json)).toEqual([
      {
        id: "19:t@thread.tacv2",
        name: "Engineering",
        channels: [
          { id: "19:g@thread.tacv2", name: "General", general: true },
          { id: "19:p@thread.tacv2", name: "Secret", membership: "private" },
        ],
      },
    ]);
  });

  it("parses the chat list and names untitled chats after the other members", () => {
    const me = `8:orgid:${OID}`;
    const [one, group] = teams.parseCsaChats({
      chats: [
        {
          id: `19:${OID}_x@unq.gbl.spaces`,
          chatType: "oneOnOne",
          members: [{ mri: me }, { mri: "8:orgid:x" }],
          isRead: false,
          lastMessage: { imdisplayname: "Bo Kim", content: "<p>hi</p>", composetime: "2026-10-10T08:00:00Z" },
        },
        { id: "19:g@thread.v2", chatType: "group", title: "Launch", members: [{ mri: me }] },
      ],
    });
    expect(one).toMatchObject({ kind: "oneOnOne", unread: true, lastMessage: { from: "Bo Kim", preview: "hi", time: "2026-10-10T08:00:00.000Z" } });
    expect(teams.chatTitle(one, new Map([["8:orgid:x", "Bo Kim"]]), me)).toBe("Bo Kim");
    expect(teams.chatTitle(group, new Map(), me)).toBe("Launch");
  });

  it("finds one conversation by id, Team/Channel, title or person", () => {
    const lists = {
      teams: [{ id: "T", name: "Engineering", channels: [{ id: "19:g@thread.tacv2", name: "General" }] }],
      chats: [
        { id: "19:a@unq.gbl.spaces", kind: "oneOnOne", title: "Bo Kim", memberNames: ["Bo Kim"] },
        { id: "19:b@thread.v2", kind: "group", title: "Bo Kim, Ana Lee", memberNames: ["Bo Kim", "Ana Lee"] },
        { id: "19:c@thread.v2", kind: "group", title: "Launch planning", memberNames: [] },
        { id: "19:d@thread.v2", kind: "group", title: "Launch party", memberNames: [] },
      ],
    };
    expect(teams.resolveConversation("19:x@thread.v2;messageid=5", lists).id).toBe("19:x@thread.v2");
    expect(teams.resolveConversation("engineering/general", lists)).toMatchObject({ id: "19:g@thread.tacv2", kind: "channel", title: "Engineering/General" });
    expect(teams.resolveConversation("Bo Kim", lists).id).toBe("19:a@unq.gbl.spaces");
    expect(teams.resolveConversation("bo", lists).id).toBe("19:a@unq.gbl.spaces"); // the 1:1 beats a group with Bo
    expect(teams.resolveConversation("launch planning", lists).id).toBe("19:c@thread.v2");
    expect(() => teams.resolveConversation("launch", lists)).toThrow(/matches 2 conversations/);
    expect(() => teams.resolveConversation("nobody", lists)).toThrow(/No chat or channel matches/);
  });
});

describe("people and search", () => {
  it("parses short profiles", () => {
    expect(
      teams.parseProfiles({ value: [{ mri: "8:orgid:x", displayName: "Bo Kim", email: "bo@x.com", jobTitle: "PM", userType: "Guest" }] }),
    ).toEqual([{ mri: "8:orgid:x", name: "Bo Kim", email: "bo@x.com", jobTitle: "PM", userType: "Guest" }]);
  });

  it("parses people suggestions", () => {
    const json = {
      Groups: [
        {
          Suggestions: [
            { EntityType: "People", DisplayName: "Bo Kim", EmailAddresses: ["bo@x.com"], ExternalDirectoryObjectId: "ABC", JobTitle: "PM" },
            { EntityType: "Text", DisplayName: "bo" },
          ],
        },
      ],
    };
    expect(teams.parseSuggestions(json)).toEqual([{ name: "Bo Kim", email: "bo@x.com", mri: "8:orgid:abc", jobTitle: "PM" }]);
  });
});

describe("#350: queryMeansMe, a people search for the signed-in user", () => {
  const me = { name: "Pat Lee (CONTOSO EU)", addresses: ["pat.lee@contoso.example"], mri: `8:orgid:${OID}` };

  it("my full name, with or without the org suffix, in any order and case", () => {
    for (const q of ["Pat Lee (CONTOSO EU)", "Pat Lee", "pat lee", "Lee, Pat", "  PAT  LEE "]) expect(teams.queryMeansMe(q, me), q).toBe(true);
  });

  it("one whole word of my name: the first name or the surname", () => {
    expect(teams.queryMeansMe("Pat", me)).toBe(true);
    expect(teams.queryMeansMe("lee", me)).toBe(true);
    expect(teams.queryMeansMe("Pat Lee CONTOSO", me)).toBe(true);
  });

  it("not a word of my name only in part, nor another person's full name that shares a word", () => {
    for (const q of ["Pa", "Patrick", "Pat Kim", "Lee Ann", "Alex Doe"]) expect(teams.queryMeansMe(q, me), q).toBe(false);
  });

  it("not the org suffix alone: everyone in the org has it", () => {
    for (const q of ["CONTOSO EU", "contoso", "EU", "(CONTOSO EU)"]) expect(teams.queryMeansMe(q, me), q).toBe(false);
  });

  it("an email: only one of my own addresses, in any case", () => {
    expect(teams.queryMeansMe("Pat.Lee@Contoso.example", me)).toBe(true);
    expect(teams.queryMeansMe("alex.doe@contoso.example", me)).toBe(false);
    expect(teams.queryMeansMe("pat.lee@contoso.example", { ...me, addresses: [] })).toBe(false);
  });

  it("the part of my address before the @, as words of my name", () => {
    expect(teams.queryMeansMe("pat.lee", me)).toBe(true);
  });

  it("my MRI", () => {
    expect(teams.queryMeansMe(`8:orgid:${OID.toUpperCase()}`, me)).toBe(true);
    expect(teams.queryMeansMe("8:orgid:11111111-2222-4333-8444-555555555555", me)).toBe(false);
  });

  it("a name in another script with its romanization in parentheses: either part, or a word of it", () => {
    const kim = { name: "김민준(KIM MIN JUN)", addresses: [], mri: null };
    for (const q of ["김민준", "KIM MIN JUN", "Kim", "김민준(KIM MIN JUN)"]) expect(teams.queryMeansMe(q, kim), q).toBe(true);
    for (const q of ["kim minjun", "김"]) expect(teams.queryMeansMe(q, kim), q).toBe(false);
  });

  it("review: a Hangul query of 2 or more syllables that is part of a Hangul word of my name; not 1 syllable", () => {
    const minjun = { name: "김민준 (CONTOSO EU)", addresses: [], mri: null };
    for (const q of ["민준", "김민", "김민준"]) expect(teams.queryMeansMe(q, minjun), q).toBe(true);
    for (const q of ["김", "준", "민준김", "박민준"]) expect(teams.queryMeansMe(q, minjun), q).toBe(false);
  });

  it("review: Unicode forms don't matter: NFD Hangul and full-width Latin, in the query or the name", () => {
    const minjun = { name: "김민준 (CONTOSO EU)", addresses: [], mri: null };
    expect(teams.queryMeansMe("김민준".normalize("NFD"), minjun)).toBe(true);
    expect(teams.queryMeansMe("민준", { ...minjun, name: minjun.name.normalize("NFD") })).toBe(true);
    expect(teams.queryMeansMe("Ｐａｔ Ｌｅｅ", me)).toBe(true);
    expect(teams.queryMeansMe("pat", { ...me, name: "Ｐａｔ Ｌｅｅ （ＣＯＮＴＯＳＯ ＥＵ）" })).toBe(true);
    expect(teams.queryMeansMe("contoso", { ...me, name: "Ｐａｔ Ｌｅｅ （ＣＯＮＴＯＳＯ ＥＵ）" })).toBe(false);
  });

  it("review: a name that isn't in the display name (a Korean name when it is romanized) can't be matched", () => {
    expect(teams.queryMeansMe("이팻", me)).toBe(false);
  });

  it("nothing known about me, or an empty query: no match", () => {
    expect(teams.queryMeansMe("Pat Lee", { name: null, addresses: [], mri: null })).toBe(false);
    expect(teams.queryMeansMe("", me)).toBe(false);
    expect(teams.queryMeansMe("  ()  ", me)).toBe(false);
  });
});

describe("#361: chatsvc's conversation list (list_chats' fallback when csa can't be had)", () => {
  // The shape assumed from Teams' own GET /v1/users/ME/conversations?view=msnp24Equivalent; not yet
  // checked live (#361 leaves that to a maintainer), so parsing must not throw on missing fields.
  const me = `8:orgid:${OID}`;
  const other = "8:orgid:00000000-0000-4000-8000-0000000000b1";
  const conversations = {
    conversations: [
      {
        id: `19:${OID}_00000000-0000-4000-8000-0000000000b1@unq.gbl.spaces`,
        threadProperties: { threadType: "chat", productThreadType: "OneOnOneChat" },
        properties: { consumptionhorizon: "1767225500000;1767225500000;0" },
        lastMessage: { id: "1767225600000", from: `https://emea.ng.msg.teams.microsoft.com/v1/users/ME/contacts/${other}`, imdisplayname: "김민준", content: "<p>안녕하세요</p>", originalarrivaltime: "2026-01-01T00:00:00.000Z" },
      },
      {
        id: "19:00000000000000000000000000000001@thread.v2",
        threadProperties: { threadType: "chat", topic: "CONTOSO launch" },
        properties: { consumptionhorizon: "1767225600000;1767225600000;0" },
        lastMessage: { id: "1767225600000", from: me, imdisplayname: "Alex Doe", content: "done", originalarrivaltime: "2026-01-01T00:00:00.000Z" },
      },
      { id: "19:00000000000000000000000000000002@thread.v2", threadProperties: { threadType: "chat" } },
      { id: "19:00000000000000000000000000000003@thread.tacv2", threadProperties: { threadType: "topic", topic: "General" } },
      { id: "19:meeting_00000000000000000000000000000004@thread.v2", threadProperties: { threadType: "meeting", topic: "Weekly sync" } },
      { id: "48:notes", threadProperties: {} },
    ],
  };

  it("parses each conversation's kind, title, last message, its sender (lastFrom) and unread state", () => {
    const [one, titled, group, channel, meeting, self] = teams.parseConversations(conversations);
    expect(one).toMatchObject({ kind: "oneOnOne", title: null, lastFrom: other, unread: true, lastMessage: { from: "김민준", preview: "안녕하세요", time: "2026-01-01T00:00:00.000Z" } });
    expect(titled).toMatchObject({ kind: "group", title: "CONTOSO launch", lastFrom: me, unread: undefined });
    expect(group).toMatchObject({ kind: "group", title: null, lastFrom: null, lastMessage: null, unread: undefined });
    expect(channel.kind).toBe("channel");
    expect(meeting.kind).toBe("meeting");
    expect(self.kind).toBe("self");
  });

  it("names an untitled 1:1 after its last message's sender, unless that is me; an untitled group stays unnamed", () => {
    const [one, titled, group, , , self] = teams.parseConversations(conversations);
    expect(teams.chatTitle(one, new Map(), me)).toBe("김민준");
    expect(teams.chatTitle({ ...one, lastFrom: me, lastMessage: { ...one.lastMessage, from: "Alex Doe" } }, new Map(), me)).toBeNull();
    expect(teams.chatTitle(titled, new Map(), me)).toBe("CONTOSO launch");
    expect(teams.chatTitle(group, new Map(), me)).toBeNull();
    expect(teams.chatTitle(self, new Map(), me)).toBe("(notes to self)");
  });

  it("follows a backward link only to the next page of the conversation list itself", () => {
    const next = "/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=100&syncState=abc";
    expect(teams.conversationListPage(`https://emea.ng.msg.teams.microsoft.com${next}`)).toBe(next);
    expect(teams.conversationListPage(`https://teams.cloud.microsoft/api/chatsvc/emea${next}`)).toBe(next);
    expect(teams.conversationListPage(next)).toBe(next);
    const bad = [
      null,
      "",
      42,
      "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations/19:x@thread.v2/messages?pageSize=20",
      "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/properties",
      "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations/../properties",
      "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations/%2e%2e/properties",
      "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations?x=1#frag",
      "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations\\..\\properties",
      "/v2/users/ME/conversations",
    ];
    for (const link of bad) expect(teams.conversationListPage(link), String(link)).toBeNull();
  });

  it("never throws on a missing or odd shape", () => {
    expect(teams.parseConversations(null)).toEqual([]);
    expect(teams.parseConversations({ conversations: "x" })).toEqual([]);
    expect(teams.parseConversations({ conversations: [null, 5, { id: 7 }, {}] })).toEqual([]);
  });

  it("keeps a chat whose last sender has a malformed escape, with no sender (#361 review S1)", () => {
    const [chat] = teams.parseConversations({
      conversations: [
        { id: "19:a_b@unq.gbl.spaces", lastMessage: { id: "5", imdisplayname: "김민준", from: "https://x/v1/users/ME/contacts/8:orgid:%E0%A4%A" } },
      ],
    });
    expect(chat).toMatchObject({ id: "19:a_b@unq.gbl.spaces", lastFrom: null });
  });
});

describe("shapes seen live", () => {
  it("reads csa's chat list: isOneOnOne, camelCase last message, bots named after their last message", () => {
    const me = `8:orgid:${OID}`;
    const [person, bot, gone] = teams.parseCsaChats({
      chats: [
        { id: "19:a_b@unq.gbl.spaces", chatType: "chat", isOneOnOne: true, isRead: true, members: [{ mri: me }, { mri: "8:orgid:x" }],
          lastMessage: { imDisplayName: "Bo", originalArrivalTime: "2026-10-01T08:26:06.3000000Z", content: "<p>\n  hi\n</p>", from: me } },
        { id: "19:c_d@unq.gbl.spaces", chatType: "chat", isOneOnOne: true, members: [{ mri: me }, { mri: "28:bot" }],
          lastMessage: { imDisplayName: "Jira Cloud", messageType: "RichText/Media_Card", content: "Card - access it on https://go.skype.com/cards.unsupported  . Card   29:1VHec0 You have 37 overdue", from: "https://x/v1/users/ME/contacts/28:bot" } },
        { id: "19:e@thread.v2", chatType: "chat", isConversationDeleted: true, members: [] },
      ],
    });
    expect(gone).toBeUndefined();
    expect(person).toMatchObject({ kind: "oneOnOne", lastMessage: { from: "Bo", time: "2026-10-01T08:26:06.300Z", preview: "hi" } });
    expect(bot.lastMessage.preview).toBe("[card] You have 37 overdue");
    expect(teams.chatTitle(bot, new Map(), me)).toBe("Jira Cloud");
    expect(teams.chatTitle(person, new Map(), me)).toBeNull(); // my own last message doesn't name the chat
  });

  it("shows pasted pictures as [image] and ignores line breaks in the HTML source", () => {
    const html = '<p>status:</p>\n<p>&nbsp;</p>\n<p><img src="https://x/views/imgo" itemtype="http://schema.skype.com/AMSImage" alt="image"></p>';
    expect(teams.htmlToText(html)).toBe("status:\n\n[image]");
  });

  it("reads bot cards (base64 Adaptive Card JSON in <Swift>) as text", () => {
    const card = {
      attachments: [{ content: { type: "AdaptiveCard", body: [
        { type: "RichTextBlock", inlines: [{ type: "TextRun", text: "You have " }, { type: "TextRun", text: "2 overdue items" }] },
        { type: "Container", items: [{ type: "ColumnSet", columns: [
          { type: "Column", items: [{ type: "Image", url: "x" }] },
          { type: "Column", items: [{ type: "TextBlock", text: "MLYP-668 Koppelbox ✓" }] },
        ] }, { type: "ColumnSet", columns: [{ type: "Column", items: [{ type: "Badge", text: "2 Oct" }] }, { type: "Column", items: [{ type: "TextBlock", text: "P1" }] }] }] },
        { type: "FactSet", facts: [{ title: "Status", value: "Open" }] },
      ] } }],
    };
    const b64 = Buffer.from(JSON.stringify(card)).toString("base64");
    const content = `<URIObject type="SWIFT.1">Card - access it on <a href="https://go.skype.com/cards.unsupported">https://go.skype.com/cards.unsupported</a>. <Title>Card</Title><Swift b64="${b64}"></Swift></URIObject>`;
    expect(teams.parseMessage(msg("9", "2026-10-09T06:23:52Z", { messagetype: "RichText/Media_Card", content })).text).toBe(
      "[card]\nYou have 2 overdue items\nMLYP-668 Koppelbox ✓\n2 Oct · P1\nStatus: Open",
    );
  });

  it("maps search results to their conversation and message", () => {
    const json = {
      EntitySets: [{ ResultSets: [{ Total: 8, Results: [{
        HitHighlightedSummary: "the <c0>EMC</c0>   report",
        Source: {
          ClientConversationId: "19:a_b@unq.gbl.spaces;messageid=1790749785801",
          ClientThreadId: "19:a_b@unq.gbl.spaces",
          InternetMessageId: "1790749785801",
          DateTimeReceived: "2026-09-30T06:29:45.801Z",
          From: { EmailAddress: { Name: "Bo Kim", Address: "bo@x.com" } },
          Extensions: { SkypeSpaces_ConversationPost_Extension_FromSkypeInternalId: "8:orgid:x", SkypeSpaces_ConversationPost_Extension_ThreadType: "chat" },
        },
      }] }] }],
    };
    expect(teams.parseSearch(json)).toEqual({ total: 8, results: [{
      conversationId: "19:a_b@unq.gbl.spaces", messageId: "1790749785801", time: "2026-09-30T06:29:45.801Z",
      from: "Bo Kim", fromEmail: "bo@x.com", fromMri: "8:orgid:x", threadType: "chat", text: "the EMC report",
    }] });
  });
});

describe("new chats", () => {
  const me = `8:orgid:${OID}`;
  const people = [
    { name: "Novak, Jana (QA)", email: "jana.novak@example.com", mri: null },
    { name: "김민준(KIM MIN JUN)", email: "minjun.kim@example.com", mri: "8:orgid:11111111-2222-4333-8444-555555555555" },
    { name: "Kim, Bo", email: "bo@x.com", mri: "8:orgid:b0" },
    { name: "Kim, Bora", email: "bora@x.com", mri: "8:orgid:b1" },
  ];

  it("picks one person by email, by the only result, or by an exact full name", () => {
    expect(teams.pickPerson("BO@x.com", people, me).mri).toBe("8:orgid:b0");
    expect(teams.pickPerson("김민준", [people[1]], me).mri).toBe(people[1].mri);
    expect(teams.pickPerson("Bo Kim", people.slice(2), me).mri).toBe("8:orgid:b0"); // "Kim, Bo" ~ "Bo Kim"
    // The part in parentheses is a name too (seen live: several Kims come back for this query).
    expect(teams.pickPerson("KIM MIN JUN", people, me).mri).toBe(people[1].mri);
    expect(teams.pickPerson("min jun kim", people, me).mri).toBe(people[1].mri);
  });

  it("refuses ambiguous names, nobody, and people without a Teams id", () => {
    expect(() => teams.pickPerson("Kim", people.slice(1), me)).toThrow(/matches 3 people/);
    expect(() => teams.pickPerson("nobody@x.com", people, me)).toThrow(/Nobody found/);
    expect(() => teams.pickPerson("Jana Novak", [people[0]], me)).toThrow(/no Teams account/);
    expect(() => teams.pickPerson("me", [{ name: "Me", email: "m@x.com", mri: me }], me)).toThrow(/Nobody found/);
  });

  it("derives the 1:1 chat id from both object ids, sorted (as Teams does)", () => {
    expect(teams.oneOnOneId(me, "8:orgid:11111111-2222-4333-8444-555555555555")).toBe(
      `19:11111111-2222-4333-8444-555555555555_${OID}@unq.gbl.spaces`,
    );
    expect(teams.oneOnOneId(me, "28:bot")).toBeNull();
  });

  it("reuses an existing chat with exactly those people", () => {
    const chats = [
      { id: "1on1", kind: "oneOnOne", title: "Bo", members: [me, "8:orgid:b0"] },
      { id: "group", kind: "group", title: "Plan", members: ["8:orgid:b1", me, "8:orgid:b0"] },
      { id: "meet", kind: "meeting", title: "M", members: [me, "8:orgid:b0", "8:orgid:b1"] },
    ];
    expect(teams.findExistingChat(chats, ["8:orgid:b0"], me)?.id).toBe("1on1");
    expect(teams.findExistingChat(chats, ["8:orgid:b0", "8:orgid:b1"], me)?.id).toBe("group");
    expect(teams.findExistingChat(chats, ["8:orgid:b0", "8:orgid:b1"], me, "Other")).toBeNull();
    expect(teams.findExistingChat(chats, ["8:orgid:b1"], me)).toBeNull();
  });

  it("reads the new chat's id from the Location header or the body", () => {
    expect(teams.threadIdFrom("https://x/api/chatsvc/kr/v1/threads/19%3Aabc%40thread.v2", null)).toBe("19:abc@thread.v2");
    expect(teams.threadIdFrom(null, { id: "19:def@thread.v2" })).toBe("19:def@thread.v2");
    expect(teams.threadIdFrom(null, {})).toBeNull();
  });
});

describe("meetings", () => {
  const me = "8:orgid:00000000-0000-0000-0000-00000000000a";
  const csa = {
    chats: [
      { id: "19:a@unq.gbl.spaces", chatType: "chat", tenantId: "home" },
      { id: "19:b@thread.v2", chatType: "chat", tenantId: "home" },
      {
        id: "19:meeting_A@thread.v2",
        chatType: "meeting",
        tenantId: "home",
        title: "Sync",
        lastJoinAt: "2026-10-01T07:00:00Z",
        meetingInformation: { subject: "Weekly sync", startTime: "2026-07-21T07:00:00Z", endTime: "2026-07-21T08:00:00Z", organizerId: "0000000a", eventRecurrencePattern: { patternType: 2 }, meetingJoinUrl: "https://teams.microsoft.com/l/meetup-join/x" },
        meetingObjectsConfig: { configurations: { transcriptConfig: { hasTranscript: true } } },
        lastMessage: { imDisplayName: "Bo", originalArrivalTime: "2026-10-06T08:01:51.238Z", content: "<p>bye</p>", messageType: "RichText/Html" },
      },
      { id: "19:meeting_B@thread.v2", chatType: "meeting", tenantId: "other", title: "Customer review" },
      { id: "19:meeting_C@thread.v2", chatType: "meeting", tenantId: "home", isConversationDeleted: true },
    ],
  };

  it("lists meeting chats with their meeting, marking another organization's", () => {
    expect(teams.homeTenant(csa)).toBe("home");
    const [a, b, ...rest] = teams.parseCsaMeetings(csa);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ id: "19:meeting_A@thread.v2", title: "Weekly sync", start: "2026-07-21T07:00:00Z", recurring: true, hasTranscript: true, organizer: "8:orgid:0000000a", lastActivity: "2026-10-06T08:01:51.238Z" });
    expect(a.external).toBeUndefined();
    expect(b).toMatchObject({ title: "Customer review", external: true, start: null });
  });

  const started = {
    messagetype: "Event/Call",
    originalarrivaltime: "2026-10-06T06:55:10.8630000Z",
    properties: { skypeguid: "call-1" },
    content:
      '<partlist alt =""></partlist><meetingDetails><meetingDetails><organizerUpn>bo@x.com</organizerUpn><startTime>07/21/2026 07:00:00</startTime><instanceDetails><startTime>10/06/2026 07:00:00 +00:00</startTime><endTime>10/06/2026 08:00:00 +00:00</endTime><subject>Weekly sync</subject></instanceDetails></meetingDetails></meetingDetails><callEventType>callStarted</callEventType>\n<conversationStartTime>10/06/2026 06:54:39</conversationStartTime>\n<callId>call-1</callId>',
  };
  const ended = {
    messagetype: "Event/Call",
    originalarrivaltime: "2026-10-06T08:06:54.0570000Z",
    properties: { skypeguid: "call-1" },
    content:
      `<ended/><partlist alt="" count="2"><part identity="${me}"><name>${me}</name><displayName>Pat Lee</displayName><duration>4335</duration></part><part identity="8:orgid:b"><name>8:orgid:b</name><displayName>Bo &amp; Co</displayName><duration>4335</duration></part></partlist><callEventType>callEnded</callEventType><callId>call-1</callId>`,
  };
  const recording = {
    messagetype: "RichText/Media_CallRecording",
    originalarrivaltime: "2026-10-06T08:10:00Z",
    content:
      '<URIObject type="Video.2/CallRecording.1"><RecordingStatus status="Success" code="200" /><Title>Weekly sync</Title><Identifiers><Id type="callId" value="call-1" /></Identifiers><RecordingContent contentTypes="Recording+Transcript" timestamp="2026-10-06T06:55:37Z" duration="1:10:47.42"><item type="amsTranscript" uri="https://kr-prod.asyncgw.teams.microsoft.com/v1/objects/0-x/views/transcript" /><item type="onedriveForBusinessVideo" uri="https://x-my.sharepoint.com/:v:/p/bo/abc" /><item type="onedriveForBusinessTranscript" uri="https://x-my.sharepoint.com/personal/bo/_api/v2.1/drives/d/items/i/versions/current/media/transcripts/t/content?a=1&amp;b=2" /></RecordingContent></URIObject>',
  };
  const inProgress = { ...recording, content: recording.content.replace('status="Success"', 'status="ChunkFinished"') };

  it("reads calls: when, who joined, recording and transcript", () => {
    expect(teams.callTime("10/06/2026 07:00:00 +00:00")).toBe("2026-10-06T07:00:00Z");
    expect(teams.parseRecording(inProgress)).toBeNull();
    expect(teams.parseRecording(recording)).toMatchObject({ callId: "call-1", seconds: 4247, video: "https://x-my.sharepoint.com/:v:/p/bo/abc" });
    const sessions = teams.meetingSessions([ended, recording, inProgress, started, { messagetype: "RichText/Html", content: "hi" }]);
    expect(sessions).toEqual([
      {
        callId: "call-1",
        subject: "Weekly sync",
        start: "2026-10-06T06:54:39Z",
        end: "2026-10-06T08:06:54Z",
        minutes: 72,
        scheduled: { start: "2026-10-06T07:00:00Z", end: "2026-10-06T08:00:00Z" },
        attendees: ["Pat Lee", "Bo & Co"],
        recording: "https://x-my.sharepoint.com/:v:/p/bo/abc",
        transcript: true,
        transcriptUrl: "https://x-my.sharepoint.com/personal/bo/_api/v2.1/drives/d/items/i/versions/current/media/transcripts/t/content?a=1&b=2",
      },
    ]);
  });

  const transcript = {
    entries: [
      { text: "Hello", speakerDisplayName: "Bo", startOffset: "00:00:01.5", endOffset: "00:00:03.5" },
      { text: "everyone.", speakerDisplayName: "Bo", startOffset: "00:00:04.0", endOffset: "00:00:05.0" },
      { text: " ", speakerDisplayName: "Ana", startOffset: "00:00:05.0", endOffset: "00:00:05.1" },
      { text: "The sample ships Monday.", speakerDisplayName: "Ana", startOffset: "00:01:00.0", endOffset: "00:02:00.0" },
      { text: "Which SAMPLE?", startOffset: "00:02:01.0", endOffset: "00:02:03.0" },
    ],
  };

  it("renders a transcript by speaker turn, from a point, and searches it", () => {
    expect(teams.transcriptLines(transcript)).toEqual([
      "[00:00:01] Bo: Hello everyone.",
      "[00:01:00] Ana: The sample ships Monday.",
      "[00:02:01] Unknown: Which SAMPLE?",
    ]);
    expect(teams.transcriptLines(transcript, { fromSeconds: 60 })[0]).toBe("[00:01:00] Ana: The sample ships Monday.");
    expect(teams.transcriptSpeakers(transcript)).toEqual([
      { name: "Ana", minutes: 1 },
      { name: "Bo", minutes: 0.1 },
      { name: "Unknown", minutes: 0 },
    ]);
    expect(teams.searchTranscript(transcript, "sample")).toEqual([
      { before: "[00:00:01] Bo: Hello everyone.", line: "[00:01:00] Ana: The sample ships Monday." },
      { before: "[00:01:00] Ana: The sample ships Monday.", line: "[00:02:01] Unknown: Which SAMPLE?" },
    ]);
    // A speaker's name doesn't count as what they said.
    expect(teams.searchTranscript(transcript, "ana")).toEqual([]);
  });

  /** As Stream writes it: every entry carries ids, a confidence and the language (#178). */
  const stream = {
    $schema: "http://stream.office.com/schemas/transcript.json",
    version: "1.0.0",
    type: "Transcript",
    entries: transcript.entries.map((e, i) => ({
      id: `3c4d5e6f-0000-4000-8000-000000000001/${i + 17}-0`,
      speechServiceResultId: `0000000${i}-1111-4222-8333-444444444444`,
      ...e,
      speakerId: "00000000-0000-4000-8000-00000000000a@00000000-0000-4000-8000-0000000000ff",
      confidence: 0.9123456,
      hasBeenEdited: false,
      roleId: `0000000${i}-aaaa-4bbb-8ccc-dddddddddddd`,
      ...(i ? { spokenLanguageTag: i === 1 ? "en-us" : "de-de" } : {}),
    })),
    events: [{ id: "e1", eventType: "Started" }],
  };

  it("#178: slimTranscript keeps only what read_transcript and search_transcripts read, and they answer the same", () => {
    const { transcript: slim } = teams.slimTranscript(stream);
    expect(slim).toEqual({
      entries: [
        { text: "Hello", speakerDisplayName: "Bo", startOffset: "00:00:01.5", endOffset: "00:00:03.5" },
        { text: "everyone.", speakerDisplayName: "Bo", startOffset: "00:00:04.0", endOffset: "00:00:05.0", spokenLanguageTag: "en-us" },
        { text: " ", speakerDisplayName: "Ana", startOffset: "00:00:05.0", endOffset: "00:00:05.1" },
        { text: "The sample ships Monday.", speakerDisplayName: "Ana", startOffset: "00:01:00.0", endOffset: "00:02:00.0" },
        { text: "Which SAMPLE?", startOffset: "00:02:01.0", endOffset: "00:02:03.0" },
      ],
    });
    // A `from` inside one speaker's run (Bo's second entry) starts the line there, as with the full JSON.
    for (const fromSeconds of [0, 4, 60]) expect(teams.transcriptLines(slim, { fromSeconds })).toEqual(teams.transcriptLines(stream, { fromSeconds }));
    expect(teams.transcriptLines(slim, { fromSeconds: 4 })[0]).toBe("[00:00:04] Bo: everyone.");
    expect(teams.transcriptSpeakers(slim)).toEqual(teams.transcriptSpeakers(stream));
    expect(teams.searchTranscript(slim, "sample")).toEqual(teams.searchTranscript(stream, "sample"));
    expect(slim.entries.find((e: { spokenLanguageTag?: string }) => e.spokenLanguageTag)?.spokenLanguageTag).toBe("en-us");
    expect(teams.slimTranscript({}).transcript).toEqual({ entries: [] });
  });

  it("#178: a slim transcript's size counts what it keeps, in UTF-8 bytes plus 128 bytes per entry", () => {
    const entry = { text: "Hi", speakerDisplayName: "Bo", startOffset: "00:00:01.0", endOffset: "00:00:02.0" };
    // 2 + 2 + 10 + 10 bytes of strings, and the entry's 128.
    expect(teams.slimTranscript({ entries: [entry] }).bytes).toBe(152);
    // What isn't kept isn't counted.
    expect(teams.slimTranscript({ entries: [{ ...entry, id: "3c4d5e6f-0000-4000-8000-000000000001/17-0", confidence: 0.5, roleId: "r".repeat(1000) }] }).bytes).toBe(152);
    // The first language is kept and counted, later ones aren't.
    expect(teams.slimTranscript({ entries: [{ ...entry, spokenLanguageTag: "en-us" }, { ...entry, spokenLanguageTag: "de-de" }] }).bytes).toBe(152 + 5 + 152);
    // UTF-8, not UTF-16 units: "Grüße" is 7 bytes (5 units), "한국" 6 (2 units), "👋" 4 (2 units).
    expect(teams.slimTranscript({ entries: [{ ...entry, text: "Grüße" }] }).bytes).toBe(152 - 2 + 7);
    expect(teams.slimTranscript({ entries: [{ ...entry, text: "한국" }] }).bytes).toBe(152 - 2 + 6);
    expect(teams.slimTranscript({ entries: [{ ...entry, text: "👋" }] }).bytes).toBe(152 - 2 + 4);
    expect(teams.slimTranscript({}).bytes).toBe(0);
  });
});

describe("traffic log", () => {
  it("records names, never values", () => {
    const entry = teams.summarizeRequest({
      url: "https://x-my.sharepoint.com/personal/a/_api/v2.1/items?format=json&tempauth=SECRET",
      method: "GET",
      type: "xmlhttprequest",
      requestHeaders: [{ name: "Authorization", value: "Bearer SECRET" }],
    });
    expect(JSON.stringify(entry)).not.toContain("SECRET");
    expect(entry).toMatchObject({ host: "x-my.sharepoint.com", queryParams: ["format", "tempauth"], headerNames: ["authorization"], auth: "bearer" });
    expect(teams.authScheme([{ name: "authentication", value: "skypetoken=SECRET" }])).toBe("authentication:skypetoken");
    let list = teams.recordTraffic([], entry, 1000);
    list = teams.recordTraffic(list, entry, 2000);
    list = teams.recordStatus(list, entry.key, 200);
    expect(list).toHaveLength(1);
    expect(teams.filterTraffic(list, { filter: "_api" })[0]).toMatchObject({ count: 2, status: 200, lastAt: "1970-01-01T00:00:02.000Z" });
    expect(teams.filterTraffic(list, { filter: "teams" })).toEqual([]);
    expect(teams.isTeamsOrigin("https://teams.cloud.microsoft")).toBe(true);
    expect(teams.isTeamsOrigin("https://evil.com")).toBe(false);
  });

  // #338: which tab a request came from, so api_traffic can show whether the background tab's
  // signed-in calls carry its tab id (Chrome reports a service or shared worker's as tabId -1).
  describe("#338: the tab a request came from", () => {
    const chat = (tabId: number) => ({
      url: "https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations?view=msnp24Equivalent",
      method: "GET",
      type: "xmlhttprequest",
      requestHeaders: [{ name: "Authorization", value: "Bearer SECRET" }],
      tabId,
    });

    it("tab is helper for the background tab, user for any other tab, worker for tabId -1", () => {
      expect(teams.summarizeRequest(chat(42), 42).tab).toBe("helper");
      expect(teams.summarizeRequest(chat(1), 42).tab).toBe("user");
      expect(teams.summarizeRequest(chat(1), null).tab).toBe("user");
      expect(teams.summarizeRequest(chat(-1), 42).tab).toBe("worker");
      expect(teams.summarizeRequest(chat(-1), null).tab).toBe("worker");
    });

    it("the same request from two tabs is logged once per tab, with its own count", () => {
      let list = teams.recordTraffic([], teams.summarizeRequest(chat(42), 42), 1000);
      list = teams.recordTraffic(list, teams.summarizeRequest(chat(-1), 42), 2000);
      list = teams.recordTraffic(list, teams.summarizeRequest(chat(-1), 42), 3000);
      expect(teams.filterTraffic(list).map((e: { tab: string; count: number }) => [e.tab, e.count])).toEqual([
        ["worker", 2],
        ["helper", 1],
      ]);
    });
  });
});

// #218 #239: the repo's manifest is the sideloaded copy's. It requests the five Teams and SharePoint hosts
// plus the broad https:// and wss:// patterns the api_traffic diagnostic listens on (#200), so a clone
// loaded unpacked records with no hand edit. The web store copy's manifest, which
// scripts/package-extension.mjs writes, drops those patterns (test/unit/packageExtension.test.ts).
describe("#218 #239: the repo manifest's permissions", () => {
  const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));

  it("host_permissions are the five Teams and SharePoint hosts plus every api_traffic pattern, https:// and wss://", () => {
    expect(teams.TRAFFIC_WS_URLS).toContain("wss://*.microsoft.com/*");
    const expected = new Set([
      "https://teams.cloud.microsoft/*",
      "https://teams.microsoft.com/*",
      "https://*.ng.msg.teams.microsoft.com/*",
      "https://substrate.office.com/*",
      "https://*.sharepoint.com/*",
      ...teams.TRAFFIC_URLS,
      ...teams.TRAFFIC_WS_URLS,
    ]);
    expect(expected.size).toBe(18);
    expect([...manifest.host_permissions].sort()).toEqual([...expected].sort());
  });

  it("permissions are storage, scripting, webRequest, alarms and nativeMessaging: no tabs", () => {
    expect([...manifest.permissions].sort()).toEqual(["alarms", "nativeMessaging", "scripting", "storage", "webRequest"]);
    expect(manifest).not.toHaveProperty("optional_host_permissions");
    expect(manifest).not.toHaveProperty("optional_permissions");
  });

  it("the five hosts the extension works with are written once, in teams.EXTENSION_HOSTS", () => {
    expect([...teams.EXTENSION_HOSTS].sort()).toEqual(
      [
        "https://teams.cloud.microsoft/*",
        "https://teams.microsoft.com/*",
        "https://*.ng.msg.teams.microsoft.com/*",
        "https://substrate.office.com/*",
        "https://*.sharepoint.com/*",
      ].sort(),
    );
  });
});

describe("versions", () => {
  const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));

  it("package.json and package-lock.json agree", () => {
    const { version } = read("package.json");
    expect(read("package-lock.json").version).toBe(version);
    expect(read("package-lock.json").packages[""].version).toBe(version);
  });

  // #219: the extension has its own line, from 1.0.0. It must stay above 0.3.79, the last version
  // bumped with the package, or the never-downgrade folder sync keeps sideloaded copies on that one.
  it("the extension manifest is on its own line, above every version bumped with the package", () => {
    const [major] = String(read("extension/manifest.json").version).split(".").map(Number);
    expect(major).toBeGreaterThanOrEqual(1);
  });
});

describe("serviceUrl", () => {
  const base = "https://teams.cloud.microsoft/api/chatsvc/kr";
  it("puts paths and chatsvc links on the service's base", () => {
    expect(teams.serviceUrl("/v1/users/ME", base)).toBe(`${base}/v1/users/ME`);
    expect(teams.serviceUrl("https://kr.ng.msg.teams.microsoft.com/v1/x?y=1", base)).toBe(`${base}/v1/x?y=1`);
  });
  it("never sends a service's tokens to another host", () => {
    expect(() => teams.serviceUrl("https://evil.example/collect", base)).toThrow(/Refusing/);
    expect(() => teams.serviceUrl(".evil.example/v1/x", "https://kr.ng.msg.teams.microsoft.com")).toThrow(/Refusing/);
    expect(() => teams.serviceUrl("@evil.example/x", "https://substrate.office.com")).toThrow(/Refusing/);
    expect(teams.serviceUrl("//evil.example/x", "https://substrate.office.com")).toBe("https://substrate.office.com//evil.example/x");
    expect(() => teams.serviceUrl("http://teams.cloud.microsoft/x", base)).toThrow(/Refusing/);
  });
});

describe("read_messages cursor", () => {
  const CHAT = "19:contoso-history@thread.v2";
  const path = (id: string, rest = "/messages?startTime=1&syncState=abc&pageSize=60") => `/v1/users/ME/conversations/${encodeURIComponent(id)}${rest}`;
  it("1.1: round-trips a chatsvc backward link (as a path on the service) and a time", () => {
    const c = teams.messagesCursor(`https://emea.ng.msg.teams.microsoft.com${path(CHAT)}`, "2026-01-01T00:00:00.000Z");
    expect(teams.readMessagesCursor(c, CHAT)).toEqual({ path: path(CHAT), before: "2026-01-01T00:00:00.000Z", id: null, tag: null });
    const thread = `${CHAT};messageid=1700000000000`;
    const t = teams.messagesCursor(path(thread, "/messages?pageSize=20"), null);
    expect(teams.readMessagesCursor(t, thread)).toEqual({ path: path(thread, "/messages?pageSize=20"), before: null, id: null, tag: null });
  });
  it("1.1: rejects cursors for other hosts, paths or conversations", () => {
    const forge = (p: string, b?: string) => Buffer.from(JSON.stringify({ p, b })).toString("base64url");
    const bad = [
      "not a cursor",
      forge(`https://evil.example${path(CHAT)}`),
      forge(`//evil.example${path(CHAT)}`),
      forge(path("19:other@thread.v2")),
      forge(path(CHAT, "/properties")),
      forge(path(CHAT, "/messages/../../x/messages")),
      forge(`/v1/users/ME/conversations/x/../${encodeURIComponent(CHAT)}/messages`),
      forge(path(`${CHAT}/messages/../x`, "/messages")),
      forge(path(CHAT, "/messages\\..\\x")),
      forge(path(CHAT), "not a time"),
      forge(path(CHAT, "/messages?pageSize=20#x")),
      forge(path(CHAT, "/messages#x")),
      Buffer.from(JSON.stringify({ p: path(CHAT), b: null, i: 42 })).toString("base64url"),
      Buffer.from(JSON.stringify({ p: path(CHAT), b: null, i: "x".repeat(300) })).toString("base64url"),
      Buffer.from(JSON.stringify({ p: path(CHAT), b: null, t: 42 })).toString("base64url"),
      Buffer.from(JSON.stringify({ p: path(CHAT), b: null, t: "x".repeat(65) })).toString("base64url"),
    ];
    for (const c of bad) expect(() => teams.readMessagesCursor(c, CHAT), c).toThrow(/not a valid cursor/i);
  });
  it("1.1: carries the id of the oldest message returned, and reads cursors made before ids were kept", () => {
    const c = teams.messagesCursor(path(CHAT), "2026-01-01T00:00:00.000Z", "1767225600000");
    expect(teams.readMessagesCursor(c, CHAT)).toEqual({ path: path(CHAT), before: "2026-01-01T00:00:00.000Z", id: "1767225600000", tag: null });
    const old = Buffer.from(JSON.stringify({ p: path(CHAT), b: "2026-01-01T00:00:00.000Z" })).toString("base64url");
    expect(teams.readMessagesCursor(old, CHAT)).toEqual({ path: path(CHAT), before: "2026-01-01T00:00:00.000Z", id: null, tag: null });
  });
  it("183.5: carries the account tag it was made with", () => {
    const c = teams.messagesCursor(path(CHAT), null, "1767225600000", "hS-XfxjCVAKAbIBcX1OMkQ");
    expect(teams.readMessagesCursor(c, CHAT)).toEqual({ path: path(CHAT), before: null, id: "1767225600000", tag: "hS-XfxjCVAKAbIBcX1OMkQ" });
  });
  it("183.5: an account tag is the first 16 bytes of HMAC-SHA256(cursor key, oid), base64url, and differs by key and by account", async () => {
    const key = Buffer.alloc(32, 7).toString("base64url");
    const oid = "00000000-0000-4000-8000-0000000000a1";
    // Worked out with Node's crypto.createHmac.
    expect(await teams.accountTag(key, oid)).toBe("hS-XfxjCVAKAbIBcX1OMkQ");
    expect(await teams.accountTag(key, "00000000-0000-4000-8000-0000000000b1")).not.toBe("hS-XfxjCVAKAbIBcX1OMkQ");
    expect(await teams.accountTag(Buffer.alloc(32, 8).toString("base64url"), oid)).not.toBe("hS-XfxjCVAKAbIBcX1OMkQ");
  });
  it("183.5: no account (no oid) has no tag", async () => {
    const key = Buffer.alloc(32, 7).toString("base64url");
    expect(await teams.accountTag(key, null)).toBeNull();
    expect(await teams.accountTag(key, "")).toBeNull();
  });
  it("183.5: a cursor key is 32 bytes, base64url; anything else isn't one", () => {
    expect(teams.isCursorKey(teams.newCursorKey())).toBe(true);
    expect(teams.newCursorKey()).not.toBe(teams.newCursorKey());
    expect(teams.isCursorKey(Buffer.alloc(32, 7).toString("base64url"))).toBe(true);
    for (const bad of ["%% not a key %%", Buffer.alloc(16, 7).toString("base64url"), "", null, 42]) expect(teams.isCursorKey(bad), String(bad)).toBe(false);
  });
});

describe("capText", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("never ends a cut text on half an emoji: an emoji across the cut is left out whole", () => {
    // 99 letters, then 😀 (2 UTF-16 units) at units 99-100: a cut at 100 would split it.
    const [m] = teams.capText([{ id: "1", text: `${"a".repeat(99)}😀 from Alex Doe` }], 100);
    expect(m.text).toBe(`${"a".repeat(99)}…`);
    expect(m.truncated).toBe(true);
    expect(lone.test(m.text)).toBe(false);
  });

  it("keeps an emoji that ends exactly at the cut, and cuts replies the same way", () => {
    const [m] = teams.capText([{ id: "1", text: `${"a".repeat(98)}😀b`, replies: [{ id: "2", text: `${"한".repeat(99)}🎉!` }] }], 100);
    expect(m.text).toBe(`${"a".repeat(98)}😀…`);
    expect(m.replies[0].text).toBe(`${"한".repeat(99)}…`);
  });
});

describe("Retry-After", () => {
  const now = Date.parse("2026-10-01T09:00:00Z");
  it("2.2: reads seconds or an HTTP date as the wait in ms", () => {
    expect(teams.retryAfterMs("2", now)).toBe(2_000);
    expect(teams.retryAfterMs("1.5", now)).toBe(1_500);
    expect(teams.retryAfterMs("Thu, 01 Oct 2026 09:00:03 GMT", now)).toBe(3_000);
  });

  it("2.2: waits 5 s when Retry-After is missing or unreadable, at least 1 s, and at most 60 s", () => {
    expect(teams.retryAfterMs(null, now)).toBe(5_000);
    expect(teams.retryAfterMs("", now)).toBe(5_000);
    expect(teams.retryAfterMs("soon", now)).toBe(5_000);
    expect(teams.retryAfterMs("0", now)).toBe(1_000);
    expect(teams.retryAfterMs("Thu, 01 Oct 2026 08:59:00 GMT", now)).toBe(1_000);
    expect(teams.retryAfterMs("600", now)).toBe(60_000);
  });
});

describe("isoTime", () => {
  const ms = Date.parse("2026-10-01T09:00:00Z");
  it("reads numbers, all-digit strings (as epoch ms) and date strings as an ISO time", () => {
    expect(teams.isoTime(ms)).toBe("2026-10-01T09:00:00.000Z");
    expect(teams.isoTime(String(ms))).toBe("2026-10-01T09:00:00.000Z");
    expect(teams.isoTime("2026-10-01T09:00:00Z")).toBe("2026-10-01T09:00:00.000Z");
  });

  it("gives null for no time, a time that isn't a date, and an object that can't be converted, without throwing", () => {
    for (const v of [null, undefined, "", 0, "soon", {}, { toString: 1 }, Object.create(null)]) expect(teams.isoTime(v)).toBeNull();
  });
});

// #35: a post's sender name from a session token. mt's capture takes its oid from the request's URL,
// not its token, so the token itself must name the user for its name to count.
describe("tokenUserName", () => {
  const OTHER = "11111111-2222-4333-8444-555555555555";
  const bearer = (claims: object) => ({ authorization: `Bearer ${fakeJwt(claims)}` });

  it("#35: the name of the token that names the user", () => {
    expect(teams.tokenUserName(bearer({ oid: OID, name: "Pat Lee" }), OID)).toBe("Pat Lee");
    expect(teams.tokenUserName({ "x-skypetoken": fakeJwt({ skypeid: `orgid:${OID}`, name: "Pat Lee" }) }, OID.toUpperCase())).toBe("Pat Lee");
  });

  it("#35 review: null when the token names another user", () => {
    expect(teams.tokenUserName(bearer({ oid: OTHER, name: "Sam Other" }), OID)).toBeNull();
  });

  it("#35 review: null when the token has a name but names no user (no oid)", () => {
    expect(teams.tokenUserName(bearer({ name: "Shared Desk" }), OID)).toBeNull();
    expect(teams.tokenUserName({ ...bearer({ name: "Shared Desk" }), "x-skypetoken": fakeJwt({ skypeid: `orgid:${OID}` }) }, OID)).toBeNull();
  });

  it("#35: null without a name, a token or an oid to match", () => {
    expect(teams.tokenUserName(bearer({ oid: OID }), OID)).toBeNull();
    expect(teams.tokenUserName({ authorization: "Bearer fake" }, OID)).toBeNull();
    expect(teams.tokenUserName(bearer({ oid: OID, name: "Pat Lee" }), null)).toBeNull();
  });
});
