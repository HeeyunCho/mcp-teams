// #123 decision 13: the drain of a version switch. Like the #112 drain (new calls get "try again",
// calls in flight get its few seconds), except that an open send confirmation window is always
// waited for, never closed.
import { afterEach, describe, expect, it } from "vitest";
import { LOST_CALL, MIN_SEND_EXTENSION, NOT_SENT, isLostCall } from "../../src/bridge.js";
import { bridgeHarness, type BridgeHarness } from "../helpers/bridgeHarness.js";
import { until } from "../helpers/timing.js";

let h: BridgeHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise(() => {});
const failure = async (p: Promise<unknown>): Promise<Error> =>
  p.then(
    (v) => {
      throw new Error(`expected a failure, got ${JSON.stringify(v)}`);
    },
    (e: Error) => e,
  );
const SEND = { conversation: "19:contoso@thread.v2", text: "Hi Alex" };

/** A hub, a peer and an extension whose send window stays open until `click()`; reads never answer. */
async function setup() {
  h = await bridgeHarness();
  const hub = await h.session();
  const peer = await h.session();
  let click!: (v: unknown) => void;
  const clicked = new Promise((r) => (click = r));
  const ext = await h.extension({ version: MIN_SEND_EXTENSION, handle: (req) => (req.method === "requestSend" ? clicked : never()) });
  await until(() => hub.connected && peer.connected, 3_000, "hub and peer connected");
  const sent = (method: string) => ext.requests().find((r) => r.method === method);
  const cancels = () => ext.received.filter((m: any) => m.type === "cancel").map((m: any) => m.id);
  return { hub, peer, ext, click, sent, cancels };
}

describe("#123: the drain of a version switch", { timeout: 15_000 }, () => {
  it("#123: idle only with nothing in flight", async () => {
    const { hub, peer, sent, click } = await setup();
    expect(hub.idle).toBe(true);
    const send = peer.call("requestSend", SEND, 60_000);
    await until(() => !!sent("requestSend"), 2_000, "the send to reach the extension");
    expect(hub.idle).toBe(false);
    click({ sent: true });
    await send;
    await until(() => hub.idle, 2_000, "idle again");
  });

  it("#123: an open send window outlasts the drain bound: no cancel, new calls get try again, the hub closes once it is answered", async () => {
    const { hub, peer, ext, click, sent, cancels } = await setup();
    const send = peer.call("requestSend", SEND, 60_000);
    await until(() => !!sent("requestSend"), 2_000, "the send to reach the extension");

    let closed = false;
    const done = hub.handOver(200).then(() => (closed = true));
    const refused = await failure(peer.call("listChats", {}, 5_000));
    expect(refused.message).toBe(NOT_SENT.switching);
    expect(refused.message).toMatch(/try again/i);
    expect(isLostCall(refused.message)).toBe(false);

    await sleep(700); // well past the bound
    expect(closed).toBe(false);
    expect(cancels()).toEqual([]);

    click({ sent: true });
    await expect(send).resolves.toEqual({ sent: true });
    await done;
    expect(cancels()).toEqual([]);
    expect(ext.requests().filter((r) => r.method === "requestSend")).toHaveLength(1);
  });

  it("#123: at the bound, other calls still running are cancelled while the send is waited for", async () => {
    const { hub, peer, click, sent, cancels } = await setup();
    const send = peer.call("requestSend", SEND, 60_000);
    const read = failure(peer.call("readMessages", {}, 60_000));
    await until(() => !!sent("requestSend") && !!sent("readMessages"), 2_000, "both calls to reach the extension");

    const t0 = performance.now();
    const done = hub.handOver(300);
    const err = await read;
    expect(performance.now() - t0).toBeGreaterThanOrEqual(250);
    expect(err.message).toBe(LOST_CALL.updated);
    expect(cancels()).toEqual([sent("readMessages")!.id]);

    click({ sent: false });
    await expect(send).resolves.toEqual({ sent: false });
    await done;
  });

  it("#123: a call still waiting for a turn at the bound is never started", async () => {
    h = await bridgeHarness({ maxConcurrentCalls: 1 });
    const hub = await h.session();
    const peer = await h.session();
    const ext = await h.extension({ handle: never });
    await until(() => hub.connected && peer.connected, 3_000, "hub and peer connected");
    const first = failure(peer.call("readMessages", {}, 60_000));
    await until(() => ext.requests().length === 1, 2_000, "the read to reach the extension");
    const second = failure(peer.call("listMeetings", {}, 60_000));
    await until(() => hub.queued === 1, 2_000, "the second call to wait for its turn");

    await hub.handOver(100);
    expect((await first).message).toBe(LOST_CALL.updated);
    expect((await second).message).toBe(NOT_SENT.switching);
    expect(ext.requests().map((r) => r.method)).toEqual(["readMessages"]);
  });
});
