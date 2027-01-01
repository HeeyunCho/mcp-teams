# mcp-teams

Lets AI sessions read and post in Microsoft Teams (web) through a browser extension, which every session reaches through one shared hub.

## Language

### The bridge

**Session**:
One AI client's connection to its own mcp-teams server (one Claude Code window, one Claude Desktop app).
_Avoid_: window, client, instance

**Hub**:
The one process the browser extension talks to; every session's calls reach Teams through it.
_Avoid_: bridge server, master

**Peer**:
A session's server that is not the hub and forwards its calls through the hub.
_Avoid_: client, follower

**Native host**:
A hub the browser itself starts for the extension (native messaging), so no session owns it.
_Avoid_: daemon, background hub

**TCP hub**:
A hub held by one session's server on the local port; the fallback when no native host can run.
_Avoid_: in-session hub, legacy hub

**Server log**:
Every server's persistent diagnostic log (`~/.mcp-teams/server.log`): metadata about its role, the extension and Teams state, failed calls and crashes, never message content. Not the native host's `hub.log`.
_Avoid_: debug log, trace

**Serving host**:
The native host that is the hub; there is at most one.
_Avoid_: primary host, main host

**Relaying host**:
A native host started for a second browser (or a reconnect) that passes its extension's messages to the serving host.
_Avoid_: secondary host, proxy

**Launcher**:
What the AI apps and the browser start instead of a fixed copy of mcp-teams; it runs the version the store names as current.
_Avoid_: wrapper, bootstrapper

**Store**:
The folder of installed mcp-teams versions side by side, one of which is current.
_Avoid_: cache, install dir

**Bad version**:
An installed version the launcher sets aside because it failed to start, or because it was rolled back from.
_Avoid_: broken version, blacklisted version

**Pointer**:
The store's `current` file: `{format, version, previous}`, written by temp file plus rename. `current` is the version the launcher runs; `previous` is the rollback target.
_Avoid_: symlink, latest

**Health marker**:
A small file under the home's `health/` folder that records how a start of a version went: `starting` and `running` per pid (the time and the **pid namespace** of the process that wrote it; a running process refreshes its `running` marker every 10 minutes), `ok` and `bad` per version (a plain time). The launcher reads them to count failed starts and to keep a version in use from being pruned.
_Avoid_: heartbeat (that is the bridge's ping), pid file, status file

**Pid namespace**:
What a pid means within: the platform plus the pid-namespace id, or the host name where there is none. Markers and the update lock carry it as `ns`; a pid is judged dead only when it was written in the same one, since WSL and Windows may share one home and a pid from the other means nothing here.
_Avoid_: host id, machine id

**Selftest**:
The check a freshly installed version must pass before the pointer moves to it: `index.js selftest` runs in an isolated temp home on a free port and must answer `initialize` and `tools/list` in time. It never starts the bridge and never touches the extension folder.
_Avoid_: smoke test

**Prune**:
Removing installed versions older than both `current` and `previous`, except any version a live process started from. Nothing is removed while there is no `previous`.
_Avoid_: clean up, garbage collect

**Abandon**:
A server that is ending stops its update work: it kills the npm or selftest process it started, releases `update/lock`, and nothing more starts. Work cut off this way did not fail.
_Avoid_: cancel, abort

**Stale server**:
A running server whose entry would now start a different version or build than the one it runs.
_Avoid_: old server, outdated server

**Handover**:
One hub giving its place to a newer one without failing the calls it has in flight.
_Avoid_: takeover, failover, step-down

**Pairing token**:
The secret in `config.json` that the servers, the native host and the extension prove to each other they know. How a copy of the extension gets it: [ADR 0006](docs/adr/0006-native-pairing.md).
_Avoid_: auth token, API key, password

### The extension

**Extension version line**:
The extension's own versions (1.0.0 on, tagged `ext-vX.Y.Z`), which move only when the extension changes; the server never compares them with its own (ADR 0003).
_Avoid_: matching versions, versionsMatch

**Extension feature**:
A protocol behaviour the extension declares in its hello (`cancelSend`, `sizeCheck`) and the server checks before relying on it; an extension that declares none is taken to have those its version had.
_Avoid_: capability flag, minimum version

**Worker load**:
How the extension's service worker started, as its hello says it (`load`) and server.log logs it: `fresh` when `chrome.storage.session` was empty (a reload of the extension, an install or update, disabling and re-enabling it, or a browser start, which the worker can't tell apart), `restart` when the browser stopped an idle worker and started it again in the same session. Informational: the server never checks it, so it has no extension feature (ADR 0003).
_Avoid_: reload (for `restart`), cold start

**Sideloaded copy**:
The extension loaded unpacked from a folder: a clone's `extension/`, or the copy setup installs and the server keeps in sync. Its manifest is the repo's, with the `key` that fixes its id and the hosts `api_traffic` listens on.
_Avoid_: developer build, unpacked build

**Web store copy**:
The extension installed from the Chrome Web Store or Edge Add-ons, which updates from there, not from the folder mcp-teams keeps. Its manifest is the one `scripts/package-extension.mjs` writes: no `key`, and only the five Teams and SharePoint hosts, so `api_traffic` isn't available in it.
_Avoid_: store copy (the **Store** is the launcher's folder of versions)

**Profile**:
The value a copy of the extension names its browser profile by: a hash of the Teams user it has seen there, keyed with the pairing token, so both copies in one browser profile name the same one. It stands for the browser profile only as far as its Teams account goes; it isn't the browser's own profile id. Not the per-copy `instance`, which differs between two copies in one browser profile.
_Avoid_: profile id, account hash

**Cursor key**:
32 random bytes the extension keeps in `chrome.storage.session` to make account tags with. It lasts until the browser restarts or the extension reloads; a new one makes every cursor from before refused once.
_Avoid_: cursor secret, pairing token (that is the bridge's)

**Account tag**:
The part of a `read_messages` cursor that ties it to the Teams account it was read as: an HMAC of that account's `oid` under the cursor key. The account can't be read from it; a cursor whose tag isn't the signed-in account's is refused. No account known, no tag, and no cursor handed out.
_Avoid_: account hash, cursor signature

**Notes-to-self chat (48:notes)**:
The signed-in user's own chat with nobody else in it, which Teams names `48:notes`. The only place `send_to_self` posts, and one target `autoSendTo` lets `send_message` post to without the window.
_Avoid_: self chat, personal chat

**Chat-service list**:
The chat list `list_chats` reads from Teams' chat service (chatsvc) when the team list session (csa) can't be had, and only after the wait for it has failed (#361). Marked `source: "chatsvc"`, never cached, chats only (no channels or meeting chats), and without members, so an untitled group chat has no name. `list_teams` and `list_meetings` have no such list: they are unavailable then.
_Avoid_: chatsvc cache, fallback cache, conversation list (for the result; that is chatsvc's own answer)

### Teams accounts

**Unsure account**:
The state of the signed-in account when it isn't certain which account Teams shows: the previous account showed again within 30 s of a switch (its request ignored, or switching back). It lasts until that switch's 30 s are over; meanwhile sends are refused and reads go on, with a note.
_Avoid_: ambiguous account, account conflict

**Account-unknown stop**:
A `search_transcripts` across meetings ending early, with `stoppedBy: "account unknown"`, because the signed-in account is known but Teams' chat session has a token that names no user, so which account that chat session reads as is unknown. It stops before the next meeting or transcript, keeps the matches found so far, and reads nothing more with that chat session; a meeting it stopped before counts as not searched. Not a switch: a switch fails the search.
_Avoid_: unknown account, nameless session
