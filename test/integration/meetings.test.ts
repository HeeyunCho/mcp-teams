// Meeting tools (get_meeting, read_transcript, search_transcripts in extension/background.js)
// against a fake chatsvc whose meeting chats page like Teams (newest first, backwardLink to
// the next older page) and a fake OneDrive holding each call's transcript.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, openedSockets, reply, SHAREPOINT_ORIGIN, TEAMS_ORIGIN, type SentRequest, type WorkerResponse } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";
import { until } from "../helpers/timing.js";

/** Meeting chat n (1 = most recent). */
const meetingId = (n: number) => `19:meeting_contoso-${String(n).padStart(3, "0")}@thread.v2`;
const callId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const transcriptUrl = (n: number) => `${SHAREPOINT_ORIGIN}/personal/alex_contoso_example/_api/v2.1/drives/d/items/i${n}/versions/current/media/transcripts/t${n}/content`;
const dayOf = (n: number) => new Date(Date.parse("2026-09-30T09:00:00Z") - n * 86_400_000);
const usDate = (d: Date) => `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}/${d.getUTCFullYear()} 09:00:00`;

/** csa's view: `count` meeting chats with a transcript, meeting 1 the most recent. */
const csaWith = (count: number) => () => ({
  teams: [],
  chats: Array.from({ length: count }, (_, i) => ({
    id: meetingId(i + 1),
    chatType: "meeting",
    title: `Contoso review ${i + 1}`,
    meetingInformation: { subject: `Contoso review ${i + 1}`, startTime: dayOf(i + 1).toISOString() },
    meetingObjectsConfig: { configurations: { transcriptConfig: { hasTranscript: true } } },
    lastJoinAt: dayOf(i + 1).toISOString(),
  })),
});

/** The newest page of meeting n's chat: the call and its transcript. */
const callMessages = (n: number) => [
  {
    id: "3",
    messagetype: "RichText/Media_CallRecording",
    originalarrivaltime: new Date(dayOf(n).getTime() + 3_700_000).toISOString(),
    content: `<URIObject type="Video.2/CallRecording.1"><RecordingStatus status="Success" code="200" /><Title>Contoso review ${n}</Title><Identifiers><Id type="callId" value="${callId(n)}" /></Identifiers><RecordingContent contentTypes="Transcript" timestamp="${dayOf(n).toISOString()}" duration="1:00:00.00"><item type="onedriveForBusinessTranscript" uri="${transcriptUrl(n)}" /></RecordingContent></URIObject>`,
  },
  {
    id: "2",
    messagetype: "Event/Call",
    originalarrivaltime: new Date(dayOf(n).getTime() + 3_600_000).toISOString(),
    properties: { skypeguid: callId(n) },
    content: `<ended/><partlist alt="" count="1"><part identity="8:orgid:00000000-0000-4000-8000-00000000000a"><displayName>Alex Doe</displayName><duration>3600</duration></part></partlist><callEventType>callEnded</callEventType><callId>${callId(n)}</callId>`,
  },
  {
    id: "1",
    messagetype: "Event/Call",
    originalarrivaltime: dayOf(n).toISOString(),
    properties: { skypeguid: callId(n) },
    content: `<partlist alt=""></partlist><callEventType>callStarted</callEventType><conversationStartTime>${usDate(dayOf(n))}</conversationStartTime><callId>${callId(n)}</callId>`,
  },
];

/** A fake chatsvc: each meeting chat is `pages` pages, the newest holding the call. */
const chatsvcWith =
  (pages: number) =>
  (req: SentRequest) => {
    const m = /^\/v1\/users\/ME\/conversations\/([^/?]+)\/messages\?(.*)$/.exec(req.path);
    if (!m) return undefined;
    const id = decodeURIComponent(m[1]);
    const n = Number(/^19:meeting_contoso-(\d+)@thread\.v2$/.exec(id)?.[1]);
    if (!n) return undefined;
    const page = Number(new URLSearchParams(m[2]).get("syncState") ?? 0);
    const messages = page === 0 ? callMessages(n) : [{ id: `p${page}`, messagetype: "RichText/Html", content: `<p>Notes ${page}</p>`, originalarrivaltime: dayOf(n + 1).toISOString() }];
    return {
      messages,
      _metadata: page + 1 < pages ? { backwardLink: `https://emea.ng.msg.teams.microsoft.com/v1/users/ME/conversations/${encodeURIComponent(id)}/messages?startTime=1&syncState=${page + 1}&pageSize=200&view=msnp24Equivalent` } : {},
    };
  };

const hms = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, "0")).join(":");

/** Meeting n's transcript: 60 turns, 10 s apart; "budget" is said in turns 10 and 20. */
const transcriptOf = (n: number) => ({
  entries: Array.from({ length: 60 }, (_, i) => ({
    speakerDisplayName: i % 2 ? "Sam Roe" : "Alex Doe",
    startOffset: `${hms(i * 10)}.0`,
    endOffset: `${hms(i * 10 + 9)}.0`,
    text: `${i === 10 || i === 20 ? "The budget" : "The plan"} for review ${n}, point ${i}, is still being worked out by the team this week.`,
  })),
});
const sharepoint = (req: SentRequest) => {
  const n = Number(/\/items\/i(\d+)\//.exec(req.url)?.[1]);
  return n ? transcriptOf(n) : undefined;
};

const meetingChatRequests = (fake: { sent: SentRequest[] }) => fake.sent.filter((r) => r.service === "chatsvc" && /\/conversations\/[^/]*meeting_contoso[^/]*\/messages/.test(r.path));
/** Requests for meeting n's chat. */
const chatRequestsOf = (fake: { sent: SentRequest[] }, n: number) => meetingChatRequests(fake).filter((r) => decodeURIComponent(r.path).includes(meetingId(n)));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

describe("meeting chat read once per call", () => {
  it("1.3: read_transcript and 3 continueFrom pages read the meeting chat once (one page set, not four)", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: chatsvcWith(3), sharepoint } });
    const worker = await loadWorker(fake);
    let r = await worker.handlers.readTranscript({ meeting: meetingId(1), maxLength: 1000 });
    const lines = [r.transcript];
    for (let i = 0; i < 3; i++) {
      expect(r.continueFrom).toMatch(/^\d\d:\d\d:\d\d$/);
      r = await worker.handlers.readTranscript({ meeting: meetingId(1), from: r.continueFrom, maxLength: 1000 });
      lines.push(r.transcript);
    }
    expect(lines.every((t) => t.length > 0)).toBe(true);
    expect(r.session.callId).toBe(callId(1));
    expect(meetingChatRequests(fake)).toHaveLength(3);
  });

  it("1.3: search_transcripts(limit=5) over 20 meetings stops after the meeting that gives the 5th match", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(50), chatsvc: chatsvcWith(1), sharepoint } });
    const worker = await loadWorker(fake);
    // Each meeting's transcript has 2 matching lines: meetings 1 and 2 give 4, meeting 3 the 5th.
    const r = await worker.handlers.searchTranscripts({ query: "budget", limit: 5, meetings: 20 });
    expect(r.results.map((x: { id: string }) => x.id)).toEqual([meetingId(1), meetingId(2), meetingId(3)]);
    expect(r.results.flatMap((x: { matches: unknown[] }) => x.matches)).toHaveLength(5);
    expect(meetingChatRequests(fake).map((q) => decodeURIComponent(q.path).match(/meeting_contoso-\d+/)?.[0])).toEqual([
      "meeting_contoso-001",
      "meeting_contoso-002",
      "meeting_contoso-003",
    ]);
    expect(fake.count("sharepoint")).toBe(3);
    expect(r.meetingsSearched).toBe(3);
    // Stopping early is said, not silent: the AI must not read `matches` as the total of all 20.
    expect(r.notSearched).toBe(17);
    expect(r.stoppedBy).toBe("limit");
    expect(r.note).toMatch(/17 older meetings/);
  });

  it("2.1: a cancelled search_transcripts makes no further requests", async () => {
    // Each transcript takes a moment to load, so the cancel comes while the scan is under way.
    const slow = (req: SentRequest) => new Promise((r) => setTimeout(() => r(sharepoint(req)), 100));
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(10), chatsvc: chatsvcWith(1), sharepoint: slow } });
    const worker = await loadWorker(fake);
    const replies: any[] = [];
    const done = worker.dispatch({ type: "request", id: "s1", method: "searchTranscripts", params: { query: "budget", meetings: 10, limit: 200 } }, (r) => replies.push(r));
    await vi.waitFor(() => expect(fake.count("sharepoint")).toBe(1), { timeout: 3_000 });
    const sentAtCancel = fake.sent.length;
    await worker.dispatch({ type: "cancel", id: "s1" }, () => {});
    await done;
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.sent.length).toBe(sentAtCancel);
    expect(replies).toEqual([expect.objectContaining({ id: "s1", ok: false })]);
  });

  it("1.3: the same meeting under another chatsvc base is not served from the cache", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: chatsvcWith(1), sharepoint } });
    const worker = await loadWorker(fake);
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(meetingChatRequests(fake)).toHaveLength(1);

    const other = `${TEAMS_ORIGIN}/api/chatsvc/amer`;
    fake.session.set("capture:chatsvc", { base: other, region: "amer", headers: { authorization: "Bearer fake-other" }, at: 2 });
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    await worker.handlers.getMeeting({ meeting: meetingId(1) }); // cached under the new base
    const reqs = meetingChatRequests(fake);
    expect(reqs).toHaveLength(2);
    expect(reqs[0].url.startsWith(`${BASES.chatsvc}/`)).toBe(true);
    expect(reqs[1].url.startsWith(`${other}/`)).toBe(true);
  });

  it("1.3: the cached meeting chat expires and is read again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T10:00:00Z"));
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: chatsvcWith(2), sharepoint } });
    const worker = await loadWorker(fake);
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(meetingChatRequests(fake)).toHaveLength(2); // one page set of 2 pages

    vi.setSystemTime(new Date("2026-10-01T10:01:01Z"));
    const r = await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(meetingChatRequests(fake)).toHaveLength(4);
    expect(r.sessions.map((s: { callId: string }) => s.callId)).toEqual([callId(1)]);
  });

  it("1.3: a 401 from chatsvc empties the meeting chat cache: the next call reads the chat again", async () => {
    let expire = false;
    const chatsvc = chatsvcWith(1);
    const fake = createFakeChrome({
      services: {
        csa: csaWith(2),
        sharepoint,
        chatsvc: (req) => {
          if (!expire) return chatsvc(req);
          expire = false;
          // The token expired; Teams' next request brings a fresh one.
          fake.session.set("capture:chatsvc", { base: BASES.chatsvc, region: "emea", headers: { authorization: "Bearer fake-fresh" }, at: Date.now() + 60_000 });
          return reply(401);
        },
      },
    });
    const worker = await loadWorker(fake);
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(chatRequestsOf(fake, 1)).toHaveLength(1);

    expire = true;
    await worker.handlers.getMeeting({ meeting: meetingId(2) });
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(chatRequestsOf(fake, 1)).toHaveLength(2);
  });

  it("1.3: a meeting chat that failed to load is not cached: the next call reads it again", async () => {
    let fail = true;
    const chatsvc = chatsvcWith(1);
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), sharepoint, chatsvc: (req) => (fail ? reply(500) : chatsvc(req)) } });
    const worker = await loadWorker(fake);
    await expect(worker.handlers.getMeeting({ meeting: meetingId(1) })).rejects.toThrow();
    fail = false;
    const r = await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(r.sessions.map((s: { callId: string }) => s.callId)).toEqual([callId(1)]);
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(chatRequestsOf(fake, 1)).toHaveLength(2);
  });

  it("1.3: the cache holds 50 meeting chats: a 51st evicts the oldest, which is read again", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(51), chatsvc: chatsvcWith(1), sharepoint } });
    const worker = await loadWorker(fake);
    for (let n = 1; n <= 51; n++) await worker.handlers.getMeeting({ meeting: meetingId(n) });
    expect(meetingChatRequests(fake)).toHaveLength(51);

    await worker.handlers.getMeeting({ meeting: meetingId(51) }); // still cached
    expect(chatRequestsOf(fake, 51)).toHaveLength(1);
    await worker.handlers.getMeeting({ meeting: meetingId(1) }); // evicted
    expect(chatRequestsOf(fake, 1)).toHaveLength(2);
  });
});

describe("#178: the transcript cache keeps only what the tools read, and counts that", () => {
  /** As Stream writes it: ids, a confidence and the language on each entry, and Alex speaking three entries in a row. */
  const streamTranscript = (extra: Record<string, unknown> = {}) => ({
    $schema: "http://stream.office.com/schemas/transcript.json",
    version: "1.0.0",
    type: "Transcript",
    entries: ["Alex Doe", "Alex Doe", "Alex Doe", "Sam Roe", "Alex Doe", "Sam Roe"].map((who, i) => ({
      id: `3c4d5e6f-0000-4000-8000-000000000001/${i + 17}-0`,
      speechServiceResultId: `0000000${i}-1111-4222-8333-444444444444`,
      text: `${i === 4 ? "The budget" : "The plan"} for point ${i} is still open.`,
      speakerId: "00000000-0000-4000-8000-00000000000a@00000000-0000-4000-8000-0000000000ff",
      speakerDisplayName: who,
      confidence: 0.9123456,
      startOffset: `${hms(i * 10)}.4000000`,
      endOffset: `${hms(i * 10 + 9)}.1000000`,
      hasBeenEdited: false,
      roleId: `0000000${i}-aaaa-4bbb-8ccc-dddddddddddd`,
      spokenLanguageTag: "en-us",
    })),
    ...extra,
  });
  const transcriptReads = (fake: { sent: SentRequest[] }) => fake.sent.filter((r) => r.service === "sharepoint").length;

  it("#178: read_transcript (with a from inside one speaker's run) and search_transcripts answer the same cold and warm", async () => {
    const services = { csa: csaWith(1), chatsvc: chatsvcWith(1), sharepoint: () => streamTranscript() };
    const reads = [
      ["readTranscript", { meeting: meetingId(1) }],
      ["readTranscript", { meeting: meetingId(1), from: "00:00:10" }],
      ["searchTranscripts", { query: "budget", meeting: meetingId(1) }],
    ] as const;
    // Cold: each read on a fresh worker, so the transcript comes from OneDrive.
    const cold = [];
    for (const [method, params] of reads) cold.push(await (await loadWorker(createFakeChrome({ services }))).handlers[method](params));
    // Warm: one worker; the first read fills the cache, and the reads after it come from there.
    const fake = createFakeChrome({ services });
    const worker = await loadWorker(fake);
    await worker.handlers.readTranscript({ meeting: meetingId(1) });
    const warm = [];
    for (const [method, params] of reads) warm.push(await worker.handlers[method](params));
    expect(transcriptReads(fake)).toBe(1);
    expect(warm).toEqual(cold);
    expect(cold[1].transcript.split("\n")[0]).toBe("[00:00:10] Alex Doe: The plan for point 1 is still open. The plan for point 2 is still open.");
    expect(cold[0].language).toBe("en-us");
    expect(cold[2].results[0].matches).toEqual([{ before: "[00:00:30] Sam Roe: The plan for point 3 is still open.", line: "[00:00:40] Alex Doe: The budget for point 4 is still open." }]);
  });

  it("#178: a transcript whose response is over the 8 MB cap only by what isn't kept (events) is cached", async () => {
    const big = streamTranscript({ events: [{ id: "e1", eventType: "Started", userDisplayName: "x".repeat(9 * 1024 * 1024) }] });
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: chatsvcWith(1), sharepoint: () => big } });
    const worker = await loadWorker(fake);
    await worker.handlers.readTranscript({ meeting: meetingId(1) });
    await worker.handlers.readTranscript({ meeting: meetingId(1), from: "00:00:20" });
    expect(transcriptReads(fake)).toBe(1);
  });
});

describe("3.4: the transcript cache is bounded by bytes", () => {
  const MB = 1024 * 1024;
  /** Meeting n's transcript, padded to about `size` characters of JSON. */
  const bigTranscriptOf = (n: number, size: number) => {
    const t = transcriptOf(n);
    const pad = `The plan for review ${n} is still being worked out by the team this week. `.repeat(20);
    for (let length = JSON.stringify(t).length; length < size; length += pad.length + 100) {
      t.entries.push({ speakerDisplayName: "Sam Roe", startOffset: "00:10:00.0", endOffset: "00:10:09.0", text: pad });
    }
    return t;
  };
  /** OneDrive with meeting n's transcript at about `sizeOf(n)` characters; built once per meeting. */
  const bigSharepoint = (sizeOf: (n: number) => number) => {
    const built = new Map<number, unknown>();
    return (req: SentRequest) => {
      const n = Number(/\/items\/i(\d+)\//.exec(req.url)?.[1]);
      if (!n) return undefined;
      if (!built.has(n)) built.set(n, bigTranscriptOf(n, sizeOf(n)));
      return built.get(n);
    };
  };
  const transcriptReadsOf = (fake: { sent: SentRequest[] }, n: number) => fake.sent.filter((r) => r.service === "sharepoint" && r.url.includes(`/items/i${n}/`)).length;

  it("3.4: after 20 transcripts of 1 MB, the first is read from OneDrive again (fewer than 50 entries, but over the byte cap)", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(20), chatsvc: chatsvcWith(1), sharepoint: bigSharepoint(() => 1 * MB) } });
    const worker = await loadWorker(fake);
    for (let n = 1; n <= 20; n++) await worker.handlers.readTranscript({ meeting: meetingId(n), maxLength: 1000 });
    expect(fake.count("sharepoint")).toBe(20);

    await worker.handlers.readTranscript({ meeting: meetingId(20), maxLength: 1000 }); // the newest is still cached
    expect(transcriptReadsOf(fake, 20)).toBe(1);
    const r = await worker.handlers.readTranscript({ meeting: meetingId(1), maxLength: 1000 }); // evicted
    expect(transcriptReadsOf(fake, 1)).toBe(2);
    expect(r.transcript).toMatch(/review 1, point 0/);
  });

  it("3.4: a transcript bigger than the cap is not cached: each read fetches it, and it pushes nothing out", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(2), chatsvc: chatsvcWith(1), sharepoint: bigSharepoint((n) => (n === 1 ? 10 * MB : 10_000)) } });
    const worker = await loadWorker(fake);
    await worker.handlers.readTranscript({ meeting: meetingId(2), maxLength: 1000 });
    const first = await worker.handlers.readTranscript({ meeting: meetingId(1), maxLength: 1000 });
    const again = await worker.handlers.readTranscript({ meeting: meetingId(1), from: first.continueFrom, maxLength: 1000 });
    expect(again.transcript.length).toBeGreaterThan(0);
    expect(transcriptReadsOf(fake, 1)).toBe(2);
    await worker.handlers.readTranscript({ meeting: meetingId(2), maxLength: 1000 });
    expect(transcriptReadsOf(fake, 2)).toBe(1);
  });
});

describe("#179: one search_transcripts call makes a bounded number of Teams requests", () => {
  /** Teams requests a search made: meeting chat pages and transcripts. */
  const teamsRequests = (fake: { sent: SentRequest[] }) => meetingChatRequests(fake).length + fake.sent.filter((r) => r.service === "sharepoint").length;

  it("#179: 50 meetings, each a long chat with a transcript, take at most 100 requests, and the result says the search stopped early", async () => {
    // Each meeting chat is 20 short pages (as Teams may send them), the call on the newest.
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(50), chatsvc: chatsvcWith(20), sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meetings: 50, limit: 200 });
    // Before #179: 1,050 (50 chats × 20 pages, and 50 transcripts).
    expect(teamsRequests(fake)).toBeLessThanOrEqual(100);
    // Matches found before the stop are returned, and the stop is said, not silent.
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.notSearched).toBeGreaterThan(0);
    expect(r.meetingsSearched + r.notSearched).toBe(20); // at most 20 meetings, even when asked for 50
    expect(r.stoppedBy).toBe("budget");
    expect(r.note).toMatch(/100 Teams requests/);
  });

  it("#179: a meeting chat longer than 5 pages is read to 5 pages, and the result names it as cut", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(2), chatsvc: chatsvcWith(8), sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meetings: 2 });
    expect(chatRequestsOf(fake, 1)).toHaveLength(5);
    expect(chatRequestsOf(fake, 2)).toHaveLength(5);
    expect(r.results).toHaveLength(2); // the calls are on the newest page
    expect(r.chatsCut).toEqual(["Contoso review 1", "Contoso review 2"]);
    expect(r.note).toMatch(/newest 5 pages/);
    expect(r.stoppedBy).toBeUndefined();
  });

  it("#179: a chat that fits in 5 pages is not reported as cut", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: chatsvcWith(5), sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meetings: 1 });
    expect(chatRequestsOf(fake, 1)).toHaveLength(5);
    expect(r.chatsCut).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  /** Meeting chats of 8 pages; meeting 1's 7th page holds an older call (callId 40) with a transcript. */
  const withOlderCall = () => {
    const chatsvc = chatsvcWith(8);
    return (req: SentRequest) => {
      const res = chatsvc(req) as { messages: unknown[] } | undefined;
      const page = Number(/syncState=(\d+)/.exec(req.path)?.[1] ?? 0);
      if (res && page === 6 && decodeURIComponent(req.path).includes(meetingId(1))) res.messages = callMessages(40);
      return res;
    };
  };

  it("#246: a named meeting's chat that reaches 2,000 messages on page 8 says it read the newest 8 pages, not 20", async () => {
    // 12 pages of 250 messages each (the newest: the call and 247 notes). Every message counts
    // toward the 2,000, system events too (meeting chats are read with them), so the read stops
    // after page 8, short of the 20-page cap. Page 10 holds an older call (callId 40) with a transcript.
    const PER_PAGE = 250;
    const chatsvc = chatsvcWith(12);
    const notes = (page: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `p${page}-${i}`, messagetype: "RichText/Html", content: `<p>Notes ${page}.${i}</p>`, originalarrivaltime: dayOf(2).toISOString() }));
    const bigPages = (req: SentRequest) => {
      const res = chatsvc(req) as { messages: unknown[] } | undefined;
      if (!res || !decodeURIComponent(req.path).includes(meetingId(1))) return res;
      const page = Number(/syncState=(\d+)/.exec(req.path)?.[1] ?? 0);
      if (page === 0) res.messages = [...callMessages(1), ...notes(0, PER_PAGE - 3)];
      else if (page === 9) res.messages = callMessages(40);
      else res.messages = notes(page, PER_PAGE);
      return res;
    };
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: bigPages, sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meeting: meetingId(1) });
    expect(chatRequestsOf(fake, 1)).toHaveLength(8);
    expect(r.chatsCut).toEqual(["Contoso review 1"]);
    expect(r.note).toMatch(/newest 8 pages/);
    expect(r.note).not.toMatch(/newest 20 pages/);
    // The older call, beyond page 8, isn't found, and its transcript isn't read.
    expect(r.results.map((x: { callId: string }) => x.callId)).toEqual([callId(1)]);
    expect(fake.sent.filter((q) => q.service === "sharepoint" && q.url.includes("/items/i40/"))).toHaveLength(0);
  });

  it("#179: get_meeting after a search reads the whole chat again: a chat the search cut short isn't served from the cache", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: withOlderCall(), sharepoint } });
    const worker = await loadWorker(fake);
    await worker.handlers.searchTranscripts({ query: "budget", meetings: 1 });
    expect(chatRequestsOf(fake, 1)).toHaveLength(5);
    const m = await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(m.sessions.map((s: { callId: string }) => s.callId)).toEqual([callId(1), callId(40)]);
    expect(chatRequestsOf(fake, 1)).toHaveLength(5 + 8);
    // The whole chat now cached also answers the next search.
    await worker.handlers.searchTranscripts({ query: "budget", meetings: 1 });
    expect(chatRequestsOf(fake, 1)).toHaveLength(5 + 8);
  });

  it("#179: a search of one named meeting reads its whole chat, and finds the older call's transcript", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: withOlderCall(), sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meeting: meetingId(1) });
    expect(chatRequestsOf(fake, 1)).toHaveLength(8);
    expect(r.results.map((x: { callId: string }) => x.callId)).toEqual([callId(1), callId(40)]);
    expect(r.chatsCut).toBeUndefined();
  });

  it("#179: a second search within a minute reads only what the first didn't: cached chats and transcripts cost no requests", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(20), chatsvc: chatsvcWith(20), sharepoint } });
    const worker = await loadWorker(fake);
    const first = await worker.handlers.searchTranscripts({ query: "budget", meetings: 20, limit: 200 });
    expect(first.stoppedBy).toBe("budget");
    const before = meetingChatRequests(fake).length + fake.count("sharepoint");
    const second = await worker.handlers.searchTranscripts({ query: "budget", meetings: 20, limit: 200 });
    expect(second.meetingsSearched).toBe(20);
    expect(second.stoppedBy).toBeUndefined();
    expect(meetingChatRequests(fake).length + fake.count("sharepoint") - before).toBe(first.notSearched * 6);
  });

  it("#179: a search of one named meeting reads all its transcripts, even more than the budget of 100 requests", async () => {
    // One page holding 120 calls (callIds 101-220), each with its own transcript.
    const calls = Array.from({ length: 120 }, (_, i) => 101 + i);
    const chatsvc = (req: SentRequest) =>
      /\/conversations\/[^/]*meeting_contoso-001[^/]*\/messages/.test(req.path) ? { messages: calls.flatMap((n) => callMessages(n)), _metadata: {} } : undefined;
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc, sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meeting: meetingId(1), limit: 200 });
    expect(meetingChatRequests(fake)).toHaveLength(1);
    // The budget limits only the search across meetings: one named meeting is searched whole.
    expect(fake.count("sharepoint")).toBe(120);
    expect(r.matches).toBe(240);
    expect(r.stoppedBy).toBeUndefined();
    expect(r.transcriptsNotSearched).toBeUndefined();
    expect(r.notSearched).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  it.each([
    [10, "7 older transcripts of \"Contoso review 1\" weren't searched. To search them,"],
    [4, "1 older transcript of \"Contoso review 1\" wasn't searched. To search it,"],
  ])("#241: a search of one named meeting (%i calls) that Teams throttles past its deadline answers in time, with the matches it read and how many transcripts weren't", async (callCount, noteText) => {
    // The clock stands still: a gate a 429 shut stays shut until the test moves the clock on.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T10:00:00Z"));
    // One page holding 10 calls (callIds 101-110), each with its own transcript. Read newest
    // first: the newest 3 (101, 102, 103) come back, then OneDrive throttles every read for 1 s.
    const calls = Array.from({ length: callCount }, (_, i) => 101 + i);
    const chatsvc = (req: SentRequest) =>
      /\/conversations\/[^/]*meeting_contoso-001[^/]*\/messages/.test(req.path) ? { messages: calls.flatMap((n) => callMessages(n)), _metadata: {} } : undefined;
    let served = 0;
    const throttling = (req: SentRequest) => (++served <= 3 ? sharepoint(req) : reply(429, { message: "Too many requests" }, { headers: { "retry-after": "1" } }));
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc, sharepoint: throttling } });
    const worker = await loadWorker(fake);
    const start = Date.now();
    const deadline = start + 12_000; // as the bridge sends it: when the server stops waiting
    const replies: WorkerResponse[] = [];
    const sleeps = vi.spyOn(globalThis, "setTimeout");
    try {
      const done = worker.dispatch(
        { type: "request", id: "s1", method: "searchTranscripts", params: { query: "budget", meeting: meetingId(1), limit: 200 }, timeoutMs: 300_000, deadline },
        (r) => replies.push(r as WorkerResponse),
      );
      // The 4th read is throttled for a second, and that wait still leaves time to answer.
      await until(() => sleeps.mock.calls.some(([, ms]) => ms === 1_000), 5_000, "the 4th read to wait at the gate");
      expect(fake.count("sharepoint")).toBe(4);
      // Time goes on while it waits; the read goes again and is throttled again. Another second
      // would run into the time it needs to answer, so it stops there, well before the deadline
      // (whose own timer, on the real clock, would only fail the call after 12 s).
      vi.setSystemTime(start + 1_500);
      await until(() => replies.length > 0, 5_000, "the search to answer");
      await done;
    } finally {
      sleeps.mockRestore();
    }
    expect(Date.now()).toBeLessThan(deadline);
    expect(replies).toEqual([expect.objectContaining({ id: "s1", ok: true })]);
    const r = replies[0].result;
    // The 3 transcripts read: their matches, nothing lost to a timeout.
    expect(r.results.map((x: { callId: string }) => x.callId)).toEqual([callId(101), callId(102), callId(103)]);
    expect(r.matches).toBe(6);
    // The 4th (read twice, throttled both times) and the 6 older ones weren't searched, and nothing more was sent.
    expect(fake.count("sharepoint")).toBe(5);
    expect(r.transcriptsNotSearched).toBe(callCount - 3);
    expect(r.stoppedBy).toBe("time");
    expect(r.note).toContain(noteText);
    expect(r.note).toMatch(/throttled/);
    expect(r.skipped).toBeUndefined();
  }, 15_000);

  it("#179: a chat cut short says how many pages were read: 20 when get_meeting read it before the search, not 5", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(1), chatsvc: chatsvcWith(25), sharepoint } });
    const worker = await loadWorker(fake);
    await worker.handlers.getMeeting({ meeting: meetingId(1) });
    expect(chatRequestsOf(fake, 1)).toHaveLength(20);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meetings: 1 });
    expect(chatRequestsOf(fake, 1)).toHaveLength(20); // served from the cache
    expect(r.chatsCut).toEqual(["Contoso review 1"]);
    expect(r.note).toMatch(/newest 20 pages/);
    expect(r.note).not.toMatch(/newest 5 pages/);
  });
});

describe("#332 review: what wasn't searched is said in the singular for one", () => {
  it("#332: a search stopped at limit with one older meeting left says it wasn't searched", async () => {
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(2), chatsvc: chatsvcWith(1), sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", limit: 2, meetings: 2 });
    expect(r.stoppedBy).toBe("limit");
    expect(r.notSearched).toBe(1);
    expect(r.note).toContain("Stopped at limit: 1 older meeting with a transcript wasn't searched. Raise limit to search it.");
  });

  it("#332: a search stopped at the request budget with one older meeting left says it wasn't searched", async () => {
    // 6 requests a meeting (5 chat pages and a transcript): after 16, 4 are left, too few for the 17th.
    const fake = createFakeChrome({ namedSessions: true, services: { csa: csaWith(17), chatsvc: chatsvcWith(20), sharepoint } });
    const worker = await loadWorker(fake);
    const r = await worker.handlers.searchTranscripts({ query: "budget", meetings: 17, limit: 200 });
    expect(r.stoppedBy).toBe("budget");
    expect(r.meetingsSearched).toBe(16);
    expect(r.notSearched).toBe(1);
    expect(r.note).toContain("the most one search across meetings makes: 1 older meeting with a transcript wasn't searched. To search it,");
  });
});

describe("#332 review: a renewal to a user, when no user was known, isn't an account-unknown stop", () => {
  it("#332: sessions naming no user at the start (no account known), and a 401 on the first meeting's chat renewed with one naming a user: the meeting is read again with it, and both are searched", async () => {
    const OID = "00000000-0000-4000-8000-0000000000d1";
    const NAMED = `skypetoken=${fakeJwt({ skypeid: `orgid:${OID}`, rgn: "emea" })}`;
    let renewed = false;
    const fake = createFakeChrome({
      services: {
        csa: csaWith(2),
        sharepoint,
        chatsvc: async (req: SentRequest) => {
          if (!renewed && decodeURIComponent(req.path).includes(meetingId(1))) {
            renewed = true;
            await fake.fire("beforeSendHeaders", {
              url: `${BASES.chatsvc}/v1/users/ME/conversations?view=msnp24Equivalent`,
              initiator: TEAMS_ORIGIN,
              requestHeaders: [{ name: "Authentication", value: NAMED }],
            });
            fake.session.set("capture:chatsvc", { ...(fake.session.get("capture:chatsvc") as object), at: Date.now() + 60_000 });
            return reply(401);
          }
          return chatsvcWith(1)(req);
        },
      },
    });
    // The fake's sessions name no user ("Bearer fake"), and no account is known yet either.
    fake.session.delete("oid");
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const r = await worker.handlers.searchTranscripts({ query: "budget", meetings: 2 });
    expect(renewed).toBe(true);
    expect(r.stoppedBy).toBeUndefined();
    expect(r.skipped).toBeUndefined();
    expect(r.meetingsSearched).toBe(2);
    expect(r.results.map((x: { id: string }) => x.id)).toEqual([meetingId(1), meetingId(2)]);
    // Meeting 1: the refused page, then a read with the renewed session.
    expect(chatRequestsOf(fake, 1).map((q) => q.headers.authentication === NAMED)).toEqual([false, true]);
  });
});
