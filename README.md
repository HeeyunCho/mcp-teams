# mcp-teams

An MCP server that lets AI assistants (Claude Code, Claude Desktop, Cursor and others) work with **Microsoft Teams on the web** in Chrome or Edge. It needs no Azure app registration and no admin consent, because it uses the session of the Teams tab you already have open.

It supports work and school (Microsoft 365) accounts. Personal Teams (teams.live.com) isn't supported.

![How to use mcp-teams in 42 seconds: with 23 unread chats and a missed meeting, run npx mcp-teams setup once and load the extension; then ask your AI app what you missed, and it reads your chats and the meeting transcript; ask it to reply to Jordan, and the extension's confirmation window shows the message, which is posted only after you click Send](docs/images/how-to.gif)

*How it's used, in 42 seconds, with made-up data. The terminal shows setup's real output; the extension popup and the confirmation window are the real ones.* To get started, see [Setup](#setup).

```
AI app ────stdio(MCP)──► mcp-teams server ──ws://127.0.0.1:47393──► browser extension ──► Teams tab
                                              (loopback only; our      (runs Teams' own
                                               extension's ids)         web API in the tab)
```

## Tools

| Tool | What it does |
|---|---|
| `get_version` | Server and extension versions, the connection status, and which Teams services have a session |
| `reload_extension` | Reloads the browser extension from disk after an update and waits until it is back |
| `list_teams` | Your teams with their channels (`include_ids: true` adds ids). Up to a minute old unless `refresh: true`. Without the team list session it fails with "list_teams is unavailable" and why, never an empty list (#361). |
| `list_chats` | Your 1:1, group and meeting chats, most recent first: title (or the other members' names), last message, unread. Filter with `query` or `unread_only`. The list can be up to a minute old; `refresh: true` reads it again (sending a message refreshes it). Without the team list session it is read from the chat service instead (`source: "chatsvc"`, with a note; see below, #361). |
| `read_messages` | The latest messages of a chat or channel, oldest first: sender, time, text, shared files, reactions. In channels, replies are nested under their post; `reply_to` reads one post's thread; `cursor` (the returned `olderCursor`) pages further back, as the same Teams account until the browser restarts (otherwise it is refused: read again without one); `before` (a time) still works. |
| `search_messages` | Searches all chats and channels with Microsoft Search, like the search box in Teams |
| `find_people` | Looks people up by name or email: name, email, job title, department, office. Teams' people search never lists you, the signed-in account. A search for your own name (a whole word of your display name, or 2+ syllables of a Korean one, not only its org suffix in parentheses) or one of your addresses may say so in a `note` (#350): not with extension 1.9.1 or older, when Teams' session doesn't name you, or when your Teams profile can't be read for an address. A name that isn't in your Teams display name (e.g. your Korean name when it is romanized) can't be recognized. To message yourself, use `send_to_self` |
| `list_meetings` | Your meetings (each has a meeting chat), most recent first: subject, scheduled time, organizer, whether there is a transcript, and whether another organization hosted it. Up to a minute old unless `refresh: true`. Without the team list session it fails with "list_meetings is unavailable" and why, never an empty list (#361). |
| `get_meeting` | The calls held in a meeting (one per occurrence of a recurring one): start, end, who joined, the recording's link, whether there is a transcript |
| `read_transcript` | What was said: `[hh:mm:ss] Speaker: text` lines and each speaker's talk time. Long transcripts continue with `from`. |
| `search_transcripts` | Finds lines in the transcripts of your recent meetings that contain all the words of a query, each with the line before it |
| `api_traffic` | Diagnostic: the endpoints the Teams tab called while recording was on (method, host, path, status, header **names**, auth scheme, and `tab`: `helper` for the background tab the extension opens to recapture a session, `worker` for a request no tab made (Teams' service or shared worker, Chrome's tab id -1), `user` for any other tab; #338). The same request from two kinds of tab is listed once per tab. Whether Teams in the background tab signed in from that tab (what lets a wait for the team list there end early, #356) shows only as a chatsvc or mt request with `tab: "helper"` and an `auth` other than `none`. `tab: "worker"` settles nothing (#366): Chrome gives tab id -1 to every Teams service or shared worker, the one behind the user's own tab too, and an entry adds up the requests with the same method, host, path and tab whenever they came, so a signed-in `worker` entry doesn't say which tab's worker sent it. Off until the AI turns it on with `record: true`; it stops after 30 minutes or with `record: false`. Header and query **values** are never recorded. A switch to another Teams account clears what was recorded (#35). `tokenUsers` counts, per service, the distinct tokens the tab sent while recording (and the sessions held when it starts) that name a user and those that don't (#335): counts only, never a token or an id, carried across recording windows and account switches until `clear`. A reload of the extension (e.g. **Update** on `chrome://extensions`, which reloads every unpacked extension) or a browser start during a recording window keeps the recording, its log and `tokenUsers` (#345); the answer then has `restartedDuringWindow: { at, restored }` and a `note` until `clear`: `restored: false` means the window had ended by then and what it recorded was lost. After either, a token the tab sent before it counts again, so read `tokenUsers` as an upper bound. It records only in the sideloaded copy (a clone loaded unpacked, or the copy setup installs); the web store copy doesn't request the hosts it watches, so there it answers that it isn't available (see *Development*). |
| `send_message` | Asks to post in a chat or channel, to reply to a channel post, or to start a chat with people (`to`: one person for a 1:1 chat, several for a group chat, with an optional `title`). **You must click Send.** |
| `send_to_self` | Posts a note (`text`, plain, up to 4,000 characters) to your own notes-to-self chat, and nowhere else, without the confirmation window. Returns the message's `id` and `time`. See *Notes to yourself*. |

People in `to` are given by name or email and looked up like Teams' people picker; each must mean exactly one person in your organization, otherwise the matches are listed. If a chat with exactly those people already exists (for a group with a `title`, also that title), the message goes there instead of starting another one.

A conversation can be given as an id (`19:…`), as `Team/Channel`, as a chat title, or as a person's name for your 1:1 chat with them. A name must match exactly one conversation; otherwise the matches are listed.

### Meetings and transcripts

Meeting data comes from the meeting chat. Teams posts an event there for each call, saying who joined and when, and a message for each recording and transcript. Transcripts are stored in the organizer's OneDrive, so `read_transcript` reads them with your SharePoint sign-in in a SharePoint tab. If none is open, it opens your OneDrive in a pinned background tab. You can read the transcripts of meetings you were invited to, as in Teams. There is one only when someone turned on transcription in the meeting.

`search_transcripts` searches up to 20 meetings (`meetings`, default 10), newest first. A search across meetings makes at most 100 Teams requests: meeting chat pages and transcripts, not counting what it already has cached. It reads only the newest 5 pages of each meeting chat, where the latest calls are; a chat longer than what was read is listed in `chatsCut`, and the note says how many pages were read. When the 100 requests run out, the result has `stoppedBy: "budget"`, says how many meetings (`notSearched`) or transcripts (`transcriptsNotSearched`) weren't searched, and returns the matches found so far. Searching again within a minute gets further, because what the first search read is cached. A search of one meeting (`meeting`) has no such budget: it reads its chat as far as `get_meeting` does, and all of its transcripts, unless Teams throttles or slows the reads so much that they would run into the tool's 5-minute limit. It then stops starting transcript reads 10 s before that limit, so it can answer (the time limit covers its transcript reads; reading the meeting chat isn't cut short): the result has `stoppedBy: "time"`, says how many of the meeting's transcripts (`transcriptsNotSearched`) weren't searched, and returns the matches found so far. Searching again within a minute gets further here too. A search that finds `limit` matching lines (default 30) stops there too: the result has `stoppedBy: "limit"` and says how many older meetings (`notSearched`) weren't searched. Once the signed-in account is known, a search across meetings reads nothing with a Teams chat session whose token names no user, since it can't tell which account that chat session reads as. If Teams' chat session is one, or is renewed to one mid-search (by whichever read brought the renewal, the search's own or another tool's), the search stops before the next meeting or transcript and returns the matches found so far with `stoppedBy: "account unknown"`, how many meetings (`notSearched`, counting one it stopped before) and transcripts (`transcriptsNotSearched`) weren't searched. Searching again stops the same way until Teams has a chat session that names the account. (A switch to another account fails the search instead, as does such a renewal in a search of one meeting.)

Teams reports the call's length, not each person's time in it, so attendance lists who joined. Meeting chats of another organization's meetings (`external: true`) usually can't be read once you've left, which is how Teams works too.

### Skills

mcp-teams also ships skills, which are playbooks for using the tools, through MCP's Skills extension ([Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview)). An AI app that supports skills lists them with the server. It loads a skill only when the skill is used, so skills cost no context until then. Skills update with the server, so there is nothing separate to install.

| Skill | What it does |
|---|---|
| `catch-up` | Finds unread chats, sorts them into "needs a reply", FYI and noise, and drafts replies. Each reply is sent only after you approve it and click Send in the confirmation window. |
| `meeting-recap` | Finds a meeting and reads its whole transcript. Writes a recap: attendees, decisions, action items with owners and open questions, each with timestamps. |
| `troubleshoot` | Reads `get_version` and the tool errors, and says what to fix: no extension connected, no Teams session, a restart needed after an update, and other common problems. |

In Claude Code, a skill's name is the server's name followed by the skill's: with the server registered as `teams`, run `/teams:meeting-recap`, or let Claude pick one when it fits. Skills need an AI app on MCP revision 2026-07-28 or later. Claude Code needs v2.1.331 or later (`/mcp` shows the protocol revision). Older AI apps get the same tools as before, without the skills. A proxy or MCP manager on an older revision also opens mcp-teams on that revision, so an AI app behind it gets no skills. Register mcp-teams directly as a stdio server (`node` with the full path of `~/.mcp-teams/launch.cjs`, after setup) to get them. The skills live in `skills/`, one folder per skill with its `SKILL.md`.

### Compared with Microsoft's Microsoft 365 connector for Claude

| | mcp-teams | Microsoft 365 connector |
|---|---|---|
| Setup | Your browser session; no admin involvement | A Microsoft Entra Global Administrator must consent for the tenant; write tools need an admin to turn them on |
| Read chats, channels, search | Yes (channels: tested against fakes only, see below) | Yes |
| Send, reply, start 1:1 and group chats | Yes, after you click Send in a confirmation window | Yes, if an admin allows it ("Ask" per send) |
| Meeting transcripts | Read with speakers and timestamps, page through long ones, search across meetings | Read |
| Attendance | Who joined each call, from the meeting chat | Yes, from Teams attendance reports |
| AI meeting recap | No | Yes, with a Copilot or Teams Premium license |
| Works when Conditional Access blocks cloud apps | Yes: requests come from your browser | No, if the policy blocks Anthropic's servers |
| AI apps | Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI, Antigravity CLI, Codex | Claude only |

Channel features (channels in `list_teams`, reading a channel, a post's thread with `reply_to`, posting to a channel with `subject`) are tested against fakes only. They have never run against real Teams, because the maintainer's account is in no teams (#23). Chats, meetings, transcripts and search are checked live.

### Sending needs your click, with two exceptions

The two exceptions: a note to yourself with `send_to_self` (see *Notes to yourself*), and, with `autoSendTo` set, a `send_message` to you alone (see *Configuration*).

The AI can only **request** a send. The extension then opens its own window showing where the message goes (for a new chat: who will be in it, and its title), the post it replies to and the message itself. The message is posted, and a new chat created, only if you click **Send** there. Closing the window, clicking *Don't send*, or waiting 5 minutes all mean nothing is posted.

You can edit the message in the window before clicking *Send* (a message to other people; a note to yourself is posted as written). The window shows when your version differs from the AI's, and *Undo edits* brings the AI's text back. The AI is told the outcome with `edited: true` and the `text` you sent, so it knows what was posted, not just what it wrote.

![You ask your AI app to reply in a Teams channel; mcp-teams reads the thread, then the extension's confirmation window shows the message, and it is posted only after you click Send](docs/images/send-flow.gif)

<img src="docs/images/confirm-send.png" width="480" alt="The confirmation window: the channel, the post it replies to, the message, and the Don't send and Send buttons">

If the AI stops waiting (it cancels, times out or loses its connection) while the window is open, the window closes and nothing is posted. If you had already clicked *Send* but no answer came back, the AI is told the message may have been posted and to check the chat before sending again, so it doesn't post twice. If Teams accepted the message but its answer, or the time in it, can't be read, the send is still reported as sent, with `time: null` and a `timeNote` saying the time isn't confirmed.

A send only goes to an extension that can close that window: one that declares the `cancelSend` feature, or, for an extension that declares no features (every one up to 0.3.79), one of 0.2.13 or newer. Otherwise the send is refused: `send_message` says nothing was sent and asks to update the extension. With several browsers, a send goes through when the browser picked for it can close the window. If the bridge is held by another AI session running a version from before this check, that server doesn't check the browser it picks, so this session's sends are refused unless every connected browser can. The server keeps the installed folder up to date, so `reload_extension` (or reloading it on the Extensions page) is usually enough; run `npx -y mcp-teams@latest setup` if it was loaded from another folder. A copy installed from the Chrome Web Store or Edge Add-ons updates from the store instead.

### Notes to yourself: `send_to_self`

`send_to_self { text }` posts to your own notes-to-self chat in Teams (the one Teams lists as yours, `48:notes`) at once, without the confirmation window and whether or not `autoSendTo` is set. It is meant for an AI that can't wait for a click, such as one reached remotely, and can be allowed on its own because it can only reach you:

- It has no recipient, chat, channel or thread parameter. The extension's own handler posts to `48:notes` and ignores anything else a request carries, so the server is not the only guard.
- Plain text only, up to 4,000 characters: no attachments and no mentions. Longer text is refused and nothing is posted.
- It answers with the posted message's `id` (from Teams' answer, `null` if Teams didn't give a readable one) and `time` (`time: null` with a `timeNote` when Teams accepted it but its answer couldn't be read: it was still posted).
- It never opens a Teams tab, never waits for Teams to bring a new session, and never waits out a throttle. It fails at once, and posts nothing, when no Teams tab is open (also when the tab closes just before the post), Teams has no chat session or its session expired (Teams refused it: open Teams on the PC and try again), Teams hasn't shown who is signed in, Teams switched accounts moments ago (see *Switching accounts*), or Teams is throttling (it says when to try again).
- A call withdrawn before the post goes out (cancelled, or the AI stopped waiting) posts nothing. Once the post has gone out it runs to the end; if its answer was lost, the AI is told the note may have been posted, to check before sending it again.

It needs an extension that declares the `sendToSelf` feature (extension 1.3.0 or newer). With an older one, `send_to_self` says nothing was sent and asks to update the extension; nothing reaches it. `send_message` is unchanged.

### Extension versions

The extension has its own version line, from 1.0.0 on (the server's stays at 0.x). Its version only moves when the extension itself changes, and a server works with any extension at or above 0.1.0 and never compares the extension's version with its own. What the server may ask of the extension is decided by the features the extension declares when it connects (`cancelSend`, `sizeCheck`, `sendToSelf`, and one more for each new kind of request); `get_version` shows them, `extensionSupported`, and the `missingFeatures` it lacks. See [ADR 0003](docs/adr/0003-extension-version-line.md).

### Size limit

One answer can be at most 64 MiB, on every connection (the extension's, a session's to the hub, the native host's); each side declares it as `maxMessageBytes`, which `get_version` shows. The largest Teams answer, a `read_messages` page of a channel at `limit` 200 and `max_length` 100000, comes to about half of that at worst; at the defaults (`limit` 30, `max_length` 4000) about 1 MB at most. An answer over the limit fails only that call, with "The answer was too large to pass on …": ask for less (a smaller `limit` or `max_length`) and page on. An extension from before the `sizeCheck` feature doesn't check its answers, so the hub drops its connection on one that large and the call fails with "The response was too large (over 64 MB)"; the extension then connects again.

Until a connection to the hub is welcomed (it has proved the pairing token on the TCP port, or said hello on the native host's hub socket), it may send at most 32 KiB: enough for its hello, which is well under 1 KB. A larger message is refused as soon as its length is known, before any of it is kept, and the connection is closed (code 1009). So a local program that doesn't know the token can't make the hub hold 64 MiB per connection. The same goes the other way: a session joining the hub, a native host that joins a hub on the TCP port, and a native host passing another browser's extension on to the one that serves, take at most 32 KiB from the hub until its welcome has proved the token. The hub's welcome is well under 1 KB; the welcome a session gets also lists the browsers connected, a few hundred bytes each. So a program holding the port or the hub socket while no mcp-teams runs there can't make them hold 64 MiB either. The native messaging port is not limited this way: only Chrome can write to it, for the extension the host allows.

### When Teams is busy

When Teams asks to slow down (HTTP 429), mcp-teams sends nothing more to that service, for that region or account, until Teams' wait is over. A call waits that out if it has time; otherwise it fails with "Teams is busy (throttled) for N s". A list that came back without some people's names says so in a `note`, instead of leaving them out silently.

### When something hangs

Several AI sessions share one connection to the browser: the first one runs it, the others go through it. They check on each other every 20 s. If the session running it stops responding (its app is suspended or hung), the others' calls fail within about 40 s with "The mcp-teams hub stopped responding; try again in a few seconds", and one of them takes over. A session that stops reading what it is sent is disconnected and reconnects. The extension reconnects by itself when it hasn't heard from the server for 45 s.

### What happened while nobody looked: server.log

Every mcp-teams server appends what it went through to `~/.mcp-teams/server.log` (`0600` in a `0700` folder; moved to `server.log.1` soon after it passes 1 MB: each server checks the file's real size every 50 lines or once its own count passes the cap, so with several servers writing it can run a little over), so an outage can be traced after a restart. Each line is one event: the time (UTC), the process id, the event, the server's version and role, then its fields:

```
2026-11-11T00:04:12.345Z pid=4242 extension-closed v=0.3.62 role=hub code=1006 transport=websocket
```

Events: `start` and `exit` (with its `reason`: `stdin-closed`, `stdout-closed` (the AI app closed its end of the pipes, seen when an answer couldn't be written), `drain-timeout` (after either of those, closing ran 2 s past the drain bound), `SIGTERM`, …; a `pid` with a `start` but no `exit` line was killed or crashed hard), `role` (hub, peer or none, and how it reached the hub), `handover` (to a newer server), `restart-needed` (the first time it is seen), `extension-connected` (each connect, with the extension's version as `ext` and how its worker started as `load` (#349): `fresh` after a reload of the extension, an install or update, disabling and re-enabling it, or a browser start, which it can't tell apart, and `restart` when the browser stopped an idle worker and started it again; an older extension leaves `load` out), `extensions` (how many are connected, by which transport), `extension-closed` (with the close code), `extension-dropped` (`reason=no-pong`: the hub dropped an extension that stopped answering its pings), `peer-dropped` (the hub dropped another AI session's server: `reason=no-pong`, it stopped answering the hub's pings, or `reason=backlog`, it stopped reading its answers), `handshake-closed` (a connection turned away before it was accepted, with its code: 4401 a wrong token or no proof in time, 4426 an extension too old, 4409 another copy connected, 4403 an extension on the native host's TCP port; then its `reason`, one of the hub's own close reasons such as `"auth timeout"` (no hello in time) or `"bad token"` (a wrong proof), or `other`, how long it was open as `ms`, which `hello` it sent (`hello`, `peer-hello` or `none`) and the `port` it came from), `hub-closed` (a peer's hub went away, with the close code; `reason=hub-silent` when this server dropped it because the hub's pings stopped, a hung hub rather than a closed one), `teams` (the Teams state, below), `tool` (a call that failed, by error name and kind, or took longer than 20 s, with its duration; `send_message`'s wait for your click never counts as slow), `loop-delay` (the server's own event loop stalled: since the last such check, usually a minute, longer if a status read was running then, some turn of it ran a second or more late; see below), and `uncaught-exception` / `unhandled-rejection` (by error name and code; one with `code=EPIPE`, a write to a closed pipe, only once per process). States are logged when they change, not on every read. The hub reads the Teams state every minute by itself, so it is logged even while no AI session calls a tool, and every server checks every minute whether mcp-teams was updated on disk.

A `teams` line gives the tabs, whether a session is captured and for which services, `stale=yes` when the tab keeps calling but made no signed-in call for a minute (a captured but expired session looks like that), whether the signed-in account is the `first` seen, the `same` or `changed`, and in `ms` how long the read took. A read over 2.5 s adds `slow=yes` and is logged even when nothing changed, for the 1st and every 10th slow read in a row. A failed read is `status=unreadable kind=… ms=… failures=N`, where `kind` is `timeout` (no answer in 15 s for the hub's own read), `closed` (the connection went while it waited), `not-connected`, `not-hub` or `error` (anything else, such as the extension's error answer), and `failures` counts the failures in a row: the 1st, every 10th, one of a new kind and the first after the extension reconnects are logged, and the read that works again says `after=N`. A read get_version's caller cancelled is `status=aborted`, and isn't counted.

A slow or failed read's line also says whether the server itself was stuck: `eld` and `eldMax` are how late its event loop ran (the 99th percentile and the longest delay, in ms) and `elu` how busy it was (in %). Every server starts a new window once a minute: for the hub's own read the figures cover that read, and for get_version's read the time since the last minute began. A low `eldMax` usually means the server waited on the extension or Teams, but a stall that ended in the same turn as the reply may not be counted yet: then `elu` is still high, and the next `loop-delay` line shows the stall; an `eldMax` near the read's `ms` means its own loop was blocked, by its own work when `elu` is high, or because the process didn't run at all (Windows throttling, sleep) when `elu` is low. Every server, hub or peer, also writes `loop-delay eld=… eldMax=… elu=…` at the end of a minute whose longest delay reached 1 s, for the 1st and every 10th such minute in a row; a quiet server writes nothing.

```
2026-11-17T07:18:29.240Z pid=42868 teams v=0.3.74 role=hub status=unreadable kind=timeout ms=15004 failures=1 eld=21 eldMax=14870 elu=97
2026-11-17T07:19:14.020Z pid=42868 loop-delay v=0.3.74 role=hub eld=22 eldMax=14870 elu=31
```

It holds metadata only: never message text, names, chat ids, tokens, regions or who is signed in. With several AI sessions, all of their servers write to the same file (each line names its `pid`). For a `[Hub health]` report, attach `server.log` (and `server.log.1`) first. A file like `server.log.1234-ab12cd34.rotating` is an older part of the log that couldn't be moved to `server.log.1` because another program (a virus scanner, a viewer) held that open; attach it too. Such a file is removed at a rotation once it is a day old (counted from when it was set aside or last written to), so attach it before then, or delete it. `server.log.lock` (and `hub.log.lock` for the native host's log) exists only while a server moves the log; one left by a server that died then is removed after 30 s.

With the native host on, the host writes `~/.mcp-teams/hub.log` the same way (metadata only, moved to `hub.log.1` past 1 MB). Among its lines: `extension-dropped reason=no-pong transport=…` (the host dropped a browser connection, such as one relayed from another browser's host, that stopped answering its pings), `peer-left via=…` (a server left the host; with `reason=no-pong` or `reason=backlog` when the host dropped it), and, from a relaying host, `relay-closed code=…` (its connection to the serving host closed; the next line says whether it took over, relayed again or exited).

### When the extension's console shows connection errors

While no mcp-teams server is listening on the bridge port (`port`, 47393 by default), the extension's console (and its Errors page in `chrome://extensions`) shows lines like this (with your own port number if you changed it):

```
WebSocket connection to 'ws://127.0.0.1:47393/' failed: Error in connection establishment: net::ERR_CONNECTION_REFUSED
```

That's expected when no AI app runs mcp-teams, or for a moment while sessions hand the bridge over to each other. Chrome writes the line itself for each attempt; the extension can't hide it. The extension keeps retrying (quickly at first, then every 30 s) and connects by itself once a server listens. It needs looking into only if `get_version` keeps reporting the extension as not connected (`extension: null`, `bridge: "waiting for extension"`) while a server is running. If you changed `port`, set the same port in the extension popup too: a mismatch also gives these lines.

During a hand-over you may also see, once or twice:

```
WebSocket connection to 'ws://127.0.0.1:47393/' failed: Error during WebSocket handshake: net::ERR_CONNECTION_RESET
```

or, more rarely, `Unexpected response code: 426`. Both are harmless. A server that hands the bridge to another session, or exits, closes its listening socket, and the operating system resets any connection that was still waiting to be picked up, even though the extension had already sent its handshake (a 426 is one that arrived just as the server stopped taking upgrades). Nothing had been sent on that connection, so no call is lost. The extension retries by itself and connects to the next server within a second or two (#212).

### When Teams has no session

`get_version` showing `teamsTabs: 1` (or more) but `sessionCaptured: false` means the extension hasn't seen Teams sign in to its chat service. The extension always keeps when the Teams tab last made a call (`lastTeamsCall`) and when it last made a signed-in one (`lastSignedInCall`), only the time and the host, and `get_version` adds a `note` naming the case:

- **Stuck at sign-in**: the tab has made no signed-in call at all, or none for more than a minute while it keeps making other calls. Within about a minute and a half of a browser start or an extension load, the extension tries to bring the session back by itself; if `get_version` still says so after that, open the Teams tab and finish signing in: an account picker, a sign-in page or a prompt may be waiting there.
- **Asleep**: the tab has made no calls for more than 5 minutes (or none at all). Click into the Teams tab, or add `teams.cloud.microsoft` to Chrome's *Always keep these sites active* (Settings > Performance) so Chrome doesn't put it to sleep.
- **Missed by the capture**: the tab made a signed-in call to a Teams service (chat, teams, people or search) within a minute of its last call, and that last call was in the last 5 minutes, but no chat session was captured. Refresh the Teams tab or reload the extension; if that doesn't help, it's a bug in mcp-teams: please report it. In the sideloaded copy, add `api_traffic` output (call it with `record: true`, use Teams for a minute, then call it again); the web store copy doesn't record it.

`get_version` showing `teams.teamsTabs: 0`, with no entry of `teams.sessions` having `sessionCaptured: true`, means no Teams tab is open in the browser the extension runs in, and `get_version` adds a `note` saying so (#352). A tab still on the Microsoft sign-in page doesn't count (the extension can't see that page), and nor does Teams open in another browser profile or another browser, so the note says an open Teams is in another browser profile or browser: open Teams and sign in, in the same browser profile as the extension. With the chat session still captured there is no note, since most tools open a Teams tab themselves.

A tool call that fails because the chat, team list or people session is missing gives the same note in place of "Reload the Teams tab and try again" (e.g. "Teams' chat session is not available. The Teams tab hasn't made a signed-in call since …"). Such a call has already waited for the session to come back (for the Teams tab while it is still loading, else for the extension's own attempt in a background tab), so when stuck at sign-in it says to finish signing in right away. When there is nothing to name (the chat session is there, or the extension is older than 0.3.46), and for search's session, the error stays as it was. Teams may read its team list from its cache when it loads, and then never asks for it: a call that needs the team list stops waiting for the background tab about 20 s after Teams signed in there and says Teams didn't fetch its team list, instead of waiting the whole minute (#338). Those calls are `list_teams`, `list_chats` and `list_meetings`; `read_messages` and `send_message` given a chat or channel by name (not by id), and `send_message` to people (`to`); and `get_meeting`, `read_transcript` and `search_transcripts`, which look the meeting up in that list. A background tab that never signs in still gets the whole minute. Once that wait has failed, `list_teams` and `list_meetings` fail with "list_teams is unavailable: …" (or `list_meetings`) and the reason, rather than return an empty list, and `list_chats` reads Teams' chat service's conversation list instead (#361). That list is marked `source: "chatsvc"` with a note, and is never cached. It holds chats only: channels are left out, and so are meeting chats, since they are meetings. It has no members, so an untitled 1:1 chat is named after the sender of its last message (if that isn't you), an untitled group chat has `title: null`, `query` matches titles only, and there is no member count. The other tools that look a chat up in the team list keep using only the team list. This list's shape hasn't been checked against real Teams yet.

These times live in the browser's session storage like the sessions themselves: a restart of the browser (or a reload of the extension) clears them.

### Switching accounts

When Teams switches to another account or tenant, the extension follows Teams' first request as the new account and forgets what the previous one saw. For 30 s after a switch, a request Teams retries with the previous account's older token (issued before the one that switched) doesn't switch back: it is ignored, and `get_version` counts it in `teams.droppedOldCaptures` (`count`, and `lastAt`, the time of the last one; no account data). A real switch back brings a newer token and takes effect at once. Either way, once the previous account shows again within those 30 s (ignored or switching back), it isn't certain which account Teams shows: until that switch's 30 s are over the account is *unsure* (`teams.accountUnsure` in `get_version`, with `since` and `until`; else `null`), a send is refused at once with the time to try again, and a read goes on with an `accountNote`. A request that had to wait before it went out (Teams' throttling) or that the extension would send again (after the throttling, or in another Teams tab after its own was closed) fails with "account changed" instead when the account changed meanwhile: it is never sent as the previous account. Likewise, `get_meeting`, `read_transcript` and `search_transcripts` fail with "account changed" when Teams switches accounts while they read a meeting or a transcript, and a search across meetings fails as a whole after a switch while it runs instead of skipping the meetings it hadn't read yet.

## Setup

You need [Node.js](https://nodejs.org) 20 or later, and Chrome or Edge. Then, in a terminal:

```sh
npx -y mcp-teams@latest setup
```

`setup` does the rest and can be run again at any time:

- It registers the server with the AI apps it finds: Claude Code, Claude Desktop (on Windows also the Microsoft Store version), Cursor, VS Code (Copilot), Windsurf, Gemini CLI, Antigravity CLI and Codex. It shows what it will change and asks first (`--yes` skips the question). It only adds or updates its own `teams` entry, and keeps a `.mcp-teams.bak` copy of each file it changes. For other MCP clients, run setup first, then register `node` with the full path of `~/.mcp-teams/launch.cjs` as a stdio server.
- It installs the extension in `~/.mcp-teams/extension`.
- It opens the Extensions page of Chrome and/or Edge, and that folder. The one manual step is in the browser you use Teams in: turn on *Developer mode* and click *Load unpacked* on the folder.
- It waits until the extension connects and Teams answers, then says *Ready*.

A first run looks like this (which apps it lists depends on what you have installed):

<img src="docs/images/setup-terminal.png" width="760" alt="npx mcp-teams setup: it lists the AI apps found, asks before registering, installs the extension, asks you to load it unpacked, then reports the extension connected, Teams reachable and Ready">

Restart the AI apps it registered (in Claude Code: `/mcp`). Then ask one about your Teams chats, for example *"What did I miss in my chats today?"* or *"Summarize the last meeting's transcript"*.

To check the connection at any time, click the mcp-teams icon in the browser's toolbar (pin it from the Extensions menu first). It says *Connected to MCP server* while an AI app runs mcp-teams, and *Waiting for mcp-teams* when none does:

<img src="docs/images/popup-connected.png" width="300" alt="Extension popup: Connected to MCP server"> <img src="docs/images/popup-waiting.png" width="300" alt="Extension popup: Waiting for mcp-teams (start your AI client)">

You don't need to keep Teams open for most tools. When no Teams tab is open, the extension opens one itself (pinned, in the background) and waits up to a minute for it to sign in. The exceptions are `list_teams`, `list_chats` and `list_meetings`, which fail at once with an error saying there is no Teams tab open. With several browsers connected, these three go to a browser that has a Teams tab open, if one has.

### Commands

AI apps start the server with no arguments, as a stdio MCP server. In a terminal you can also run:

| Command | What it does |
|---|---|
| `npx -y mcp-teams@latest setup` | Installs the release into `~/.mcp-teams/versions` (through npm, with a selftest), checks that `node ~/.mcp-teams/launch.cjs version` answers, and only then registers the server with your AI apps as `node ~/.mcp-teams/launch.cjs` and the native host as `launch.cjs hub`; installs or updates the extension, and waits until Teams answers (see above). If the store cannot be set up (no npm, no network, a failed selftest) setup changes nothing in the apps or the native host and exits 1. A clone keeps `node` and its own script. `--yes` skips the question. |
| `npx mcp-teams reload-extension` | Updates the installed extension folder (if setup made one), then reloads the extension through the running bridge and prints the version before and after. |
| `npx mcp-teams rollback [version]` | Goes back to `version`, else the previous version, else the newest older good one, and marks the version it leaves as bad. Prints what it did; exits 1 and changes nothing when there is nothing to go back to. Also `node ~/.mcp-teams/launch.cjs rollback [version]`. |
| `npx mcp-teams version` | Prints the server's version (`--version` works too). |
| `npx mcp-teams token` | Prints the pairing token from `config.json`, for pasting into the extension's popup (Advanced, Pairing token) when a copy has no `pairing.json` and the native host can't hand the token over. |

## How it reaches Teams

Teams on the web talks to several services, each with its own sign-in token: chats and messages (`chatsvc`), the team and chat list (`csa`), people (`mt`) and search (`substrate.office.com`). The extension notes the tokens Teams sends on its own requests and replays them from inside the Teams tab. They are kept in the browser's session memory and never leave the browser. Teams calls most of these services as soon as it loads. Search may only be signed in once you have used Teams' search box; until then `search_messages` and `find_people` say so.

The extension never reloads your Teams tab, so a call, meeting, draft or screen share there goes on. When a tool needs a session that isn't there, or Teams rejects one (tokens expire after about an hour), Teams' own tab gets a few seconds to send a fresh one; if it doesn't (and at once after a rejection), the extension opens Teams in a background tab, notes the tokens from that tab's requests and closes it again as soon as the sessions the waiting calls need are back, or after at most a minute (it stays open if you switch to it, and closing it ends the wait). There is only ever one such tab: calls that need different services at the same time wait on the same one. No tab is opened while your Teams tab is still loading, since it signs in by itself; the call waits up to 30 s for it instead. If the session still isn't back, the call says so and asks you to reload Teams yourself. Search is the exception: Teams signs in to it only once you have used its search box, so no tab is opened for it, and `search_messages` and `find_people` say so after a short wait.

The sessions are kept in memory only, so the browser clears them when it restarts and when the extension is reloaded or updated. An idle Teams tab, such as one restored at a browser start, may not call its services again until you use it. So once per browser session the extension checks for a Teams tab that has loaded, is awake and hasn't brought the chat session back: right after the start, reload or update, then every 30 s until it finds one. That tab gets 15 s to send the session; if it doesn't, the extension opens Teams in the same kind of background tab until the chat session is back, or for at most about a minute. A tool call made meanwhile uses that tab too. Nothing is opened while no Teams tab is open, while the Teams tab is still loading (it signs in by itself), or while the browser has put every Teams tab to sleep (discarded). This happens at most once per browser session, so a Teams tab stuck at sign-in doesn't get a new background tab every 30 s. A tool call doesn't wake a sleeping Teams tab either: when the browser has put the tab it was about to use to sleep, a read goes to another Teams tab that is awake, and with none it fails within a few seconds and says so. A post is never sent again: it waits for that tab until its time limit, and goes out if you wake the tab before then.

## Several sessions at once

Every AI session starts its own mcp-teams server, and they share the one extension connection. The first server owns the bridge port (`role: "hub"` in `get_version`), and later ones forward their calls through it (`role: "peer"`). When the hub's session ends, it first lets other sessions' calls that are already running finish, for up to 5 s (`TEAMS_MCP_DRAIN_MS` changes that; a send whose confirmation window is still open is withdrawn then, so nothing posts late), and calls made meanwhile fail as not sent ("try again in a few seconds"). Then a peer takes over within a second. A newer server takes over from an older one. Servers of 0.2.0 and older can't do the newer handshake: after updating from them, restart AI sessions that are still open (in Claude Code: `/mcp`).

A server that is already running keeps its code when the copy on disk changes (`git pull` and `npm run build`). It notices: `get_version` then shows `restartNeeded: true` with the build on disk, and every failed tool call ends with a line saying to reconnect it with `/mcp`, and to reload the extension if it changed too. It compares its version and build id with those in `dist/build.json` on disk. The build id is a hash of the server code (`dist/**/*.js`) and of the extension it ships (`extension/`, without the `pairing.json` that only the installed copy has). So a release that changes only the extension counts as a new build too, and a rebuild that changes nothing doesn't. The same files give the same build id on Windows and Linux.

`updates` in `get_version` says whether this server installs new releases in the background (`on`), or why not. When an AI app still starts it through npx, `updatesHint` says to run `npx -y mcp-teams@latest setup` once and restart the AI apps. It also gives the command for an app that setup doesn't manage.

## Configuration

`~/.mcp-teams/config.json` is created on first run:

| Key | Env override | Default |
|---|---|---|
| `token` | — | random, generated once; the server, its peers and the extension prove to each other that they know it |
| `port` | `TEAMS_MCP_PORT` | `47393` (also set it in the extension popup) |
| `autoSendTo` | — | `[]`: every send shows the confirmation window |
| `nativeHost` | — | `true`: the browser starts the hub for the extension (native messaging); the TCP port is the fallback |

The folder itself is `~/.mcp-teams` unless `TEAMS_MCP_HOME` names another one.

The native host ([ADR 0001](docs/adr/0001-where-the-hub-lives.md)) is on by default. With it on, `npx -y mcp-teams@latest setup` registers a native messaging host (`com.mcp_teams.hub`) with Chrome and Edge, and the browser starts the hub for the extension itself, so the hub no longer lives in one AI session. Servers then join that hub over `~/.mcp-teams/hub.sock` (on Windows, a named pipe `\\.\pipe\mcp-teams-<user>-<hash>`), and the host logs to `~/.mcp-teams/hub.log`. The TCP port stays as the fallback, and `"nativeHost": false` goes back to TCP only. When the build on disk changes (an update or a rollback, told by the build id in `dist/build.json`; for a host started through `launch.cjs hub`, when the launcher would start another version), the running host moves to it without restarting the browser or an AI app: it exits once it is idle and the browser starts the new one, and a call made in that second or two fails with "try again". If it is not idle for 10 minutes it stops taking new calls first; an open send confirmation window is always waited for, never closed. Run setup again after changing it, then restart the AI sessions.

Run setup as `npx -y mcp-teams@latest setup`: with `@latest`, npx runs the newest release's setup, while plain `npx mcp-teams` may run an older copy it has kept. The host, like the AI apps, starts through `~/.mcp-teams/launch.cjs`, so it follows the version installed there and not the copy setup ran from.

`autoSendTo` is a list of your own email addresses (or UPNs), compared without regard to case or surrounding spaces, e.g. `"autoSendTo": ["you@example.com"]`. With it, `send_message` posts without the confirmation window when the message goes to you alone: your notes-to-self chat, a chat whose only member is you, or `to` with just your own address. The extension decides this itself after resolving the target: it looks up your Teams profile and posts without asking only if one of your own addresses is on the list. Anything else (other people, group chats you are in, meetings, channels, a chat or Teams profile it can't look up) shows the window as usual. The result then says `autoSent: true`. A send that began before Teams had shown who is signed in never goes without the window. A `to` send then first waits for Teams' session, as any lookup does, and so learns who is signed in. Every send in that case shows the window only when its lookups reveal the account, and the window is for that account. Otherwise it is refused ("Teams hasn't shown who is signed in yet"): reload the Teams tab and send again. A send whose lookups spanned a switch of the signed-in account (even a switch back) posts nothing and opens no window ("changed while this send was being prepared"): check who is signed in and send again. A value that isn't a list of email addresses stops the server with an error. Restart the AI session after changing it.

## Security notes

- The bridge listens only on `127.0.0.1`. Web pages can't connect to it, because only extension origins are accepted.
- The server and the extension prove to each other that they know the pairing token in `~/.mcp-teams/config.json`, without sending it over the port or the hub socket (only the native host's welcome on the native messaging port carries it, see the next point). Setup copies it into the installed extension folder as `pairing.json`; both files can be read only by your user. So a program that takes the port while no AI app runs gets nothing from the extension, and a program posing as the extension gets no calls.
- A web store copy of the extension has no `pairing.json` (its folder belongs to the browser). It gets the pairing token from the native host, in the welcome on the native messaging port only, keeps it in its own `chrome.storage.local` (in place of a token pasted into the popup; a `pairing.json` token still comes first), and still proves it on every connection. Why that is no weaker than `pairing.json`, and the rules: [ADR 0006](docs/adr/0006-native-pairing.md). The token is never logged or shown. Without the native host, paste `npx mcp-teams token` into the popup.
- Teams' tokens are only ever sent to the service they were captured from.
- Messages can contain prompt injection. The send-confirmation window is the safeguard, so read it before clicking Send. `send_to_self` skips it, but can only post to your own notes-to-self chat; with `autoSendTo` set, `send_message`'s messages to yourself alone skip it too (see Configuration).
- The extension asks for `storage`, `scripting`, `webRequest`, `alarms` and `nativeMessaging`, and for five hosts: `teams.cloud.microsoft`, `teams.microsoft.com`, `*.ng.msg.teams.microsoft.com` (Teams' chat service), `substrate.office.com` (search) and `*.sharepoint.com` (meeting transcripts). The web store copy asks for those five hosts only. The sideloaded copy (the one `setup` installs, which keeps the repo's `key`, or a clone loaded unpacked) also asks for the Microsoft hosts `api_traffic` records (see the next point). It doesn't ask for `tabs` (no "Read your browsing history" warning): it finds Teams and SharePoint tabs through the five hosts' permissions, and doesn't see the address of any other tab. The web store copy observes requests only to the five hosts; the sideloaded copy also observes requests to the `api_traffic` hosts, and keeps them only while recording is on. Of requests to the five hosts, either copy keeps only the sessions it replays and the time and host of the Teams tab's last call and last signed-in call (see *When Teams has no session*); the sideloaded copy, while recording, also keeps their `api_traffic` entries (names only, see the next point). It runs requests only in Teams tabs, and in SharePoint tabs to read transcripts.
- `api_traffic` needs the Microsoft hosts the Teams tab calls (`*.microsoft.com`, `*.office.com`, `*.svc.ms` and similar, `https://` and `wss://`), which only the sideloaded copy's manifest requests; the web store copy's leaves them out, so there it isn't available (see *Development*). In the sideloaded copy, it records only requests made by the Teams tab, only names, and only while recording is on, including WebSocket handshakes (`wss://`) and beacons, never what a socket carries. While recording, it also reads the credential headers of the Teams tab's requests to the five hosts to count, per service, the tokens that name a user and those that don't (`tokenUsers`, #335): each token is decoded and hashed (SHA-256) in memory only, to tell one token from another, and only the counts are kept, in the extension's session storage, until `clear`. While a recording window is open, the log and the counts (never a token or a digest) are also kept in the extension's local storage, so a reload of the extension doesn't lose them (#345); they are removed from there when the window ends (`record: false`, or within about half a minute of its end), and the log's entries there are replaced on an account switch as in session storage. That local storage is on disk (the browser profile's folder), and the log keeps each path as Teams sent it (up to 300 characters), which can carry conversation, thread or user ids and a SharePoint personal site's path with file names; if Chrome quits during a window, they stay on disk until the next browser start drops (window over) or restores (window still open) them. The web store copy does none of this.
- If you also give an AI direct control of your browser or desktop, it could click the confirmation button itself. Don't combine the two if you rely on the confirmation step.

## Limitations

- It relies on Teams' internal web APIs, which Microsoft doesn't document and can change. All request shapes live in `extension/background.js` and the parsing in `extension/teams.js`.
- It can't edit or delete messages, mention people, or add people to an existing chat. New chats are only with people in your organization (or ones Teams can reach from it).
- Files shared in Teams live in SharePoint/OneDrive. `read_messages` returns their links; use mcp-onedrive to download them.

## Development

```sh
git clone https://github.com/HeeyunCho/mcp-teams.git
cd mcp-teams
npm install && npm run build
node dist/index.js setup   # registers this copy (node dist/index.js) instead of npx
npm test                   # builds, then runs unit, integration and system tests (see docs/testing.md)
npm run probe -- status    # calls one extension method through the bridge (see scripts/probe.mjs)
npm run package-extension  # the zip for the Chrome Web Store and Edge Add-ons (see docs/extension-ids.md)
npm run readme-images      # rebuilds the screenshots and GIFs in docs/images (see scripts/readme-images)
```

Two development aids:

- **`api_traffic`** listens on the hosts in `TRAFFIC_URLS` and `TRAFFIC_WS_URLS` (`extension/teams.js`). The repo's `extension/manifest.json` requests them, so the sideloaded copy (a clone loaded unpacked, or the copy setup installs) records with no edit. `npm run package-extension` leaves them out of the web store zip's manifest, which requests only the five Teams and SharePoint hosts (`EXTENSION_HOSTS` in `extension/teams.js`), so the web store copy answers that `api_traffic` isn't available in this build.
- **`npm run probe -- probe '{…}'`** (a GET on any Teams service path or SharePoint URL) is refused until you turn it on in that browser: in `chrome://extensions`, open the mcp-teams bridge's *service worker* console and run `chrome.storage.local.set({ devProbe: true })` (`chrome.storage.local.remove("devProbe")` turns it off). Other `npm run probe` methods need nothing.

The server, the native host and setup trust a fixed list of extension ids: the sideloaded copy's (from the manifest's `key`) and, once the web stores have assigned them, the Chrome Web Store's and Edge Add-ons'. Adding a web store id is one line in `src/extension.ts`, then run setup again; see [docs/extension-ids.md](docs/extension-ids.md).

Releases are cut by hand (#317, [ADR 0005](docs/adr/0005-release-on-demand.md)); merging into `main` doesn't release. Run the **Version bump** GitHub Action on `main`: `gh workflow run version.yml -f level=auto` (or `patch`, `minor`, `major`, `republish`). It runs the tests, then bumps `package.json` and `package-lock.json`, commits `chore(release): vX.Y.Z`, tags it and publishes it to npm. It runs on `main` only; on another branch it fails. `auto` picks the level from the commits since the last `vX.Y.Z` tag; the other levels apply as given, for a milestone such as 0.4.0. With nothing committed since that tag it bumps nothing. If a release's publish failed, its tag has no npm version: every later run refuses to bump until `-f level=republish` has published that tag as it was tagged; a tag that can never be published is deleted (`git push origin :refs/tags/vX.Y.Z`) so the next run releases past it. It bumps the extension (`extension/manifest.json`) on its own line only when files under `extension/` changed since its last `ext-vX.Y.Z` tag, by the same rules applied to the commits that changed it (by the given level when one is given); the commit then says `chore(release): vX.Y.Z (extension A.B.C)` and both tags are pushed with it. While a version is below 1.0.0, a breaking change (`type!:` or a `BREAKING CHANGE:` footer) bumps the minor version and anything else, `feat:` included, the patch. From 1.0.0 on it's standard semver: breaking → major, `feat:` → minor, anything else → patch.

Every pull request and every push to `main` is also scanned for committed secrets by the **Secret scan** GitHub Action (gitleaks). Known false positives go in `.gitleaksignore`.
