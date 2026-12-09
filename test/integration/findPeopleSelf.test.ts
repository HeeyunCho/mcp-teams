// #350: Teams' people search (substrate's peoplepicker.newChat) never lists the signed-in user, so
// find_people for your own name or email found nobody without saying why. Now, when the query
// means the signed-in user (teams.queryMeansMe) and they aren't among the results, the answer has
// a note saying so. The real worker (extension/background.js) under a fake chrome.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASES, createFakeChrome, loadWorker, ME_OID, never, openedSockets, reply, stopWorkers, type SentRequest, type Worker } from "../helpers/fakeChrome.js";
import { fakeJwt } from "../helpers/jwt.js";

const ME = `8:orgid:${ME_OID}`;
const MY_NAME = "Pat Lee (CONTOSO EU)";
const MY_EMAIL = "pat.lee@contoso.example";
const ALEX = { DisplayName: "Alex Doe", EmailAddresses: ["alex.doe@contoso.example"], ExternalDirectoryObjectId: "00000000-0000-4000-8000-00000000000a" };
const NOTE = /^Teams' people search doesn't list you \(the signed-in account, Pat Lee \(CONTOSO EU\)\).*To message yourself, use send_to_self\.$/;

afterEach(() => {
  stopWorkers();
  vi.unstubAllGlobals();
  openedSockets.length = 0;
});

/** People search as Teams answers it: never the signed-in user; Alex Doe for a query that is one of Alex's words. */
const substrate = (req: SentRequest) => {
  const q = String(req.body?.EntityRequests?.[0]?.Query?.QueryString ?? "").toLowerCase();
  return { Groups: [{ Suggestions: ["alex", "doe", "alex doe"].includes(q) ? [ALEX] : [] }] };
};
const mt = (req: SentRequest) => (/fetchShortProfile/.test(req.path) ? [{ mri: ME, displayName: MY_NAME, email: MY_EMAIL }] : undefined);

/** A worker whose captured sessions carry a token naming the signed-in user, with `name` as its name claim. */
async function setup({ name = MY_NAME as string | null, services = { substrate, mt } as Record<string, (req: SentRequest) => unknown> } = {}) {
  const fake = createFakeChrome({ services, namedSessions: true });
  const headers = { authorization: `Bearer ${fakeJwt({ oid: ME_OID, ...(name ? { name } : {}) })}` };
  for (const s of ["substrate", "mt"] as const) fake.session.set(`capture:${s}`, { base: BASES[s], region: s === "substrate" ? null : "emea", headers, at: 1, oid: ME_OID });
  const worker = await loadWorker(fake);
  worker.registerListeners();
  return { fake, worker };
}

async function findPeople(worker: Worker, query: string) {
  const replies: any[] = [];
  await worker.dispatch({ type: "request", id: "r1", method: "findPeople", params: { query }, timeoutMs: 60_000 }, (r) => replies.push(r));
  expect(replies[0]).toMatchObject({ ok: true });
  return replies[0].result;
}

describe("find_people for the signed-in user (#350)", () => {
  it("my full name, with or without the org suffix, or my first name: no people, and a note that Teams doesn't list me", async () => {
    const { worker } = await setup();
    for (const query of [MY_NAME, "Pat Lee", "pat"]) {
      const r = await findPeople(worker, query);
      expect(r, query).toMatchObject({ count: 0, people: [], note: expect.stringMatching(NOTE) });
    }
  });

  it("my email: the note, from my own addresses in my profile", async () => {
    const { fake, worker } = await setup();
    const r = await findPeople(worker, "Pat.Lee@contoso.example");
    expect(r).toMatchObject({ count: 0, people: [], note: expect.stringMatching(NOTE) });
    expect(fake.sent.filter((s) => s.service === "mt")).toHaveLength(1);
  });

  it("a colleague: the people found, no note, and no profile lookup for a name", async () => {
    const { fake, worker } = await setup();
    const r = await findPeople(worker, "Alex Doe");
    expect(r).toEqual({ count: 1, people: [{ name: "Alex Doe", email: "alex.doe@contoso.example", mri: "8:orgid:00000000-0000-4000-8000-00000000000a" }] });
    expect(fake.sent.filter((s) => s.service === "mt")).toHaveLength(0);
  });

  it("someone else's email: no note", async () => {
    const { worker } = await setup();
    expect(await findPeople(worker, "alex.doe@contoso.example")).not.toHaveProperty("note");
  });

  it("if Teams does list me, no note", async () => {
    const listsMe = () => ({ Groups: [{ Suggestions: [{ DisplayName: MY_NAME, EmailAddresses: [MY_EMAIL], ExternalDirectoryObjectId: ME_OID }] }] });
    const { worker } = await setup({ services: { substrate: listsMe, mt } });
    const r = await findPeople(worker, "Pat Lee");
    expect(r).toMatchObject({ count: 1, people: [{ mri: ME }] });
    expect(r).not.toHaveProperty("note");
  });

  it("with no name in the session's token, a name query gets no note, and the search still answers", async () => {
    const { worker } = await setup({ name: null });
    const r = await findPeople(worker, "Pat Lee");
    expect(r).toEqual({ count: 0, people: [] });
  });

  it("review: when my profile doesn't answer, an email query answers within a few seconds, without the note", async () => {
    const { worker } = await setup({ services: { substrate, mt: () => never() } });
    const start = Date.now();
    const r = await findPeople(worker, MY_EMAIL);
    expect(r).toEqual({ count: 0, people: [] });
    expect(Date.now() - start).toBeLessThan(5_000);
  }, 15_000);

  it("review: after my profile failed, another email query within the minute doesn't ask for it again", async () => {
    const { fake, worker } = await setup({ services: { substrate, mt: () => reply(404) } });
    await findPeople(worker, MY_EMAIL);
    const asked = fake.sent.filter((s) => s.service === "mt").length;
    expect(asked).toBeGreaterThan(0);
    expect(await findPeople(worker, MY_EMAIL)).toEqual({ count: 0, people: [] });
    expect(fake.sent.filter((s) => s.service === "mt")).toHaveLength(asked);
  });

  it("when my profile can't be read, an email query still answers, without the note", async () => {
    const { worker } = await setup({ services: { substrate, mt: () => reply(404) } });
    const r = await findPeople(worker, MY_EMAIL);
    expect(r).toEqual({ count: 0, people: [] });
  });
});
