---
status: accepted
date: 2026-11-06
---

# A versioned launcher: installed versions side by side, switched by a pointer, updated in the background

The AI apps and the native host (ADR 0001) will start a **launcher**, `node ~/.mcp-teams/launch.cjs`, instead of `npx -y mcp-teams@latest`. The launcher runs the version that the **store** (`~/.mcp-teams/versions/<v>`) names as current. A background check installs a new release next to the others, selftests it, and only then switches the pointer. A version that fails to start is set aside, and `rollback` goes back. This is mcp-newoutlook's launcher copied and adapted. It is step 4 of ADR 0001 (0.5.0), and the maintainer accepted it in a grilling session on 2026-11-06 (Q17–Q22) and reconfirmed decision 3 (health markers) on 2026-12-19.

## Why

- **npx overwrites code under running servers.** Every session and Claude Desktop start `npx -y mcp-teams@latest`, and all of them share one npx cache. The first new session after a release reinstalls that cache in place under the servers still running. This is #111: on 2026-11-06, a server running 0.3.43 had 0.3.46 on disk and the extension stayed disconnected. The same day, adding `teams` to a second Claude config reproduced it here. A store never changes a version's folder once it is installed.
- **A bad release would break every session at once.** Without a selftest before the switch and a way back, auto-update turns one broken publish into an outage everywhere. Outlook already found and fixed what goes wrong when this is built: clock skew (#124, #128, #130), Windows antivirus holding the new folder, and stale locks.
- **The native host needs a stable entry point.** Chrome starts whatever the host manifest names. `launch.cjs hub` follows `current`, so an update never rewrites the host registration.

## Decision

1. **Copy, don't share** (as ADR 0001 decided). Teams copies and adapts `src/launch.cts`, `src/updater.ts`, `src/autoupdate.ts` and the store parts of `src/setup.ts` from Outlook's latest main, together with every later fix. Env names become `TEAMS_MCP_*` and the home becomes `~/.mcp-teams`. Each file names its Outlook source commit.
2. **The store and its pointer.**
   - Versions live in `~/.mcp-teams/versions/<v>/node_modules/mcp-teams`. A version counts only when it is x.y.z and has its `dist/index.js`.
   - `current` holds `{format, version, previous}` and is written by temp file plus rename.
   - Also under the home: `update/state.json`, `update/lock` and health markers (`starting`, `running`, `ok`, `bad`).
   - `update/lock` holds `{pid, time, ns}`. It is stale when dated more than 10 min in the past or the future. A lock dated more than 10 min ahead cannot come from a correct clock: it was written while the clock was wrong, or the clock was set back after. A lock with no readable `time` is dated by its file mtime.
     - A server that ends normally (SIGINT, SIGTERM or SIGHUP, stdin closing, its parent gone) kills the npm process it is running (that process only, not what npm started) and releases the lock. One killed outright (SIGKILL, TerminateProcess, a signal with no handler, a native crash or an out-of-memory kill) does not, which is why Windows also breaks on owner-gone.
     - On Windows, which ends a server's npm with the server, a lock is also broken when its owner is gone. On macOS and Linux that npm runs on, so only age breaks the lock.
     - "Owner gone" needs an integer pid above 0 and a pid that does not exist. A pid that exists but is not ours to signal (EPERM) counts as alive.
     - "Owner gone" is judged only for a lock written in the same pid namespace. `ns` is the platform plus the pid-namespace id or host name. WSL and Windows may share one home, and a foreign pid means nothing here.
     - A lock from another namespace, or without `ns`, is foreign: only age breaks it.
     - A Windows build from before this change writes a lock without `ns`, which a new build treats as foreign. Such a lock is broken only by age (up to 10 min), a bounded delay in the update check only.
     - Breaking is exclusive, so that a late server cannot delete the fresh lock an earlier one just made.
       - `update/lock.break` is created with `wx`. Only the server that creates it breaks.
       - That server reads the lock again and tries to replace it, unless it now holds different text than the stale text it saw. The others give up for this round.
       - A server that finds a `lock.break` whose file is older than 10 s (`BREAK_STALE_MS`, left by a server that died while breaking), or dated more than 10 min ahead (`LOCK_STALE_MS`), removes it and gives up for this round: the next server breaks.
     - The protection works only once every build that shares the home has it. An old Windows build ignores `ns` and can still take a live lock written from WSL.
3. **Each start.** `launch.cjs` takes `current`, or else the newest version installed. It skips **bad versions**: a version with 3 failed starts is set aside unless it is the last good one, and the newest runs when every version is bad. It runs the chosen version in the same process with `import()`, not a child process, because Windows doesn't end children cleanly. It sets `TEAMS_MCP_LAUNCHED=<v>`. The server records a good start once a client that sends `initialize` has sent `notifications/initialized`, so a release whose `initialize` result the app rejects is not marked good. A 2026-07-28 client sends no `initialize`: for it, the server records a good start on the first successful reply other than the one to `server/discover`. A client may probe with one server before it starts the real one, so a session that got no other request and ends cleanly records neither a good start nor a failed one.
   - Health markers: `health/starting/<v>/<pid>` and `health/running/<v>/<pid>` hold `<time> <ns>`: when it was written and the pid namespace of the process that wrote it (`ns`, the same value as in the lock). The launcher writes the starting marker, and the server moves it to `running` at the good start, keeping its content. `health/ok/<v>` and `health/bad/<v>` hold a plain time.
   - A marker's pid is judged only for a marker of the same namespace. Four places judge it: a good start removes the markers of gone processes, `clearBad` removes the dead starting markers of a version it clears, a dead starting marker older than 120 s and newer than the last good start is a failed start, and a version any live marker names is kept from pruning.
   - A marker from another namespace, or in the old format (a plain time, no `ns`), counts as alive for 24 h after its time, so it is not removed, not counted as a failed start, and keeps its version from pruning. After 24 h it counts as gone. WSL and Windows may share one home, and a pid from the other one means nothing here. A marker dated more than 24 h ahead (written under a wrong clock) counts as gone too, so a failed start under a wrong clock is not hidden until the clock reaches its date; up to 24 h ahead, as a drifted WSL clock would be, it stays trusted.
   - Limit, accepted: a marker's time is its start time, and nothing refreshes it (`markerText`, `src/launch.cts:213`). A foreign process (a WSL server, or the native host from Windows) that runs longer than 24 h therefore counts as gone (`markerAlive`, `:203`). Then another process's `recordOk` may remove its marker (`:258`), and prune may remove its version. The maintainer chose to document this, not to add a heartbeat. A heartbeat would close it.
   - The native host is a likely long-lived case. It writes a running marker directly (`recordRunning`, `:265`, called from `main` for `hub`, `:590`), with no starting marker.
   - A same-namespace marker looks foreign when the namespace value changes. On macOS, and where `/proc/self/ns/pid` is unreadable, the value is the host name (`pidNamespace`, `:505-507`), which can change. A dead marker of that kind is then kept for up to 24 h. This is the safe direction: a version stays too long, never too short. The same value is the update lock's `ns`. On Windows, where owner-gone would otherwise break a lock, a lock written under an old host name is foreign here too, and only age breaks it (up to 10 min, `LOCK_STALE_MS`), a bounded delay in the update check only. On macOS and Linux only age breaks any lock, so a changed host name costs nothing there (on Linux the host name is not used while `/proc/self/ns/pid` is readable).
   - The 24 h delay applies once more after an upgrade from a build that wrote plain-time markers: those have no `ns`, so they count as foreign (`markerNamespace` returns null) until they are 24 h old.
   - Mixed builds: a build from before this change reads `<time> <ns>` as no time and dates the marker by its file, and it ignores `ns`, so it can still judge a foreign marker dead. The protection works only once every build that shares the home has it. The other way round, a dead start written by an old build is not counted as failed for up to 24 h.
4. **Updates are on by default.**
   - Timing: 5 s after `initialize` and then every hour, a server started by the launcher asks npm for the latest release, at most every 12 h and backing off to 96 h after failures.
   - Install: a newer release goes into `versions/<v>.tmp` with `npm install --ignore-scripts --omit=dev`, running `node npm-cli.js`, never `npm.cmd`.
   - Selftest: the new version is started with `selftest` in an isolated temp home on a free port. It must answer `initialize` and `tools/list` within 20 s. A selftest never starts the bridge and never touches the extension folder.
   - Switch: the folder is renamed into place, retried for about 10 s for antivirus, and `current` is switched. Old versions are pruned, keeping current, previous, the running version and any version a live process started from.
   - Off with `TEAMS_MCP_NO_UPDATE=1` or `"autoUpdate": false`. Also off, with the reason shown in `get_version`, when npm isn't found or the server wasn't started by the launcher.
5. **Rollback.** `npx mcp-teams rollback [v]` (or `launch.cjs rollback [v]`) takes the update lock, marks the current version bad and switches to the version given, else `previous`, else the newest good one below.
6. **"Restart needed" means what the entry would start now.** A launcher-started server reports `restartNeeded` with `nextStart: <v>` when `current` names a version other than the one it runs. A clone or an npx start keeps today's `build.json` comparison (`src/buildInfo.ts`). One function answers "what would my entry start now?", and it drives three things: `get_version`, the tool-error hint, and the native host's version switch (ADR 0001 decision 5). Without this, a store install never reports a restart, because its own `dist/` never changes.
7. **Only a running version updates the extension folder.** A server or native host that starts on a version updates `~/.mcp-teams/extension` from its own package, never downgrading, as today (`src/index.ts`). The background updater never touches the folder. The extension then reloads itself (#113), and by then the host that updated the folder is already running, so the extension is never ahead of every server.
8. **Only `setup` moves the AI apps** (ADR 0001). For an installed copy, setup prepares the store, seeding it from the running copy or through npm. It then writes `node <home>/launch.cjs` into Claude Desktop and Claude Code, and `launch.cjs hub` into the host manifest. It never moves an app back to npx once the store is ready. Setup also finds a Microsoft Store (MSIX) Claude Desktop under `Packages\Claude_*\LocalCache\Roaming\Claude` (Outlook #158); Teams' setup looks only in `%APPDATA%\Claude` today. A server started through npx fills the store in the background for a later setup, but never edits app configs. `get_version` tells such a server to run setup.
9. **Clones skip the launcher.** A git clone (no `node_modules` in its path) registers its own `dist/index.js` and `dist/hub.js` with the AI apps and the host. It never uses the store or auto-update, so a developer runs what they built.

## Considered options

- **Store and pointer only, filled by npx-started servers, no npm calls of its own.** Rejected: once setup points the apps at `launch.cjs`, nothing runs npx any more, so updates would stop.
- **No launcher: point the host and apps at the npx cache.** Rejected: that keeps the in-place overwrite that caused #111.
- **Auto-update off by default.** Rejected: users would stay on old versions, which is the failure the launcher exists to end. The selftest and rollback make it safe to have it on.
- **The updater syncs the extension folder when it switches.** Rejected: the extension could then run ahead of every server, before any of them restarted.

## Consequences

- One `restartNeeded` source with two answers (the pointer, or the build id) replaces today's build-id-only check, and get_version shows `nextStart` and `updates` (on, or why off).
- `PACKAGED_EXTENSION_DIR` and `BUILD_DIR` stay relative to the running `dist/`: each version carries its own extension and build info, which is what decision 7 relies on.
- Tests copy Outlook's layers: unit tests (launch, updater, autoupdate), integration (updater), and system tests (launcher, updater, a non-ASCII home). Every OS path runs on temp homes. Outlook's launcher-cost test was flaky under load (#159); budget its timings as Outlook later did.
- Moving node.exe (nvm, fnm) still breaks `launch.cjs` entries until `setup` runs again. As in Outlook, setup and the README say so.
