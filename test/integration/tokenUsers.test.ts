// #335: a dev-only count, per service, of the Teams tokens the worker captures that name a user (an
// `oid`, or the orgid in `skypeid`, as teams.tokenOid reads them) and of those that don't. It answers
// how often real tokens name no user, which #325 and #332 depend on. Counts only: never a token, a
// claim value or an id. It counts in the sideloaded copy only (the one api_traffic records in), only
// while api_traffic's recording is on, and api_traffic reports it as `tokenUsers`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, ME_OID, openedSockets, reply, SHAREPOINT_ORIGIN, TEAMS_ORIGIN, type FakeChrome, type SentRequest } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";

afterEach(() => {
  vi.useRealTimers();
  openedSockets.length = 0;
});

const ISSUED = 1_790_000_000;
/** A bearer token naming the signed-in user by `oid`. */
const named = (iat = ISSUED) => `Bearer ${fakeJwt({ oid: ME_OID, iat })}`;
/** A skype token naming the signed-in user by the orgid in `skypeid`. */
const namedSkype = (iat = ISSUED) => `skypetoken=${fakeJwt({ skypeid: `orgid:${ME_OID}`, iat })}`;
/** A token naming no user (no `oid`, no orgid `skypeid`). */
const nobody = (iat = ISSUED) => `Bearer ${fakeJwt({ rgn: "emea", iat })}`;

const URLS = {
  chatsvc: `${BASES.chatsvc}/v1/users/ME/conversations?view=fictional`,
  csa: `${BASES.csa}/api/v1/teams/users/me?isPrefetch=false`,
  // An mt path names the user too: the count is about the token, not the path.
  mt: `${BASES.mt}/beta/users/${ME_OID}/fictionalSettings`,
  substrate: `${BASES.substrate}/search/api/v2/fictional`,
  sharepoint: `${SHAREPOINT_ORIGIN}/_api/v2.1/fictional`,
} as const;
type Service = keyof typeof URLS;

/** Teams in the tab makes a request to `service` with this credential header. */
const teamsSends = (fake: FakeChrome, service: Service, value: string, header = value.startsWith("skypetoken=") ? "Authentication" : "Authorization") =>
  fake.fire("beforeSendHeaders", { url: URLS[service], initiator: TEAMS_ORIGIN, requestHeaders: [{ name: header, value }] });

const ZERO = { named: 0, unnamed: 0 };
const NONE = { chatsvc: ZERO, csa: ZERO, mt: ZERO, substrate: ZERO, sharepoint: ZERO };

async function devWorker(options: Parameters<typeof createFakeChrome>[0] = {}) {
  const fake = createFakeChrome({ trafficHosts: true, captured: [], ...options });
  const worker = await loadWorker(fake);
  worker.registerListeners();
  return { fake, worker };
}

describe("#335: api_traffic counts the captured tokens that name a user, per service (sideloaded copy)", () => {
  it("while recording, each new token Teams sends is counted as naming a user or not, per service; the same token again isn't counted again", async () => {
    const { fake, worker } = await devWorker();
    expect((await worker.handlers.apiTraffic({ record: true })).tokenUsers).toEqual(NONE);

    await teamsSends(fake, "chatsvc", namedSkype());
    await teamsSends(fake, "chatsvc", namedSkype()); // the same session again
    await teamsSends(fake, "chatsvc", nobody(ISSUED + 60));
    await teamsSends(fake, "csa", named());
    await teamsSends(fake, "mt", nobody()); // the path names the user, the token doesn't
    await teamsSends(fake, "substrate", named());
    await teamsSends(fake, "substrate", named(ISSUED + 60));
    await teamsSends(fake, "sharepoint", named());
    await teamsSends(fake, "sharepoint", named()); // the same token again
    await teamsSends(fake, "sharepoint", nobody());

    expect((await worker.handlers.apiTraffic({})).tokenUsers).toEqual({
      chatsvc: { named: 1, unnamed: 1 },
      csa: { named: 1, unnamed: 0 },
      mt: { named: 0, unnamed: 1 },
      substrate: { named: 2, unnamed: 0 },
      sharepoint: { named: 1, unnamed: 1 },
    });
  });

  it("a 401 renewal: the new token Teams sends after the worker's request is refused is counted too", async () => {
    let refused = false;
    const fake = createFakeChrome({
      trafficHosts: true,
      captured: [],
      services: {
        csa: async (req: SentRequest) => {
          if (!refused) {
            refused = true;
            // Teams renews its csa session with a token that names no user, and sends it after the refusal.
            setTimeout(() => void teamsSends(fake, "csa", nobody(ISSUED + 60)), 50);
            return reply(401);
          }
          return { teams: [], chats: [] };
        },
      },
    });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSends(fake, "csa", named());
    await worker.handlers.listChats({});
    expect(refused).toBe(true);
    expect((await worker.handlers.apiTraffic({})).tokenUsers.csa).toEqual({ named: 1, unnamed: 1 });
  });

  it("tokens Teams sends while recording is off aren't counted, except the sessions held when recording starts, each once", async () => {
    const { fake, worker } = await devWorker();
    await teamsSends(fake, "csa", named());
    await teamsSends(fake, "sharepoint", nobody()); // not captured, so not held either
    expect((await worker.handlers.apiTraffic({})).tokenUsers).toEqual(NONE);
    // csa's session, held since before, counts once when recording starts, and not again when Teams sends it.
    expect((await worker.handlers.apiTraffic({ record: true })).tokenUsers.csa).toEqual({ named: 1, unnamed: 0 });
    await teamsSends(fake, "csa", named());
    await teamsSends(fake, "csa", nobody(ISSUED + 60));
    await worker.handlers.apiTraffic({ record: false });
    await teamsSends(fake, "csa", named(ISSUED + 120));
    const r = await worker.handlers.apiTraffic({});
    expect(r.tokenUsers.csa).toEqual({ named: 1, unnamed: 1 });
    expect(r.tokenUsers.sharepoint).toEqual(ZERO);
  });

  it("counts carry across recording windows until clear: a session held when recording starts again isn't counted twice", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSends(fake, "csa", named());
    await worker.handlers.apiTraffic({ record: false });
    expect((await worker.handlers.apiTraffic({ record: true })).tokenUsers.csa).toEqual({ named: 1, unnamed: 0 });
  });

  it("the same token with only another header changed (client version, client info, anchor mailbox) isn't counted again", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    const token = named();
    for (const extra of [[], [{ name: "x-ms-client-version", value: "1415/fictional.1" }], [{ name: "x-ms-client-version", value: "1415/fictional.2" }], [{ name: "clientinfo", value: "fictional" }], [{ name: "x-anchormailbox", value: "fictional" }]]) {
      for (const service of ["csa", "sharepoint"] as const) {
        await fake.fire("beforeSendHeaders", { url: URLS[service], initiator: TEAMS_ORIGIN, requestHeaders: [{ name: "Authorization", value: token }, ...extra] });
      }
    }
    const r = await worker.handlers.apiTraffic({});
    expect(r.tokenUsers.csa).toEqual({ named: 1, unnamed: 0 });
    expect(r.tokenUsers.sharepoint).toEqual({ named: 1, unnamed: 0 });
  });

  it("two tokens alternating on one service count twice in all, not on every flip", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    for (let i = 0; i < 3; i++) {
      for (const service of ["csa", "sharepoint"] as const) {
        await teamsSends(fake, service, named());
        await teamsSends(fake, service, nobody());
      }
    }
    const r = await worker.handlers.apiTraffic({});
    expect(r.tokenUsers.csa).toEqual({ named: 1, unnamed: 1 });
    expect(r.tokenUsers.sharepoint).toEqual({ named: 1, unnamed: 1 });
  });

  it("#77: an old token of the previous account, dropped and retried several times, counts once", async () => {
    const SAM = "00000000-0000-4000-8000-0000000000b1";
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    const old = named(ISSUED); // the signed-in user's, issued first
    await teamsSends(fake, "csa", old);
    await teamsSends(fake, "csa", `Bearer ${fakeJwt({ oid: SAM, iat: ISSUED + 600 })}`); // switches to Sam
    for (let i = 0; i < 3; i++) await teamsSends(fake, "csa", old); // Teams retries with the old token: dropped
    expect((await worker.handlers.status({})).signedInAs).toBeTruthy();
    expect((await worker.handlers.apiTraffic({})).tokenUsers.csa).toEqual({ named: 2, unnamed: 0 });
  });

  // #35: a switch clears the api_traffic log (forgetAccount), but not these: numbers only, no account
  // data, and the maintainer's check may span a switch.
  it("#35: an account switch keeps the counts (forgetAccount clears the api_traffic log, not these)", async () => {
    const SAM = "00000000-0000-4000-8000-0000000000b1";
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    await teamsSends(fake, "csa", named());
    await teamsSends(fake, "mt", nobody());
    await teamsSends(fake, "csa", `Bearer ${fakeJwt({ oid: SAM, iat: ISSUED + 600 })}`); // switches to Sam
    const r = await worker.handlers.apiTraffic({});
    expect(r.tokenUsers.csa).toEqual({ named: 2, unnamed: 0 });
    expect(r.tokenUsers.mt).toEqual({ named: 0, unnamed: 1 });
  });

  it("another page's request (not the Teams tab's) isn't counted", async () => {
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    const initiator = "https://outlook.office.com";
    await fake.fire("beforeSendHeaders", { url: URLS.substrate, initiator, requestHeaders: [{ name: "Authorization", value: named() }] });
    await fake.fire("beforeSendHeaders", { url: URLS.sharepoint, initiator, requestHeaders: [{ name: "Authorization", value: named() }] });
    expect((await worker.handlers.apiTraffic({})).tokenUsers).toEqual(NONE);
  });

  it("the counts survive a restart of the service worker, and clear: true resets them", async () => {
    const first = await devWorker();
    await first.worker.handlers.apiTraffic({ record: true });
    await teamsSends(first.fake, "csa", named());
    await first.worker.handlers.apiTraffic({});
    const worker = await loadWorker(first.fake);
    worker.registerListeners();
    const after = await worker.handlers.apiTraffic({ clear: true });
    expect(after.tokenUsers.csa).toEqual({ named: 1, unnamed: 0 });
    expect((await worker.handlers.apiTraffic({})).tokenUsers).toEqual(NONE);
  });

  it("counts only: no token, claim value or id appears in api_traffic's answer or in what the worker stores for it", async () => {
    const OTHER_OID = "00000000-0000-4000-8000-00000000c0de";
    const TID = "00000000-0000-4000-8000-0000000071d0";
    const tokens = [
      `Bearer ${fakeJwt({ oid: ME_OID, tid: TID, name: "Alex Doe", upn: "alex@contoso.example", iat: ISSUED })}`,
      `skypetoken=${fakeJwt({ skypeid: `orgid:${OTHER_OID}`, iat: ISSUED + 1 })}`,
      `Bearer ${fakeJwt({ tid: TID, rgn: "emea", iat: ISSUED + 2 })}`,
    ];
    const { fake, worker } = await devWorker();
    await worker.handlers.apiTraffic({ record: true });
    for (const service of ["chatsvc", "csa", "substrate", "sharepoint"] as const) for (const t of tokens) await teamsSends(fake, service, t);
    const answer = JSON.stringify(await worker.handlers.apiTraffic({}));
    worker.savePendingTraffic();
    const stored = JSON.stringify(await fake.chrome.storage.session.get("tokenUsers"));
    expect(stored).toMatch(/named/);
    const secrets = [ME_OID, OTHER_OID, TID, "Alex Doe", "alex@contoso.example", String(ISSUED), ...tokens.flatMap((t) => t.split(/[ =.]/).filter((p) => p.length > 20))];
    for (const s of secrets) {
      expect(answer).not.toContain(s);
      expect(stored).not.toContain(s);
    }
    // The answer's counts are integers only.
    const counts = JSON.parse(answer).tokenUsers as Record<string, Record<string, unknown>>;
    for (const c of Object.values(counts)) for (const n of Object.values(c)) expect(Number.isInteger(n)).toBe(true);
  });
});

describe("#335: the web store copy neither counts nor reports tokens", () => {
  it("without the traffic hosts, captures go on as before, nothing is counted or stored, and neither api_traffic nor get_version reports a count", async () => {
    const fake = createFakeChrome({ captured: [] });
    const worker = await loadWorker(fake);
    worker.registerListeners();
    const answers: { ok: boolean; error?: string; result?: unknown }[] = [];
    await worker.dispatch({ type: "request", id: "t1", method: "apiTraffic", params: { record: true }, timeoutMs: 10_000 }, (m: any) => answers.push(m));
    expect(answers[0].ok).toBe(false);
    expect(answers[0].error).toMatch(/api_traffic isn't available in this build/);
    // Recording can't be turned on there; even with it set by hand, nothing counts.
    await fake.chrome.storage.session.set({ trafficUntil: Date.now() + 60_000 });
    await teamsSends(fake, "csa", named());
    await teamsSends(fake, "chatsvc", nobody());
    await teamsSends(fake, "sharepoint", named());
    // The capture itself is unchanged: the session is stored as the signed-in user's.
    expect(fake.session.get("capture:csa")).toMatchObject({ oid: ME_OID });
    expect(await fake.chrome.storage.session.get("tokenUsers")).toEqual({});
    const status = JSON.stringify(await worker.handlers.status({}));
    expect(status).not.toMatch(/tokenUsers|unnamed/);
  });
});
