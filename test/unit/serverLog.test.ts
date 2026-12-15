// #143: every server's diagnostic log, ~/.mcp-teams/server.log: one line per event, metadata only
// (never message text, names, tokens or chat ids), logged on change, never throwing.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOST_CALL, NOT_READ, NOT_SENT } from "../../src/bridge.js";
import { diagnosticLog, watchState } from "../../src/serverLog.js";
import type { LoopDelay, LoopDelayMonitor } from "../../src/loopDelay.js";
import { until } from "../helpers/timing.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const setup = (opts: { slowToolMs?: number; loopDelay?: LoopDelayMonitor } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "mt-slog-"));
  dirs.push(dir);
  const file = join(dir, "server.log");
  let role = "none";
  const log = diagnosticLog({ file, version: "0.3.62", role: () => role, ...opts });
  const lines = () => readFileSync(file, "utf8").split("\n").filter(Boolean);
  return { file, log, lines, setRole: (r: string) => (role = r) };
};

describe("#143: server.log lines", () => {
  it("writes time, pid, event, then the server's version and role, then the event's fields", () => {
    const { log, lines } = setup();
    log.start({ command: "serve" });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z pid=${process.pid} start v=0\\.3\\.62 role=none command=serve node=v\\d+`));
  });

  it("logs an exit with its reason and code", () => {
    const { log, lines } = setup();
    log.exit("stdin-closed", 0);
    expect(lines()[0]).toMatch(/ exit v=0\.3\.62 role=none reason=stdin-closed code=0$/);
  });

  it("logs a role change once, with how it reached the hub, and the hand-over to a newer server", () => {
    const { log, lines, setRole } = setup();
    setRole("peer");
    log.bridge("role", { role: "peer", via: "tcp", hub: "0.3.61" });
    log.bridge("role", { role: "peer", via: "tcp", hub: "0.3.61" });
    setRole("hub");
    log.bridge("role", { role: "hub", via: "tcp" });
    log.bridge("handover", { to: "0.3.63" });
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "role v=0.3.62 role=peer via=tcp hub=0.3.61",
      "role v=0.3.62 role=hub via=tcp",
      "handover v=0.3.62 role=hub to=0.3.63",
    ]);
  });

  it("logs the connected extensions when they change, with each of their transports", () => {
    const { log, lines } = setup();
    log.bridge("extensions", { count: 2, transport: "native,websocket" });
    log.bridge("extensions", { count: 2, transport: "native,websocket" });
    log.bridge("extension-closed", { code: 1006, transport: "native" });
    log.bridge("extensions", { count: 1, transport: "websocket" });
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "extensions v=0.3.62 role=none count=2 transport=native,websocket",
      "extension-closed v=0.3.62 role=none code=1006 transport=native",
      "extensions v=0.3.62 role=none count=1 transport=websocket",
    ]);
  });

  it("writes the ancestor poll's debug lines (#399) with their fixed value shapes, and drops anything else", () => {
    const { log, lines } = setup();
    log.ancestor("ancestor-start", { start: "null" });
    log.ancestor("ancestor-look", { look: "rejected", start: 777, failures: 4, ms: 6000 });
    log.ancestor("ancestor-fire", { start: 777, look: 555 });
    log.ancestor("ancestor-look", { look: "some text" });
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "ancestor-start v=0.3.62 role=none start=null",
      "ancestor-look v=0.3.62 role=none look=rejected start=777 failures=4 ms=6000",
      "ancestor-fire v=0.3.62 role=none start=777 look=555",
      "ancestor-look v=0.3.62 role=none look=-",
    ]);
  });

  it("logs restartNeeded the first time it is seen only", () => {
    const { log, lines } = setup();
    log.restartNeeded("0.3.63");
    log.restartNeeded("0.3.63");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/ restart-needed v=0\.3\.62 role=none onDisk=0\.3\.63$/);
  });
});

describe("#143: the Teams state the extension reports", () => {
  const status = (over: Record<string, unknown> = {}) => ({
    extensionVersion: "0.3.62",
    teamsTabs: 1,
    sessions: [{ sessionCaptured: true }],
    services: { chatsvc: "2026-11-11T06:19:00.000Z", csa: "2026-11-11T06:19:00.000Z", mt: null, substrate: null },
    region: "emea",
    signedInAs: "8:orgid:00000000-0000-0000-0000-000000000001",
    ...over,
  });

  it("logs tabs, whether a session is captured and which services are, and only when that changes", () => {
    const { log, lines } = setup();
    log.teamsStatus(status());
    log.teamsStatus(status({ droppedOldCaptures: { count: 0, lastAt: null } })); // a poll with nothing new
    log.teamsStatus(status({ teamsTabs: 0, sessions: [{ sessionCaptured: false }], services: { chatsvc: null, csa: null, mt: null, substrate: null } }));
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc,csa account=first",
      "teams v=0.3.62 role=none tabs=0 captured=no services=none account=same",
    ]);
  });

  it("says only whether the account changed, never who it is", () => {
    const { log, lines } = setup();
    log.teamsStatus(status());
    log.teamsStatus(status({ signedInAs: "8:orgid:00000000-0000-0000-0000-000000000002" }));
    log.teamsStatus(status({ signedInAs: null }));
    expect(lines().map((l) => / account=(\w+)/.exec(l)?.[1])).toEqual(["first", "changed", "none"]);
    expect(lines().join("\n")).not.toMatch(/orgid|00000000|emea/);
  });

  it("#153: counts no account as unknown, so signing in for the first time is first, not changed", () => {
    const { log, lines } = setup();
    const A = "8:orgid:00000000-0000-0000-0000-00000000000a";
    const B = "8:orgid:00000000-0000-0000-0000-00000000000b";
    log.teamsStatus(status({ teamsTabs: 0, signedInAs: null }));
    log.teamsStatus(status({ signedInAs: A })); // the 2026-11-11 12:03:55 line said changed here
    log.teamsStatus(status({ signedInAs: A }));
    log.teamsStatus(status({ signedInAs: null }));
    log.teamsStatus(status({ signedInAs: A })); // signed in again as the same account
    log.teamsStatus(status({ signedInAs: B })); // a real switch
    expect(lines().map((l) => / account=(\w+)/.exec(l)?.[1])).toEqual(["none", "first", "none", "same", "changed"]);
    expect(lines().join("\n")).not.toMatch(/orgid|00000000/);
  });

  it("logs an unreadable status as such", () => {
    const { log, lines } = setup();
    log.teamsStatus(null);
    log.teamsStatus({ error: "Browser extension is not connected." });
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "teams v=0.3.62 role=none status=unreadable failures=1",
      "teams v=0.3.62 role=none status=unreadable kind=not-connected failures=2",
    ]);
  });
});

describe("#153: an unreadable status read says why and how long it took", () => {
  const events = (lines: () => string[]) => lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""));
  const BODY = "Contoso merger: confidential, call Sam Roe";

  it("logs the failure's kind from a fixed set and its ms, never the rejection's message", () => {
    const { log, lines } = setup();
    log.teamsStatus(null, { ms: 5003.4, error: new Error("Extension call 'status' timed out") });
    log.teamsStatus(null, { ms: 12, error: new Error(`No chat matches "${BODY}" in 19:secret-chat@thread.v2`) });
    log.teamsStatus(null, { ms: 7, error: new Error("Browser extension reconnected; try again.") });
    log.teamsStatus(null, { ms: 0, error: new Error("not the hub") });
    log.teamsStatus(null, { ms: 1, error: new Error("Browser extension is not connected.") });
    expect(events(lines)).toEqual([
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=5003 failures=1",
      "teams v=0.3.62 role=none status=unreadable kind=error ms=12 failures=2",
      "teams v=0.3.62 role=none status=unreadable kind=closed ms=7 failures=3",
      "teams v=0.3.62 role=none status=unreadable kind=not-hub ms=0 failures=4",
      "teams v=0.3.62 role=none status=unreadable kind=not-connected ms=1 failures=5",
    ]);
    expect(lines().join("\n")).not.toMatch(/Contoso|Sam|Roe|secret-chat|thread/);
  });

  it("classifies the bridge's own messages, whatever their wording", () => {
    const kinds: [string, string][] = [
      [LOST_CALL.timedOut("status"), "timeout"],
      [LOST_CALL.disconnected, "closed"],
      [NOT_SENT.gone, "closed"],
      [NOT_READ.notHub, "not-hub"],
      [NOT_READ.notConnected, "not-connected"],
      [NOT_READ.connecting, "not-connected"],
      [LOST_CALL.withdrawn, "aborted"],
    ];
    const kindOf = (message: string) => {
      const { log, lines } = setup(); // a log of its own: failures of one kind in a row are counted, not logged
      log.teamsStatus(null, { ms: 1, error: new Error(message) });
      return / kind=([\w-]+)/.exec(lines()[0])?.[1];
    };
    expect(kinds.map(([message]) => kindOf(message))).toEqual(kinds.map(([, kind]) => kind));
  });

  it("shows how long reads stayed broken: the 1st failure, every 10th, a new kind, and the read that recovers", () => {
    const { log, lines } = setup();
    const timeout = { ms: 5001, error: new Error("Extension call 'status' timed out") };
    for (let i = 0; i < 12; i++) log.teamsStatus(null, timeout);
    log.teamsStatus(null, { ms: 3, error: new Error("Browser extension disconnected") });
    for (let i = 0; i < 12; i++) log.teamsStatus(null, timeout);
    const ok = { teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: "2026-11-11T00:00:00Z" } };
    log.teamsStatus(ok, { ms: 4 });
    log.teamsStatus(null, timeout);
    log.teamsStatus(ok, { ms: 4 }); // the same state as before the failure: still logged, as the recovery
    log.teamsStatus(ok, { ms: 4 });
    expect(events(lines)).toEqual([
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=5001 failures=1",
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=5001 failures=10",
      "teams v=0.3.62 role=none status=unreadable kind=closed ms=3 failures=13",
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=5001 failures=14",
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=5001 failures=20",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=4 after=25",
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=5001 failures=1",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=4 after=1",
    ]);
  });

  it("logs the first failure after the extension reconnected or the role changed at once, keeping the count", () => {
    const { log, lines } = setup();
    const timeout = { ms: 15_001, error: new Error("Extension call 'status' timed out") };
    log.teamsStatus(null, timeout);
    log.bridge("extension-connected", { ext: "0.3.65", transport: "websocket" }); // a 4000 replace
    log.teamsStatus(null, timeout);
    log.teamsStatus(null, timeout);
    log.bridge("role", { role: "hub", via: "tcp" });
    log.teamsStatus(null, timeout);
    expect(events(lines).filter((l) => / teams /.test(` ${l}`))).toEqual([
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=15001 failures=1",
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=15001 failures=2",
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=15001 failures=4",
    ]);
  });

  it("logs a read slower than 2.5 s even when nothing changed: the 1st of a run of slow reads and every 10th", () => {
    const { log, lines } = setup();
    const ok = { teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: "2026-11-11T00:00:00Z" } };
    log.teamsStatus(ok, { ms: 3 });
    log.teamsStatus(ok, { ms: 2_400 }); // close, but not slow: no line
    log.teamsStatus(ok, { ms: 14_000 }); // get_version's read, which may take up to a minute
    for (let i = 0; i < 9; i++) log.teamsStatus(ok, { ms: 4_900 });
    log.teamsStatus(ok, { ms: 5 });
    log.teamsStatus(ok, { ms: 2_600 });
    expect(events(lines)).toEqual([
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=3",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=14000 slow=yes",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=4900 slow=yes",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=2600 slow=yes",
    ]);
  });
});

describe("#143: tool calls and crashes", () => {
  it("logs a failed call by tool, error name/code, a fixed kind and duration; a fast success not at all", () => {
    const { log, lines } = setup({ slowToolMs: 1000 });
    log.toolCall("list_chats", 12);
    log.toolCall("read_messages", 40.4, new Error("Browser extension disconnected"));
    log.toolCall("send_message", 5, Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:47393"), { code: "ECONNREFUSED" }));
    log.toolCall("list_teams", 1500);
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "tool v=0.3.62 role=none name=read_messages ok=no ms=40 error=Error kind=lost-call",
      "tool v=0.3.62 role=none name=send_message ok=no ms=5 error=Error code=ECONNREFUSED kind=other",
      "tool v=0.3.62 role=none name=list_teams ok=yes ms=1500 slow=yes",
    ]);
  });

  it("#338: logs the worker's 'didn't fetch its team list' error as csa-cached, not as no-session or other", () => {
    const { log, lines } = setup();
    log.toolCall(
      "list_teams",
      26_000,
      new Error("Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list there (it likely read it from its cache)."),
    );
    log.toolCall("list_teams", 64_000, new Error("Teams' team list session is not available. Reload the Teams tab and try again."));
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "tool v=0.3.62 role=none name=list_teams ok=no ms=26000 error=Error kind=csa-cached slow=yes",
      "tool v=0.3.62 role=none name=list_teams ok=no ms=64000 error=Error kind=no-session slow=yes",
    ]);
  });

  it("#361: list_teams' and list_meetings' 'unavailable' errors are logged by the csa reason in them", () => {
    const { log, lines } = setup();
    log.toolCall(
      "list_meetings",
      26_000,
      new Error("list_meetings is unavailable: Teams' team list session is not available: Teams signed in, in a background tab, but didn't fetch its team list there (it likely read it from its cache)."),
    );
    log.toolCall("list_teams", 64_000, new Error("list_teams is unavailable: Teams' team list session is not available. Reload the Teams tab and try again."));
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "tool v=0.3.62 role=none name=list_meetings ok=no ms=26000 error=Error kind=csa-cached slow=yes",
      "tool v=0.3.62 role=none name=list_teams ok=no ms=64000 error=Error kind=no-session slow=yes",
    ]);
  });

  it("logs an uncaught exception and an unhandled rejection by name and code only", () => {
    const { log, lines } = setup();
    log.crash("uncaught-exception", new TypeError("Cannot read properties of undefined (reading 'Sam Roe')"));
    log.crash("unhandled-rejection", "a thrown string about Contoso");
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "uncaught-exception v=0.3.62 role=none error=TypeError",
      "unhandled-rejection v=0.3.62 role=none error=string",
    ]);
  });

  it("#215: logs a broken pipe (EPIPE) once per process, whichever handler reports it; other crashes each time", () => {
    const { log, lines } = setup();
    const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
    for (let i = 0; i < 50; i++) log.crash("uncaught-exception", epipe());
    log.crash("unhandled-rejection", epipe());
    log.crash("uncaught-exception", new TypeError("x"));
    log.crash("uncaught-exception", new TypeError("x"));
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual([
      "uncaught-exception v=0.3.62 role=none error=Error code=EPIPE",
      "uncaught-exception v=0.3.62 role=none error=TypeError",
      "uncaught-exception v=0.3.62 role=none error=TypeError",
    ]);
  });
});

describe("#143: what server.log never holds", () => {
  const BODY = "Contoso merger: confidential, call Sam Roe";
  const TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJvaWQiOiIwMDAwIn0.c2lnbmF0dXJl";
  const CHAT = "19:secret-chat@thread.v2";

  it("drops message bodies, tokens and chat ids from errors, statuses and fields, and can't be made to forge a line", () => {
    const { log, lines } = setup({ slowToolMs: 0 });
    log.toolCall("read_messages", 3, new Error(`No chat matches "${BODY}" in ${CHAT} (token ${TOKEN})`));
    log.toolCall("send_message", 3, Object.assign(new Error(BODY), { name: `Bad ${BODY}`, code: TOKEN }));
    log.crash("uncaught-exception", new SyntaxError(`Unexpected token in JSON at position 3: {"text":"${BODY}"}`));
    log.teamsStatus({ teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: TOKEN }, signedInAs: CHAT, region: BODY, note: BODY });
    log.bridge("extension", { transport: "websocket", browser: `${BODY}\n2026-01-01T00:00:00.000Z pid=1 forged line` });
    log.start({ command: `serve ${CHAT}` });
    const all = lines().join("\n");
    expect(all).not.toMatch(/Contoso|Sam|Roe|secret-chat|thread\.v2|eyJ|c2lnbmF0dXJl|forged line/);
    expect(lines()).toHaveLength(6);
    for (const line of lines()) expect(line).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z pid=\d+ [\w-]+ v=0\.3\.62 role=none( \w+=[\w.,:-]+)*$/);
  });
});

describe("#143 review: connects, handshakes and drops", () => {
  const events = (lines: () => string[]) => lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""));

  it("logs every extension connect with its version, also one that changes no count", () => {
    const { log, lines } = setup();
    log.bridge("extension-connected", { ext: "0.3.61", transport: "websocket" });
    log.bridge("extension-connected", { ext: "0.3.61", transport: "websocket" });
    log.bridge("extension-connected", { ext: "0.3.62 Contoso", transport: "websocket" });
    expect(events(lines)).toEqual([
      "extension-connected v=0.3.62 role=none ext=0.3.61 transport=websocket",
      "extension-connected v=0.3.62 role=none ext=0.3.61 transport=websocket",
      "extension-connected v=0.3.62 role=none ext=unknown transport=websocket",
    ]);
  });

  it("#349: logs load=fresh or load=restart on a connect, and no load for any other value", () => {
    const { log, lines } = setup();
    log.bridge("extension-connected", { ext: "1.8.0", transport: "native", load: "fresh" });
    log.bridge("extension-connected", { ext: "1.8.0", transport: "native", load: "restart" });
    log.bridge("extension-connected", { ext: "1.8.0", transport: "native", load: "reloaded" });
    log.bridge("extension-connected", { ext: "1.8.0", transport: "native" });
    expect(events(lines)).toEqual([
      "extension-connected v=0.3.62 role=none ext=1.8.0 transport=native load=fresh",
      "extension-connected v=0.3.62 role=none ext=1.8.0 transport=native load=restart",
      "extension-connected v=0.3.62 role=none ext=1.8.0 transport=native",
      "extension-connected v=0.3.62 role=none ext=1.8.0 transport=native",
    ]);
  });

  it("logs a refused handshake, and the same refusal again only after something connected", () => {
    const { log, lines } = setup();
    log.bridge("handshake-closed", { code: 4401, via: "tcp" });
    log.bridge("handshake-closed", { code: 4401, via: "tcp" }); // the extension retrying every 30 s
    log.bridge("handshake-closed", { code: 4426, via: "tcp" });
    log.bridge("extension-connected", { ext: "0.3.62", transport: "websocket" });
    log.bridge("handshake-closed", { code: 4426, via: "tcp" });
    log.bridge("extension-dropped", { reason: "no-pong", transport: "websocket" });
    expect(events(lines)).toEqual([
      "handshake-closed v=0.3.62 role=none code=4401 via=tcp",
      "handshake-closed v=0.3.62 role=none code=4426 via=tcp",
      "extension-connected v=0.3.62 role=none ext=0.3.62 transport=websocket",
      "handshake-closed v=0.3.62 role=none code=4426 via=tcp",
      "extension-dropped v=0.3.62 role=none reason=no-pong transport=websocket",
    ]);
  });

  it("#156: says why a handshake was refused, how long it was open, which hello it sent and its port", () => {
    const { log, lines } = setup();
    log.bridge("handshake-closed", { code: 4401, reason: "auth timeout", via: "tcp", ms: 5001, hello: "none", port: 51234 });
    log.bridge("handshake-closed", { code: 4409, reason: "another copy of the extension is connected", via: "tcp", ms: 12, hello: "hello", port: 51240 });
    log.bridge("handshake-closed", { code: 4401, reason: "bad token", via: "socket", ms: 3, hello: "peer-hello" });
    expect(events(lines)).toEqual([
      'handshake-closed v=0.3.62 role=none code=4401 reason="auth timeout" via=tcp ms=5001 hello=none port=51234',
      'handshake-closed v=0.3.62 role=none code=4409 reason="another copy of the extension is connected" via=tcp ms=12 hello=hello port=51240',
      'handshake-closed v=0.3.62 role=none code=4401 reason="bad token" via=socket ms=3 hello=peer-hello',
    ]);
  });

  it("#156: writes a refusal's reason outside the bridge's own close reasons as other, and an unknown hello as -", () => {
    const { log, lines } = setup();
    log.bridge("handshake-closed", { code: 4401, reason: 'bad token" token=abc', via: "tcp", ms: 1, hello: "hello" });
    log.bridge("handshake-closed", { code: 1000, reason: "closing", via: "tcp", ms: 2, hello: "welcome", port: "51234 x=y" });
    log.bridge("handshake-closed", { code: 1006, reason: "", via: "tcp", ms: 3, hello: "none" });
    expect(events(lines)).toEqual([
      "handshake-closed v=0.3.62 role=none code=4401 reason=other via=tcp ms=1 hello=hello",
      "handshake-closed v=0.3.62 role=none code=1000 reason=other via=tcp ms=2 hello=- port=-",
      "handshake-closed v=0.3.62 role=none code=1006 reason=other via=tcp ms=3 hello=none",
    ]);
  });

  it("#156: logs the same refusal from a retrying extension once, though its time open and port differ", () => {
    const { log, lines } = setup();
    log.bridge("handshake-closed", { code: 4401, reason: "bad token", via: "tcp", ms: 4, hello: "hello", port: 50001 });
    log.bridge("handshake-closed", { code: 4401, reason: "bad token", via: "tcp", ms: 7, hello: "hello", port: 50002 }); // 30 s later
    log.bridge("handshake-closed", { code: 4401, reason: "auth timeout", via: "tcp", ms: 5002, hello: "none", port: 50003 });
    expect(events(lines)).toEqual([
      'handshake-closed v=0.3.62 role=none code=4401 reason="bad token" via=tcp ms=4 hello=hello port=50001',
      'handshake-closed v=0.3.62 role=none code=4401 reason="auth timeout" via=tcp ms=5002 hello=none port=50003',
    ]);
  });

  it("writes only event names of lowercase words and dashes", () => {
    const { log, lines } = setup();
    log.bridge("Sam Roe\nforged", {});
    log.bridge("hub-closed", { code: 1006 });
    expect(events(lines)).toEqual(["other v=0.3.62 role=none", "hub-closed v=0.3.62 role=none code=1006"]);
  });
});

describe("#143 review: what a status says, and what never throws", () => {
  const events = (lines: () => string[]) => lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""));
  const at = (iso: string) => ({ at: iso, host: "teams.cloud.microsoft" });
  const base = { teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: "2026-11-11T00:00:00Z" }, signedInAs: "8:orgid:x" };

  it("says whether the session looks stale: no signed-in call for more than a minute while the tab keeps calling", () => {
    const { log, lines } = setup();
    log.teamsStatus({ ...base, lastTeamsCall: at("2026-11-11T00:03:00Z"), lastSignedInCall: at("2026-11-11T00:02:59Z") });
    log.teamsStatus({ ...base, lastTeamsCall: at("2026-11-11T00:04:00Z"), lastSignedInCall: at("2026-11-11T00:03:58Z") }); // fresh again: no line
    log.teamsStatus({ ...base, lastTeamsCall: at("2026-11-11T01:04:00Z"), lastSignedInCall: at("2026-11-11T00:58:00Z") });
    log.teamsStatus({ ...base, lastTeamsCall: at("2026-11-11T01:05:00Z"), lastSignedInCall: null });
    log.teamsStatus(base); // an extension from before #103 says neither
    expect(events(lines)).toEqual([
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc stale=no account=first",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc stale=yes account=same",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=same",
    ]);
  });

  it("#103 R1: counts the session as stale after more than a minute without a signed-in call, as get_version's note does", () => {
    const { log, lines } = setup();
    // Just either side of the minute: 0:59 is not stale, 1:01 is.
    log.teamsStatus({ ...base, lastTeamsCall: at("2026-11-11T00:00:59Z"), lastSignedInCall: at("2026-11-11T00:00:00Z") });
    log.teamsStatus({ ...base, lastTeamsCall: at("2026-11-11T00:01:01Z"), lastSignedInCall: at("2026-11-11T00:00:00Z") });
    expect(events(lines)).toEqual([
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc stale=no account=first",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc stale=yes account=same",
    ]);
  });

  it("logs a status read that was cancelled as aborted, not as unreadable", () => {
    const { log, lines } = setup();
    log.teamsStatus(null, { aborted: true, ms: 40 });
    log.teamsStatus(null);
    // A cancelled read says nothing about Teams: it is not counted as a failure.
    expect(events(lines)).toEqual(["teams v=0.3.62 role=none status=aborted ms=40", "teams v=0.3.62 role=none status=unreadable failures=1"]);
  });

  it("does not count send_message's wait for the user's click as slow", () => {
    const { log, lines } = setup({ slowToolMs: 1000 });
    log.toolCall("send_message", 90_000);
    log.toolCall("read_messages", 90_000);
    expect(events(lines)).toEqual(["tool v=0.3.62 role=none name=read_messages ok=yes ms=90000 slow=yes"]);
  });

  it("never throws, even for an error whose name or message can't be read", () => {
    const { log, lines } = setup({ slowToolMs: 0 });
    const hostile = new Proxy(new Error("x"), {
      get() {
        throw new Error("no reading this");
      },
      getPrototypeOf() {
        throw new Error("no reading this");
      },
    });
    expect(() => log.crash("uncaught-exception", hostile)).not.toThrow();
    expect(() => log.toolCall("list_chats", 1, hostile)).not.toThrow();
    expect(() => log.teamsStatus(null, { ms: 5, error: hostile })).not.toThrow();
    expect(lines()).toHaveLength(3);
    expect(lines()[2]).toMatch(/ teams v=0\.3\.62 role=none status=unreadable kind=error ms=5 failures=1$/);
  });
});

describe("#143 review: the background watch (hub only)", () => {
  const status = { teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: "2026-11-11T00:00:00Z" } };
  const fakeBridge = (role: string, read: () => Promise<unknown> = async () => status) => {
    const b = { role, connected: true, reads: 0, backgroundStatus: async (_ms: number) => (b.reads++, read()) };
    return b;
  };
  const stops: (() => void)[] = [];
  afterEach(() => stops.splice(0).forEach((s) => s()));

  it("reads the Teams state every period as the hub, so it is logged without any tool call", async () => {
    const { log, lines, file } = setup();
    const bridge = fakeBridge("hub");
    stops.push(watchState({ bridge, diagnostics: log, onDisk: () => ({ restartNeeded: false }), everyMs: 20 }));
    await until(() => bridge.reads >= 3, 3_000, "three reads");
    expect(existsSync(file) ? lines() : []).toHaveLength(1);
    expect(lines()[0]).toMatch(/ teams v=0\.3\.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=\d+$/);
  });

  it("does not read as a peer or without an extension, and logs a failed read as unreadable", async () => {
    const { log, lines, file } = setup();
    const peer = fakeBridge("peer");
    const idle = Object.assign(fakeBridge("hub"), { connected: false });
    const failing = fakeBridge("hub", async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("Extension call 'status' timed out");
    });
    stops.push(watchState({ bridge: peer, diagnostics: log, onDisk: () => ({ restartNeeded: false }), everyMs: 20 }));
    stops.push(watchState({ bridge: idle, diagnostics: log, onDisk: () => ({ restartNeeded: false }), everyMs: 20 }));
    stops.push(watchState({ bridge: failing, diagnostics: log, onDisk: () => ({ restartNeeded: false }), everyMs: 20 }));
    await until(() => failing.reads >= 2, 3_000, "the failing reads");
    expect(peer.reads + idle.reads).toBe(0);
    const logged = existsSync(file) ? lines().map((l) => l.replace(/^\S+ pid=\d+ /, "")) : [];
    expect(logged).toHaveLength(1); // the 2nd failure in a row is counted, not logged
    expect(logged[0]).toMatch(/^teams v=0\.3\.62 role=none status=unreadable kind=timeout ms=\d+ failures=1$/);
    expect(Number(/ ms=(\d+)/.exec(logged[0])?.[1])).toBeGreaterThanOrEqual(25); // how long the read took
  });

  it("#153 review: waits 15 s for the status, so a healthy 6 s answer is a slow success, not a timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    try {
      const { log, lines } = setup();
      const asked: number[] = [];
      // The bridge's own rule: no answer within timeoutMs is a timeout. This extension answers in 6 s.
      const bridge = {
        role: "hub",
        connected: true,
        backgroundStatus: (timeoutMs: number) =>
          new Promise((resolve, reject) => {
            asked.push(timeoutMs);
            if (timeoutMs < 6_000) setTimeout(() => reject(new Error("Extension call 'status' timed out")), timeoutMs);
            else setTimeout(() => resolve(status), 6_000);
          }),
      };
      stops.push(watchState({ bridge, diagnostics: log, onDisk: () => ({ restartNeeded: false }), everyMs: 60_000 }));
      await vi.advanceTimersByTimeAsync(60_000 + 6_000);
      expect(asked).toEqual([15_000]);
      expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual(["teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=6000 slow=yes"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs restartNeeded from the watch too, on any role, without a call", async () => {
    const { log, lines, file } = setup();
    const peer = fakeBridge("peer");
    stops.push(watchState({ bridge: peer, diagnostics: log, onDisk: () => ({ restartNeeded: true, onDisk: { version: "0.3.63", build: "abc" } }), everyMs: 20 }));
    await until(() => existsSync(file) && lines().length > 0, 3_000, "the restart-needed line");
    await new Promise((r) => setTimeout(r, 80));
    expect(lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""))).toEqual(["restart-needed v=0.3.62 role=none onDisk=0.3.63"]);
  });
});

/** A loop-delay monitor whose figures the test sets; counts its resets. */
const fakeLoopDelay = (now: LoopDelay = { p99Ms: 0, maxMs: 0, elu: 0 }) => {
  const m = { now, resets: 0, read: () => m.now, reset: () => void m.resets++ };
  return m;
};

describe("#182: event-loop delay on the teams lines that say a read failed or was slow", () => {
  const events = (lines: () => string[]) => lines().map((l) => l.replace(/^\S+ pid=\d+ /, ""));
  const status = { teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: "2026-11-11T00:00:00Z" } };

  it("adds eld, eldMax and elu to status=unreadable and slow=yes lines, and to no other teams line", () => {
    const loopDelay = fakeLoopDelay({ p99Ms: 21, maxMs: 14_870, elu: 97 });
    const { log, lines } = setup({ loopDelay });
    log.teamsStatus(null, { ms: 15_002, error: new Error("Extension call 'status' timed out") });
    log.teamsStatus(status, { ms: 6_731 });
    log.teamsStatus({ ...status, teamsTabs: 2 }, { ms: 40 });
    log.teamsStatus(null, { ms: 3, aborted: true });
    expect(events(lines)).toEqual([
      "teams v=0.3.62 role=none status=unreadable kind=timeout ms=15002 failures=1 eld=21 eldMax=14870 elu=97",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=6731 slow=yes after=1 eld=21 eldMax=14870 elu=97",
      "teams v=0.3.62 role=none tabs=2 captured=yes services=chatsvc account=none ms=40",
      "teams v=0.3.62 role=none status=aborted ms=3",
    ]);
    expect(loopDelay.resets).toBe(0); // a status read only reads the window; the watch's tick starts it
  });

  it("writes a figure that isn't a whole number of a few digits as -", () => {
    const { log, lines } = setup({ loopDelay: fakeLoopDelay({ p99Ms: Number.NaN, maxMs: 1e12, elu: -4 }) });
    log.teamsStatus(null, { ms: 15_002, error: new Error("Extension call 'status' timed out") });
    expect(events(lines)).toEqual(["teams v=0.3.62 role=none status=unreadable kind=timeout ms=15002 failures=1 eld=- eldMax=- elu=-"]);
  });
});

describe("#182: the background watch logs a stalled event loop at its tick", () => {
  const events = (lines: () => string[], file: string) => (existsSync(file) ? lines().map((l) => l.replace(/^\S+ pid=\d+ /, "")) : []);
  const status = { teamsTabs: 1, sessions: [{ sessionCaptured: true }], services: { chatsvc: "2026-11-11T00:00:00Z" } };
  const quiet = () => ({ restartNeeded: false }) as const;
  const stops: (() => void)[] = [];
  afterEach(() => {
    stops.splice(0).forEach((s) => s());
    vi.useRealTimers();
  });
  const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });

  it.each([
    ["a peer", { role: "peer", connected: true }],
    ["a hub without an extension", { role: "hub", connected: false }],
  ])("as %s, logs loop-delay when the loop stalled for 1 s or more, and starts a new window every tick", async (_, b) => {
    fakeClock();
    const loopDelay = fakeLoopDelay({ p99Ms: 25, maxMs: 1_000, elu: 4 });
    const { log, lines, file } = setup({ loopDelay });
    const bridge = { ...b, backgroundStatus: async () => status };
    stops.push(watchState({ bridge, diagnostics: log, onDisk: quiet, everyMs: 60_000 }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(lines, file)).toEqual(["loop-delay v=0.3.62 role=none eld=25 eldMax=1000 elu=4"]);
    expect(loopDelay.resets).toBe(1);
    loopDelay.now = { p99Ms: 25, maxMs: 999, elu: 4 };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(lines, file)).toHaveLength(1); // under 1 s: nothing new
    expect(loopDelay.resets).toBe(2);
  });

  it("repeats a run of stalled ticks at the 1st and every 10th, and a quiet tick ends the run", async () => {
    fakeClock();
    const loopDelay = fakeLoopDelay({ p99Ms: 40, maxMs: 5_000, elu: 2 });
    const { log, lines, file } = setup({ loopDelay });
    stops.push(watchState({ bridge: { role: "peer", connected: true, backgroundStatus: async () => status }, diagnostics: log, onDisk: quiet, everyMs: 60_000 }));
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(events(lines, file)).toHaveLength(2); // the 1st and the 10th
    loopDelay.now = { p99Ms: 1, maxMs: 30, elu: 1 };
    await vi.advanceTimersByTimeAsync(60_000);
    loopDelay.now = { p99Ms: 40, maxMs: 5_000, elu: 2 };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events(lines, file)).toEqual(Array(3).fill("loop-delay v=0.3.62 role=none eld=40 eldMax=5000 elu=2"));
  });

  it("doesn't end the window while the hub's read still runs, so that read's line covers the whole read", async () => {
    fakeClock();
    const loopDelay = fakeLoopDelay({ p99Ms: 30, maxMs: 1_500, elu: 85 });
    const { log, lines, file } = setup({ loopDelay });
    const bridge = { role: "hub", connected: true, backgroundStatus: () => new Promise((r) => setTimeout(() => r(status), 2_800)) };
    stops.push(watchState({ bridge, diagnostics: log, onDisk: quiet, everyMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(3_900); // ticks at 1, 2 and 3 s; the read runs from 1 s to 3.8 s
    expect(loopDelay.resets).toBe(1);
    expect(events(lines, file)).toEqual([
      "loop-delay v=0.3.62 role=none eld=30 eldMax=1500 elu=85",
      "teams v=0.3.62 role=none tabs=1 captured=yes services=chatsvc account=none ms=2800 slow=yes eld=30 eldMax=1500 elu=85",
    ]);
  });

  it("logs no loop-delay without a monitor", async () => {
    fakeClock();
    const { log, lines, file } = setup();
    stops.push(watchState({ bridge: { role: "peer", connected: true, backgroundStatus: async () => status }, diagnostics: log, onDisk: quiet, everyMs: 60_000 }));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(events(lines, file)).toEqual([]);
  });
});
