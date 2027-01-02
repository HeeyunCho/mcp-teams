# Handoff: mcp-teams, updated 2027-01-01 (last release 0.5.0, extension 1.10.3)

## Resume here (session of 2026-12-31, cloud session: #448 merged and 0.5.0 released; `ws` updated; setup finds a Microsoft Store Claude Desktop; a cloud environment for this repo)

This section supersedes the 2026-12-20 section below where they differ; that section has the details on #448, #423 and #426. **`main` = `0e1e74a` (`chore(release): v0.5.0`) plus this handoff, the fix for #432, the setup hint and the test fixes #423 and #426. Everything else on `main` is released.** The maintainer chose on 2027-01-01 to wait with the next release: nothing in it is urgent.

**0.5.0 is on npm as `latest`** (released on 2026-12-31 at the maintainer's request, `level=minor`, [run 53056269393](https://github.com/HeeyunCho/mcp-teams/actions/runs/53056269393)). It has the versioned launcher (#304: #409, #410, #446, #447, #450), setup moving the AI apps and the native host to it (#448), the Microsoft Store lookup (#454) and `ws` 8.23.4 (#453). The extension didn't change, so there is nothing new for the Chrome Web Store.

- **Checked after the release, on Linux with an empty temporary home:** `npx -y mcp-teams@latest setup --yes` installed 0.5.0 into the store and registered `node <home>/.mcp-teams/launch.cjs` in Claude Desktop, Claude Code and Cursor; `launch.cjs version` printed 0.5.0. No browser there, so the extension and the native host were not part of it.
- **The maintainer's Windows check of #448 passed** (reported on 2026-12-31, before the merge, with a local 0.4.0 build as its steps say). The report doesn't say whether that PC has a Microsoft Store Claude Desktop, so count that lookup as not confirmed on a real Store install.

**Next step, for the maintainer: move each PC to 0.5.0, once.**

1. Open a new terminal. On the PC that ran #448's check, `npm config get registry` must print `https://registry.npmjs.org/`, not the local test registry.
2. `npx -y mcp-teams@latest setup`. It must list each app as registered or up to date, without an error about the store. Then restart the AI apps (in Claude Code: `/mcp`).
3. In each app, `get_version` must show 0.5.0, `restartNeeded: false` and `updates: "on"`. "not started by the launcher" means the app still starts through npx or a clone: 0.5.0 alone doesn't prove the move. From then on, servers started by the launcher install new versions by themselves.

On the PC whose live install is the checkout `C:\Orca_Project\mcp-teams`, this moves the apps to `~/.mcp-teams/launch.cjs`. Until step 3 confirms it, treat that folder as live and don't build a branch there. Afterwards, the `git pull` and `npm run build` update steps in older sections no longer apply, and `node dist/index.js setup` in the checkout would move the apps back to it.

**0.5.0's setup fails on a PC with `allow-scripts` in `~/.npmrc` (`EALLOWSCRIPTS`), found on a Mac on 2027-01-02; fixed after 0.5.0, not released.** With npm 11.16 to 11.19 and 12.0.0, npx exports that setting to what it runs, setup handed it on to `npm install --prefix`, and npm refuses it there. Setup then changes nothing in the apps. Until the next release: `npx --allow-scripts= -y mcp-teams@latest setup` (checked with npm 11.16.0 on Linux).

**#432 is fixed on `main`, not released:** a server started by the launcher and the native host now refresh their `running` health marker every 10 minutes (`keepRunningFresh` in `src/launch.cts`). It matters only where two pid namespaces share one home (WSL and Windows), and it was not checked on such a PC. It can wait for the next release. No other issue is `ready-for-agent`.

**The setup hint is on `main`, not released** (ADR 0002 decision 8, asked for by the maintainer on 2027-01-01): `get_version` adds `updatesHint` when an app still starts the server through npx, and says to run setup. A clone or a global install started by something else gets none. Such a server now also says "not started by the launcher" where it said "npm not found".

**#304 is built, and closed on 2027-01-01 at the maintainer's request.** On 2027-01-01 the maintainer dropped the last unbuilt part (a server started through npx filling the store in the background), and the ADR says so. Two fresh agents then checked the acceptance list and decisions 7 to 9 against the code: every part of the launcher is there. Where the ADR's text differed from the code, the ADR now describes the code. What they left open:

- `src/setup.ts` names no Outlook source commit (acceptance item 1 asks each file to), and nobody has checked whether mcp-newoutlook fixed the launcher files after `91ddcfb`. This session couldn't read that repo.
- The native host doesn't update the extension folder (decision 7 first said it would): the next server of the new version does.
- `setup` and `reload-extension` from an older copy can put an older extension in the folder; only a server's start checks for that.
- Not pinned by a test: a server start updating the extension folder, `setup()` as a whole with a ready store, and the native host's version switch under the launcher (`src/hub.ts` passing `nextStart`).

**Worth knowing:**

- **Microsoft Store Claude Desktop** (`storeClaudeDir` in `src/clients.ts`): setup looks in its package and in the newer `Claude-Data` folder, and lists it as "Claude Desktop (Store)" next to the one in `%APPDATA%`. When the Store app has no config of its own and `%APPDATA%\Claude` has one, setup changes only that one: Windows lets the Store app read it, and a new file in the package would hide the user's other servers (from Microsoft's MSIX documentation). mcp-newoutlook 0.39.2 still creates that file; that needs a fix in its own repo.
- **npm shows a new version a few minutes after a green release run.** For 0.5.0 it took about three minutes until `latest` moved. Until then `npx mcp-teams@latest` still runs the old version.
- **A flaky test:** "a program on the TCP port that never welcomes…" in `test/integration/workerNative.test.ts` failed once on Node 24, with six test processes on four cores ("never happened: the first connection"), and passed in every other run. Its `settle` helper counts event-loop turns, not time. Not fixed, no issue filed.
- **Cloud environment `mcp-teams`** (the maintainer's personal one, created 2026-12-31): it runs `npm ci` in the checkout when a new container is built, and its network allows package registries and MCP servers, with no extra hosts or keys. Pick it in the environment menu when starting a cloud session for this repo. This session didn't run on it. A cloud session can't check live Teams: that needs the extension in the maintainer's signed-in browser.
- **A cloud checkout can be shallow.** Git then says a merged branch isn't in `main` (here it listed 1019 commits as missing). Run `git fetch --unshallow origin` before comparing or merging branches.
- **In a cloud session `gh issue` and `gh pr` fail** (no GraphQL). Use `gh api`, for example `gh api 'repos/HeeyunCho/mcp-teams/issues?state=open&per_page=100'` (it lists PRs too). `closingIssuesReferences` isn't available that way, so check PR bodies and commit messages for closing keywords by hand.
- **Merging:** on 2026-12-31 the maintainer allowed merging PRs after a full local test run. The agent used that only for its own PRs, with GitHub's required check green too, and asked first for #448 and for the release.

**Open:**

- **Issues:** `ready-for-human`: #384, #173, #123, #122, #111, #103, #96, #25. #111 and #96 are the failures the launcher was built to end (#304's text says so): once every PC is on the launcher, check whether they can be closed. What is left of #96 is about a git checkout, which the launcher skips (ADR 0002 decision 9), so closing that one is the maintainer's call.
- **PRs:** none. #423 and #426 (the join timeout in the native host tests) were updated with `main`, reviewed again and merged on 2027-01-01 with the maintainer's approval.

**Left for the maintainer:**

- the move to 0.5.0, the Windows check for #123, the Chrome Web Store review;
- deleting merged branches by hand. This list replaces the ones below; none has a commit that `main` lacks (checked 2027-01-01): `chore/dependabot-16-vite`, `claude/cool-wright-sgeq3a`, `docs/304-glossary-adr`, `docs/handoff-2026-12-20`, `docs/handoff-2026-12-20-end`, `feat/304-launcher-store`, `feat/304-next-start`, `feat/304-rollback`, `feat/304-setup-launcher`, `feat/304-updater`, `feat/317-release-on-demand`, `feat/chrome-web-store-id`, `feat/edit-before-send`, `fix/304-future-foreign-marker`, `fix/304-prune-abandon`, `fix/304-selftest-nits`, `fix/399-ancestor-poll-debug`, `fix/batch2-186-77`, `fix/manifest-description-length`, `nit/410-unused-dirname`, `refactor/abandoned-check`, `test/399-subreaper-diagnostics`. `claude/github-issues-handoff-pn2p0r` carries this handoff; delete it when that session is done. `fix/123-nativehost-join-timeout` and `fix/123-socket-join-timeout` can go too, now that #423 and #426 are merged.

## Resume here (session of 2026-12-20, cloud session, end: #446, #447, #449 and #450 merged; setup moving to the launcher is #448, a draft waiting on the maintainer's Windows check)

This section supersedes the 2026-12-19 sections below where they differ. **`main` = `68e05bd` plus this handoff. Nothing is released (last release 0.4.0, extension 1.10.3). Local full `npm test` on `main`'s content: 135 files, 1797 passed, 10 skipped.**

- **Merged today, each after green CI (gate `test`, four `npm test` jobs, gitleaks), a full local `npm test` and a fresh read-only review whose findings were fixed test-first:** #446 (`rollback [v]`, ADR 0002 decision 5: takes the update lock, marks the current version bad, switches to `v`, else `previous`, else the newest good one below; a named version that is marked bad is allowed and its mark cleared; no target: refuses, changes nothing, exit 1; `launch.cjs rollback` works even when the current version cannot start; `npx mcp-teams rollback` is the same), #447 (`nextStart(home)`: `get_version`'s `restartNeeded` with `nextStart`, the tool-error hint and the `server.log` restart check mean "the entry would start another version" under the launcher, via `storeHomeFor`; a clone or an npx start keeps the `build.json` comparison).
- **#448 (slice 3, the `feat!:` for 0.5.0) is a draft on purpose; its head was `26d98bc` with all CI jobs green, and it was branched before #449 and #450 merged (merge `main` into it if GitHub shows a conflict).** `setup` fills the store through npm (`installVersion`, selftest), keeps a newer `current`, checks `node <home>/launch.cjs version`, and only then registers `node <home>/launch.cjs` in the apps and `launch.cjs hub` in the native host; the host's version switch follows `nextStart`. If any step fails it changes nothing in the apps or the host (an install already on the launcher must never go back to npx) and exits 1. CI is green on all jobs. **It merges only after the maintainer's check on a Windows PC**; the exact steps (a throwaway local registry, because a pre-release cannot work: the store and Chrome's manifest take only plain `x.y.z`) are in the PR description, and I rehearsed them on Linux with a temporary home. Not covered by tests: the real `launch.cjs version` run inside `prepareStore` (stubbed), `setup()` end to end with a failing store, the hub under the launcher, real Claude Desktop (MSIX) and the `.bat` host launcher.
- **Releasing 0.5.0:** after #448 merges, `gh workflow run version.yml --ref main -f level=minor` (ADR 0005; the `feat!:` also bumps the minor on `auto`). Ask the maintainer first. Existing installs on `npx -y mcp-teams@latest` only change when setup is run again.
- **Still open drafts:** #423 and #426 (the #123 test fixes); the maintainer merges them. #432 (heartbeat, `ready-for-agent`) comes after 0.5.0. The `abandonedCheck()` rename is done: #450 (`throwIfAbandoned()`, private to `src/updater.ts`; the 13 abandon test files do not name it, so they were untouched).
- **How to work with the maintainer:** one question at a time in this session, **recommendation first**, answerable with a number or a keyword (for example "1a"). The maintainer chose `#mcp-teams` (`C0CV03ULFR6`, workspace `vwid1`) as the Slack channel on 2026-12-20 and asked for the same short format there ("1 (rec: a) ... Reply `1a` or `1b`"); no decision has been posted there yet. The connector posts as the maintainer's own account, so my posts start with "Claude:". I cannot wake up on a Slack message: the maintainer tells me to read the channel. Never merge #423 or #426, never release, without explicit approval; merge my own PRs only after green CI and the maintainer's go-ahead.
- **Left for the maintainer:** the Windows check for #448 (and still for #123), the next release, deleting the merged branches by hand (the API refuses from a cloud session): `docs/handoff-2026-12-20`, `docs/handoff-2026-12-20-end`, `refactor/abandoned-check`, `docs/304-glossary-adr`, `fix/304-future-foreign-marker`, `fix/304-prune-abandon`, `fix/304-selftest-nits`, `nit/410-unused-dirname`, `feat/304-launcher-store`, `feat/304-updater`, `feat/304-rollback`, `feat/304-next-start`; the Chrome Web Store review.

## Resume here (session of 2026-12-19, cloud session, end: #304 slices 1 and 2 are on `main` (`53a9f8e`); #423 and #426 still open)

This section supersedes the 2026-12-19 sections below where they differ. **#410 was merged into #409's branch and #409 into `main` on the maintainer's go-ahead ("A": #410 first, then #409), after green CI on both heads (gate `test`, four `npm test` jobs, gitleaks) and a full local `npm test` on `main` (133 files, 1763 passed, 10 skipped). `main` = `53a9f8e`, +4,890/-38 lines in 48 files. Nothing was released; the last release is still 0.4.0 (extension 1.10.3). Nothing in this work is verified on real Windows or WSL hardware.**

- **Still open drafts:** #423 and #426 (the #123 nativeHost and socket join-timeout test fixes). The maintainer merges them.
- **Next, with the maintainer's go-ahead:** the remaining #304 slices (rollback; one "what would my entry start now" function; setup moving the apps and the host to `launch.cjs`, the `feat!:` for 0.5.0), planned first, one question at a time. Then the `abandonedCheck()` rename (13 abandon test files) as its own small PR. #432 is `ready-for-agent` (a heartbeat, after 0.5.0).
- **Left for the maintainer:** the Windows PC check for #123 and for this launcher work, the Chrome Web Store review, the next release (ask first), deleting the five merged work branches (`docs/304-glossary-adr`, `fix/304-future-foreign-marker`, `fix/304-prune-abandon`, `fix/304-selftest-nits`, `nit/410-unused-dirname`) and `feat/304-launcher-store`, `feat/304-updater` by hand (a cloud session cannot delete refs).
- The sections below describe #409 and #410 as open drafts; they are merged now.

## Resume here (session of 2026-12-19, cloud session, later: #439 to #442 merged into #410's branch; #432 is `ready-for-agent`; how to reach the maintainer)

This section supersedes the cloud-session section below where they differ. **Main is unchanged by this work: #439 to #442 are merged into `feat/304-updater` (#410's branch), which is still a draft; #409, #410, #423 and #426 are untouched and the maintainer's to merge.**

- **Merged into #410's branch** (each after the full local `npm test` or a green GitHub CI run): #439 (GLOSSARY terms: Pointer, Health marker, Pid namespace, Selftest, Prune, Abandon; ADR 0002 cites function names, not line numbers), #440 (`prune` needs no abandon check after the rename: accepted, comment), #441 (a foreign health marker dated more than 24 h ahead counts as gone; up to 24 h ahead stays trusted; red test first; full suite 133 files, 1763 passed), #442 (the accepted limits of the selftest wiring, comment only). #441 conflicted with #439 in the ADR; the base was merged in and the conflict resolved.
- **Decided by the maintainer on 2026-12-19:** #432 is `ready-for-agent` (a heartbeat after 0.5.0); the `abandonedCheck()` rename (13 abandon test files) waits until after #410 merges, as its own small PR; the selftest nits are recorded as accepted, not coded.
- **Left, for the maintainer:** review and merge #410 (and #409), the Windows check for #123, the next release (ask first). After #409 and #410 merge: the #304 slices (rollback, one "what would my entry start now" function, setup moving to `launch.cjs`, the `feat!:` for 0.5.0), planned first with one question at a time.
- **Reaching the maintainer:** the Slack connector posts as the maintainer's own Gmail account in the workspace `vwid1` (`vwid1.slack.com`), which is not the workspace the maintainer reads. Its posts there (`#mcp-teams`, `C0CV03ULFR6`, ten of them) were never seen. The maintainer's channel `#all-mcp-teams` is `C0CV00ECZL0` in the Slack workspace `T0CV00E91R6`; in this session the connector answered `channel_not_found` for it and listed only the five `vwid1` channels, also after the maintainer said they had reconnected Slack (the `workspace_...` ids they gave are not Slack ids). A reconnect may only take effect in a new session: try reading `C0CV00ECZL0` there first. Do not use the connector to ask questions until that works. Ask in the session; the maintainer answers there. `send_message` to the maintainer's Claude DM session (`session_01JqEwYDieCasMSeubeugvhd`) works once this session was trusted for it (a one-time owner card that limits the session to trusted devices for good; done on 2026-12-19), but it only reaches that session, which has to relay it.
- Cloud sessions may push only their assigned `claude/...` branch unless the maintainer says otherwise; this session pushed `docs/304-glossary-adr`, `fix/304-prune-abandon`, `fix/304-future-foreign-marker`, `fix/304-selftest-nits` and `nit/410-unused-dirname` with the maintainer's go-ahead (all merged into #410's branch; the remote branches could not be deleted from the cloud session, the API refuses ref deletes: delete them by hand, `git push origin --delete <branch>`). #410's head is now `fa3f91b` and merges cleanly; it is still a draft.

## Resume here (session of 2026-12-19, cloud session, after the Mac session: #436 and #437 merged; GitHub CI checked)

This section supersedes the 2026-12-19 section below where they differ.

- **CI:** the maintainer said on 2026-12-19 that GitHub CI would not work until the end of December and allowed an agent to run CI locally and merge its own PRs (not #409, #410, #423, #426). **GitHub CI did run** on #436 (ubuntu and windows, Node 20 and 24, gitleaks and the gate `test` all passed), so it was working that day; the required check `test` blocks a merge until it reports. Run the full `npm test` locally as well when CI is in doubt.
- **#436** merged as `0162697`: the `diagnose.test.ts:182` timer flake (`AUTH_MS - 5` slack). Local full `npm test`: 110 files, 1551 passed, 9 skipped. The flake in the section below is fixed; no issue was filed.
- **#437** merged into #410's branch (`feat/304-updater`, head now `bf7a603`, was `f6ab827`): the unused `dirname` import at `src/updater.ts:13`. Local full `npm test`: 133 files, 1761 passed, 10 skipped. #410 is still a draft.
- Still open from the nits on #410: clock-skew, selftest, `prune` abandon check, `abandonedCheck()` name, `GLOSSARY.md` terms, ADR 0002 citing function names instead of `src/launch.cts` lines. Each needs the maintainer's call.
- **Slack:** the private channel `#mcp-teams` (`C0CV03ULFR6`) is the working channel. The Slack connector posts as the maintainer, so agent posts start with "Claude:". There is no Claude app user in the workspace, so an agent cannot read replies unless asked to check the channel.
- Cloud sessions can push only their assigned `claude/...` branch unless the maintainer says otherwise; #437 needed a one-off OK for `nit/410-unused-dirname`.

## Resume here (session of 2026-12-19, Mac, end: #410 wording and comment fixes done; ADR 0002 decision 3 reconfirmed; `FAST.joinTimeoutMs` stays 500 ms; nothing merged except docs)

This section supersedes the 2026-12-17 section below where they differ. `main` = `35f99fa` plus this docs PR; the last release is still **0.4.0** (extension **1.10.3**); nothing was released. Four drafts, none merged, all CI green on ubuntu and windows, Node 20 and 24, each with a fresh review without blockers:

| PR | Head | What |
|---|---|---|
| #409 | `9d43b94` | #304 launcher store |
| #410 | `f6ab827` | #304 updater, on top of #409 (ADR 0002 wording `1a2097d`, `53d0906`, `fab5cbe`; `abandonUpdate` comment `f7cf25f`, `f6ab827`; no code change in those) |
| #423 | `2af1acc` | #123 nativeHost flake: production `joinTimeoutMs` in the nativeHost harness |
| #426 | `54bbc46` | production `joinTimeoutMs` on five socket-joining test servers (`hubSocket`, `nativeHostVersion`) |

Issue **#432** (`needs-triage`) tracks the accepted 24 h foreign-marker limit. The merged docs PRs of the session are #419 to #422, #424, #425, #427 to #431, #433 and #434 and this one; the 11 merged `origin/docs/*` branches are deleted.

**Decided with the maintainer on 2026-12-19** (details in the sections below and in the ADR, not repeated here):
- ADR 0002 decision 3 is reconfirmed and written into the ADR on #410 (`docs/adr/0002-versioned-launcher.md`, intro and decision 3).
- `FAST.joinTimeoutMs` in `test/helpers/bridgeHarness.ts` stays at 500 ms. The five #426 options are the only exceptions. `hubSocket.test.ts:308`, the four `capabilities.test.ts:109` tests and the TCP `late` join (`nativeHostVersion.test.ts:153`) get an explicit option only if CI fails them. Measured: a harness-wide 3000 broke nothing, so widening stays possible with evidence.

**Open, for the maintainer** (never done unilaterally): merging #409, #410, #423 and #426 and the next release (ask first); the Windows PC check for #123; Hub PC `server.log` around 2026-12-15 (#384); the Chrome Web Store review; the `pairing.json` decision; triage of #432. Nothing in this work is verified on real Windows or WSL hardware.

**Open, for an agent** (each needs the maintainer's go-ahead):
- #304 left: rollback; one "what would my entry start now" function; setup moving the apps and the host to `launch.cjs` (the `feat!:`, 0.5.0).
- Nits on #410: the unused `dirname` import at `src/updater.ts:13` (real, older than these commits; `noUnusedLocals` is off); the clock-skew nit; the selftest and `prune` nits listed in the section below.
- **New flake, not fixed:** `test/integration/diagnose.test.ts:182` ("#156 ... client that sent no hello hit the auth timeout") failed once on ubuntu Node 24 with `expected 299 to be greater than or equal to 300` (a timer firing 1 ms early against `AUTH_MS` 300); passed on a rerun; run 50483546943. Test-only fix would be a small tolerance. No issue filed.

**Local state:** the main checkout is on `main`; no worktrees. Local branches `fix/123-nativehost-join-timeout` (#423) and `fix/123-socket-join-timeout` (#426) stay until those PRs are merged or closed; `chore/dependabot-16-vite` is not mine.

**Working pattern the maintainer repeats** (keep it): per task use the lightest safe runner: small mechanical work myself; reviews by a fresh read-only subagent (the reviewer is never the author); other file changes by a subagent with `isolation: "worktree"`; `/orchestration` only for long work (never needed so far). Never merge or remove an Orca worktree. Push as a fast-forward (`git push origin <sha>:refs/heads/<branch>`; a hook blocks force-push), watch `gh pr checks --watch`, post the review as an AI-written PR comment. Docs PRs: fresh worktree off `origin/main`, branch `docs/...`, CI, `gh pr merge --merge --match-head-commit <sha>`, then remove the worktree and branch (local and remote). Targeted vitest runs only; CI covers the full suite. Commits end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`; PR bodies end with the Claude Code attribution line. Keep #409 and #410 drafts. This repo uses git (no `.scn` folder). Any MCP server written or changed here must exit on stdin end, parent gone and SIGTERM/SIGINT/SIGHUP, each with a test; check for orphaned MCP processes before a full test run and ask before killing any.

**Suggested skills for the next agent:** `/tdd` (agree the seams first, red before green), `/diagnosing-bugs` (read-only diagnosis with a red-capable loop), `/code-review` (Standards and Spec, fresh reviewer), `/grilling` (one question at a time when the maintainer asks), `/domain-modeling` (ADR and `GLOSSARY.md` work). `/orchestration` only for long file-changing work the maintainer wants to watch in Orca.

## Resume here (session of 2026-12-17, Mac: #410 review fixes done, lock takeover fixed; #409 and #410 still drafts; Dependabot alert 16 fixed by #413)

`main` = `f18d5f8` (merge of #421, docs only; the last code change is `f77539e`, the merge of #413) plus docs; the last release is still **0.4.0** (extension **1.10.3**), nothing was released today. On 2026-12-19 the 11 merged `origin/docs/*` branches were deleted (none had an open PR; other merged remote branches such as `chore/dependabot-16-vite`, `feat/*`, `fix/*`, `test/*` and `pr318` were left). Other sections stay valid except where this one says otherwise; in particular the "not yet reviewed" for #410 below is out of date: both drafts were reviewed (comments on the PRs).

**#304, both still drafts, neither merged** (merging ships with the next release):
- **#409** at `9d43b94`: the test helper's `LAUNCH_BUDGET_MS` is now `TEAMS_MCP_LAUNCH_BUDGET_MS`; the PR body no longer says "stacked on #408" and has the load-loop result for `test/system/launcher.test.ts` (20 / 20 runs passed, 4 parallel x 5 rounds, Node 24). CI green.
- **#410** at `f6ab827` (it contains #409 `9d43b94`), Draft, CI green (ubuntu and windows, Node 20 and 24) on `e710015`, on `fda4db8` (comments only), on `d5c3d2b`, on `d08dbfd` (comment only) and on `4f744ab` (docs only; `9efc509`, docs only, failed once on Windows Node 24 in the unrelated `test/setup.test.ts` ".cmd shim" test, a 20 s timeout, and `4f744ab` passed all four), on `5b545aa` and on `87b38ff` (`7be657d` was pushed together with it, so CI ran on `87b38ff`) and on `8969455` (the selftest exit paths, see below) and on `fa70a53` (`docs/testing.md` only, see below), on `53d0906` on `fab5cbe` (ADR 0002 wording only, see the checklist below) on `f7cf25f` and on `f6ab827` (the `abandonUpdate` comment only, see the checklist below). The three should-fix items of the full review are fixed, test first:
  - `npm view` and `npm install` run with the store (`~/.mcp-teams`) as cwd, so a project `.npmrc` in the server's folder is not read.
  - A server that exits mid-check kills its npm and selftest and releases `update/lock`; on Windows a lock whose owner is dead is taken over at once. SIGKILL or a fatal crash still leaves npm running on macOS and Linux (lock stays 10 minutes).
  - `findNpmCli` now finds npm on a Homebrew install (the prefix copy). `/opt/homebrew` is covered only by a fake layout; this Mac's `node` is not from Homebrew.
  - Also fixed: a relative `TEAMS_MCP_HOME` no longer breaks the install (`--prefix` is absolute).
  - The two nits of the first re-review are fixed too: an abandoned install starts no selftest and renames nothing after the lock is released (`5fd681d`); `npm view` gets an explicit `--prefix <store>/versions`, so a store inside a project never reads that project's `.npmrc` (`6bb65c0`).
  - Later review rounds, each fixed test first with a fresh review of the fix: (1) the rename retry loop kept renaming after the session ended, now it stops (`3787c8c`); (2) `stageVersion` ran destructive steps before any abandon check, now it checks at the top and after each `removeTree` (`2c5c36c`); (3) `switchToAsync` could write the launcher and pointer after the lock was released, now a switch cut off by the session ending writes nothing and its check prunes and records nothing (`4d78722`). The reviews found no blockers. (4) `prune()` now checks for abandonment at the top of each loop iteration and before `renameSync`, `atomicWriteAsync` checks before every `rename` (retries included) and unlinks its temp file when abandoned, and `switchToAsync` runs `switched()` before the last check; `test/unit/abandonSwitch.test.ts` plus four new `abandon*.test.ts` files fail without each check (`af6e657`, CI green, fresh review: no blockers, no should-fix). (5) the test nits and the accepted `fs.rm` gap (`cd6c80b`, `fedf3c1`, `e710015`): the `abandonSwitch.test.ts` `atomicWriteAsync` test now calls `abandonUpdate()` (it failed alone with `-t` before), `abandonSwitchedMarks.test.ts` uses `basename(to) === "current"`, `removeTree` carries a comment documenting that `fs.rm` cannot be aborted (accepted: a failed install, not a bad one), and `abandonAfterFirstRemove` / `abandonAfterSecondRemove` cover the checks after each `removeTree`. Fresh review of `e710015`: no blockers, one should-fix: `abandonAfterSecondRemove` goes red only with the `src/updater.ts:277` and `:306` checks both removed. (6) `fda4db8` (comments only) adds a comment in that test saying so (defense in depth) and merges the two `removeTree` comments ("in practice a failed install, not a bad one"; "stageVersion checks right after"). Fresh review of `fda4db8`: no blockers, no should-fix; every claim in both comments was checked against the code, and by mutation the test stays green with only `:277` or only `:306` removed and goes red with both. (7) The `src/launch.cts` pid-namespace lock takeover is fixed, test first: `39b7226` (the lock text is `{pid, time, ns}`; `ns` is the platform plus the `/proc/self/ns/pid` link, else the host name; the "owner gone" early takeover on Windows applies only to a lock with our `ns`; a lock with a foreign or missing `ns` is broken only by age, 10 minutes) and `d5c3d2b` (a test through the real default `pidNamespace()`, red under two mutations; the ADR 0002 lock bullets). A fresh review of `39b7226` found no blockers; its three should-fix items are fixed in `d5c3d2b`. A fresh review of `d5c3d2b` (the new default-namespace test and the ADR lock bullets, comment on #410): no blockers; the test goes red under mutations of the per-call value, of dropping `ns` and of `ownerGone` always false; its three ADR should-fix items are fixed (item 8). One Windows Node 20 run of `39b7226` timed out in the unrelated `prune` test "timers still fire while a version is removed" and passed on rerun (load flake; if it recurs it needs its own look). (8) The three ADR 0002 lock-bullet should-fix items are fixed in `9efc509` (the "releases the lock" sentence is out of the Windows-only bullet, `lock.break` is described, the mtime fallback and the owner-gone rule are stated; docs only, so not red-first, every claim checked against `src/launch.cts`, `src/updater.ts`, `src/autoupdate.ts`, `src/index.ts`). A fresh review of `9efc509`: no blockers, two should-fix items ("a fatal error" is not an ending that skips the release, since the `uncaughtException` handler only logs; "kills its npm" is the npm process only), fixed with the cheap nits in `4f744ab` (docs only; checked by its author against the code and the reviewer's lines, no second fresh review). CI green on `4f744ab`. (9) The health markers (`starting`, `running`) were judged by `pidAlive` on pids that may come from another pid namespace (WSL and Windows on one home): `recordOk` and `clearBad` could delete a live foreign marker, `failedStarts` could count it as a failed start, and `liveStarts` (so `prune`) could let its version be removed. Fixed test first in `5b545aa` through `liveStarts`, `failedStarts`, `recordOk` and `clearBad` (seams agreed with the maintainer): marker content is `<time> <ns>` (the namespace of `pidNamespace()`), a marker of another namespace or of the old format counts as alive for 24 h (`FOREIGN_MARKER_MAX_AGE_MS`) and then as gone. A fresh review of `5b545aa` (14 mutations, every call site and writer red): no blockers, three should-fix items: a foreign process running over 24 h counts as gone (accepted by the maintainer, documented in ADR 0002, a heartbeat would close it), the 24 h bound was not pinned by tests and a namespace with spaces never matched itself (both fixed in `7be657d`, the latter red first). `87b38ff` (docs only) hedges an ADR clause about the native host that was not checked against the code. `7be657d` and `87b38ff` were checked by their author, not re-reviewed by a fresh reviewer.

**Windows flakes of 2026-12-18** (windows-latest; each passed on rerun or on the next commit; three distinct tests; the earlier flakes in this file, such as the subreaper test, stay):
- `prune` "timers still fire while a version is removed" (`test/unit/updater.test.ts`, Node 20, run on `39b7226`).
- `test/setup.test.ts` ".cmd shim", 20 s timeout (Node 24, run 50290684296 on `9efc509`).
- The #123 `nativeHost` test below (Node 20, run 50319259194).

**#123 `nativeHost` flake** (fixed in draft PR #423, `fix/123-nativehost-join-timeout`, head `2af1acc`: CI green on ubuntu and windows, Node 20 and 24, a fresh review found no blockers, comment on the PR; not merged). CI run 50319259194 (PR #421, docs only), job 155217451917, attempt 1, windows-latest Node 20: `test/system/nativeHost.test.ts` "#123: a server joins it on the hub socket and its calls are answered; it also holds a TCP port, for peers only" failed at line 98, `expect(old.role).toBe("peer")`, with `expected 'none' to be 'peer'`. It passed on `gh run rerun --failed`.
- Diagnosis (read-only): `none` means the server found no hub to be and no hub to join (`src/bridge.ts:864-871`, retry loop `:1116-1130`). The test builds `old` at line 97 with the harness FAST timings, `joinTimeoutMs: 500` (`test/helpers/bridgeHarness.ts:17`; production uses 3000, `src/bridge.ts:339`). `join()` arms a terminate timer over the whole connect, challenge, peer-hello and peer-welcome round trip (`src/bridge.ts:1836`); past 500 ms the join gives up, the role becomes `none`, and line 98 reads it at once. A race in the test setup, not a product bug.
- Not reproduced on Windows (no Windows machine). The mechanism was reproduced on macOS by forcing `joinTimeoutMs: 1` for `old` (exactly `expected 'none' to be 'peer'` at `:98:22`). Under CPU load the first server at line 90 failed 4 of 92 runs with `expected 'hub' to be 'peer'`, line 98 0 of 92. No other CI failure in the last 100 runs had this assertion.
- [x] Fix, in draft #423 (not merged), head `2af1acc` (second commit on top of `e2753cb` and `98b46a9`): the native-host test harness (`test/helpers/nativeHost.ts`, `server()`) gives every server it starts the production join timeout, `DEFAULT_BRIDGE_OPTIONS.joinTimeoutMs` (3 s), instead of the harness's 500 ms; a test can still override it through `extra`. It replaced the two explicit options of the first commit, so it covers the other tests of the file that wait for a join. Test-only; `src/` and `FAST` unchanged. CI green on ubuntu and windows, Node 20 and 24; a fresh review (not the author) found no blockers, comment on the PR. With a forced `joinTimeoutMs: 1` in `FAST` (scratch edit) the whole `nativeHost.test.ts` is 46 of 46 green. How many tests are red on the parent under that forced value varies with load (six in the first review, 7 of 46 in the author's run, 1 of 46 (#288) in the second reviewer's three runs): it races the connection time. The CI run reference was confirmed from attempt 1 (`gh run view 50319259194 --attempt 1 --log-failed`; attempt 2 passed). It narrows the race: a stall over 3 s would still flake. Not reproduced on Windows.
- [ ] Role-after-join diagnosis (read-only, `/diagnosing-bugs`; nothing changed): which tests outside the nativeHost harness assert a role right after a join under `FAST` `joinTimeoutMs` 500. Measured on a shared Mac at load 30 to 400 (not a quiet machine) with a probe in `join()`, 20 fresh runs per test, forced 1 ms, and under 12 and 48 CPU burners: **high** exposure: `test/integration/hubSocket.test.ts:384` (T6, a server joins the host on the socket first; socket join median 149 ms, max 504; 3 of 20 failed under 48 burners, 0 under 12) and `test/integration/nativeHostVersion.test.ts:136` (T7, the socket join; median 93 ms, max 464; 9 of 20 failed under 48 burners, 0 under 12); these join over the Unix socket or Windows named pipe (a token proof), the same kind of join as the failed nativeHost test. **Medium**: `hubSocket.test.ts:308` (T2, max 414 ms) and `test/integration/capabilities.test.ts:109` (`peerOf`, used by four tests: T8a and T8b medium, T8c and T8d low-medium; scripted hub in the same process, TCP). **Low**: `hubSocket.test.ts:298` (T1), `:330` (T3), `nativeHostVersion.test.ts:151` (the TCP `late` join, median 5 ms; not forced alone), and T4 (`hubSocket.test.ts` "an older TCP hub", `:333`, fails with vitest's 5 s timeout under 1 ms because its `until` allows 6 s; it also joins through `nudgeTcpHub`, `src/bridge.ts:1251`). **None**: `hubSocket.test.ts:286` and `:335` (no join). Under 12 burners (about one per core, closer to a CI runner) no test failed in 80 runs; the worst joins were 490 ms (T6) and 400 ms (T2). Heavy load (48 burners, far beyond a 4-vCPU runner) failed 33 of 200 runs. The last 300 CI runs have no failure of these tests (10 failed, none with `to be 'peer'`; the nativeHost failure is not among them). Windows is not verified (named-pipe cost, the proof, real core count). The T6 and T7 fix is draft PR #426 (`fix/123-socket-join-timeout`, head `54bbc46`; not merged): an explicit `joinTimeoutMs: DEFAULT_BRIDGE_OPTIONS.joinTimeoutMs` (3 s) on exactly the server that joins over the socket in `hubSocket.test.ts:384` (the option is at `:385`) and `nativeHostVersion.test.ts:136` (the option at `:137`); test-only, `src/`, `FAST`, the `server()` helper and the TCP `late` join (`nativeHostVersion.test.ts:153`) unchanged. Red first by a forced `joinTimeoutMs: 1` in `FAST` (scratch edit): each test alone red 5 of 5 on the unfixed base (`expected 'none' to be 'peer'`, `expected false to be true`); with the fix hubSocket is green 5 of 5, nativeHostVersion passes its fixed line and fails only at the untouched `late` join (`:153`; with `late` on its real 500 ms, 5 of 5 green). CI green on `2ca60f0` (ubuntu and windows, Node 20 and 24; `2ca60f0` only rewords two comments on top of `9a07708`). A fresh review (not the author) found no blockers: the diff is exactly the body's, `extra` wins in `server()`, `joinTimeoutMs` is only the timer in `join()` and `nudgeTcpHub`; it reproduced the red and green by mutation. Its findings: the comment "a thin window flakes under load" overstated the evidence, which is synthetic (failures only under 48 CPU burners, 0 of 20 under 12, no CI failure), so the comments now say "seen with 48 busy loops, not on CI"; the PR body's "none in the last 300 runs" was confirmed only for the last 100 runs (5 failed, none of these tests), the body says both; and **the diagnosis missed three more `hubSocket.test.ts` tests that join the host over the socket with 500 ms and look as exposed as T6**: `:408-409` ("when the host goes, its peers' calls fail with try again", `expect(s.hubIsHost).toBe(true)` right after the join), `:429-430` (#381, the server rejoins a new host; the same pattern, and a failed first join also flips `roles` to `hub`) and `:449-450` (#381, the wall clock steps back; `until(() => s.connected)`, so it would show as a timeout, not a role assertion). Those three are fixed in `54bbc46` (third commit on #426): the same explicit `joinTimeoutMs: DEFAULT_BRIDGE_OPTIONS.joinTimeoutMs` on each of the three servers, so #426 now covers five tests (`hubSocket.test.ts` :384, :408, :429, :449 and `nativeHostVersion.test.ts:136`); test-only. Each of the three is red alone under a forced `joinTimeoutMs: 1` in `FAST` (3 of 3 on the parent) and green 3 of 3 with the option. CI green on `54bbc46` (ubuntu and windows, Node 20 and 24). A second fresh review (not the author) found no blockers. It measured the TCP fallback after a closing host at 2.05 to 2.10 s for both 500 and 3000 ms (a join to a missing socket fails at once with ENOENT, so the join timer is not what ends it; the wait is `HOST_RETURN_MS`); only a host that accepts and never answers is slower (3.07 to 3.40 s at 3000, against the 4 s and 5 s `until` bounds; 0.6 s margin on the clock-step test), and no test produces that case. The PR title and body now describe five tests. Nit left: one long single-line comment in one of the three tests. The read-only measurement of `hubSocket.test.ts:308` and `capabilities.test.ts:109` (four `peerOf` tests; TCP joins to a scripted hub in the same process, median about 50 ms at baseline) is finished: **both are fine on 500 ms.** Failures appeared only at a load average of 500 to 770 on 12 cores (about 40 runnable threads per core): 3 of 250 runs; a noisier batch at load 700 to 1000 failed 11 of 250. With no burners (ambient load still 141 to 258) 0 of 250 failed, and the slowest join was 467 ms, 0.93 of 500 ms, so the margin is thin on this Mac. Every failure was the join timer (`expected 'none' to be 'peer'`); under a forced `joinTimeoutMs: 1` all five go red. If insurance is wanted, a per-test explicit option as in #426 is enough. **A harness-wide `FAST.joinTimeoutMs` of 3000 broke nothing:** a probe over all 58 integration files saw no join end by its timer (every failed join ended by a close); all 845 integration tests passed at 3000; the 19 files that use `FAST` joins passed at both settings with none more than 7% slower; the `nativeHost`, `extensionNative` and `oldHubHandover` system tests passed at both. The only downside: a join that really hangs would hold for 3 s and fail with a later `until` timeout instead of a role assertion, a worse message and not a new failure. Not verified: Windows (timer granularity, antivirus on loopback, `ws` speed) and a quiet machine (the 12-burner condition never held, other agents kept the box busy). Decided (maintainer, 2026-12-19): `FAST.joinTimeoutMs` in `test/helpers/bridgeHarness.ts` stays at 500 ms, and the five explicit production-timeout options from #426 are the only exceptions. `hubSocket.test.ts:308`, the four `capabilities.test.ts:109` tests and the TCP `late` join (`nativeHostVersion.test.ts:153`) stay at 500 ms with no explicit option; add one to a test only if CI fails it, with that failure as the evidence. Reasons: a hung join still fails fast with a readable role assertion, no CI failure of these tests in the last 100 runs, Windows not verified. Recorded here only (no ADR, no comment in `bridgeHarness.ts`); a widening to 3000 stays possible later, with evidence, since the measurement found nothing that relies on the short join.

**Cleanup state:** the main checkout is on `main` (`f18d5f8`); stale local branches and worktrees were deleted; the remote `docs/*` branches (about ten, merged) still exist on origin.

**Consequence of the lock fix:** a Windows build from before this change writes a lock without `ns`; a new build treats it as foreign, so such a lock waits up to 10 minutes (a bounded delay in the update check only). The protection works only once every build sharing the home has it: an old Windows build ignores `ns` and can still take a live lock written from WSL.

**Still open on #410** (comments of 2026-12-17 and 2026-12-18 on the PR):
- [x] nit: the `removeTree` comment (`src/updater.ts:462`) says "each removeTree"; the catch cleanup at :286 has no check after it (it rethrows right after), so "after the two removeTrees before the fill" would be exact: fixed in `d08dbfd` (comment only, not red-first).
- [ ] nits: `prune` has no abandon check after `renameSync` (health-mark removals, `removeTree(doomed)`; low risk); `switched()` may run after an abandon that lands between the pointer rename and the await (accepted); `abandonAfterSecondRemove` counts the second `.tmp` removal and fails loudly if `stageVersion` gains another (acceptable).
- [ ] Left from the review of `9efc509` (not fixed): Windows cannot catch SIGTERM; (the `abandonUpdate` doc comment (`src/updater.ts:63-65`) no longer lists "a fatal error": fixed on #410 in `f7cf25f`, comment only, it now names SIGKILL, TerminateProcess, a signal with no handler, a native crash and an out-of-memory kill, checked on Node 20 and 24 where an uncaught exception does run `exit` handlers while `process.abort()` and an unhandled SIGTERM do not; CI green, fresh review without blockers; a second comment-only commit on #410, `f6ab827`, dropped the parenthetical "An uncaught exception does run exit handlers", because this server's logging `uncaughtException` handler (`src/index.ts:56`) keeps the process running, so the sentence is true of Node but not of this server; CI green, fresh review without blockers) the owner-gone conditions are spread over three ADR bullets; the default-namespace test checks only `ns.length > 0` and on macOS covers only the host-name fallback, not the `/proc/self/ns/pid` branch.
- [ ] Health markers, left from the review of `5b545aa`: a foreign process (a WSL server, or the native host from Windows) that runs longer than 24 h counts as gone, so its marker can be removed and its version pruned (accepted, a heartbeat would close it; tracked in issue #432, label `needs-triage`, filed 2026-12-19); a foreign marker dated in the future (clock skew) stays alive until the clock passes it plus 24 h; a dead marker from a build that wrote plain-time markers lingers up to 24 h once after an upgrade; on macOS the namespace is the host name, so a changed host name makes a same-machine marker look foreign for up to 24 h (safe direction); `test/system/launcher.test.ts` was run by CI only.
- [ ] Not changed: `install --prefix` moves npm's global config path, so `view` and `install` now both read `<prefix>/etc/npmrc`; the user's global npm config is skipped.
- [ ] `/code-review` of #410 (2026-12-18; `87b38ff` against `origin/main` `f18d5f8`: 47 files, 36 commits, includes the unmerged #409; two read-only subagents; #410 stays Draft). No code blocker. Findings, none fixed yet:
  - [x] Breach of the maintainer's server-exit rule (MCP servers must exit when stdin ends, when the parent is gone, and on SIGTERM/SIGINT/SIGHUP, closing connections first with a hard-exit fallback, each with a test): the `selftest` branch in `src/index.ts` (`:94-102`) handles only stdin close (`process.stdin.on("close", () => process.exit(0))`), has no signal handler and no parent-gone watch, and `test/system/selftest.test.ts` tests only the stdin close. Fixed on #410 in `8969455`, test first (seams agreed with the maintainer): the selftest now uses `serverEnding` and `watchParent` like the normal start (signals close stdio and exit within 3 s; stdin close and parent gone exit 0); four tests in `test/system/selftest.test.ts`, each red on the unchanged code (the three signal tests expect the handled exit `{code: 0, signal: null}`, since Node's default action already ends the process; the parent-gone test holds stdin open through a FIFO so it cannot pass via stdin close); the signal and FIFO tests are skipped on Windows. A fresh review: no blockers, no should-fix (a selftest started by a running server watches its real parent, `runSelftest` strips the env; mutations of each wiring line went red; comment on #410); CI green on `8969455`.
  - [ ] Nits of that review (not changed): with `drain` hanging and stdin already closed the `unref()`'d backstop cannot keep the loop alive and the process leaves with code 13 instead of 0 (artificial); no default test reaches the hard-exit fallback of the selftest wiring itself (`test/unit/lifecycle.test.ts` covers `serverEnding`); the SIGTERM test has 0.5 s of slack over `SIGNAL_EXIT_MS`; `watchStdout` (#215) is not wired for the selftest; the signal tests inherit the runner's `npm_command`; Windows is untested (signals cannot be caught there, the FIFO test is skipped, parent-gone there rests on reading the code).
  - [x] Should-fix: `docs/testing.md` listed only `test/unit/abandon.test.ts`, but the diff adds 12 more `abandon*.test.ts` files; their isolation rule (the abandon flag is per process) lived only in test comments. Fixed on #410 in `fa70a53` (docs only, 14 lines): all 13 files with the checkpoint each covers, and the rule: `abandoned` in `src/updater.ts` is module-level and never cleared, so one test file covers one checkpoint (not one test per file: `abandonBeforeFill` and `abandonSwitch` hold two) and vitest must run each file in its own worker (`--no-isolate` or a shared-state pool would break them). Every claim was checked against `src/updater.ts`, `vitest.config.ts`, `package.json` and the files by the author, with no separate reviewer; 10 of the 13 file headers state the rule in a comment (not `abandon`, `abandonNpmGap`, `abandonSelftest`). CI green on `fa70a53`; note on #410.
  - [x] Spec: ADR 0002 decision 3 (a good start needs `notifications/initialized`, plus the 2026-07-28 no-initialize rule and the probe-only `forgetStart` rule) was reconfirmed by the maintainer on 2026-12-19 in a grilling session, see the checklist below. #410 and #409 still stay Draft until the maintainer says otherwise.
  - [ ] Spec: on macOS the pid namespace is `darwin:<hostname>`, so a changed host name can make a live marker look foreign; after 24 h it counts as gone and `prune` can remove its version. The ADR's accepted limit covers foreign processes over 24 h but does not say the maintainer's own platform can trigger it.
  - [ ] Scope beyond #304: the lock and marker namespace work and the abandon machinery (the ADR now covers them). The selftest never runs `launch.cjs` or the `server/discover` path. `prune` returns nothing when `previous` is null. Nothing starts `launch.cjs` until slice 5, so this slice is inert. The README config table lacks `autoUpdate` and `TEAMS_MCP_NO_UPDATE`.
  - [ ] Nits: `GLOSSARY.md` lacks pointer, health marker, pid namespace, selftest, prune, abandon; ADR 0002 decision 3 cites `src/launch.cts` line numbers that will rot (cite function names); `abandonedCheck()` throws, so the name misleads (`throwIfAbandoned`); the retry loops of `atomicWrite` / `atomicWriteAsync` and `switchTo` / `switchToAsync` are duplicated (a documented copy from mcp-newoutlook `91ddcfb`); the good-start tracking in `src/index.ts` (about 70 lines of module-level flags and monkey-patching of `transport.send` / `start`) is hard to test; the `START_PPID_ENV` re-export in `src/lifecycle.ts` is a middle man; the "Accepted (#304): fs.rm has no abort signal" comment (`src/updater.ts:458`) sits above `removeTree`, but it also describes what `stageVersion` does about it.
- [ ] Nits: the selftest never runs the new `launch.cjs`; an abandoned install can leave a `.tmp` for an older version that nothing removes; `prune` rebuilds the health layout that `launch.cts` owns; `docs/testing.md` is slightly incomplete; `test/helpers/fakeNpm.ts` `lingerMs` grandchild has no `windowsHide` and can poll forever; the one-test-per-file isolation relies on vitest file isolation; `autoupdate.ts:95` fires only for an injected `switchTo` (harmless).

**#304 left:** rollback; one "what would my entry start now" function; setup moving the apps and the host to `launch.cjs` (the `feat!:`, 0.5.0).

**Dependabot alert 16** (vite, critical, development scope) is fixed: #413 locked vite at 8.3.7 (rolldown 1.2.19), lockfile only, merged as `f77539e`. mcp-teams was never exposed: vite is only vitest's optional peer, nothing starts a vite dev server, and it is not in the published package.

**Waiting on the maintainer** (the checklist of the section below still stands):
- [ ] Windows PC check for #123 (`git pull`, `npm run build`, `setup`; Chrome and Edge start the host, `get_version` shows `native`, the permission warning appears).
- [ ] Hub PC `server.log` around 2026-12-15 11:00-12:00 UTC and which browser ran the extension (#384).
- [ ] The Chrome Web Store review result.
- [ ] `pairing.json` for sideloaded copies: keep (current) or retire.
- [ ] May setup move this Mac's Claude entries to `launch.cjs` for 0.5.0? (So far: answer **n**.)
- [x] Confirm the rewrite of ADR 0002 decision 3: done on 2026-12-19. Confirmed: a good start needs `notifications/initialized` (a probe-only session counts neither way); health markers hold `<time> <ns>`, with plain-time markers from older builds counting as foreign for 24 h and mixed builds protected only once every build has the change; the 24 h foreign-marker limit stays accepted, with no heartbeat; a lock written under an old host name is foreign too, and only age breaks it (up to 10 min), a delay that exists on Windows only (on macOS and Linux only age breaks any lock; on Linux the host name is not used while `/proc/self/ns/pid` is readable). Written into the ADR on #410 in `1a2097d`, `53d0906` and `fab5cbe` (wording only, no code change). CI green on `fab5cbe` (ubuntu and windows, Node 20 and 24); fresh reviews (not the author) of each wording commit found no blockers, and the should-fix items they found (the lock delay is Windows only; say the host name is unused on Linux while `/proc` is readable) are applied. The 24 h limit stays in the ADR as accepted; an issue for it is not filed (maintainer's call).
- [x] The macOS host-name wording: confirmed on 2026-12-19 and written into ADR 0002 decision 3 on #410 (a changed host name can make a same-machine marker look foreign for up to 24 h, the safe direction; the old-host-name lock delay is Windows only, on macOS and Linux only age breaks any lock).

## Resume here (session of 2026-12-16, Mac, later: #399 and #397 closed; 0.4.0 released and verified on the Mac; #123's Windows check open; #304 in drafts)

`main` = `351a515` (`chore(release): v0.4.0`) plus docs. The last release is **0.4.0** with extension **1.10.3**. This section supersedes the "Next" list of the section below.

**Closed:** #399 (flake loop run 49854547652 on `22fa78a`: 50 / 50 on Node 20 and 24) and #397 (duplicate of #399).

**#408 merged as `92de946`** (#123 PR 5: `nativeHost` on by default, `"nativeHost": false` opts out; the host switches to a new build by itself) and **0.4.0 released before the Windows check**, on the maintainer's instruction. **#123 stays open** for that check; its comments list the review leftovers.

**Mac:** `npm i -g mcp-teams@0.4.0 --prefer-online` (build `35a9b42360b8`). The running 0.3.127 host has no switch code and did not hand over; `reload_extension` restarted it. After that `get_version` showed server and hub 0.4.0, `transport: "native"`, host registered for Chrome and Edge, chat session captured; `hub.log` had `pid=464 host version=0.4.0 role=serving`. The first `get_version` before the reload timed out, and the server's status call to the old host was aborted after 60 s (cause not found). The version switch itself can first be seen live at the next release.

**#384** (Hub PC, bridge waiting for extension): cause not known; waiting on the Hub PC's logs. Now `ready-for-human`.

**#304** (versioned launcher, 0.5.0), five slices, both drafts, neither merged (merged slices would ship with the next release):
- **#409** (slice 1: store, `current` pointer, `launch.cjs` start path), base `main`, reviewed, its two should-fix items fixed.
- **#410** (slice 2: updater, autoupdate, selftest), stacked on #409, not yet reviewed. Its builder reports a launcher test race in slice 1's test (unconfirmed; see the PR).
- Left: rollback; one "what would my entry start now" function; setup moving the apps and the host to `launch.cjs` (the `feat!:`). Outlook source pinned at `91ddcfb`.

**Waiting on the maintainer:**
- [ ] Windows PC: `git pull`, `npm run build`, `setup`; Chrome and Edge start the host, `get_version` shows `native`, the permission warning appears (#123).
- [ ] Hub PC `server.log` around 2026-12-15 11:00–12:00 UTC and which browser ran the extension; then update it (#384).
- [ ] The Chrome Web Store review result.
- [ ] `pairing.json` for sideloaded copies: keep (current) or retire.
- [ ] May setup move this Mac's Claude entries to `launch.cjs` for 0.5.0? (So far: answer **n**.)

## Resume here (session of 2026-12-16, Mac: #405 and #398 merged; the flake loop passed the subreaper test, the npm exec test failed; #399 open)

`main` = `22fa78a` (Merge #406) plus docs. The last release is still **0.3.127** with extension **1.10.3**. This section updates the "Next" list of the section below.

**Merged:** #405 (the manual `flake-loop.yml` workflow) as `004496a`, and #398 (docs) as `f41dd4d`.

**Flake loop** on `main` (`004496a`), run 49731907321, 50 runs per leg under CPU load:

| | Node 20 | Node 24 |
|---|---|---|
| subreaper test (#399) | 50 / 50 passed | 50 / 50 passed |
| "is gone within 5 s once the AI app above npm exec is killed" | 26 / 50 failed | 5 / 50 failed |

So **#399 stays open**. The npm exec test did not wait for the server's ancestor start value before the kill (likely the same test race as the one #403 fixed, not proven by debug lines).

**#406 merged as `22fa78a`** (Part of #399): that test now sets the debug flag and waits for `ancestor-start` before the kill, within the same 5 s budget.

**Next:** run the loop again on `main` (`gh workflow run flake-loop.yml --ref main -f runs=50`). The result goes on #399; check the issue for it before doing anything here.

## Resume here (session of 2026-12-15, Mac, end: #403 merged; the subreaper flake is a test race, not the poll's timing; #399 open until ubuntu runs stay green)

`main` = `f87bfe4` (Merge #403) plus docs. The last release is still **0.3.127** with extension **1.10.3**. #403 adds an opt-in debug flag and a test change; the flag is off by default, so nothing needs releasing on its own. This section **corrects the section below it** ("later: #401 merged"), whose suspect (the ancestor poll's timing) and "Next" list are superseded.

**#403 merged as `f87bfe4`** (Part of #399): with `TEAMS_MCP_DEBUG_ANCESTOR=1` the ancestor poll writes `ancestor-start`, `ancestor-look` (look result, start, failures, next wait in `ms=`) and `ancestor-fire` lines to `server.log`; with the flag unset behaviour and log output are unchanged. The Linux subreaper test sets the flag. A fresh review found no blockers; its main point was applied: the debug write now runs after the next timer is armed, and a throwing sink is ignored (a unit test covers it; it fails without the guard). It is documented in `docs/testing.md`.

**The subreaper test failed a third time**, in #403's own first CI run (run 49634885333, attempt 1, ubuntu / **Node 20**, **5209 ms** against 5 s), and this time the debug lines said why: `ancestor-start start=4626` at the start, then `ancestor-look look=4626 start=4626 failures=0 ms=1500` every 1.5 s, never firing. **4626 was the helper (the subreaper), the client was 4627.** The test had killed the client before the server's startup grandparent lookup finished, so the server's start value was the subreaper itself, which the poll cannot tell from "still under the app". That is the **accepted gap** from #387 and #391, hit as a **test race**; the poll ran every 1.5 s and was never late. So it is **not** the ancestor poll's timing. The two earlier failures (Node 20, 5296 ms, run 49580299276; Node 24, 5324 ms, run 49626027069) had no debug lines, so they are probably the same race but that is not proven.

**The fix** (in #403, `test/system/sessionGone.test.ts`): before `t0` and the kill, the test waits (up to 5 s, through `untilWithContext`) for `ancestor-start .*start=<client pid>` in `server.log`. The 5 s budget, the assertions and the skip conditions are unchanged. #403's rerun after the fix was green on all four test legs and the gate.

**#399** stays **open** (`ready-for-agent`, `bug`) until ubuntu runs stay green. The check that settles it is a loop run of `test/system/sessionGone.test.ts` on ubuntu Node 20 and 24 under CPU load; see the next section if a workflow for it is already merged.

**Next:**
1. Run the loop (50 runs, Node 20 and 24, with load) once and record the pass count on #399; close #399 if it is clean, otherwise read the failure dumps (the `ancestor-*` lines now say what the poll saw).
2. **Waiting on the maintainer:** the Chrome Web Store review result; whether `nativeHost` should be on for the Windows PC; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Mac, later: #401 merged; the subreaper test flaked again on Node 24; #399 ready-for-agent)

**Superseded** by the section above: the suspect named here (the ancestor poll's timing) was wrong; the flake is a test race, and its "Next" list is done.

`main` = `383f72f` (Merge #401) plus docs. The last release is still **0.3.127** with extension **1.10.3**. #401 is test-only, so nothing is unreleased that matters. This section adds to the Mac section below it; nothing in that one is superseded except its "Next" item 1 (#399 is now triaged).

**#401 merged as `383f72f`** (Part of #399): on a timeout the Linux subreaper test in `test/system/sessionGone.test.ts` also reports the helper's stdout and stderr and the wrapper's ppid from `/proc/<wrapper>/stat` at the kill and at the timeout (`test/helpers/procPpid.ts`, unit test `test/unit/procPpid.test.ts`). No change under `src/`, no change to the 5 s budget or the assertions. The test skips on the Mac, so only ubuntu CI exercises it.

**The subreaper test flaked a second time**, in #401's own CI (run 49626027069, attempt 1, ubuntu / Node 24, job 152833925556): `timed out waiting for the server under the subreaped npm exec to exit`, **5324 ms** against 5 s; the rerun of the failed jobs passed and #401 was merged on it. The first failure was Node 20, 5296 ms (run 49580299276 attempt 1, in #395). **What the new diagnostics showed:** the helper printed only `helper=4610 client=4611` (no prctl failure, no early death); the wrapper's ppid was 4611 (the client) at the kill and 4610 (the helper) at the timeout; the server was still alive per `ps`; `server.log` had only `start` and `role=hub via=tcp`. So the wrapper was adopted by the helper and the server did not stop within 5 s: **the ancestor poll's timing is the suspect**, not the helper or the reparenting. Both failures overran by about 0.3 s.

**#399** is open, labelled `ready-for-agent` (it keeps `bug`), with a triage comment and a comment with the second failure.

**Next:**
1. A debug line from the ancestor poll in `src/lifecycle.ts` (start value, each lookup result, next delay) written to `server.log` only behind an env flag, with the subreaper test setting the flag so its timeout dump shows it; test first; do not widen the 5 s budget. See the update below if a PR for it is already open.
2. A ubuntu loop run of the subreaper test (for example 50 runs, ideally under CPU load) to tell a flake from a real miss, then decide whether `src/lifecycle.ts` needs a change. Two failures in a handful of CI runs is enough to treat it as a real but rare miss; it can fail a release, because `version.yml` runs `npm test` before it bumps (a rerun is safe).
3. **Waiting on the maintainer:** the Chrome Web Store review result; whether `nativeHost` should be on for the Windows PC; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Mac, end: Mac on 0.3.127; #381's live check passed; #387, #391 and #381 closed; #399 filed)

`main` = `5a4203f` (Merge #395) plus docs. The last release is **0.3.127** with extension **1.10.3**. Nothing is merged and unreleased except docs. No code PR is open. This section supersedes the "Next" list of the section below.

**Mac is on 0.3.127:** `npm i -g mcp-teams@0.3.127 --prefer-online`; `/usr/local/lib/node_modules/mcp-teams/dist/build.json` says 0.3.127 (build `df33f71f79b7`). The manager did not log `launch target changed name=teams`; it stopped the idle server (`idleMs=120000`) and the next connect started 0.3.127. `get_version`: server 0.3.127, extension 1.10.3, `restartNeeded: false`, `transport: "native"`, native host registered for Chrome and Edge.

**#381's live check passed (with `"nativeHost": true`):** after `reload_extension`, `get_version` showed `transport: "native"`; `~/.mcp-teams/server.log` has no `role=hub via=tcp` line around the reload (the last is from 2026-12-13; the lines around it say `via=socket`); the extension was back in about **0.6 s** (`count=0` at 19:07:10.275, `count=1 transport=native` at 19:07:10.904), against about 5 s before. The old 0.3.126 hub then closed (`hub-closed code=1006`) and the server rejoined as `role=peer via=socket hub=0.3.127`. #381 is closed with this result.

**#395 was merged as `5a4203f`** (2026-12-15 16:25:54Z; the ancestor poll backs off after 3 failed lookups, up to 30 s, and resets on success). A fresh post-merge review found no blockers; nits only (a zero or negative `ancestorFailuresBeforeBackoff` doubles the wait after every success; `ancestorMaxMs` below the base interval is not clamped; no test for `stop()` during an in-flight lookup).

**Closed:** **#387** (fixed by #388, #390, #393, #395), **#391** (fixed by #393) and **#381**. The accepted gap, written on both: a start value learned after the app already died is the subreaper (or PID 1) itself, so that orphan is not noticed; the other watchers (stdin EOF, ppid change, parent gone) still apply.

**New issue #399 (`needs-triage`):** the Linux subreaper system test failed once on ubuntu Node 20 in #395's CI (attempt 1 of run 49580299276, 5296 ms against 5 s; the rerun passed). The dump showed the wrapper adopted by the helper and the server still alive. Suggested: log the helper's output, the wrapper's ppid at the kill and at the timeout, and a debug line from the ancestor poll, then loop the test on ubuntu.

**Left over:** `.claude/worktrees/agent-a9029951688bab2d0` (an empty `.omc` folder, not a registered worktree) is still there for the maintainer to delete. The ruleset "Protect main" still requires the gate `test`.

**Next:**
1. Triage **#399** (diagnostics first; do not widen the 5 s budget).
2. **Waiting on the maintainer:** the Chrome Web Store review result; whether `nativeHost` should be on for the Windows PC (setup would write the manifest and `mcp-teams-hub.bat` in `%LOCALAPPDATA%\mcp-teams` and the `HKCU` keys for Chrome and Edge); the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Windows PC, after the release: #395 and #396 merged; the subreaper test flaked once, #397; Mac update to do)

**Note added at merge (2026-12-16):** this section was written before the two Mac sections that closed #381 and worked on #399, and is placed in that order. #397, filed here, is the same flake as #399; the sections above supersede its diagnosis and the "Next" list here.

`main` = `5a4203f` (Merge #395). The last release is still **0.3.127** (`5027ed6`, tag `v0.3.127`) with extension **1.10.3**. **Unreleased on `main`:** **#395** (the #387 ancestor poll backoff, a change to `src/lifecycle.ts`) and docs. A `version.yml` run with `level=auto` would cut **0.3.128**: there is no `feat:` or breaking commit since `v0.3.127`, and nothing under `extension/` has changed since `ext-v1.10.3`, so the extension would stay 1.10.3 with no `ext-v` tag. It has **not** been run, and needs the maintainer's OK. This PC runs the 0.3.127 build (`dist/build.json` build `df33f71f79b7`), built before #395; nothing was built or installed after the merges.

**Merged:**
- **#396 (`4980576`):** the previous handoff section.
- **#395 (`5a4203f`), Part of #387:** when the ancestor poll's lookup never succeeds it no longer spawns `ps` every 1.5 s forever. After 3 consecutive failed lookups (null or rejected) each further failure doubles the wait, up to 30 s (`ancestorFailuresBeforeBackoff` 3, `ancestorMaxMs` 30_000), and the first success resets it to 1.5 s; the poll is a recursive `setTimeout`. A fresh review found no blockers, and 4 of its 6 new fake-timer tests fail without the change. Full suite on Windows: 1496 passed, 34 skipped.
  - **CI history:** head `15e42a5`. The first run was red on `npm test (ubuntu-latest, Node 20)`: the Linux subreaper system test from #393 timed out at **5296 ms** (budget 5 s; run 49580299276, job 152669524485). Rerunning the failed job passed it in **1818 ms**, and every check, including the gate `test`, was green, so it was merged on green with `--match-head-commit`.

**The flake, diagnosed (leaning flake; filed as #397):** in the failed log the Python subreaper helper, npm exec (adopted by it) and the server were all alive, the killed client was gone, and `server.log` had only `start` and `role=hub`, so the server never fired. The runner was not slow (the other `sessionGone` tests took 192 to 1740 ms, as elsewhere). npm exec was alive, so no lookup returned null, and the backoff needs 3 consecutive nulls (at least 4.5 s), so **#395 is not involved**. The likely cause, not proven: the kill happened (0.1 to 0.3 s after server start) before the startup parent lookup finished, so the poll's start value was the subreaper itself and nothing ever differed from it. That is the accepted "start value learned after the app already died" case, shared by the old and new code. Evidence for a flake: the old code passed this test on six other ubuntu runs (1.7 to 1.8 s), and #395's own rerun and Node 24 leg passed (1818 and 1822 ms). It could not be reproduced locally (WSL has only the docker-desktop distro, no node or python3; Docker is down). **#397** (`needs-triage`, `bug`) proposes logging the poll's start value and when it was learned in `server.log`, making the test wait until the server has learned it before killing the client, and rerunning ubuntu Node 20 about 10 times on `main` to see if it recurs.

**Issues (all open, none closed by a merge):**
- **#387:** #388, #390 and #395 are Part of it. Only the accepted start-value gap is left, which #397 now tracks. Decide: close it, or keep it. A comment on it says so.
- **#391:** its fix is released in 0.3.127. Left: the helper-dies-early edge case and the missing red run of the system test (nits). Decide: close or keep.
- **#397:** the subreaper test flake, above.

**Housekeeping:** `.claude/worktrees/agent-a9029951688bab2d0` (an empty `.omc` folder, not a registered worktree) is still there for the maintainer to delete. The worktrees and branches of #395 were removed, locally and on origin. The ruleset "Protect main" still requires the gate `test`.

**Next:**
1. **Update the Mac to 0.3.127:** `npm i -g mcp-teams@0.3.127 --prefer-online` (check `/usr/local/lib/node_modules/mcp-teams/dist/build.json` says 0.3.127), look for `launch target changed name=teams` in `~/.mcp-local-manager/manager.log`, then `get_version`.
2. **#381's live check on the Mac** (`"nativeHost": true`): `reload_extension`, then `get_version` at once. Expect `transport: "native"` and the extension connected, with no `role=hub via=tcp` line in `server.log` between the two. Record the result on #381 and close it if it holds.
3. **Release 0.3.128** (carries #395) only when the maintainer says so: `gh workflow run version.yml --ref main -f level=auto`; then update this PC with `git pull`, `npm run build`, and check `get_version`.
4. **Triage #387, #391 and #397;** to settle #397, rerun ubuntu Node 20 about 10 times on `main`.
5. **Waiting on the maintainer:** the store review result; whether `nativeHost` should be on for this PC; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Windows PC, very end: 0.3.127 released; #395 open; Mac update and #381's live check to do)

`main` = `5027ed6` (`chore(release): v0.3.127`, after Merge #394 at `7d7a1e8`). The last release is **0.3.127** with extension **1.10.3** (no `ext-v` tag was made). Nothing is merged and unreleased except docs. One PR is open: **#395** (below). This section supersedes the three "0.3.127 not released" sections below it (each now has a **Superseded** note). **Update:** #395 merged afterwards as `5a4203f`; see the "after the release" section above.

**Released:** `version.yml` run **49578896426** (`level=auto`, from `main` at `7d7a1e8`) was green in every step, including `npm test`, the bump, the commit and tag, the build and the publish. It pushed **`5027ed6` `chore(release): v0.3.127`** (only `package.json` and `package-lock.json` changed) and the tag **`v0.3.127`**; there is no new `ext-v` tag, and `extension/manifest.json` still says 1.10.3. `npm view mcp-teams dist-tags.latest --prefer-online` shows **0.3.127**. It carries #385 (the #381 native-host wait), #388 (the #234 ancestor poll every 1.5 s and the `/proc` parent lookup), #390 (the #387 startup-null ancestor poll) and #393 (the #391 subreaper fix). The release was run only after #394 merged, because the workflow pushes to `main` and a moved `main` makes its push fail.

**Merged since the section below:** **#394 (`7d7a1e8`)**, the previous handoff section, whose "not released" lines are superseded by this one.

**This PC (Windows) is on 0.3.127:** `git pull` to `5027ed6`, `npm run build` (`dist/build.json` 0.3.127, build `df33f71f79b7`). The manager restarted `teams` by itself 25 s after the build (`launch target changed`; the old 0.3.126 server pid 40792 stopped, the new one is pid **51424**, `start v=0.3.127`), so no manual restart was needed. After `reload_extension`, `get_version` shows server 0.3.127, extension 1.10.3 and `restartNeeded: false`, with `transport: "websocket"` (`"nativeHost"` is not set in this PC's `config.json`). No server on an older version is left; the two `launch.cjs connect teams` wrappers (pids 5712 and 13384) are not servers.

**Open PR:** **#395** (`fix/387-ancestor-poll-backoff`, Part of #387, not merged): when the ancestor poll's lookup never succeeds, it no longer spawns `ps` every 1.5 s forever. After 3 consecutive failed lookups (null or rejected) each further failure doubles the wait, up to a 30 s ceiling (`ancestorFailuresBeforeBackoff` 3, `ancestorMaxMs` 30_000), and the first success resets to 1_500 ms; with the defaults a never-succeeding poll makes about 15 lookups in 5 minutes instead of 200. The poll is now a recursive `setTimeout`. A fresh review and green CI come before the merge. Full suite on Windows: 1496 passed, 34 skipped; 4 of its 6 new tests fail on the old code. Issue **#387** stays open (the PRs say "Part of"); after #395 the only thing left on it is the accepted start-value-learned-after-the-app-died gap. Issue **#391** (the subreaper gap) has its fix released; what is left on it is the helper-dies-early edge case of the system test and the missing red run, both nits.

**Left over:** `.claude/worktrees/agent-a9029951688bab2d0` (an empty `.omc` folder, not a registered worktree) is still there for the maintainer to delete. The ruleset "Protect main" still requires the gate `test`; CI runs, and every merge was made only on green with `--match-head-commit`.

**Next:**
1. **Update the Mac to 0.3.127:** `npm i -g mcp-teams@0.3.127 --prefer-online` (not `@latest`; check `/usr/local/lib/node_modules/mcp-teams/dist/build.json` says 0.3.127), then look for `launch target changed name=teams` in `~/.mcp-local-manager/manager.log` and run `get_version`.
2. **#381's live check on the Mac**, with `"nativeHost": true` on: `reload_extension`, then `get_version` at once. Expect `transport: "native"` and the extension connected, with no `role=hub via=tcp` line in `server.log` between the two (the old behaviour was about 5 s with no extension). Record the result on #381 and close it if it holds.
3. **#395:** fresh `code-review`, green CI, merge; then triage #387 and #391.
4. **Waiting on the maintainer:** the store review result; whether `nativeHost` should be on for this PC (setup would then write the manifest and `mcp-teams-hub.bat` in `%LOCALAPPDATA%\mcp-teams` and the `HKCU` keys for Chrome and Edge); the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Windows PC, close: #392 and #393 merged; #387 and #391 open for triage; 0.3.127 not released)

`main` = `1335b2b` (Merge #393). The last release is still **0.3.126** with extension **1.10.3**. Unreleased on `main`: **#385** (the #381 native-host wait), **#388** (the #234 ancestor poll every 1.5 s and the `/proc` parent lookup), **#390** (the #387 startup-null ancestor poll) and **#393** (the #391 subreaper fix), plus docs. A `version.yml` run with `level=auto` would cut **0.3.127**: 32 commits (22 without merge commits) since `v0.3.126`, none with a `feat:` or breaking marker (`type!:` or a `BREAKING CHANGE:` footer), and no change under `extension/` since `ext-v1.10.3`, so the extension stays **1.10.3** and gets no new tag. It has **not** been run, and needs the maintainer's OK. At the close the local `main` matches `origin/main`, no PR is open and the only worktree is the main checkout. **Superseded:** 0.3.127 was released later the same day (`5027ed6`, tag `v0.3.127`, extension stays 1.10.3); see the newest section above.

**Merged since the section below:**
- **#392 (`200d6c6`):** the previous handoff section.
- **#393 (`1335b2b`), Part of #391:** the ancestor poll now fires when the wrapper's parent changes from its start value to any other value (`now !== start`), not only to 1, so an `npm exec` wrapper adopted by a subreaper (`systemd --user`, a container init that isn't PID 1, or 0 from a PID namespace) is noticed. A start value of 1 or less still arms nothing, a null is ignored, and it fires once. The same lines and comments in `src/lifecycle.ts`, and the #234 paragraph of `docs/testing.md`, were updated.
  - **Tests:** six fake-timer tests in `test/unit/lifecycle.test.ts`; without the change exactly two fail (777 to 555 and 777 to 0, `onGone` never called), and the other four guard against firing too much. A Linux-only system test in `test/system/sessionGone.test.ts` makes a Python helper a child subreaper (`prctl(36)`) and runs the existing client chain under it. **It ran, and passed, on ubuntu Node 20 (1823 ms) and Node 24 (1732 ms)**, so `prctl` works on the GitHub runners; it is skipped on Windows and macOS, and skips with a message when python3 or `prctl` is missing. Full suite on Windows: 1490 passed, 34 skipped.
  - **Review (fresh, not the author):** merge, no blockers. CI was green on all four legs and the gate `test`.
  - **Left over (nits):** on macOS the poll costs one `ps` spawn every 1.5 s for the whole life of a server whose lookup never succeeds, with no retry cap; a start value learned after the app already died is the subreaper itself, so that orphan is missed; in the system test, a helper that dies after the client starts but before its first output line leaves the client alive for up to 40 s, and a `prctl` failure inside the real helper shows as a generic 15 s timeout; `libc.prctl` has no `argtypes` (fine for small ints); the system test had no red run against the old code (it would fail there, since it asserts an adopter above 1).

**Stale lines:** the older sections below said #391 was "open" and that its fix was "started". Three lines now carry an **Update** note pointing here (the `#391` bullet in the "end" section and the "subreaper gap" and "Started at the close" paragraphs in the "later" section). The text in `docs/HANDOFF.md` is the same file as `docs/handoff.md`.

**Issues (both `needs-triage`, open; the PRs said "Part of", so nothing closed):**
- **#387:** #388 and #390 are Part of it. What is left to decide: close it, or keep it for the macOS polling cost (a retry cap, or a backoff when the lookup keeps failing). The already-dead-at-startup case is accepted.
- **#391:** #393 is Part of it, and the fix is on `main`. What is left to decide: close it, or keep it for the helper-dies-early edge case and the missing red run of the system test.

**Housekeeping:** `.claude/worktrees/agent-a9029951688bab2d0` (an empty `.omc` folder, not a registered worktree) is still there for the maintainer to delete. The ruleset "Protect main" still requires the gate `test`. GitHub CI has been running all session, and every merge was made only on green with `--match-head-commit`. One agent launch was refused because a worktree entry could not be verified; the empty entry it left was removed.

**Next:**
1. **Release 0.3.127** when the maintainer says so: `gh workflow run version.yml --ref main -f level=auto`, then `gh run watch`; wait until `npm view mcp-teams dist-tags.latest` shows 0.3.127. On the Mac: `npm i -g mcp-teams@0.3.127 --prefer-online`, check `/usr/local/lib/node_modules/mcp-teams/dist/build.json`, `manager.log` for `launch target changed name=teams`, then `get_version`. On this PC: `git pull`, `npm run build` (`dist/build.json` 0.3.127), restart the teams server, `reload_extension`, `get_version` (expect server 0.3.127, extension 1.10.3, `restartNeeded: false`).
2. **#381's live check on the Mac** after that release: `reload_extension`, then `get_version` at once; expect `transport: "native"` and no `role=hub via=tcp` line in `server.log` in between.
3. **Triage #387 and #391** as above.
4. **Waiting on the maintainer:** the store review result; whether `nativeHost` should be on for this PC; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Windows PC, end: #389 and #390 merged; #391 filed; 0.3.127 not released)

`main` = `34db057` (Merge #390). The last release is still **0.3.126** with extension **1.10.3**. Unreleased on `main`: **#385** (the #381 native-host wait), **#388** (the #234 ancestor poll every 1.5 s and the `/proc` parent lookup) and **#390** (the #387 startup-null ancestor poll), plus docs. A `version.yml` run with `level=auto` would cut **0.3.127**: since `v0.3.126` there is no `feat:` and no breaking change, and nothing under `extension/` changed since `ext-v1.10.3`, so the extension stays 1.10.3 and gets no new tag. It has **not** been run, and needs the maintainer's OK. At the close the local `main` matches `origin/main`, and the only worktree is the main checkout, apart from the one named below. **Superseded:** 0.3.127 was released later the same day (`5027ed6`, tag `v0.3.127`, extension stays 1.10.3); see the newest section above.

**Merged since the section below:**
- **#389 (`0f453a2`):** the previous handoff section.
- **#390 (`34db057`), Part of #387:** under npx the ancestor poll is now always armed, and its start value is the startup grandparent lookup or, when that found nothing, the first later lookup that succeeds. A start value of 1 or less never fires (a start value the poll learned itself clears its interval). A later 1 after a value above 1 fires `onGone`, as before; a null is ignored; a rejected startup promise is treated as null. The stale `ps` wording is fixed in `docs/testing.md` (line 12) and `test/integration/lifecycle.test.ts` (line 2), and the baseline rule is in the #234 paragraph of `docs/testing.md`.
  - **Tests:** a fake-timer test in `test/unit/lifecycle.test.ts` (startup lookup null, a later lookup 777, then 1 after the orphaning, `onGone` within 5 s) fails without the change; two guards (null forever never fires and leaves no timer after `stop()`; a first lookup of 1 is a baseline and doesn't fire). Full suite on Windows: 1484 passed, 33 skipped.
  - **Review (fresh, not the author):** merge, no blockers. CI was green on all four legs and the gate `test`.
  - **Known cost and gaps (nits):** a server whose lookup never succeeds now polls for its whole life; on macOS under npx that is one `ps` spawn (2 s timeout) every 1.5 s, with no backoff or cap (Linux reads `/proc`, Windows returns null at once). If the AI app is already dead before the first lookup succeeds, that orphaned state becomes the start value and is not noticed (a retry would not catch it either).

**Issues:**
- **#391** (`needs-triage`, `bug`, open): the subreaper gap. The ancestor poll fires only when the wrapper's parent becomes exactly 1, so an `npm exec` wrapper orphaned to a subreaper (`systemd --user`, a container init that isn't PID 1, a PID namespace parent shown as 0) is never seen. Likely hit on a Linux desktop with `systemd --user`, WSL2 with systemd, and containers with an intermediate subreaper; probably not macOS. This is reasoned from the code, not reproduced (no Linux machine here). The proposed fix is to fire on any change from the start value (`now !== null && now !== baseline`), after #390 because both change the same lines; its test plan has fake-timer unit tests and a Linux-only system test with a `PR_SET_CHILD_SUBREAPER` helper (the `prctl` call is an untested assumption). **A fix was started at the close** (branch `fix/391-ancestor-poll-subreaper`, test-first, "Part of #391"); check `gh pr list` for its PR and `git worktree list` before starting, since this section doesn't say whether it finished. **Update (end of day):** the fix is merged as #393 (`1335b2b`); see the newest section above.
- **#387** (`needs-triage`, open): #388 and #390 are Part of it and don't close it. What is left is the macOS polling cost above (a retry cap would be easy) and the already-dead-at-startup case, which is accepted; the maintainer can close it.

**Housekeeping:** `.claude/worktrees/agent-a9029951688bab2d0` (an empty `.omc` folder, not a registered worktree) is still there for the maintainer to delete. The ruleset "Protect main" still requires the gate `test`; CI runs again, and every merge this session was made only on green with `--match-head-commit`.

**Next:**
1. **#391's PR:** a fresh `code-review`, green CI, then merge. The Linux system test runs only on ubuntu CI.
2. **Release 0.3.127** when the maintainer says so: `gh workflow run version.yml --ref main -f level=auto`; then on the Mac `npm i -g mcp-teams@0.3.127 --prefer-online` (check `dist/build.json`, `manager.log` for `launch target changed name=teams`, `get_version`), and on this PC `git pull`, `npm run build`, restart the teams server, `reload_extension`, `get_version`. If #391's fix merges first, it is carried too (still a patch).
3. **#381's live check on the Mac** after the release: `reload_extension`, then `get_version` at once; expect `transport: "native"` and no `role=hub via=tcp` line in `server.log` in between.
4. **Waiting on the maintainer:** the store review result; whether `nativeHost` should be on for this PC; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Windows PC, later: #386 and #388 merged; #387 filed; 0.3.127 not released)

`main` = `dbae882` (Merge #388). The last release is still **0.3.126** with extension **1.10.3**. Unreleased on `main`: **#385** (the #381 native-host wait, see the section below) and **#388**, plus docs. A `version.yml` run with `level=auto` would cut **0.3.127**: no `feat:` and no breaking change since `v0.3.126`, and nothing under `extension/` since `ext-v1.10.3`, so the extension stays 1.10.3 and gets no new tag. It has **not** been run, and needs the maintainer's OK. `version.yml` runs `npm test` first, so a red test stops it before anything is published (a rerun is safe). **Superseded:** 0.3.127 was released later the same day (`5027ed6`, tag `v0.3.127`, extension stays 1.10.3); see the newest section above.

**Merged this session, later:**
- **#386 (`f9f9953`):** the earlier handoff section, below.
- **#388 (`dbae882`), Part of #234:** the orphan exit for an npm-exec wrapper is now noticed in time.
  - **Cause (diagnosed read-only, CI run 49549853275 and 47697981804, both ubuntu / Node 24):** `test/system/sessionGone.test.ts` kills only the client. Only the ancestor poll in `src/lifecycle.ts` can notice (the wrapper's parent became PID 1), and it ran every 3 s, so the first tick lands about 2.8 s after the kill and one missed tick (a slow or failed `ps`) costs 3 s of a 5 s budget (#234's acceptance criterion; don't widen it).
  - **Change:** `ancestorEveryMs` is 1_500. On Linux `parentOfProcess` reads `/proc/<pid>/stat` through the exported `parentFromProcStat` (parsed after the last `)`, so a process name with spaces or parentheses is fine; any error or odd input gives null); macOS keeps `ps`, Windows returns null. The system test now says why a timeout happened: `ps`, the server's stderr and the `server.log` tail.
  - **Tests:** a fake-timer test in `test/unit/lifecycle.test.ts` (the startup value is known, a later lookup returns null once and then 1, `onGone` within 5 s) fails without the change; four `parentFromProcStat` tests. Full suite on Windows: 1481 passed, 33 skipped.
  - **Review (fresh, not the author):** merge, no blockers. CI was green on all four legs and the gate `test`.
- **Process:** GitHub CI runs again (the maintainer had expected it to stay down until the end of December), and the ruleset "Protect main" still requires the gate `test`; merge only on green, with `--match-head-commit`.

**#387** (`needs-triage`, open; #388 doesn't close it): the issue for the `sessionGone` failure, with the diagnosis. A comment records what is left:
- **The startup grandparent lookup returning null** (so the ancestor poll is never armed) is still unfixed. On Linux it is rarer, since the lookup no longer spawns `ps`.
- **Stale wording:** `docs/testing.md` line 12 and `test/integration/lifecycle.test.ts` line 2 still say the parent lookup is `ps`.

**The subreaper gap (from #388's review; no issue filed yet):** the ancestor poll fires only when the wrapper's parent is exactly PID 1. An orphan reparented to a subreaper (`systemd --user`, tini, a container init that isn't PID 1) is never seen. It is not a regression: it was the same with the 3 s poll. Nits from the review, not fixed: the 1.5 s interval also doubles macOS's `ps` spawns; the diagnostic `spawnSync` in the system test has no timeout; one `parentFromProcStat` test input is not something the kernel can produce. **Update (end of day):** filed as #391 and fixed by #393 (`1335b2b`); see the newest section above.

**Started at the close, not finished here:** a fix for #387's startup-null point (branch `fix/387-startup-grandparent-null`, test-first, with the two stale-wording fixes) and a draft issue text for the subreaper gap. Check `gh pr list` for the PR and `git worktree list` for the worktrees before starting; neither is merged or filed by this section. **Update (end of day):** #387's fix merged as #390 (`34db057`), #391's as #393 (`1335b2b`); nothing is in flight.

**Housekeeping:**
- `.claude/worktrees/agent-a9029951688bab2d0` (an empty `.omc` folder, not a registered worktree) is still there for the maintainer to delete. Some agents also left loose files in `.claude/worktrees/` (`full.log`, `msg1.txt` to `msg3.txt`, `pr.md`); they are untracked.
- A worktree's `node_modules` was found empty once (cause unknown); check `ls node_modules` before a long run in an agent worktree.

**Next:**
1. **Release 0.3.127** when the maintainer says so: `gh workflow run version.yml --ref main -f level=auto`, then `npm i -g mcp-teams@0.3.127 --prefer-online` on the Mac (check `dist/build.json`, `manager.log`'s `launch target changed name=teams`, `get_version`), and on this PC `git pull`, `npm run build`, restart the teams server, `reload_extension`, `get_version`.
2. **#381's live check on the Mac** after that release: `reload_extension`, then `get_version` at once; expect `transport: "native"` and no `role=hub via=tcp` line in `server.log` in between.
3. **#387:** the startup-null fix and the stale wording; then decide on the subreaper issue.
4. **Waiting on the maintainer:** the store review result; whether `nativeHost` should be on for this PC; whether "Protect main" should keep requiring `test`; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-15, Windows PC: #381 fixed and merged; local Node 20 and 24 runs; GitHub CI is running again)

`main` = `109185b` (Merge #385). The last release is still **0.3.126** with extension **1.10.3**. Unreleased on `main`: **#385** (`fix:` in `src/bridge.ts`, plus its tests) and docs. No extension file changed since `ext-v1.10.3`, so the extension stays 1.10.3. At the close the local `main` matches `origin/main`, and the only worktree is the main checkout.

**Merged this session:**
- **#385 (`109185b`), Part of #381:** after a reload, Chrome restarts the native host, and the server used to take the free TCP port (`role=hub via=tcp`) about 80 ms before the new host listened, so `get_version` showed no extension for about 5 s. Now, when a peer's connection to the native host closes, `start()` retries joining the host socket every 100 ms (`HOST_RETURN_POLL_MS`) for up to 2 s (`HOST_RETURN_MS`) before it takes TCP. This is the issue's first direction (the second, checking sooner after taking TCP, wasn't done).
  - **Tests:** `test/integration/hubSocket.test.ts` has two `#381` tests, each red first: the server never becomes a TCP hub while a new host listens 700 ms later; and a host that never returns still ends with the server on TCP even if the wall clock steps back an hour.
  - **Review (fresh, not the author):** merge after fixes. Its should-fix was `hostGoneAt` measured with `Date.now()` and cleared only on the socket join; a wall clock that stepped back could keep the server at `role=none` with no bound. Fixed in `20e46cc`: `performance.now()`, and `setRole` clears `hostGoneAt`. Nits left: the two constants aren't options, and the first test uses a real 700 ms sleep, not a fake clock.
  - **Known cost:** if the host never returns (browser closed, host crashed), the TCP fallback is 2 s late and the server reports `role=none` for that time. If a new host takes longer than 2 s to listen, the old 5 s gap returns.
- **#381 stays open** (the PR says "Part of"): the live check is still to do on the Mac, with the native host on: `reload_extension`, then `get_version` at once. The extension should stay connected with `transport: "native"`, and `server.log` should show no `role=hub via=tcp` line in between. The merge commit is on the issue.

**Local runs of the full suite (no code changed):**
- Node 26.3.0 (this PC's own Node): 105 files passed, 1 skipped; 1476 passed, 33 skipped (before the last test was added: 1475).
- Node 20.20.2 and Node 24.24.0: 1476 passed, 33 skipped on each. No version manager is installed here, and `npx -p node@20` still ran Node 26 on Windows. The two Node builds were the official Windows zips, unpacked into a scratch folder and put first on `PATH`, running `tsc`, the test typecheck and `vitest run --fileParallelism=false` directly.

**GitHub CI is running again** (it had been expected to stay down until the end of December). On #385: Node 20 ubuntu, Node 20 Windows, Node 24 Windows, gitleaks and the gate `test` passed; **Node 24 on ubuntu failed once** in `test/system/sessionGone.test.ts` (#234, "is gone within 5 s once the AI app above npm exec is killed, though npm exec still runs"): `timed out waiting for the server under the orphaned npm exec to exit` (CI run 49549853275). `gh run rerun --failed` passed it. It is the second known failure: CI run 47697981804 (2026-12-06) failed the same test on ubuntu / Node 24 too. A diagnosis (read-only; not reproduced, since the test is skipped on Windows and there is no Linux node here) found a timing flake with too little slack in `src/lifecycle.ts`: the test kills only the client, and the only poll that can notice is the ancestor poll (`parentOf(wrapper) === 1` through `ps`, every `ancestorEveryMs` = 3 s). The first tick lands about 2.8 s after the kill (a passing run took 3245 ms, the failed one hit the 5 s limit), so one missed tick (`ps` null or slow under load, or the startup grandparent lookup returning null so the poll is never armed) costs 3 s and fails the test. Proposed fix, test-first: a unit test in `test/unit/lifecycle.test.ts` (fake timers, `parentOf` null once then 1, expects `onGone` within 5 s); `ancestorEveryMs` 1_500; a Linux `parentOfProcess` that reads `/proc/<pid>/stat` instead of spawning `ps`; and the test's timeout dumping `ps`, the server's stderr and `server.log`. Don't just widen the 5 s budget: it is #234's acceptance criterion. No issue is filed yet. The test can fail on any PR, and in `version.yml`, which runs `npm test` before it bumps, so a release can fail before anything is published (a rerun is safe).

**Ruleset:** "Protect main" (id 24853310) is still active. Its rules are: no deletion, no non-fast-forward, a pull request (0 approvals), and the required status check `test` (the gate job). The deploy key is its only bypass, which is what `version.yml` pushes with. A merge was refused while `test` was pending or failed, even with `--admin`. Merge only when `test` is green, with `--match-head-commit`.

**This PC (Windows):** the checkout is built at 0.3.126 (`dist/build.json` build `7fead4d46508`, from before #385, so the running server has not got #385). `reload_extension` and `get_version`: server 0.3.126, extension 1.10.3, `restartNeeded: false`, `transport: "websocket"`. `"nativeHost"` isn't in `~/.mcp-teams/config.json`, so setup would register no native host; if it is turned on, setup writes a manifest and `mcp-teams-hub.bat` in `%LOCALAPPDATA%\mcp-teams` and the `HKCU\Software\{Google\Chrome,Microsoft\Edge}\NativeMessagingHosts\com.mcp_teams.hub` keys, with both trusted ids in `allowed_origins`. Neither key exists now.

**Stray folder:** `.claude/worktrees/agent-a9029951688bab2d0` holds only an empty `.omc` folder. It isn't a registered worktree. Delete it by hand.

**Gotcha:** a worktree's `node_modules` was found empty partway through (cause unknown; `npm ci` restored it), so re-check `ls node_modules` before a long run in an agent worktree.

**Next:**
1. **A release** (ask first): `gh workflow run version.yml --ref main -f level=auto` gives **0.3.127**, carrying #385 (no `feat:`, no breaking change; no `extension/` change, so extension 1.10.3 and no `ext-v` tag). Then `npm i -g mcp-teams@0.3.127 --prefer-online` on the Mac and a pull and build here.
2. **#381's live check** on the Mac, after that release.
3. **The `sessionGone` flake:** file an issue and fix it test-first as above.
4. **Waiting on the maintainer:** the store review result; whether `nativeHost` should be turned on for this PC; the Hub PC items from the 2026-12-11 section.

## Resume here (session of 2026-12-11, Mac: first Chrome Web Store submission; 0.3.125 and 0.3.126 released; the store id trusted)

`main` = `332b1b1` (Merge #382, this section's last addition; the release commit before it is `132bbcf` `chore(release): v0.3.126`, after Merge #380 `feb07a2`). The last release is **0.3.126** with extension **1.10.3** (`version.yml` level=auto, run 48817053212; the extension didn't change, so it stays 1.10.3, released in **0.3.125**, `8ccc822`, run 48801532558). Unreleased on `main`: only docs (#379, #382 and this close). At the close no PR, worktree or session branch is open, and the local `main` matches `origin/main`. On the Mac the bridge runs through the native host: the AI session's server is a peer (`get_version`: `transport: "native"`, `role: "peer"`), and the chat session is captured. The release-on-demand memory now has the Mac's setup rule (run it through `script`, answer **n**, never `--yes`) and the manager restart after a `config.json` change.

**Start here next session:** the store review result (the maintainer has it); #381 if there is time; the Windows PC update report (the pasted 0.3.126 / 1.10.3 steps, which end with setup and an `allowed_origins` check).

**0.3.126 on the Mac:** `npm i -g mcp-teams@0.3.126 --prefer-online` installed it (`dist/build.json` 0.3.126, build `7fead4d46508`). Setup at first registered no native host: `~/.mcp-teams/config.json` had no `"nativeHost": true` (it is off by default), so there was no manifest to check. The maintainer then had it turned on (`"nativeHost": true`, token kept; backup `~/.mcp-teams/config.json.bak-before-nativehost-20261211`), and `npx mcp-teams@0.3.126 setup` in a terminal, answering **n** to adding the AI apps (so Claude Desktop, Cursor, Gemini CLI, Antigravity CLI and Codex were left as they were), registered the native host for Chrome and Edge (`~/Library/Application Support/{Google/Chrome,Microsoft Edge}/NativeMessagingHosts/com.mcp_teams.hub.json`). Both manifests' `allowed_origins` list the sideload id and `chrome-extension://annlhkhgodfgpcbpkeligboejbmdeacj/`. Setup's check passed (extension 1.10.3 connected in Chrome, Teams reachable). **The extension now connects through the native host on the Mac.** At 16:05:55Z it left the TCP port for `com.mcp_teams.hub` by itself, which left the running server (started before the config change, so still a TCP hub, `configuredTransport: websocket`) without an extension. `teams` was restarted with the manager (`node ~/.mcp-local-manager/versions/<latest>/dist/cli.js restart teams`); the new server joined the host as a peer (`server.log`: `role=peer via=socket`). After `reload_extension` (1.10.3 → 1.10.3), `get_version` shows `transport: "native"`, `configuredTransport: "native"`, `role: "peer"`, hub features `checksSend`, `native`, the native host registered for Chrome and Edge; `hub.log` shows the host Chrome started (`host version=0.3.126 role=serving`, the challenge, hello and welcome, the peer `via=socket`, then `tcp port=47393`). Once the Teams tab was used, the chat session was captured over the native transport (`sessionCaptured: true`; chatsvc, csa, mt and substrate all signed in).

**After a reload, a ~5 s TCP-hub gap ([#381](https://github.com/HeeyunCho/mcp-teams/issues/381)):** the reload makes Chrome restart the native host; when the old host exits, the server takes the free TCP port (`role=hub via=tcp`, 16:08:21.976Z) ~80 ms before the new host listens, and only moves to it after `hubPollMs` (5 s; `role=peer via=socket` at 16:08:26.983Z). A `get_version` in that window reports no extension. Low impact; #381 has the log lines and two possible fixes.

**Merged this session:**
- **#377 (`ca128e5`):** the Chrome Web Store refused the 1.10.2 zip because the manifest `description` was 174 characters (limit 132). It is now 122 characters, and `webStoreManifest` in `scripts/package-extension.mjs` refuses a description over 132, with tests in `test/unit/packageExtension.test.ts`.
- **#380 (`ab00b44`, merge `feb07a2`):** the store's item id `annlhkhgodfgpcbpkeligboejbmdeacj` is `EXTENSION_IDS.chromeWebStore` (`src/extension.ts`) and in `docs/extension-ids.md`'s table; `test/unit/extensionIds.test.ts` checks it is trusted, and `test/unit/nativehost.test.ts` expects both ids in the default `allowed_origins`. Released in 0.3.126.
- **#378 (`faba7d0`):** `PRIVACY.md`, the privacy policy the store requires. It is the listing's privacy policy URL: https://github.com/HeeyunCho/mcp-teams/blob/main/PRIVACY.md. If the extension ever sends data anywhere new (analytics, crash reports, a server of ours), update `PRIVACY.md` and the dashboard's data usage answers together.

**Web store submission:** `artifacts/mcp-teams-extension-1.10.3.zip` (from `npm run package-extension` on `8ccc822`) was uploaded and **submitted for review on 2026-12-11** by the maintainer. The listing text, permission justifications, single purpose and data usage answers now live in the Developer Dashboard (the source of truth); data usage ticks PII, authentication information, personal communications, user activity (webRequest network monitoring) and website content, plus the three certifications. Graphics (icon, three 1280×800 screenshots, 440×280 and 1400×560 tiles) were rendered with headless Chrome into `artifacts/store-assets/` (gitignored, so local to the Mac); the screenshots use made-up data, and the third shows an old popup (v1.2.0). Visibility and whether publishing was deferred weren't recorded here: if deferred, the item must be published within 30 days of approval.

**CI flake seen:** `test/system/measureWorkerCache.test.ts` (#190) failed once on ubuntu / Node 24 in #378's run ("expected null not to be null": the printed table row didn't match the regex, perhaps a negative per-entry figure from GC noise; not confirmed) and passed on rerun. No issue filed yet.

**Next:**
1. **#381** (the ~5 s TCP-hub gap after a reload with the native host on), test-first, when there is time.
2. **Watch the store copy connect** once it is live: with the native host on, on the Mac it should get the pairing token from the host (`tokenFrom: "native"`); `hub.log` should show the host starting. On a computer without `"nativeHost": true`, paste `npx mcp-teams token` into its popup instead.
3. **Review outcome.** If rejected, fix what the email names; an extension change needs a release and a new zip (`npm run package-extension`), whose version must be higher than the one uploaded.
4. **#217's web store check** once the store copy is live: install it on a clean profile with no `pairing.json`; it should connect natively, then over TCP after the host is disabled.
5. Optionally file the `measureWorkerCache` flake.

**Waiting on the maintainer:** the review result; the Windows PC update (now to **0.3.126 / 1.10.3**, same steps as the 2026-12-10 evening section, then `npx mcp-teams setup` so the native host's `allowed_origins` gets the store id where `nativeHost` is on); the Hub PC's `server.log` around 2026-12-07 15:41Z (#352); the Hub PC task's `teamsTabs` 0 filing; #319's live look.

**Suggested skills:** `tdd` for any fix, `code-review` (fresh, never by the author) before a merge, `diagnosing-bugs` if the store copy doesn't connect, `teams:troubleshoot` for the Windows update.

## Resume here (session of 2026-12-10, Mac, evening: 0.3.124 released and installed; live tab counts)

`main` = `bb74b9c` (Merge #375, this section's first version, after the release commit `429af81` `chore(release): v0.3.124 (extension 1.10.2)`). The last release is **0.3.124** with extension **1.10.2** (`version.yml` level=auto, run 48623391546), carrying **#371** (closes #366). Nothing is merged and unreleased except docs (#375 and this update). No PR, branch or worktree is open; the local `main` matches `origin/main`.

**Installing a release on the Mac:** use `npm i -g mcp-teams@<version> --prefer-online`, not `@latest` (see below), and check `/usr/local/lib/node_modules/mcp-teams/dist/build.json`. The release-on-demand memory says the same.

**0.3.124 on the Mac:**
- **Install:** `npm i -g mcp-teams@latest` installed 0.3.123 again from npm's cache, even though `npm view --prefer-online` already showed 0.3.124. `npm i -g mcp-teams@0.3.124 --prefer-online` worked: `dist/build.json` says 0.3.124 (build `38b407524bb9`). The manager restarted `teams` ("launch target changed").
- **Checks:** `reload_extension` reported 1.10.2 before and after. `get_version`: server 0.3.124, extension 1.10.2, `restartNeeded: false`, `extensionSupported: true`, bridge connected, role hub, websocket. `server.log`: `extension-connected v=0.3.124 role=hub ext=1.10.2 transport=websocket load=fresh`.
- **No Teams session was captured** at first (the tab had made no calls since the reload). A session was captured shortly after.

**Live check (approved, counts only; [#366](https://github.com/HeeyunCho/mcp-teams/issues/366#issuecomment-7597560692), [#361](https://github.com/HeeyunCho/mcp-teams/issues/361#issuecomment-7597561220)):** with `api_traffic` recording, `list_chats` (81, through csa), `list_teams` (0) and `list_meetings` (61) all succeeded. Signed-in entries by tab: chatsvc helper 1 / worker 0 / user 0; mt 9 / 0 / 1; csa 1 / 0 / 1. The background tab signed in itself. No chatsvc list request was recorded, because csa came.

**Next:**
1. **The live check of chatsvc's list shape**, the next time the csa wait fails (`CSA_CACHED` or the 64 s wait), with `api_traffic` recording. Record it on #361.

**Waiting on the maintainer:** the Windows PC update, now to **0.3.124 / 1.10.2** (steps as in the 2026-12-06 section: `git pull`; no `npm ci` from 0.3.121, since only the lockfile's own version changed; `npm run build`; restart every mcp-teams process; `reload_extension`; `get_version`; and `server.log`'s `extension-connected v=0.3.124 role=hub ext=1.10.2 … load=` line); the Hub PC's `server.log` around 2026-12-07 15:41Z (#352); the Hub PC task's `teamsTabs` 0 filing; #319's live look; #217's web store check.

**Suggested skills:** `tdd` for any fix, `code-review` (fresh, never by the author) before a merge, `teams:troubleshoot` for the Windows update.

## Resume here (session of 2026-12-10, Mac: #366 merged; branch cleanup)

`main` = `f199069` (Merge #373, after #371 at `8c45f02`). The last release is still **0.3.123** with extension **1.10.1**. Unreleased on `main`: **#371** (`fix(extension)`, so the next release is an extension patch or minor) and the docs PR #373.

**Merged this session:**
- **#371 (`8c45f02`), closes #366:** the four fixes to #363's `tab` field (see the 2026-12-09 section), plus the two tests #366 listed and the first review asked for:
  - a request Chrome reports failed (`onErrorOccurred`) gives up its key among the requests in flight;
  - a request evicted past `MAX_TRAFFIC_IN_FLIGHT` gets its status on the key rebuilt from its URL, method and tab when the response comes.
  - Both read the limit from `extension/background.js`'s source, so raising it keeps them testing it. Each was checked red by breaking the behaviour.
  - A second fresh `/code-review` found no blockers; the PR text now states the review's spec nits (the `chrome.tabs.create` gap, `noteHelperSignIn` checking only the current run's tab, and the untested "new run while the old tab is closing" case).
- **#373 (`f199069`), the "browser profile" docs follow-up** from #357's second review: `README.md` and `skills/troubleshoot/SKILL.md` say "browser profile" (or "Teams profile" for the user's own Teams profile), never a bare "profile", since GLOSSARY's Profile is the extension's hash.

**How PR branches are updated:** a git-guardrails hook (`~/.claude/hooks/block-git-push-main.py`) blocks every force-push, `--force-with-lease` included. So a PR branch that is already pushed gets `origin/main` **merged in** (then the new commits on top) and is pushed normally; don't rebase it. #371 went in that way, with the same tree as the tested rebase.

**Cleaned up:** the local branch `save/350-local-main-b9dca7a` was already gone (its 16 commits are all on `main` via #359). Both #366 worktrees (`.claude/worktrees/agent-a12555f6d6e9bf0d7` and the test agent's), `fix/366-api-traffic-tab` (local and remote) and `worktree-agent-a12555f6d6e9bf0d7` are deleted. Only the main checkout is left.

**Local test runs:** under heavy load (load average 120–250), full `npm test` runs had 2–3 failures outside the change (`heartbeat` and `meetings` timeouts that pass alone; `test/system/testLoad.test.ts`'s signal test, which also failed on a `main` checkout here). CI passed all four jobs.

**Next:**
1. **A release carrying #366** (ask first; `version.yml` by hand), then reload the extension. After it, `tab: "helper"` rows are no longer mislabelled `user` after a worker restart.
2. **The live check of chatsvc's list shape**, the next time the csa wait fails (`CSA_CACHED` or the 64 s wait), with `api_traffic` recording. Record it on #361.

**Waiting on the maintainer:** the Windows PC update to 0.3.123 / 1.10.1 (steps as in the 2026-12-06 section: `git pull`; no `npm ci` from 0.3.121, since only the lockfile's own version changed; `npm run build`; restart every mcp-teams process; `reload_extension`; `get_version`; and `server.log`'s `extension-connected v=0.3.123 role=hub ext=1.10.1 … load=` line); the Hub PC's `server.log` around 2026-12-07 15:41Z (#352); the Hub PC task's `teamsTabs` 0 filing; #319's live look; #217's web store check.

**Suggested skills:** `tdd` for any fix, `code-review` (fresh, never by the author) before a merge, `teams:troubleshoot` for the Windows update.

## Resume here (session of 2026-12-09, Mac: #338 and #352 fixed; 0.3.121, 0.3.122 and 0.3.123 released; #350, #363 and #361 merged)

`main` = `0a8ebff` (Merge #369, after the release commit `8ef26b3`). The last release is **0.3.123** with extension **1.10.1** (`8ef26b3`, `version.yml` level=auto, run 48383274941), carrying **#368** (closes #361). Before it, **0.3.122** / 1.10.0 (`e60fe23`, cut by another session at 18:21Z) carried #357, #358, #359, #363 and #364 (the fictional-names fix). Nothing is merged and unreleased.

**0.3.123 on the Mac:** `npm i -g mcp-teams@latest` installed it once npm's `latest` showed 0.3.123 (a few minutes after the run). `reload_extension` reported 1.10.1 before and after (the extension had already picked up the update). `get_version`: server 0.3.123 (build `c34c826f093e`), extension 1.10.1, `restartNeeded: false`, `extensionSupported: true`, `bridge: connected`, role hub, `transport: websocket`. But **no session was captured**: `teamsTabs` 1, `sessionCaptured: false`, all services null, with the note that the Teams tab had made no calls and may be asleep.

**After the maintainer clicked into the Teams tab, the live check ran** (counts only; [#361](https://github.com/HeeyunCho/mcp-teams/issues/361#issuecomment-7563198727), [#338](https://github.com/HeeyunCho/mcp-teams/issues/338#issuecomment-7563199258)):
- **The list calls:** csa came. `list_chats` (81 chats) went through csa, so the chatsvc fallback did not run. `list_teams` returned 0 teams with the usual note, and `list_meetings` returned 61.
- **chatsvc's list shape is still unchecked:** no chatsvc request was recorded. Checking it needs a run where the csa wait fails, with `api_traffic` recording.
- **Tabs of the signed-in calls:** mt had 11 entries from `helper`, 1 from `user` and 0 from `worker`; csa had 1 `helper` and 1 `user`; chatsvc had none. The `helper` rows are what settles it: the background tab signed in itself. The `user` rows may be #366's mislabel after the extension reload.

**Merged this session:**
- **#356 (`31cca54`), closes #338:**
  - **csa fail-fast:** a csa wait in the background tab now stops 20 s (`CSA_AFTER_SIGNIN_MS`) after Teams' first signed-in chatsvc or mt request from that tab. It fails with `CSA_CACHED` ("…didn't fetch its team list there (it likely read it from its cache)"), instead of waiting out `RECAPTURE_WAIT_MS` (60 s). In the tests the call ends under 30 s, where it used to take about 64 s.
  - **Logging:** `server.log` records this error as `kind=csa-cached`.
  - **`list_meetings`:** it now calls `requireTeamsTab`, and the bridge routes it to a browser with a Teams tab (`NEEDS_TEAMS_TAB`).
  - **README:** names every tool that hits the fast fail.
  - **Review:** two fresh `/code-review` rounds, with no blockers.
- **#358 (`5f86061`), Part of #338:** `test/integration/failedCallNote.test.ts` runs the worker's exported `CSA_CACHED` through `diagnosticLog().toolCall` and checks `kind=csa-cached`. Rewording the message in `extension/background.js` now fails CI instead of quietly turning the log back to `kind=other`.
- **#357 (`2cbbf69`), closes #352, reverses #103's choice (approved):** when `teamsTabs` is 0 and no session is captured, `get_version` has a `note`:
  > "No Teams tab is open in this browser (a tab still on the Microsoft sign-in page doesn't count); if Teams is open, it is in another browser profile or browser. Open https://teams.cloud.microsoft/ and sign in, in the same browser profile as the mcp-teams extension."
  - Failed calls still get no note, and neither does a captured session.
  - The server constant is `NO_TAB_NOTE`; the extension keeps its own `NO_TEAMS_TAB`.
  - The cause of #352 itself: the Hub PC had no Teams tab open. The Hub PC's hourly check is a Claude Desktop scheduled task there, not in this repo.
- **Release 0.3.121 / extension 1.9.1** (`14f237e`), cut by `version.yml` (level=auto). `npm i -g mcp-teams@latest` installed it at 04:43Z.
  - **No restart from the manager:** it had closed at 04:35Z, and the two `teams` servers left running were Claude Desktop's fallback children on 0.3.120 (#96/#111). The manager doesn't watch those.
  - **What fixed it:** a Claude Desktop restart around 05:49Z.
  - **Logs:** `server.log`: `extension-connected v=0.3.121 role=hub ext=1.9.1 transport=websocket load=fresh`. `get_version`: 0.3.121, 1.9.1, `restartNeeded: false`.
  - `reload_extension` reported a timeout at 30 s, but the extension reconnected after 32 s.
- **#23 closed:** Q1 is done in #331, Q2 was checked live (106 of 106), and Q3 is recorded as fakes-only.

- **#359 (`b0c2098`), closes #350:** another session built it, and it was merged before this session's fresh review finished. `find_people` now adds a `note` when the query means the signed-in user, whom Teams' people search never lists.
  - **Blocker found after the merge:** a real name and org suffix in `test/unit/teams.test.ts` and in comments in `extension/teams.js`. This breaks `docs/testing.md`'s fictional-names rule, in a public repo. The fix is in progress (see Next).
  - One commit message in #359's history also carries it. That can't be removed without rewriting `main` (a force-push), so it stays unless the maintainer decides otherwise.
  - The review's other points, all non-blocking: no `test:load` summary for `findPeopleSelf.test.ts`; common surnames get the note; no note for a minute after a late lookup; a full-width "＠"; an untested timeout path.
  - The same commits were also saved as the local branch `save/350-local-main-b9dca7a`; delete it.
- **#363 (`d284da2`), Part of #338, refs #361:** each `api_traffic` request entry now has a `tab` field: `"helper"`, `"worker"` or `"user"`. "helper" uses the same check as #356's cut. A status is attached to the entry its request was recorded under, keyed by `requestId` (`trafficKeys`, at most 1000), even if the helper tab changes in flight. The tool description and README name the field. Per ADR 0003 it needs no feature string.
- **#361 triaged** ([comment](https://github.com/HeeyunCho/mcp-teams/issues/361#issuecomment-7560952722)): labels `bug` and `ready-for-agent`. The comment records the decisions and an agent brief:
  - **chatsvc fallback:** `list_chats` falls back to chatsvc (`GET /v1/users/ME/conversations?view=msnp24Equivalent`) only after the csa recapture wait fails (`SERVICE_HELP.csa` or `CSA_CACHED`; a marker on the error, not text matching). Other failures (throttle, 403, account change, cancel) don't fall back. The result is never cached in `listCache`.
  - **Names:** an untitled 1:1 chat is named from the last message's `imdisplayname` (`lastFrom` in `parseConversations`, then `chatTitle`). Untitled group chats stay untitled (`title: null`) with a note.
  - **`list_teams` and `list_meetings`:** they say "… is unavailable: <csa reason>" instead of returning an empty list.
  - Not yet checked: the real shape of chatsvc's conversation list. The brief says to parse it defensively; the live check comes after a release.
- **#361's fix, built test-first** on `fix/361-chatsvc-fallback` (a worktree subagent, 4 commits on `5449eaf`). Full suite: 106 files, 1488 passed, 9 skipped.
  - `list_chats` falls back to `chatsFromChatsvc` only on an error marked `csaUnavailable` (`SERVICE_HELP.csa` after the wait, `CSA_CACHED`). Next-page links are checked by `teams.conversationListPage`, at most `MAX_PAGES`. The result is never cached.
  - `parseConversations` adds `lastFrom`, and `chatTitle` names untitled 1:1 chats from it. `list_teams`/`list_meetings` go through `csaList` and fail with "… is unavailable: <csa error>". `src/sessionNote.ts` and `src/serverLog.ts` accept that prefix.
  - The #338 timing tests (`csaRecaptureTimings`, `recaptureAfterReload`) now use `list_teams`, since `list_chats` falls back instead of failing.
  - **Review (fresh `/code-review`): merge after fixes.** No blockers, no Standards violations. **S1 (should-fix):** `mriOf` (`extension/teams.js:308`) calls `decodeURIComponent` unguarded, so one malformed `lastMessage.from` throws `URIError` and fails the whole fallback. Fixed test-first on the same branch (`8fbb3a1`): `mriOf` now returns null on a malformed escape, with a `parseConversations` test that failed first with `URIError`.
  - Review nits, not fixed: next-page links from another host are re-pointed at chatsvc rather than rejected (S2); the `list_chats` note says more than the spec asked (S3); a few behaviours are implied by the tests rather than asserted (S4); GLOSSARY style and term use (T1, T2); the tool names are repeated in two server-side regexes (T3); some duplicated code (T4).
  - **Merged as #368 (`727c59d`), closes #361.** Full suite on its head: 106 files, 1489 passed, 9 skipped; CI green (Ubuntu and Windows, Node 20 and 24; gitleaks). The branch and worktree are removed.
  - **The live check of chatsvc's list shape still needs a release** (with #368) **and an extension reload.**

**Open:**
- **Another session commits on the local `main`.** Its work had to be moved off twice this session, by saving it on a branch and resetting `main` to `origin/main`. Agents should work on a branch or in a worktree, never on `main`.
- **#338's and #361's live check (the `tab` field is released in 0.3.123):** only `tab: "helper"` is conclusive. A chatsvc/mt entry with `tab: "helper"` and an `auth` other than `none` means the background tab signed in itself. **`tab: "worker"` settles nothing:** Chrome gives tabId -1 to every Teams worker, including the one behind the user's own tab, and entries are merged without a time (#366). No `helper` entry means the background tab's sign-in wasn't seen, not that it came from a worker. Without the field, the check is how `list_teams` ends after a reload of the Teams tab:
  - a `CSA_CACHED` error about 24–30 s in means the cut fired;
  - about 64 s means csa never came and no signed-in request was seen from the background tab;
  - success means csa came.

**Next:**
1. **PR #371** (#366, `fix/366-api-traffic-tab`, head `86762a1`), opened by another session from the locked worktree `.claude/worktrees/agent-a12555f6d6e9bf0d7`. It fixes the four behaviour issues in #363's `tab` field, each test-first.
   - **Review** (fresh, read-only `/code-review` of `2deeb80`, [comment on #371](https://github.com/HeeyunCho/mcp-teams/pull/371#issuecomment-7576826762)): **merge after fixes.** No blockers. It merges cleanly with `main`, and its tests passed (1464 passed, 9 skipped).
   - **Still missing:** two tests that #366 lists, for `onErrorOccurred` and for eviction past `MAX_TRAFFIC_IN_FLIGHT`. Eviction now records the status under a key rebuilt from the URL, which is a behaviour change with no test.
   - **To state in the PR:** requests sent before `chrome.tabs.create` resolves are a documented gap; the "new run while the old tab is closing" case has no test; `noteHelperSignIn` deliberately checks only the current run's tab.
   - `86762a1`, pushed after the review, fixed the review's storage-read nit (`recordCompleted` while recording is off).
2. **The live check of chatsvc's list shape**, the next time the csa wait fails (`CSA_CACHED` or the 64 s wait), with `api_traffic` recording. Record it on #361.
3. **The Windows PC update** to 0.3.123 (steps as in the 2026-12-06 section, with the `load=` check).
4. **Docs follow-up from #357's second review:** "browser profile", not a bare "profile" (GLOSSARY's Profile is the extension's hash), in `skills/troubleshoot/SKILL.md` and `README.md`.

**Waiting on the maintainer:** the Windows PC update; a look at the Hub PC's `server.log` around 2026-12-07 15:41Z (#352's cause: no tab, a sign-in page, or another profile); changing the Hub PC task so `teamsTabs` 0 isn't filed as a bug; the live look at editing in the send window (#319); #217's web store check on a clean profile.

**Suggested skills:** `tdd` for any fix, `code-review` (fresh, never by the author) before a merge, `teams:troubleshoot` for the Windows update.

## Resume here (session of 2026-12-08, Mac, morning: #338 diagnosed; #350's check blocked on sign-in; #355's CI stuck)

`main` = `4a5ee22` (release **0.3.120**, extension **1.9.0**). The Mac runs it. This section is on #355's branch (`docs/handoff-2026-12-07-release`), together with the 2026-12-07 evening section below. No code changed this session.

**Done:**
- **#338, diagnosed (read-only):** [comment](https://github.com/HeeyunCho/mcp-teams/issues/338#issuecomment-7507702894).
  - It still happens on 0.3.120 / 1.9.0. A throwaway fake-chrome test fails list_chats, list_teams and list_meetings at exactly 64,000 ms.
  - Cause: the csa recapture waits for a csa request that Teams v2 doesn't make after a reload (it most likely uses its cache). The wait is 4 s, then `RECAPTURE_WAIT_MS` = 60 s in `extension/background.js`.
  - Also, `listMeetings` lacks `requireTeamsTab`.
  - The comment holds the fix (fail fast about 15 s after the helper tab signs in, plus `requireTeamsTab` in `listMeetings`) and the red-first tests. #338 is ready for a `/tdd` fix in a worktree.
- **A stray background watcher was stopped.** It was an `until grep …; sleep 5` loop from 2026-12-06 that waited on a test output which never printed its pattern. Watchers should also stop on `exited with code`.

**Blocked:**
- **#350's live check:** approved once, and not yet used. `get_version` on the Mac showed the Teams tab stuck at sign-in: no signed-in call since 03:34Z, and only `mt` captured, with no substrate session. To run it:
  1. The maintainer finishes signing in to Teams.
  2. Ask them which display name and partial name to use (don't guess or print it) and a colleague's name.
  3. Call `find_people` once per query.
  4. Record only the hit counts on #350, with the fix already proposed in the issue (a `note` when the query matches the signed-in user).
- **#355 (this docs PR):** GitHub Actions never started CI. The run was queued from 2026-12-07 19:14Z, and Secret scan failed twice with `startup_failure`. A rerun was refused, and close/reopen did nothing. Check the repo's Actions settings or the account's Actions usage and limits (`gh auth refresh -h github.com -s user` lets `gh` read billing). Merge only on green CI, with `--match-head-commit` on the current head.

**Next:**
1. Get #355's CI running and merge it.
2. #350's check, once Teams is signed in.
3. `/tdd` for #338's fix: in a worktree subagent, then a fresh `/code-review`, then a PR that closes #338.
4. The Windows PC update to 0.3.120 / 1.9.0. Triage #352.

**Waiting on the maintainer:** Teams sign-in on the Mac and the names for #350; #355's Actions problem; the Windows PC update; #319; #217.

**Suggested skills:** `tdd` (#338, #350's fix), `code-review` (fresh, never by the author) before a merge, `diagnosing-bugs` (#352), `teams:troubleshoot` (Mac sign-in, the Windows update).

## Resume here (session of 2026-12-07, Mac, evening: 0.3.120 released with #353; server.log shows load=)

`main` = `4a5ee22` (`chore(release): v0.3.120 (extension 1.9.0)`). The Mac runs **0.3.120** with extension **1.9.0**. No PR is open except this handoff's. Every agent worktree and PR branch is removed.

**Done this session:**
- **#353 merged (`11df9fa`), closes #349:** the extension's hello says `load: "fresh" | "restart"`, and `server.log`'s `extension-connected` line logs it (details in the section below).
- **Release 0.3.120 / extension 1.9.0** (`4a5ee22`), cut by `version.yml` (level=auto). npm shows 0.3.120. `npm i -g mcp-teams@latest` installed it on the Mac. The manager restarted `teams` at 18:50:14Z ("launch target changed"). `server.log` then showed 1.8.0 connecting first, and 1.9.0 connecting after it reloaded itself:
  `extension-connected v=0.3.120 role=hub ext=1.9.0 transport=websocket load=fresh`
  `fresh` is expected after an update's reload. A later reconnect from the same worker would say `load=restart`.
- **#335 closed:** 0 unnamed of 11 tokens across both live runs. No option (c) for #332, and #341's stop stays as is. Reopen if a real search across meetings ever stops with `stoppedBy: "account unknown"`.
- **The plan page** (https://claude.ai/artifact/QXUe8YVbUny9n62UdHkZ3a) shows #335, #345 and #349 closed and 0.3.120 released.

**Next:**
1. **The Windows PC update** to 0.3.120 / 1.9.0 (the checkout `C:\Orca_Project\mcp-teams`). Steps are in the 2026-12-06 section below, with 0.3.120 / 1.9.0 in place of 0.3.118 / 1.7.0. Then also check that `server.log` has an `extension-connected` line ending in `load=fresh` or `load=restart`.
2. **Triage the new issues:** #352 (Hub health: `teamsTabs=0`, no captured session on the Hub PC, 0.3.119), #350 (`find_people` finds no one for the signed-in user's own name) and #338 (csa list calls hang 64 s with "team list session is not available").

**Waiting on the maintainer:** the Windows PC update; the live look at editing in the send window (#319); #217's web store check on a clean profile.

**Suggested skills:** `teams:troubleshoot` (the Windows update, #352), `diagnosing-bugs` (#338), `tdd` for any fix, `code-review` (fresh, never by the author) before a merge.

## Resume here (session of 2026-12-07, Mac: #348 and #353 merged; 0.3.119 released; #335 closed)

`main` = `11df9fa` (Merge #353). The last release is **0.3.119** with extension **1.8.0**, and the Mac runs it. Unreleased on `main`: #353, which changes the extension (`feat(extension)`), so the next release is extension **1.9.0**. No PR is open except this handoff's, and every agent worktree and PR branch is removed.

**Merged this session:**
- **#348 (`fee42fd`), closes #345:** while an `api_traffic` recording window is open, its end time, its log and the `tokenUsers` counts (counts only, never the token digests) are kept in `chrome.storage.local`. They come back after an extension reload or a browser start, and are removed when the window ends, on `record: false`, on `clear: true` or on an account switch. `api_traffic` reports `restartedDuringWindow: { at, restored }`. The log is now saved at most once per 500 ms. On disk the log keeps raw paths, which can carry ids; README's Security note says so. Reviewed fresh twice, with no blockers.
- **Release 0.3.119 / extension 1.8.0** (`6257331`), cut by `version.yml` (level=auto). `npm i -g mcp-teams@latest` installed it on the Mac. The manager restarted `teams` at 06:05:55Z ("launch target changed"), and 1.8.0 connected at 06:06:01Z.
- **#353 (`11df9fa`), closes #349:** the extension's hello says `load: "fresh" | "restart"`, decided by a `workerLoaded` marker in `chrome.storage.session`. `fresh` means a reload, install or update, disable and re-enable, or a browser start; `restart` means a worker restart. `server.log`'s `extension-connected` line reads `load=fresh` or `load=restart`. Only those two words are logged, and an older extension logs nothing. There is no feature string: ADR 0003's exemption now covers additive, informational fields the server never checks. Reviewed fresh, with no blockers; its nits are fixed.

**#335, closed:** the full rerun ran 2026-12-07, 16:57:46Z to 17:27:46Z, on 1.8.0, with no restart during the window. `tokenUsers`: chatsvc, csa and substrate 1 named each, mt 2 named, and 0 unnamed everywhere. No 401 was seen. Across both runs, 0 of 11 tokens were unnamed. Decision: no option (c) for #332, and #341's stop stays as is. Reopen #335 if a real search across meetings ever stops with `stoppedBy: "account unknown"`; a chatsvc renewal through a 401 hasn't been seen live yet.

**Next:**
1. A release when the maintainer wants one (ask first): 0.3.120 with extension 1.9.0, carrying #353. Then `npm i -g mcp-teams@latest` on the Mac and check `manager.log`. After that, `server.log` should show `load=` on connect.
2. The Windows PC update to the latest release (steps in the 2026-12-06 section below).

**Waiting on the maintainer:** the release OK; the Windows PC update; the live look at editing in the send window (#319); #217's web store check on a clean profile.

**Suggested skills:** `tdd` for any fix, `code-review` (fresh, never by the author) before a merge, `teams:troubleshoot` if the update or a reload goes wrong.

## Resume here (session of 2026-12-07, Windows: sending to self without a click checked, live)

`main` = `6257331` (release **0.3.119**, extension **1.8.0**). Since the section below: #345 is closed by #348 (an api_traffic recording now survives an extension reload), and 0.3.119 shipped it. There are no open PRs from this session and no edits in the working tree.

**Checked this session (no code changed):** the maintainer asked whether a message to themselves goes out without a confirmation click. It does, by two paths:
- `send_to_self` never shows the window: `src/tools.ts` (`send_to_self`) and `extension/background.js` (`sendToSelf`), which posts only to `48:notes` and ignores any other target in the request.
- `send_message` to yourself skips the window only when the address is in `autoSendTo` in `~/.mcp-teams/config.json`. On this Windows machine that list holds the maintainer's own address. The extension decides this itself (`sendsToMeAlone`, `isMeAlone` in `background.js`); everyone else, groups, channels, meetings and a name (not an email) still get the window.
- `test/integration/sendToSelf.test.ts` and `autoSend.test.ts`: 48 passed on Windows.
- Live: one `send_to_self` test note was posted, and `read_messages` on `48:notes` showed it with the same id (`1796652095021`) and time (`2026-12-07T14:01:35.021Z`). Nothing else was sent.

**Seen in passing:** the maintainer's hourly hub-check note in `48:notes` (14:48 CET) reported the `naverworks` MCP server timing out twice. That isn't mcp-teams, but the maintainer may ask about it.

**Next (unchanged from below unless the maintainer says otherwise):**
1. Rerun #335's live check (open; needs the maintainer's OK), now on 1.8.0, ideally through one 401 renewal.
2. Anything sent to Teams other than a note to self still needs the maintainer's click or request: don't use `send_message` to other people unasked.

**Suggested skills:** `superpowers:verification-before-completion` before saying anything works; `diagnosing-bugs` (or `superpowers:systematic-debugging`) if a send or a recording misbehaves; `tdd` for any fix; `code-review` before a PR is merged; `oh-my-claudecode:release` only when the maintainer asks for a release.

## Resume here (session of 2026-12-06, Mac, later: #35 done with #344 and #346; #345 diagnosed)

`main` = `624a3e4` (Merge #346). The last release is still **0.3.118** with extension **1.7.0**, and the Mac runs it. Unreleased on `main`: #344 and #346, both of which change the extension, so the next release bumps it.

**Merged this session:**
- **#344 (`3610fc9`), closes #186, #35 Q1:** `forgetAccount` clears the traffic log; old-token retries are skipped; the switching request is kept; a failed end-time save warns; the 2 s floor constants are cross-referenced; the bridge has read-only getters for tests, and `test/unit/noPrivateReads.test.ts` scans for private reads. Its first CI failed on Windows (a turn count read once); fixed with an `until()` wait.
- **#346 (`624a3e4`), #35 Q2 and the Q3 fixes:**
  - the sender name (`imdisplayname`) is filled while mt is throttled, from the session token only when its oid matches, never logged;
  - a dropped peer's running calls keep their turns until answered or timed out;
  - a read in a discarded Teams tab is retried once in an awake tab; a post is never failed early or resent (round 1's review blocker was a possible double post);
  - Q3 fixes: `LOST_CALL.tooLarge` takes `number|string` (no cast), `hubTurn` guards a second `takeAgain`, a comment in the lostCall test.
  - Three fresh `/code-review` rounds; 1394 passed, 9 skipped on Node 24 and Node 20.
- **#35 closed**, fully decided. Q3 accepted as is: item C, the positional parameters, the lostCall scan's blind spot, item F and the remaining smells.

**#335's live check (partial, recorded on #335):** one run in the sideloaded 1.7.0. `tokenUsers`: chatsvc, csa, mt and substrate each 1 named, 0 unnamed; sharepoint 0/0. No 401 renewal was seen. Recommendation: keep #341's stop as is; no evidence for #332's option (c). The run was cut short because the extension reloaded and wiped the recording (#345).

**#345, diagnosed:** Chrome reloaded all the unpacked extensions at once (11:50:00Z and 12:32:54Z, `extension-closed code=1001` in `~/.mcp-teams/server.log`); mcp-teams and the tests did not cause it. Likely trigger: the **Update** button on `chrome://extensions` (alternative: something on the remote-debugging port 9222). The fix keeps the recording end time, log and `tokenUsers` counts in `chrome.storage.local` while a window is open, clears them at its end, and makes `api_traffic` say when a reload ended a recording. It is being built test-first in an agent PR that closes #345.

**Next:**
1. Review and merge the #345 PR.
2. A release (asks first) so the sideloaded extension carries #344, #346 and #345.
3. Rerun #335's live check (needs the maintainer's OK), ideally through one 401 renewal, without pressing Update on `chrome://extensions`.

**Waiting on the maintainer:** whether Update on `chrome://extensions` was pressed around 11:50Z and 12:32Z (#345); the #335 rerun's OK; the Windows PC update (steps in the section below); the live look at editing in the send window (#319); #217's web store check on a clean profile.

**Suggested skills:** `code-review` (fresh, never by the author), `tdd`, `teams:troubleshoot`.

## Resume here (session of 2026-12-06, Mac: #332 and #335's counter merged; 0.3.118 released)

`main` = `e4aa855` (`chore(release): v0.3.118 (extension 1.7.0)`). The Mac runs **0.3.118** with extension **1.7.0**. The manager restarted `teams` at 11:41:48Z ("launch target changed"), and 1.7.0 connected at 11:41:55Z. No PR is open except this handoff's. Every agent worktree and PR branch is removed.

**Merged this session:**
- **#340:** the previous handoff (`405a8d4`).
- **#341 (`b30791c`), closes #332, option (b).**
  - **The stop:** once the signed-in account is known (`storeCapture`'s stored oid), a `search_transcripts` across meetings stops with `stoppedBy: "account unknown"` whenever Teams' chat session has a token naming no user. It checks before each meeting, before each transcript, and in each chat-page read. A search run again stops the same way.
  - **Counts:** the meeting it stops at counts as not searched, and a stop among a meeting's transcripts reports the rest in `transcriptsNotSearched`.
  - **Unchanged:** a switch still fails as account changed, and `read_messages`, `get_meeting`, `read_transcript` and a one-meeting search are as before (not option (c)).
  - **Review:** three fresh `/code-review` rounds, the last with no blockers. Round 1 found that the stop fired only during the meeting's own chat read. Round 2 found it was decided by the chat session at the time the list was read, which missed a search with no chat session at the start and a search run again after a stop.
  - **Fixture:** 13 search tests moved to the fake's `namedSessions: true`, because its default `"Bearer fake"` names no user while it stores an account.
  - **Known risk, tied to #335:** the stop assumes real chatsvc tokens name the user (a skype token's `skypeid` = `orgid:<oid>`; #325's cursor check assumes the same). If they often don't, every search across meetings returns `stoppedBy: "account unknown"`. It says why, so it fails loudly, not silently. If #335's counts show that, narrow the stop to a renewal during the search.
  - **Open nits (in the PR):**
    - the stop note could suggest searching one meeting with `meeting`;
    - the tools.ts text leaves out "once the account is known";
    - the "nameless" naming goes against GLOSSARY;
    - `requireNamedSession` is the name of both a function and an option;
    - a missing test: no chat session at the start, and the first one captured names no user.
- **#342 (`b50c2a7`), Part of #335: the dev-only token counter.**
  - **What it reports:** `api_traffic` returns `tokenUsers: { chatsvc, csa, mt, substrate, sharepoint }`, each `{ named, unnamed }`.
  - **How a token counts:** once per service, by a SHA-256 digest of its credential headers only. The digests are kept in a bounded in-memory set (64), never stored or returned. `record: true` counts the sessions already held. The counts carry across recording windows until `clear`.
  - **Who counts:** only the sideloaded copy (`COUNTS_TOKENS`, read from the manifest at load) and only while recording. The web store copy does nothing.
  - **No feature string:** ADR 0003 now says a dev-only, additive field the server never checks needs none, so store users on 1.6.0 see no `missingFeatures`.
  - **Limits:** SharePoint reads 0/0 when no request carried a token, since it's read with cookies. A service-worker restart can count a token again, so the counts are an upper bound.
  - **Review:** two fresh rounds. Round 1's blocker was that it counted changes to the stored session, not tokens. Round 2 had no blockers.
  - Before the merge, `main` with #341 plus #342 passed the full suite locally (1361 passed, 9 skipped).
- **Release:** `version.yml` (level=auto) cut **v0.3.118** and **ext-v1.7.0**. npm showed 0.3.118 within a few minutes, and `npm i -g mcp-teams@latest` installed it on the Mac.

**Next:**
- **#335's live check** (counts only, needs the maintainer's OK for each run).
  1. In the sideloaded 1.7.0, `api_traffic { record: true }`.
  2. Use Teams normally, ideally through one 401 renewal, then call `api_traffic` again.
  3. Record `tokenUsers` on #335 with a recommendation on #332's option (c), and on narrowing #341's stop if chatsvc shows tokens that name no user.
- **#35 Q1, still unanswered:** the four small items as one agent PR (clear the traffic log in `forgetAccount`; log the end-time write; cross-reference the 2 s floor; read-only `running`/`peerCount` getters plus a no-private-fields rule in `docs/testing.md`), "Closes #186", "Part of #35". After that come Q2 (the minor bugs) and Q3 (the refactors); details are in the section below.

**The work PC (Windows) update:** its live install is the git checkout `C:\Orca_Project\mcp-teams` (not a global npm install), on 0.3.106 with extension 1.2.2 as last seen. `send_to_self` needs server 0.3.113+ and extension 1.3.0+. Steps:
1. In the checkout, `git pull` on `main`. Run `npm ci` if `package-lock.json` changed. Then `npm run build`, and check that `dist/build.json` says 0.3.118.
2. Restart every running mcp-teams process: the manager's `restart teams`, or `/mcp`, plus any fallback child outside the manager (see the 2026-11-30 Windows sections). Then check `~/.mcp-teams/server.log` for no `start` line still on an old `v=`.
3. Run `reload_extension`, or `node dist/index.js reload-extension`. It updates `%USERPROFILE%\.mcp-teams\extension` and reloads it. If the extension was loaded from another folder, run `node dist/index.js setup` once.
4. Check that `get_version` shows server 0.3.118, extension 1.7.0 and `restartNeeded: false`. If there's no Teams session, click into the Teams tab.

The other mcp-servers session asked for these steps. It is adding `send_to_self` to the PC's `expose.json` allowlist.

**Waiting on the maintainer:** the #335 live check's OK; #35 Q1; the Windows PC update above; the live look at editing in the send window (#319); #217's web store check on a clean profile.

**Suggested skills:** `grilling` (#35 Q1–Q3), `tdd` (#35's agent PR), `code-review` (fresh, never by the author), `teams:troubleshoot` (if the Windows update or the live check goes wrong).

## Resume here (session of 2026-12-02 → 12-05, Mac: #332 built but not reviewed; #35 half-decided)

`main` = `81fb0a0`. Since the last section, only docs have landed: #337 (Windows rules, above) and #339 (README images). The last release is still **0.3.117** with extension **1.6.0**, and the Mac runs it. No PR is open. Nothing unreleased is on `main` except docs.

**In flight: pick these up first.**
- **#332, built and not reviewed.** It lives in the agent worktree `.claude/worktrees/agent-a18fefa272659fc1f`, on branch `worktree-agent-a18fefa272659fc1f`, based on `ace5ee0`. It is not pushed.
  - **Commits:** `eaa2e57` (red: the last `tenants.test.ts` test now expects the search to stop) and `437d84b` (the fix).
  - **What it does:** `search_transcripts` across meetings stops with `stoppedBy: "account unknown"` and a note, once a renewal brings a token that names no user. It reads nothing more with that session. A named meeting, or a real switch, still fails as account changed.
  - **Docs:** the `src/tools.ts` description now lists all four `stoppedBy` values, and the README and the snapshot are updated.
  - **Author's results:** the red test failed for the right reason. `npm test` and the Node 20 run pass (1338), and the load loop passed 12 of 12.
  - **The fresh `/code-review` was cut off** when the session ended (2026-12-02). **Next:**
    1. Rebase the branch onto `main`.
    2. Run a new fresh review. The brief: check that the stop reads nothing more, that a real switch can't be swallowed as "account unknown", and the result shape (`meetingsSearched` counts the stopped meeting).
    3. Fix any blockers.
    4. Push and open a PR, "Closes #332".
  - The author's open points for that review: the tool description now names "limit" too; `meetingsSearched`; and the note's wording ("search again in a moment").
- **#35, the last plan decision: Q1 of 3 was asked and not yet answered.** An audit against `main` at 0.3.117 (2026-12-02) found:
  - **Done** through #186–#190 (#281, #299, #237): all Tooling and docs, 8 of 9 Tests, and 10 of 12 Safe-behaviour items.
  - **Still open:**
    - **Tests:** tests read private state (`peers`, `ping`, `turns`, `restartHub()`, `closeSlowPeer()`).
    - **Safe behaviour:** `imdisplayname` stays empty while mt is throttled (`bg:2128,2139`); the recording's end-time write is swallowed (`bg:1921-1925`).
    - **All 10 Refactors:**
      - item C (the 401 path clears `ctx.tabs`);
      - item D (`forgetAccount` leaves the traffic log, a privacy edge);
      - positional parameters (`bridge.call`/`send`);
      - the `LOST_CALL.tooLarge` cast;
      - the 2 s floor defined twice (`bridge.ts:486`, `bg:2502`);
      - the literal-only `lostCall` scan;
      - a dropped peer's slots freed early;
      - two #41 non-blockers;
      - item F smells;
      - a discarded tab gets no retry (`bg:841`).
  - **Q1, asked:** do the plan's four small items as one agent PR:
    1. clear the traffic log in `forgetAccount`;
    2. log the end-time write instead of swallowing it;
    3. cross-reference the 2 s floor;
    4. add read-only `running`/`peerCount` getters, plus a `docs/testing.md` rule that tests never read private fields.

    That would also close **#186**, whose checklist is otherwise done. The recommendation was yes, with "Closes #186" and "Part of #35".
  - **Still to ask:** Q2, do or drop the other minor bugs (`imdisplayname`, slots freed early, discarded tab with no retry); Q3, drop or accept the pure refactors. Then close or retitle #35.
- **#335, waiting on the maintainer's go-ahead:** the read-only live check of how often real tokens name no user. It can't be done with today's code: `api_traffic` keeps header names only, and reading Teams' stored tokens is off-limits. It first needs a small dev-only counter in the extension, built test-first, then a counts-only run with the maintainer's OK. Its result decides #332's wider option (c).

**Waiting on the maintainer (not agent work):**
- Click into the Teams tab, so 1.6.0 captures a session.
- The live look at editing in the send window (#319): send to someone, edit, then Send.
- #217's web store copy check on a clean profile.
- Update the Windows PC to 0.3.117 with extension 1.6.0.

**Working rules from this stretch** (on top of those above):
- **Every code change:** a test-first subagent in its own worktree; a red `test:` commit first; then a fresh `/code-review` by a different agent. Review findings go back to the author through `SendMessage`. Send-safety and account-safety fixes get a fresh re-review.
- **Merging:** one PR at a time, with the full 40-character `--match-head-commit`. Read it with `gh pr view N --json headRefOid`; never type it from memory, as a typo is refused. Before merging the second of two PRs that touch the same file, run the overlapping tests on `main` plus the second PR in a temporary worktree.
- **The required check:** it's now `test`, a gate over four `npm test (os, Node)` legs (#331). A `name:` on that job would rename it and block every PR.
- **Releases:** one per batch, `level=auto`. Predict the extension's version from the commit types under `extension/`: past 1.0, `feat:` bumps the minor. After `npm i -g`, look for `server restart name=teams` in `~/.mcp-local-manager/manager.log`, then run `get_version`.
- **"Send-safety files":** `accountUnsure`, `oldTokenDrop`, `sendWindow` and `autoSend` (`test/integration/`). One subagent ran a different set by mistake.
- **Live checks:** read-only, and printing counts only, for example the #23 id check through `readMessages`. `probe` is off in the Mac's Chrome.

**Suggested skills:**
- `code-review`, for #332's review, given to a fresh subagent.
- `grilling`, for #35's Q1–Q3, one at a time as the maintainer prefers.
- `tdd`, for #35's agent PR and #335's counter.
- `teams:troubleshoot`, if the Teams tab doesn't come back.

## Resume here (session of 2026-12-02, Mac, day: #330, #331, #333, #334 merged; 0.3.117 released)

`main` = `30fc8b2` (`chore(release): v0.3.117 (extension 1.6.0)`). The last release is **0.3.117**, with extension **1.6.0**, and the Mac runs it.

**Merged.** Each PR was built test-first by a subagent in its own worktree, red commit first, and had at least one fresh `/code-review` with no blocker left. Each was merged one at a time with `--match-head-commit`.

| PR | Closes | What |
|---|---|---|
| #330 (`fe516ca`) | #327 | `get_meeting`, `read_transcript` and `search_transcripts` take the account snapshot before `resolveMeeting` and pass it down to `fetchMessagePages`. The sessions-cache path checks it too. A switch during the meeting lookup fails as account changed, with no page read. |
| #331 (`ce2b9d3`) | #23 Q1 | CI runs `npm test` on Node 20 and 24, on Linux and Windows: a matrix job `npm-test`. The required check `test` is now a gate job that needs the matrix, has `if: always()`, and fails unless every leg passed. `test-windows` is gone. Releases build on Node 24. `engines` stays `>=20`. `test/unit/nodeVersions.test.ts` pins all of this. |
| #333 (`3618fff`) | #329 | `transcriptOf` checks the snapshot before the SharePoint request (ahead of any cache lookup) and after it, and fails with its own `TRANSCRIPT_ACCOUNT_CHANGED`. A search across meetings fails as a whole on a real switch, but still skips a meeting when the renewal isn't a switch. |
| #334 (`1ce93a8`) | #217 | Native pairing for a web store copy. The token travels only over the native stdio port, or in a relayed native hello. Order: `pairing.json`, then the token native handed over, then a pasted token. A differing native token replaces a pasted one (`tokenFrom: "native"`). An unpaired copy waits 1 h after a failed native attempt, and Reconnect retries at once. The trust argument is in ADR 0006. |

**Notes:**
- **Combined tests before the second merge:** for #324/#325 and #333/#334, the overlapping tests ran on `main` plus the second PR in a temporary worktree before that PR was merged. That's because CI tests each PR only against the `main` it was opened on.
- **#217's manual check stays with the maintainer:** a web store copy on a clean profile with no `pairing.json` should connect natively, then over TCP after the host is disabled.
- **The 0.3.117 release** (run 46882341984, `level=auto`) shipped #330, #333 and #334. The extension went 1.5.0 → 1.6.0, because #334 is a `feat:` under `extension/`.

**Decided this session:**
- **#23 Q2:** checked live, read-only, with counts only, through `readMessages` because `probe` is off in that browser. 106 of 106 chatsvc message ids across 3 chats exactly equal `originalarrivaltime` in ms, so `msOfKey` needs no change.
- **#23 Q3:** channel features are recorded as tested against fakes only, an accepted unknown (#328, merged as `33fb30b`, in the README and `docs/testing.md`).
- **#217:** four decisions, plus a Q2 refinement (native replaces a pasted token).
- **#332 (b):** after a renewal whose token names no user, `search_transcripts` across meetings stops, returns what it found with a `stoppedBy` reason, and reads nothing more with that session. It's now `ready-for-agent`.
- **#335:** a read-only live check (counts only) of how often real tokens name no user. It decides #332's wider option (c). `needs-triage`.

**The Mac runs 0.3.117.** `npm i -g` ran at 12:40:47Z. At 12:40:48Z the manager restarted `teams` ("launch target changed", 34399 → **47766**). `get_version` shows server 0.3.117, extension **1.6.0**, `restartNeeded: false`. The Teams tab had made no call since the extension reloaded, so the session wasn't captured yet: click into the tab.

**Cleanup:** every agent worktree and PR branch from this session is removed. Only the main checkout is left.

**Plan page:** updated. #327 and #329 are closed. #23 Q1 is done in #331. #217 is merged and waits on the release and the web store check. #332 and #335 are added.

**Next:**
- #332, test-first.
- #335's live check, which needs the maintainer's OK.
- The live look at the edit-before-send window (#319).
- #217's web store check.
- Update the Windows PC to 0.3.117 with extension 1.6.0.
- Remaining plan decisions: #35.

**Rules learned on the Windows PC** (from the 2026-11-30 Windows session, not recorded before):
- **`$env:TEMP`:** it's an 8.3 short path (`C:\Users\XXXX~1\…`) that some PowerShell cmdlets can't resolve. Use the long path.
- **Text edits:** a Python heredoc that writes `\b` into a regex leaves a backspace character. Make such edits in Node, or with Edit.
- **HyperFrames:** the plugin's `faceless-explainer` workflow is retired; its knowledge lives in the `hyperframes` skill. Run its CLI as `node <skills>/hyperframes/scripts/plugin-cli.mjs <cmd>`.

## Resume here (session of 2026-12-02, Mac, early morning: 0.3.115 and 0.3.116 released; #183 and #77 closed)

`main` = `3e977dc` (`chore(release): v0.3.116 (extension 1.5.0)`). The last release is **0.3.116**, with extension **1.5.0**, and the Mac runs it.

- **0.3.115** (run 46756273546, `level=auto`; the extension stayed at 1.4.0) shipped two Dependabot PRs. Each was reviewed by a subagent, then merged one at a time:
  - **#321, `ws` 8.22.0 → 8.23.0:** a security fix for a remote out-of-memory attack by ping flooding (`maxPendingAutoPongs`). It has no breaking changes, and the private `_receiver._maxPayload` the hub sets is unchanged.
  - **#322, `cross-spawn` 7.1.2:** a test-only, indirect dependency. Its Windows quoting fixes don't touch our one use, which passes its arguments as an array.
- **#183 decided item by item on 2026-12-01**, with the maintainer. It's now closed, with the decisions table in its closing comment.
  - **Items 1 and 4 stay as they are.** Item 1 keeps the five unsure checks, and every new send path needs its own unsure → refused test. Item 4 keeps one `OLD_TOKEN_WINDOW_MS`.
  - **#324, items 2 and 3,** merged as `151d696`:
    - `READS` (now including `probe`) and `NOT_READS` are exported. `test/integration/readsList.test.ts` checks that every handler is in exactly one.
    - `sendTo(…, ctx, { wait, repeatable, cap, recheck })` passes the capture, not its `oid`. No behaviour change.
  - **#325, item 5,** merged as `4df559d`: a `read_messages` cursor carries a keyed HMAC **account tag**.
    - The **cursor key** is 32 random bytes in `chrome.storage.session`, and the tag is the first 16 bytes of HMAC-SHA-256 of the `oid`.
    - Refused: another account, a key from before a browser or extension restart, no tag, a tampered tag, or no account known yet. Each page's session (`cap.oid`) must also be the tagged account, which refuses tokens that name no user.
    - The work is split into a red commit (`f2edab9`, 16 failing tests) and the fix. The first review's send-safety point (check each page's session) was fixed, and a fresh re-review found no blockers.
    - `test/helpers/fakeChrome.ts` gained an opt-in `namedSessions` option: preset tokens that name `ME_OID`.
  - Before merging #325 on top of #324, the overlapping tests passed on the two combined (9 files, 191 tests) in a temporary worktree.
- **#77 closed:** the first-page switch check and the three #141 test nits were already done in #302 (0.3.108, checked against `main`), and #325 did the cursor item. Its closing comment lists the known gaps that remain:
  - SharePoint 401s don't recapture.
  - A token without an `oid` never counts as a switch.
  - `get_meeting`'s `readSessions` may have the same lookup gap.
- **0.3.116** (run 46816656150, `level=auto`) shipped #324 and #325. **The extension is 1.5.0, not 1.4.1:** `feat(extension):` bumps the extension's minor version, since that line is past 1.0. The server stays a patch on 0.x.
- **The Mac runs 0.3.116.** `npm i -g` ran at 05:32:31Z. At 05:32:46Z the manager restarted `teams` ("launch target changed", 64224 → **34399**), and `get_version` shows server 0.3.116, extension **1.5.0**, `restartNeeded: false`.
- **Cleanup:** both agent worktrees (`agent-aeca376a…`, `agent-a7a6a1aa…`), their local branches and the two PR branches are removed.
- **Plan page:** #183 is decided and ticked, with its table row updated. #317, #319 and #321/#322 are marked released.

**Next:**
- A live look at editing in the send window (#319): send to someone, edit, then Send.
- Update the Windows PC to 0.3.116 with extension 1.5.0.
- The plan page's remaining decisions: #35, #23 and #217.

## Resume here (session of 2026-12-01, Mac, night: #318 and #320 merged; 0.3.114 released by hand)

`main` = `d470ae5` (`chore(release): v0.3.114 (extension 1.4.0)`). Neither merge started a release run. **0.3.114** (extension **1.4.0**) was then the first release cut by hand: `level=auto`, run 46752042968, all steps green, including "Check the last release" (the npm step no test covers). npm showed it as `latest` about 3 minutes after the publish step.

- **#318 merged** as `6a2309c` (Closes #317): **releases are cut by hand.**
  - `gh workflow run version.yml --ref main -f level=auto|patch|minor|major|republish`. `version.yml` has no push trigger, so merging no longer publishes.
  - `auto` bumps from the commit messages since the last `vX.Y.Z` tag. Milestones take an explicit level: 0.4.0 for the native host (#123), 0.5.0 for the launcher (#304). `feat:` stays a patch on 0.x.
  - A tag whose npm publish failed blocks further bumps until `level=republish` publishes that tag. Only npm E404 counts as unpublished; any other npm error stops the run. An unpublishable tag is deleted by hand. Runs off `main` fail.
  - ADR 0005 (`docs/adr/0005-release-on-demand.md`) records why: 113 releases of 0.3.x in six weeks, 35 of them shipping no code.
  - Reviewed twice by a fresh subagent, no blockers; the review points were fixed. The "Check the last release" npm step has no test and is first exercised by a real run.
- **#320 merged** as `2ebf678` (Closes #319): **edit before Send.**
  - The send confirmation window lets the user edit a message to other people before Send (textarea, an "Edited" marker, Undo edits). Notes to self (`48:notes`) stay read-only, and the worker refuses edits to them.
  - An empty edit, one over 28,000 characters, or a non-text edit is refused with the window kept open.
  - The AI gets `edited: true` and `text` (the user's version) with the outcome, sent or not. `send_message`'s description says to resend the user's text after a failed edited send.
  - **The first review's blocker:** during a post, typing or Undo re-enabled Send, and the worker didn't refuse a second `confirm:decide`, so a message could post twice. Fixed: the worker refuses `decide` while `p.sending`, and the window goes read-only with Send off once clicked. A test fails without the guard. Line-ending-only changes (CRLF → LF from the textarea) no longer count as edits. A fresh re-review found no blockers.
  - `confirm.js` (the window's DOM) has no test harness; it needs a live look.
- **`send_to_self` verified live** by the maintainer on 0.3.113, after a `/mcp` reconnect. Until then this Claude Code session's tool list was from before 0.3.113.
- **The Mac runs 0.3.114.** `npm i -g` at 21:52:08Z; at 21:52:29Z the manager restarted `teams` ("launch target changed", 31725 → **82823**), and `get_version` shows server 0.3.114, extension **1.4.0**, `restartNeeded: false`.
- **Open PRs:** #316 (the working rules below came from it; it will be closed as superseded), and Dependabot's #321 (`ws` 8.23.0) and #322 (`cross-spawn` 7.1.2). **Open issues (14):** #304, #217, #186, #183, #173, #123, #122, #111, #103, #96, #77, #35, #25, #23.

**Working rules** (carried over from #316, still valid):
- The user sends tasks in batches of three, with standing rules: the lightest safe way to run each, worktree subagents for file changes, `/code-review` by fresh subagents (never the author), merges with `--match-head-commit`, and a report of how each task ran. Review findings go back to the author through SendMessage; a send-safety blocker gets a fresh re-review.
- Commit with `git commit -F <file>`, since a hook blocks some words in inline Bash. A push typed while on `main` is blocked by the git guardrail, even to another branch: switch branch in one command, push in the next.
- PR titles and commit subjects say "closes #N" or "fix: #N" only when the issue should close on merge; otherwise "Part of #N" in the body.
- Before merging a stale PR, check it with `git merge-tree --write-tree --name-only main <branch>` (#307 conflicted in `docs/testing.md` after #310).
- Merging no longer releases (#318). Merge one at a time, cut a release by hand when wanted, and wait for npm to show the version before installing.
- Agent worktrees stay locked after their agent ends: `git worktree unlock`, then `git worktree remove --force`, only after the PR merged.
- Give each subagent its own `mktemp -d` folder for commit messages and logs; agents sharing the session scratchpad overwrote each other's files.
- Never wait with `until ! pgrep -f "<text>"` (it matches itself); wait in the foreground or with `gh pr checks --watch` / `gh run watch`. `testLoad.test.ts`'s signal cases can fail locally in agent worktrees: noise there, not a regression.
- Live Teams checks are read-only by default (counts and hosts, no sends unless asked). `api_traffic` paths can contain the user's address, so don't quote them.
- Suggested skills: `tdd`, `code-review`, `teams:troubleshoot`, `domain-modeling` (ADRs, for example #304 or #217), `grilling` (the open decisions), `orchestration` (only long parallel work such as #304 or #123).

**Next:** a live look at editing in the window (send to someone, edit, Send); the Windows PC to the new version; then the plan page decisions #183, #35, #23 and #217.

## Resume here (session of 2026-12-01, Mac, late evening: #307, #313 and #314 merged; send_to_self shipped in 0.3.113)

`main` = `7c3c705` (`chore(release): v0.3.113 (extension 1.3.0)`). The last release is **0.3.113**, with extension **1.3.0**. #307, #313 and #314 were merged one at a time, each releasing.

- **#307 (#103 R1, `STUCK_MS` = 60 s), reviewed:**
  - It conflicted with main in `docs/testing.md` after #310. Main was merged into its branch as `5e1b6d4`, keeping both unit-row edits, and the affected tests and CI passed.
  - **Idle-tab live check** (api_traffic, 19:29:38–19:33:01Z, counts and hosts only, no sends): an idle signed-in tab calls in **bursts about 17 min apart** (19:15:24, then 19:32:26–36), and each burst includes signed-in calls. `lastTeamsCall` and `lastSignedInCall` ended at the same moment. The rule only fires when unsigned calls run more than 60 s past the last signed-in one, so **`STUCK_MS` stays 60 s**.
  - Known, not fixed: in the ~9 s at the start of a burst, before its first signed-in call, both the old and new rules can briefly read "stuck". A larger `STUCK_MS` wouldn't help.
  - Merged as `e538499`, released as **v0.3.111** (`2c33b30`).
- **#313 (Fixes #309):** once a request's deadline has passed, a timed-out fetch names the time limit, whichever timer fired first. The deadlines test is now deterministic (20 of 20 runs). Reviewed with no blockers; merged as `3e7fb38`, released as **v0.3.112** (`323f5c6`, extension **1.2.6**).
- **#314 (Fixes #311), `send_to_self { text }`:**
  - It posts only to your own `48:notes`, enforced in the extension too, with no window. Plain text up to 4,000 characters. It answers with the message id (from the Location header) and time, or fails at once with "Nothing was sent: …".
  - It needs **extension 1.3.0**, a new `sendToSelf` feature (ADR 0003 gate).
  - **The first review's blocker:** with an expired session, it opened a background tab and waited up to 60 s. That's fixed (a 401 fails at once, and it never opens a tab or waits out throttling), and a fresh re-review confirmed it, plus `send_message` unchanged and 48:notes as the only target.
  - It also rewords `list_teams` and `list_chats` so no read tool names `send_message`.
  - Merged as `bed33e9`, released as **v0.3.113** (`7c3c705`, extension **1.3.0**). The Location header id is not yet verified live: no real `send_to_self` has been sent.
- **The Mac runs 0.3.113.** `npm i -g` at 20:55Z; at 20:55:29Z the manager restarted `teams` (15573 → **31725**, `start v=0.3.113`), and extension **1.3.0** connected at 20:55:34Z.
- **mcp-servers-f3** (the mcp-local-manager session) was told that `send_to_self` shipped in 0.3.113 with extension 1.3.0. It can now allow it on the remote `expose` gateway, with the user's OK. All three worktrees are removed.
- **Plan page** rev 25: #103 R1 ready, #309 → #313 and #311 → #314, all with CI green.
- **testLoad note:** `test/system/testLoad.test.ts`'s signal cases sometimes fail locally inside agent worktrees ("expected 0 to be greater than 0"). They pass on main and in CI; the cause isn't known yet. It is **not** the `.claude/**` exclude, as first thought.

**Next:** one real `send_to_self` (check the id and time); update the Windows PC to 0.3.113 and extension 1.3.0. After that, the plan page's decisions: #183, #35, #23 and #217.

## Resume here (session of 2026-12-01, Mac, evening: #103 R2 and #305 released, send_to_self approved)

`main` = `origin/main` = `acecd0d` (`chore(release): v0.3.110`) before this PR. The last release is **0.3.110**, with extension **1.2.5**.

- **#308 (#103 R2) merged** as `d9b2050` (`--match-head-commit f5f2add…`), released as **v0.3.109** (`88d90d3`, extension **1.2.5**).
  - The recovery (helper) tab's calls no longer move `lastTeamsCall` / `lastSignedInCall`, and a late-noted older call never moves them back.
  - Its worktree and branch are removed.
- **#310 merged** as `aeb0bd0` (`--match-head-commit ba75137…`), released as **v0.3.110** (`acecd0d`). It closes **#305**: a system test run directly without a build fails once per file, with `dist/<file> is missing: run npm run build first`. Its worktree and branch are removed.
- **The Mac runs 0.3.110.**
  - `npm i -g` at 19:28:20Z. At 19:28:28Z `manager.log` shows `launch target changed name=teams`, then `server restart`, and pid 41464 was replaced by **15573**, which logged `start v=0.3.110`.
  - The 0.3.109 install earlier did the same: 19:00:11Z, pid **40519**.
- **#307 (#103 R1, `STUCK_MS` = 60 s)** is open, CI green, waiting on the idle-tab live check. The question is whether an idle signed-in Teams tab makes a signed-in call at least once a minute. Worktree `.claude/worktrees/agent-aeec3ef047c9f6582` is kept until it merges.
- **#309 opened:** `deadlines.test.ts:77` (#188 time limit) flaked on `test-windows` for #306. The fetch's own "did not answer within 0.4 s" timeout beat the deadline message. A `/tdd` worktree subagent is making it deterministic.
- **#311 opened, approved by the maintainer:** `send_to_self { text }`.
  - It posts only to your own `48:notes` chat. It has no target parameter and needs no Send click. Plain text, capped at 4,000 characters. It returns the message id and time, and fails fast with no session or tab.
  - It also rewords `list_teams` and `list_chats` so no read tool names `send_message`.
  - Requested by the mcp-local-manager session for its remote `expose` gateway (mcp-local-manager#173). That session adds the tool to the remote allowlist only after the release; I'll tell it the version.
  - A `/tdd` worktree subagent is building it.
- **Plan page** rev 22:
  - #103 R2 is marked merged and R1 as #307;
  - #21 and #22 are marked closed;
  - #305 is marked closed by #310;
  - #309 and #311 are added as in progress.
- **Leftover loops killed:** two wait loops from the #299 subagent had run for about 24 h. `until ! pgrep -f "gh pr checks 299"` matches its own command line, so it never ends. Subagent briefs now say to wait in the foreground or with `--watch`.

**Next:** the #307 live check, then merge #307; review and merge the #309 and #311 PRs; then tell the mcp-local-manager session the `send_to_self` version.

## Resume here (session of 2026-12-01, Mac: close-now items done, plan page decisions refreshed, #103 in progress)

`main` = `origin/main` = `60261f2` before this PR. The last release is still **0.3.108** (extension 1.2.4). No Teams calls were made this session.

- **Plan expansion (overnight, 2026-11-30 → 12-01):** the plan page ([mcp-teams: plan for the open issues](https://claude.ai/artifact/QXUe8YVbUny9n62UdHkZ3a)) gained a **Resolution paths** section for the ten issues that had stopped at a decision or check. Three Plan subagents researched them, and their key claims were spot-checked against the code and logs.
- **Close-now items, done on GitHub:**
  - **#21 closed.** Its own items are done. The ADR 0002 launcher now has its own issue, **#304** ("Versioned launcher (ADR 0002, 0.5.0)"), with ADR 0002's decisions 1–6 as acceptance. The native-messaging hub stays in #123.
  - **#142 closed** as settled on this Mac. `manager.log` on 11-30 shows `launch target changed name=teams` → `server restart` at 17:59:53Z (→ 14504, 0.3.106), 19:11:54Z (→ 9695, 0.3.107) and 19:50:54Z (→ 69790, 0.3.108).
  - **#22 closed.** Gap 2 (a click in the last instant on a replaced connection) is accepted as a known limit, noted in **#25**. The `hubInfo` idea is dropped. Gap 1's work went to #192 earlier.
  - **#183:** items 1 (the four account-unsure checks, each already tested) and 4 (one `OLD_TOKEN_WINDOW_MS`) are ticked in a comment. Items 2, 3 and 5 wait on the maintainer.
- **#305 opened:** `test/system/nativeHost.test.ts`, run directly with vitest on a checkout with no `dist/`, fails all 40 tests with no clear message (`npm test` is fine, since it builds first). It proposes a vitest `globalSetup` that builds, or a first check that says "run npm run build first".
- **Plan page rev 19:** "Your decisions and live checks" now has each recommendation inline:
  - #183 items 2, 3 and 5;
  - #35's four items, plus test getters and a rule;
  - #103 R1 and R2;
  - #23 on Node 20 and 24;
  - #217, #111/#96, and the Mac's manager question;
  - #21, #22 and #142, ticked as closed.
  The new live checks:
  - #122: the service-worker console steps;
  - #173: 24 h of the Windows PC's server.log on 0.3.108;
  - #111: the Windows `watch: ["<checkout>/dist/build.json"]` entry, then a build check;
  - #23: the counts-only check that chatsvc ids are timestamps.
- **#103, in progress** in `/tdd` worktree subagents from `60261f2`. Neither is merged:
  - **R1:** a separate `STUCK_MS` (about 60 s) in `src/sessionNote.ts`, used for the stuck check and `serverLog.ts` `staleOf` instead of the 5 min `IDLE_MS`.
  - **R2:** the recovery tab's calls no longer count as the user's tab (`noteTeamsCall`).
  - Each gets a `/code-review` and its own PR with "Part of #103".

**Next:** review and merge the #103 PRs; then the decisions on the plan page (#183, #35, #23, #217) and the live checks.

## Resume here (session of 2026-11-30, Mac, late night: batch 2 merged as 0.3.108)

`main` = `origin/main` = `db5c315` (`chore(release): v0.3.108 (extension 1.2.4)`). The last release is **0.3.108**, with extension **1.2.4**. No Teams calls were made this session.

- **#301** (the section below) merged as `70d7bb6` (`--match-head-commit 37ba45b…`, CI green). No release. Its branch and worktree are removed.
- **0.3.107** (`6fd95c1`, extension 1.2.3) was cut by #299's merge, as the section below says. The Mac ran it as `teams` child **9695** from 19:11:54Z until 0.3.108 replaced it.
- **#302, batch 2 of the plan:** two `/tdd` worktree subagents worked from `b86b0d8`. Their branches were merged into `fix/batch2-186-77`.
  - **#186 leftovers ("Part of #186"):**
    - `scripts/test-load.mjs` sends its signal on to its vitest copies, force-kills them after 5 s, and exits 143 or 130. A failing test came first: `test/system/testLoad.test.ts`, skipped on Windows.
    - `until()` takes an async condition, so `untilNothingRuns` and `measureMemory.test.ts` wait for conditions, not sleeps. The process helpers are in `test/helpers/processes.ts`.
    - A test for `list_teams({openTab: true})` whose only tab closes mid-call.
    - #195's leftover: `restartNeeded.test.ts` uses `readVersion`, split out of `getVersion()`.
    - **Still open:** the tests that reach into private state (`closeSlowPeer()`, `turns`, `restartHub()`) wait on #35.
  - **#77 account switch ("Part of #77"):**
    - `read_messages` takes its `accountSwitches` snapshot before `resolve`, and `fetchMessagePages` checks it before each page. A switch during the lookup now fails with `MESSAGES_ACCOUNT_CHANGED`, with no page requested.
    - The three test nits: tests 7 and 7c use a frozen clock, 2b accepts a wait of 900–1000 ms, and `requestWithTurn` sends a `deadline`.
    - **Still open:** the cursor item waits on #183.
  - **Review:** a `/code-review` per branch (Standards and Spec as fresh subagents) found no blockers.
    - The one should-fix was applied as `e934e8c`: the test-load test checks that vitest copies are running as the signal goes out.
    - **Below the bar, not changed:** a duplicated account check in `fetchMessagePages`, and the same lookup gap may exist in `get_meeting`'s `readSessions`.
  - **Tests:**
    - #186 branch: `npm test` and Node 20 passed 1217 each.
    - #77 branch: `npm test` and Node 20 passed 1215 each.
    - Combined branch: the changed files passed (51/51), and `testLoad` passed on Node 20. CI was green.
  - **Title:** the PR title avoids "fix: #N", because the merge commit carries it and would close the issue.
  - **Merge:** merged as `4e241ea` (`--match-head-commit e934e8c…`; `closingIssuesReferences` empty). `version.yml` run 46498291769 cut **v0.3.108** (`db5c315`). npm showed 0.3.108 at 19:50:24Z.
- **The Mac runs 0.3.108.** `npm i -g mcp-teams@latest` finished at 19:50:42Z. Manager 66328 logged `launch target changed name=teams reason=local` at 19:50:54Z, and child 9695 was replaced by **69790**, which logged `start v=0.3.108`.
- **Plan page** ([mcp-teams: plan for the open issues](https://claude.ai/artifact/QXUe8YVbUny9n62UdHkZ3a)), updated:
  - #241, #242, #195 and #189/#190/#192 are closed by #299 (0.3.107).
  - #188 is closed.
  - #186 and #77 are mostly done in #302 (0.3.108), with what each still leaves open.
  - The #299 decision is ticked.
- **What's left on the plan page:**
  - **Your decisions:** #183 (5 items), #103 (2 rules), #22, #35, #23 (a Node 22 CI leg), #21, #217, #111/#96/#142, and the Mac's skills question.
  - **Your live checks:** #123 native (Windows and Mac), #122, Edge, #23's ids and channels, #173 on 0.3.108.
  - **Then the rest of batch 2:** W2 (#103) and W4 (#22, #35), and #77's cursor item after #183. 0.4.0 (#217, then #123) comes after that.

**Next:** the decisions and live checks above. On the Windows PC: pull, `npm run build` and reconnect to run 0.3.108, and restart Claude Desktop once more.

## Resume here (session of 2026-11-30, Mac, night: #299 merged as 0.3.107, issues closed, plan page)

`main` = `origin/main` = `6fd95c1` (`chore(release): v0.3.107 (extension 1.2.3)`). The last release is **0.3.107**, with extension **1.2.3**. No Teams calls were made this session.

- **#299 got review fixes, then was merged.**
  - **Review:** a two-axis `/code-review` (Standards and Spec, as fresh subagents) found no blockers and three should-fixes. A `/tdd` worktree subagent fixed them on the PR branch, `181b011` → **`12efb52`**:
    - `57f60f9` (test) and `47e3ae6` (fix): a cancelled `reload_extension` now also ends its 1 s pause and its polling for the reconnect (`src/bridge.ts` `reloadExtension`), failing as `LOST_CALL.withdrawn`.
    - `8afe70f`: `relay()`'s `takeover` flag is now `relayedBefore` (`src/hub.ts`). The "(or served)" JSDoc is dropped, and the `nativeHost.test.ts` test says "moves to another holder", since GLOSSARY.md avoids "takeover".
    - `12efb52`: `withDeadline`'s JSDoc (`extension/background.js`) says writes stay on the view.
    - `npm test` and the Node 20 run each passed 1214, and CI was green.
  - **Merge:** **#299** merged as `b86b0d8` (merge commit, `--match-head-commit 12efb52…`). It closed #189, #190, #192, #195, #241 and #242. `version.yml` run 46490928087 cut **v0.3.107** (`6fd95c1`). `npm view mcp-teams dist-tags.latest` showed 0.3.106 for about 2.5 min, then 0.3.107.
- **#188 is closed.** GitHub closed it at the merge, because commit `63efb5c`'s message "fix: #188 …" counts as a closing keyword. A comment says the checklist is done and that the 11-17 lost send predates the #172 fix. **Watch for this:** a `fix: #N` subject closes #N on merge, even when the PR body says "Part of #N".
- **#124 is closed** as not planned: the Hub PC had no Chrome running. The comment notes that the hourly health check will keep reporting it unless it skips runs where no browser is running, and that the Hub PC still runs server 0.3.98.
- **#162 is closed** as a duplicate of **#122**. Its later occurrences were #122's stuck-at-sign-in state, and #122 has a comment linking it.
- **The Mac runs 0.3.107.** `npm i -g mcp-teams@latest` finished at 19:11:43Z. Manager 66328 logged `launch target changed name=teams reason=local` at 19:11:54Z, and child 14504 was replaced by **9695**, which logged `start v=0.3.107`.
- **Skills through the manager, now traced in `~/orca/mcp-servers` (`main` 3b9753a, the same as the running dist):**
  - **Why teams is `served`:** mcp-teams, opened with a 2025 initialize, announces no skills extension, so `src/skills/source.ts:104-125` puts it in the folder family. It is `served` from `<package>/skills` (`kind=package`, `src/skills/locate.ts:86-88`).
  - **`skills/list`** is answered from that index (`src/modernHttp.ts:517-520` → `src/skills/serve.ts:40-43`) without calling the child. That's where Claude Code's `teams:*` skills come from: Claude Code 2.1.332 has a `skills/list` client.
  - **`resources/list`** answers `{resources: []}` (`modernHttp.ts:521-527`), which is why `ListMcpResourcesTool` is empty. Only `resources/read skill://…` is served.
  - **So Claude Code doesn't need `skill://` resources.** Only clients that discover skills through `resources/list` would.
  - **The Mac decision is now:** keep `teams` on the manager (recommended, since the skills arrive), or ask mcp-local-manager to also list them as resources.
- **mcp-local-manager#136** has a [comment](https://github.com/HeeyunCho/mcp-local-manager/issues/136#issuecomment-7288118891) with the Mac findings:
  - 7811 exited idle at 04:39:52Z; 2485 exited idle at 04:59:47Z; 5519, 56129 and 56907 were each replaced by `restart-manager`.
  - 66328 serves `teams` now.
  - The local launch-target check restarted `teams` 30 s after `npm i -g`.
  - The skills arrive through `skills/list`, not as `skill://` resources.
- **Plan for the open issues:** the Claude Docs page [mcp-teams: plan for the open issues](https://claude.ai/artifact/QXUe8YVbUny9n62UdHkZ3a). It's private until shared, and holds the issue table, the batches, the user's decisions and live checks as checklists, and the risks.
  - **Batch 2 has started:** two `/tdd` worktree subagents work from `b86b0d8`. W3 (`test/186-leftovers`) covers #186 and #195's inline `getVersion` copy. W1 (`fix/77-account-switch`) covers #77's account-switch check before the first page and its 3 test nits.
  - Each gets a `/code-review`, then one combined PR. It's not merged; see that PR.

**Next:** the combined #186/#77 PR (review and merge); the decisions and live checks on the plan page; the Windows PC's Claude Desktop restart; and a pull, `npm run build` and reconnect there for 0.3.107.

## Resume here (session of 2026-11-30, Mac, evening: 0.3.106 installed, manager state)

Checkout `~/orca/mcp-teams` (git). `main` was 16 commits behind and was fast-forwarded to `origin/main` = `8739202` (the merge of #298). The last release is still **0.3.106**. Nothing in `src/` or `extension/` changed. No Teams calls were made this session.

- **Global install is 0.3.106:** `npm i -g mcp-teams@latest` at 17:59:24Z. `env -i PATH=/usr/bin:/bin /usr/local/bin/node /usr/local/bin/mcp-teams --version` prints `0.3.106`.
- **The manager picked it up by itself:** `manager.log` has `launch target changed name=teams reason=local` at 17:59:53Z, 30 s after the install. Then `server stopped name=teams pid=66338` and `server started name=teams pid=14504 generation=2`. `~/.mcp-teams/server.log` has `pid=14504 start v=0.3.106`; 66338 ran 0.3.105. No `/mcp` reconnect was needed.
- **The manager is no longer pid 7811:**
  - 7811 logged `manager idle exit idleMs=30000` at 04:39:52Z, the same idle exit as on the Windows PC (HeeyunCho/mcp-local-manager#136).
  - Managers 2485, 5519, 56129 and 56907 followed.
  - The current one is pid **66328**, listening since 06:01:51Z, build `0.0.0-20261129200531441` (`current.json`; the same build as 7811).
  - Its `teams` child is **14504** (0.3.106), the only `mcp-teams` process on the Mac, so no connector is in fallback.
- **Clients on the manager's `teams`, from `manager.log`:**
  - **Claude Desktop:** `claude-ai` (client 2) and `local-agent-mode-teams` (client 6), connected since 06:01:51Z. All five `launch.cjs connect` processes (teams twice, onedrive twice, newoutlook once) run under Claude Desktop's `disclaimer` helper.
  - **Claude Code:** over HTTP. This session's `era=2026` requests to `teams` came at 17:57:18Z: `server/discover`, `skills/list`, `resources/list` and `tools/list`, each `status=200`, plus `subscriptions/listen` → `-32601`.
  - **`agy`:** not running. `antigravity-client` (client 9) left at 06:10:32Z. One connect at 17:57:13Z (client 15, `cached=1`) closed after 0.3 s.
- **Skills through the manager, as of 17:57Z:**
  - `ListMcpResourcesTool` (server `teams`) still lists **no** resources, so no `skill://` resources reach Claude Code.
  - **But this session's skill list has `teams:catch-up`, `teams:meeting-recap` and `teams:troubleshoot`.** No local plugin provides them (nothing named `teams` in `~/.claude/plugins/installed_plugins.json`). The manager logs `skills index server=teams count=3 leftOut=0` and `skills source server=teams mode=served kind=package dir=/usr/local/lib/node_modules/mcp-teams/skills`. For `teams`, `skills/list` and `resources/list` have no matching `call server=teams …` line, while newoutlook's are forwarded (`mode=passthrough`). So the manager seems to serve the teams skills itself from the installed package, through `skills/list` rather than as resources. That's inferred from the logs and the skill list; Claude Code's side wasn't checked.
  - **Still the user's decision:** keep `teams` on the manager (the skills appear to arrive through `skills/list`), make the manager also forward or serve `skill://` resources (a change in `~/orca/mcp-servers`), or move `~/.claude.json` back to direct stdio. Nothing was changed. Opening `/teams:catch-up` in an interactive session (without reading Teams data) would confirm the first option.

**Next:** the decision above; then the open items in the sections below (the Windows PC's Claude Desktop restart, the Edge check, #241, #242, #173, #186). PR #299 (`claude/github-issues-handoff-pn2p0r`, fixes for #241, #242 and others) is open and wasn't touched.

## Resume here (session of 2026-11-30, Windows PC, end: who serves teams now)

`main` = `origin/main` = `6a66f68`: the merge of **#297**, the section below, as a merge commit (`--match-head-commit cd53b9a…`, CI green, `closingIssuesReferences` empty). No release: only the Secret scan ran. Its branch and its scratchpad worktree `wt-handoff2` are removed. The last release is still **0.3.106**.

- **Leftover managers ended:** the seven suspended managers from the deleted `mcp-servers` worktree `agent-a9fe878417a8a9f03` (pids 30544, 32864, 56424, 55612, 35284, 59296, 60968) were stopped with `Stop-Process`, each after its command line was checked again. Only the installed manager was left, and no listener changed.
- **Claude Desktop, first restart:** Claude Desktop restarted at 13:16:42Z. Its six connectors (`claude-ai` and `local-agent-mode-*`) joined manager **61048** at 13:16:58–13:17:22Z. `agy` (pid 51912, from 12:00) still ran its three fallback connectors (49756, 46832, 54228) and the 0.3.105 peer **48036**.
- **What happened after that:** from the logs, as of 14:13Z.
  - **13:32:40Z:** manager 61048 was asked to restart (a new manager build, `0.0.0-20261130133219064`). Manager **20864** took over, and Claude Desktop's connectors reconnected to it within 4 s.
  - **13:49Z:** Claude Desktop and the old `agy` closed. All their connectors logged `stopping … reason="stdin ended"`, including 49756, 46832 and 54228, so **48036 is gone**. At 13:51:49Z manager 20864 exited when idle.
  - **14:06:04Z:** Claude Desktop started again (pid 60212). Its first three connectors fell back after 5 s: `manager start fallback … reason=timeout detail="powershell did not run or timed out"`, then `ETIMEDOUT waitMs=5000`. One of them started manager **41364** (`--started-by direct-fallback`), which listens on 47313 since 14:06:48Z. Its second three connectors joined 41364.
  - **14:11:01Z:** `agy` restarted (pid **36044**). Its teams, newoutlook and onedrive connectors (68560, 69560, 62732) **joined manager 41364** at 14:12:32Z (`clientName=antigravity-client`), with no fallback.
- **Who serves teams now** (from `server.log`):
  - **pid 57764**, 0.3.106, the **hub** on 47393. It is the fallback child of Claude Desktop's connector 62540, so it runs outside the manager.
  - **pid 35848**, 0.3.106, a peer: the manager's `teams` child.
  - Restarting Claude Desktop once more, with the manager already up, should bring its fallback connectors onto the manager. Not done.
- **Upstream:** HeeyunCho/mcp-local-manager#136 has a comment with these findings, including the new cold-start fallback at 14:06Z.

## Resume here (session of 2026-11-30, Windows PC, last: why 47313 was down)

`main` = `origin/main` = `4491009`: the merge of **#296**, the section below, as a merge commit (`--match-head-commit 651c86a…`, CI green, `closingIssuesReferences` empty). No release: only the Secret scan ran. Its branch and its scratchpad worktree `wt-handoff` are removed. The last release is still **0.3.106**.

- **`teams` now runs 0.3.106:** after the user's `/mcp` reconnect, `get_version` gives server 0.3.106 (`0011e1fa0017`), extension 1.2.2, `role: "hub"`, `restartNeeded: false`, Teams reachable.
  - `server.log`: the new hub is pid **49828** (`start v=0.3.106` at 13:15:58Z).
  - Pid 48036 logged `handover v=0.3.105 role=hub to=0.3.106` at 13:15:59Z, and has run as a 0.3.105 peer since. It's `agy`'s fallback connector child, below.
- **Why nothing listened on `127.0.0.1:47313`:** that's the mcp-local-manager HTTP port that Claude Code's `teams` entry uses.
  - **The manager exits when idle:** it exits 30 s after it has no open sessions. The last one on 47313 (pid 59832) was started by the `headersHelper` from bash, got no HTTP session, and logged `manager idle exit idleMs=30000` at 12:34:13Z. Nothing listened on 47313 after that until 13:15:57Z.
  - **HTTP-only clients can't restart it:** the helper (`launch.cjs http-headers teams`) starts the manager. Claude Code seems to run the helper only when it connects or reconnects, so the open session's calls failed with ECONNREFUSED until `/mcp`. That's inferred from the behaviour, not checked in Claude Code.
  - **`agy`'s connectors are in fallback:** at 12:00:36Z the three `launch.cjs connect` processes (teams, newoutlook and onedrive) gave up after 5 s (`connector.log`: `fallback … cause=timeout code=ETIMEDOUT waitMs=5000`). The manager came up about 1 s later and exited idle at 12:01:10Z. The connectors run their servers themselves and never rejoin, so mcp-teams pid 48036 runs outside the manager. Restarting `agy` would fix it.
  - **Seven suspended leftover managers:** pids 30544, 32864, 56424, 55612, 35284, 59296 and 60968, from a deleted `mcp-servers` worktree (`.claude/worktrees/agent-a9fe878417a8a9f03`). They have no ports, no logs and no live client, and are probably left over from system tests (inferred). They're harmless and were left alone.
  - **An unexplained EADDRINUSE:** at 13:14:13Z a helper-started manager (pid 59848) logged `EADDRINUSE` on 47313. It's unclear what held the port.
  - **The fix is upstream:** HeeyunCho/mcp-local-manager#136, which cites `src/idle.ts:137-153`, `src/manager.ts:343` and `src/connector.ts:111-118`, and proposes fixes. Nothing on this PC was killed or changed.

**Next:**
- Restart `agy`.
- Optionally, end the seven suspended managers.
- The open items in the sections below.

## Resume here (session of 2026-11-30, Windows PC, later: #295 and 0.3.106)

Repo `HeeyunCho/mcp-teams`, checkout `C:\Orca_Project\mcp-teams` (the PC's live install; git). `main` = `origin/main` = `a2b2198` (`chore(release): v0.3.106`). The last release is **0.3.106**; the extension stays **1.2.2**. Nothing in `src/` or `extension/` changed.

- **#295** (`docs/readme-how-to-video`) merged as `4a68af6` (merge commit, `--match-head-commit c2582dc…`; CI green: `test`, `test-windows`, `gitleaks`; `closingIssuesReferences` empty). It covers:
  - **How-to video:** `docs/images/how-to.gif`, 42 s, silent, about 3.7 MB, at the top of the README. It's rendered from the new HyperFrames project `scripts/readme-images/how-to/`, which pins hyperframes 0.10.2 in its `package.json`; `build.mjs` reads the pin from there. `npm run readme-images` now writes six files.
  - **README:** a Commands section (`setup [--yes]`, `reload-extension`, `version`, `token`), the `nativeHost` key and `TEAMS_MCP_HOME`, and why an AI app behind a proxy on an older MCP revision gets no skills.
  - **Review:** a `/code-review` (Standards and Spec, as fresh subagents) found no blockers. Its nits are fixed in `bfa9a7a` and `c2582dc`.
- **Release:** `version.yml` run 46423633913 cut **v0.3.106** (`a2b2198`, tag `v0.3.106`; `+ mcp-teams@0.3.106`). The release happened because `scripts/` changed; `version.yml` ignores only `**.md` and `docs/images/**`. `npm view mcp-teams dist-tags.latest` showed 0.3.105 for a few minutes after the publish, then 0.3.106.
- **Cleanup:** branch `docs/readme-how-to-video` is deleted, locally and on origin, and the HyperFrames preview is stopped.
  - The scratchpad worktree `wt-howto` is removed. `git worktree remove` failed with "Filename too long" (its `node_modules`) after it had unregistered the worktree, so the rest of the folder was deleted with PowerShell `Remove-Item -LiteralPath "\\?\<path>"`.
- **Live install:** `main` was pulled to `a2b2198`, then rebuilt with `npm run build` (`dist/build.json` 0.3.106, `0011e1fa0017`).
  - **Restart needed:** the running hub (pid 48036, `launch.cjs connect teams`) still runs 0.3.105 and logged `restart-needed … onDisk=0.3.106` to `server.log`. Reconnect `teams` (`/mcp`) to run 0.3.106.
  - **Extension:** 1.2.2, connected, with a Teams session (`npm run probe -- status`).
- **`teams` in this Claude Code session:** it is the HTTP entry `http://127.0.0.1:47313/mcp/teams` (mcp-local-manager), and nothing listened on 47313, so `get_version` failed with ECONNREFUSED. The manager processes running then came from an `mcp-servers` agent worktree (another session's work); they were left alone.
- **Worktrees and branches:** only the main checkout and this note's branch (`docs/handoff-2026-11-30d`, in a scratchpad worktree) are left.

**Next:** unchanged; see the next section and the 2026-11-27 and 2026-11-23 "Next".

## Resume here (session of 2026-11-30, Windows PC)

Repo `HeeyunCho/mcp-teams`, checkout `C:\Orca_Project\mcp-teams` (the PC's live install; git). `main` = `origin/main` = `d3c6e74` (merge of #293). The last release is still **0.3.105**, extension **1.2.2**. Nothing in `src/` or `extension/` changed this session.

- **After the reboot the PC is current:** built at 0.3.105, extension 1.2.2, nothing newer on npm. The details are in "Windows PC, 2026-11-30 (after a reboot)" below; this section doesn't repeat them.
- **#293** (`docs/handoff-2026-11-30b`, that note) merged as `d3c6e74` (merge commit, `--match-head-commit e6137bd…`, CI green, `closingIssuesReferences` empty). No release: only the Secret scan ran. Its branch is deleted locally and on origin, and its scratchpad worktree is removed.
- **Old worktree removed:** `wt-rebuild` (an earlier session's scratchpad, branch `docs/readme-images-rebuild`, PR #268 merged as `bb0191a`) had no uncommitted changes and wasn't locked. It's removed, and the local branch is deleted with `-d`.
- **Worktrees and branches:** only the main checkout is left, with `main` and `origin/main` as the only branches.
- **This update** to the top of this file isn't committed yet. Put it in a docs PR (check `gh pr list --head <branch>` first) or ask the user.

**Next:** the open items are unchanged and listed in "Next" (2026-11-27) and in the 2026-11-23 "Next" below:
- the interactive `/mcp` and `/teams:*` check;
- the Mac's manager and skills decision;
- Edge;
- #241, #242, #173 and #186.

None was started this session.

**Rules from this session:**
- On this PC `docs/handoff.md` and `docs/HANDOFF.md` are the same file (case-insensitive file system); git tracks it as `docs/HANDOFF.md`.
- `git branch -d` on a merged PR branch before pulling `main` warns "not yet merged to HEAD". That's harmless: pull first to avoid it.

**Suggested skills:**
- `superpowers:verification-before-completion`: before reporting any merge, release or install state.
- `tdd`, in a subagent with `isolation: "worktree"` and `npm ci` first: for #241 or #242.
- `code-review`, as a fresh subagent: on any PR before it's merged.
- `diagnosing-bugs`: for #173.
- `claude-in-chrome`: only for checking Teams in Chrome.

## Resume here (session of 2026-11-27, Mac)

Repo: `HeeyunCho/mcp-teams`, checkout `~/orca/mcp-teams` (git; scn is not used here). `origin/main` = `7e611d6` (`chore(release): v0.3.105`); the last release is **0.3.105** (extension stays **1.2.2**), cut by #291's merge. Before it, **0.3.104** (`d924574`) was cut by #289's merge, and before that **0.3.103** (`49cefc5`, extension 1.2.2) was cut by #286's merge, and before that **0.3.102** (`b47043e`, extension 1.2.1) was cut by #283's merge, and before that **0.3.101** (`33442e9`, extension 1.2.0) was cut by #281's merge with no runtime change, and **0.3.100** (`dedb050`) was cut by #270's merge. The release before it was **0.3.99** (`4e91f53`). 0.3.99 was cut by #267 (`b31583e`, `npm run readme-images` under `scripts/readme-images/`), so the "no 0.3.99" in the 2026-11-26 notes below only holds for #265.

**State at the end of the session:** #270 is merged and released. Everything about it is in its PR description (https://github.com/HeeyunCho/mcp-teams/pull/270); this section doesn't repeat it.
- **#270** (`feat/skills-over-mcp`) merged on the user's OK as `7999533` (merge commit, `--match-head-commit e6e7bd3…`; CI green, `MERGEABLE`, `closingIssuesReferences` [269]). `version.yml` run 46048316719: 1113 tests passed, `chore(release): v0.3.100` (`dedb050`), `+ mcp-teams@0.3.100` with `skills/*/SKILL.md` in the package. `npm view mcp-teams dist-tags.latest` = 0.3.100. The branch is deleted, local and remote.
- **#268** (`docs/readme-images-rebuild`, `setup-terminal.png` with transparent corners) merged as `bb0191a` (`--match-head-commit 694e38b…`). No release: `version.yml` ignores `docs/images/**`, only Secret scan ran. The branch is deleted on origin.
- **#271** merged as `0b0b297` (the first version of this section, written while the review fixes were in progress). No release: `version.yml` ignores `**.md`.
- **#272** (`docs/handoff-2026-11-27b`, the merge, release and startup notes) merged as `38b110d` (`--match-head-commit 53c021c…`). No release (`**.md`). The branch is deleted, local and remote.
- **#273** (`docs/handoff-2026-11-27c`, #268/#272 and why the skills missed Claude Code) merged as `a396794`. No release (`**.md`). The branch is deleted, local and remote.
- **#274** (`docs/handoff-2026-11-27d`, the global `mcp-teams` in Claude Code) merged as `699f1e4`. No release (`**.md`). The branch is deleted, local and remote.
- **#275** (`docs/handoff-2026-11-29`: manager config writes, every app on the global `mcp-teams`) merged as `178861c`. No release (`**.md`). The branch is deleted, local and remote.
- **#276** (`docs/handoff-2026-11-29b`: the manager's `teams` child, agy's config, branch cleanup) merged as `98266b2`. No release (`**.md`). The branch is deleted, local and remote.
- **#277** (`docs/handoff-2026-11-29c`: remote branches pruned, per-app check open) merged as `6b43f58`. No release (`**.md`). The branch is deleted, local and remote.
- **#278** (`docs/handoff-2026-11-29d`: old sessions ended, onedrive restart) merged as `ef2ccbd`. No release (`**.md`). The branch is deleted, local and remote.
- **#279** (`docs/handoff-2026-11-29e`: per-app check done, Cursor not installed) merged as `6500fdd`. No release (`**.md`).
- **#281** (`test/185-186-187`, three test-hygiene issues in one PR, so one release) merged as `15417eb`. It cut **v0.3.101** (`33442e9`), with no change under `src/` or `extension/`. The version bump's `npm test` passed 1136, with 1 expected fail.
  - **#187 (closed):** the slow-peer test forces its race on a fake `setInterval`; the fair-share tests wait for conditions instead of sleeps.
  - **#185 (closed):** measure-memory's hub reports its own port; `npm run test:load` added; the Node 20 `readMessagesCut` flake is fixed (real 20 s keep-alive). Under load it failed 33/80 before and 0/80 after.
  - **#186 (open):** tests for queued turns, peer drops and a closed last Teams tab. Its comment lists the review leftovers. One test found **#280** (`list_chats`/`list_teams` whose only Teams tab closes mid-call open a background tab and wait 60 s), which is `it.fails` until fixed.
  - **Review:** a fresh `/code-review` (Standards + Spec) found no blockers. `dc37b27` set `LATE_MS` to 500 (no bound tighter), documented `restartHub()`/`closeSlowPeer()`, and named #280 on the `it.fails` test.
  - The four branches and three subagent worktrees are deleted; only `origin/main` is left.
- **The global install was 0.3.101** after #281 (`npm i -g mcp-teams@latest`; `env -i PATH=/usr/bin:/bin /usr/local/bin/node /usr/local/bin/mcp-teams --version`). It is now 0.3.102, see #283 below.
- **`teams` stays on direct stdio.** Session mcp-newoutlook-72 (Claude Code pid 87812) had planned `mcp-local-manager install teams --canonical teams=2`. That would move every client back onto the manager (HTTP and `launch.cjs connect`), where `teams` loses its skills. It ran only `--dry-run` (nothing written; checked) and is holding the install until the user decides. It was going to correct mcp-newoutlook's handoff to "leave teams on direct stdio until the manager has 2026-07-28 passthrough".
- **#282** (`docs/handoff-2026-11-29f`) merged as `f4cfe4b`. No release.
- **#283** (`fix/280-only-tab-closed`) merged as `79c8b66`. It cut **v0.3.102** (`b47043e`, extension **1.2.1**); the version bump's `npm test` passed 1140. It fixes **#280** (closed):
  - **The fix:** `requireTeamsTab` marks the call (`ctx.neverOpenTab`), and `findTeamsTab` then throws the no-Teams-tab error (`NO_TEAMS_TAB`) instead of opening a tab. So `list_chats` and `list_teams` never open one, also when their only tab closes mid-call.
  - **Unchanged:** other reads keep #45's behaviour (the retry opens a tab), and `list_teams({openTab: true})` still opens one.
  - **#186 items done in the same PR:**
    - the worker's side of a rejoin when the hub goes away or the extension disconnects (`workerConnection.test.ts`);
    - the `readMessages` #45 test checks its exact error. It checks that **one** background tab is opened, not none, as #45 accepted;
    - the #45 tests moved to "service worker outside Chrome";
    - `list_teams` added to #280's test;
    - the full Node 20 run (1140 passed).
  - **Review:** a fresh `/code-review` found no blockers. `8289054` renamed the flag to `neverOpenTab` and made the hub-restart test check the waiting request before the drop.
- **#186 stays open.** Its latest comment lists what's done and what's left: the private-state question (`closeSlowPeer()`, `turns`, `restartHub()`), which waits on #35; `test-load.mjs` SIGTERM; `setTimeout` polling in `measureMemory.test.ts` and `untilNothingRuns`; and a test for `list_teams({openTab: true})` whose tab closes mid-call.
- **The global install was 0.3.102** after #283 (bundled extension 1.2.1); now 0.3.103, see #286 below. The browser extension updates itself from the installed folder, or use `reload_extension`.
- **#284** (`docs/handoff-2026-11-29g`) merged as `a741d43`. No release.
- **#286** (`fix/169-max-message-bytes`) merged as `36b908b`. It cut **v0.3.103** (`49cefc5`, extension **1.2.2**); the version bump's `npm test` passed 1142. It fixes **#169** (closed): `MAX_MESSAGE_BYTES` is now **64 MiB**, down from the 256 MB carried over from the Outlook port's base64 attachments.
  - **One constant everywhere:** every `maxPayload`, welcome and peer-hello, the extension's declared `maxMessageBytes` (`extension/chunks.js` `MAX_MESSAGE_BYTES`) and `CHUNK_MAX_CHARS`. `test/unit/extensionFeatures.test.ts` pins them, and Chrome's `NATIVE_MAX_MESSAGE_BYTES`, to each other.
  - **Why 64 MiB:** the largest answer is a channel `read_messages` page. That's up to 399 messages, because replies nest under their post and don't count toward `limit`, each cut to `max_length` 100,000. At Teams' ~28,000-character message cap, in Korean, that is 32.0 MiB of JSON. So 64 MiB is twice the worst case, and equals Chrome's native cap. Without Teams' cap the code alone would allow 114 MiB, and such an answer fails only its own call.
  - **How an oversized answer fails:** with `sizeCheck`, only that call fails, with "The answer was too large…", and the connection stays up. An extension from before `sizeCheck` gets a 1009 close and reconnects.
  - **Review:** a fresh `/code-review` found no blockers. `9e86735` pinned the native cap, kept one real-size test (the hub's `maxPayload` without `sizeCheck`), and named Teams' cap in the comment. The README has a new "Size limit" section.
- **#285**, a follow-up from #286's Spec review: sockets that hadn't proved the token got the full 64 MiB. Fixed by #289, below.
- **#287** (`docs/handoff-2026-11-29h`) merged as `9829186`. No release.
- **#289** (`fix/285-preauth-limit`) merged as `13c61cd`. It cut **v0.3.104** (`d924574`); the version bump's `npm test` passed 1149. It fixes **#285** (closed): until a connection to the hub is welcomed, it may send at most **32 KiB** (`PRE_WELCOME_MAX_BYTES`, `src/bridge.ts`).
  - **Welcomed means:** the token proven on the TCP port, or a hello said on the native host's hub socket.
  - **Before the welcome:** both hub listeners start each connection at `maxPayload: min(32 KiB, maxMessageBytes)`. A larger frame is closed with 1009 as soon as its header declares the length, before any of it is buffered (ws 8.22.0, `lib/receiver.js:441`).
  - **The raise:** once the hello is proven, and before the welcome goes out, `liftOnWelcome` raises that connection to 64 MiB by setting ws's private `Receiver._maxPayload`.
    - **If a ws upgrade renames that field**, messages over 32 KiB fail after the welcome too. That's loud, never a silent 64 MiB before it. It is logged once to server.log (stderr), because npx installs get the newest ws 8.x, not the lock's.
    - **Compression:** permessage-deflate keeps its own limit. It's off today; turning it on needs the same raise.
  - **Pre-welcome messages are small:** the extension's hello is 342 B, a peer-hello 218 B, a relayed hello about 500 B. The native-messaging port (stdin) is unchanged, since only Chrome writes it.
  - **Tests:** `test/integration/preWelcomeLimit.test.ts` (7 tests: 1009 on a header alone on both listeners, the real hello still welcomed, 300 KB after the welcome).
  - **Review:** a fresh `/code-review` found no blockers. The fixes were the server.log line, the README wording, and comments.
  - **Locally:** under a load average of 500–580, `byteCache` and `heartbeat`'s slow-peer test timed out. Both passed on the branch and on `main` once the load fell. CI was green.
- **#288**, a follow-up from #289's Spec review: peers and the relaying native host took 64 MiB before the hub's welcome was proven. Fixed by #291, below.
- **#290** (`docs/handoff-2026-11-29i`) merged as `86b2203`. No release.
- **#291** (`fix/288-client-preauth-limit`) merged as `5e5a2ca`. It cut **v0.3.105** (`7e611d6`); the version bump's `npm test` passed 1158. It fixes **#288** (closed). Three clients now take at most **32 KiB** from the hub until its welcome or peer-welcome proof checks out, then 64 MiB:
  - a session joining the hub (`join()`);
  - a native host joining a hub on the TCP port (`nudgeTcpHub()`);
  - a native host relaying to the holder of the hub socket (`relay()` in `src/hub.ts`).
  - **How:** `BridgeTransport.connect()` returns `{ socket, welcomed }`. `connectSmall` opens the socket small, and `welcomed` is the shared `liftOnWelcome`, called right after the proof check.
  - **Oversized frames:** a larger frame before the welcome is closed with 1009, unbuffered. A relaying host then exits ("the hub socket's holder sent too much before proving itself"), as for a failed proof, instead of reconnecting to a squatter in a loop.
  - **Logging:** `liftOnWelcome` returns whether it raised the limit. A relaying host writes `lift-failed` to **hub.log** when it couldn't, because there bridge.ts's stderr warning goes to Chrome.
  - **Sizes:** a hub's welcome is 184 B; a peer-welcome is 736 B with one browser and 2.4 KB with eight (about 240 B per browser). A test pins the margins. Older hubs send smaller welcomes, and hubs of 0.2.0 and older (no proof) were already refused.
  - **Review:** a fresh `/code-review` found no blockers. Fixed: the hub.log line, the relay's 1009 test also accepts 1006 (Windows named pipe), a `nudgeTcpHub` comment, and the README.
  - **Locally:** with the load average about 430, `byteCache.test.ts` timed out again, as on #285 and #169. It passes alone in about 1 s. It may need a longer timeout.
- **The global install is 0.3.105.**
- **mcp-local-manager was replaced and `teams` is back on it**, apparently from session mcp-newoutlook-72; this session didn't do it.
  - **The manager:** pid **7811**, build `0.0.0-20261129200531441`, running since 20:05Z on 2026-11-29. The old manager 50630 is gone.
  - **`servers.json`:** `teams` runs the global install (`/usr/local/bin/node /usr/local/bin/mcp-teams`), with a new `tasks` setting (`search_transcripts` polling). Its child is pid 31819. `npm i -g mcp-teams@latest` restarts it (`launch target changed reason=local`), so there is no npx child any more.
  - **Clients on the manager:** `~/.claude.json` and `~/.claude-work/.claude.json` use the HTTP entry (`http://127.0.0.1:47313/mcp/teams` with `headersHelper`). Claude Desktop and `~/.gemini/config/mcp_config.json` (agy and Antigravity) use `launch.cjs connect teams -- /usr/local/bin/node /usr/local/bin/mcp-teams`.
  - **Still direct stdio:** Gemini CLI, Cursor and Codex (`/usr/local/bin/node /usr/local/bin/mcp-teams`).
  - **The new manager speaks 2026-07-28:** `manager.log` shows `era=2026` requests and `skills index server=teams count=3`. A headless Claude Code (2026-11-30 04:32Z, no Teams calls) connects over HTTP in 961 ms with `protocolEra: "modern"` and `hasResources: true`.
  - **But Claude Code gets no `skill://` resources:** `ListMcpResourcesTool` lists none.
    - In `manager.log`, `resources/list` (1 ms) has no matching `call server=teams … method=resources/list` line, while `tools/list` does. So the manager seems to answer it itself, with no resources, instead of forwarding it to mcp-teams.
    - `subscriptions/listen` gets -32601.
    - **The fix is the user's decision:** either the manager forwards or serves the skills as `skill://` resources (a change in `~/orca/mcp-servers`), or `~/.claude.json` goes back to direct stdio.
- **The global install is 0.3.104** (bundled extension 1.2.2).
- **The global install was 0.3.103** after #286; now 0.3.104, see #289 below.
- This update's PR (branch `docs/handoff-2026-11-30`).

**Worktrees:** none. The checkout is on `main`, at this update's merge once its PR is merged.

### Skills and Claude Code on the Mac

- **Through mcp-local-manager the skills don't reach Claude Code.** `teams` was registered in `~/.claude.json` as `http://127.0.0.1:47313/mcp/teams`, which is mcp-local-manager (source: `~/orca/mcp-servers`, `HeeyunCho/mcp-local-manager`). The manager runs `npx -y mcp-teams@latest` as one stdio child and opens it with its own 2025 `initialize` (`src/router.ts` ~553–596, `protocolVersion` defaults to `2025-06-18`). That pins the child's stdio connection to the 2025 era (SDK v2 `serveStdio`). The manager forwards `server/discover`, but the pinned child answers it with -32601, which is the `error=-32601` in `manager.log`. The manager also caches the child's `initialize` result and replays it to every client (`cached=1`). Over HTTP, Claude Code's first request without a session is rejected with 400 "no session" (`src/http.ts:243`), and Claude Code falls back to `initialize`. No setting in `servers.json` or `config.json` changes this. It would need a manager change: a modern child per server opened by a client's enveloped `server/discover`, stateless forwarding of 2026-07-28 requests, list caches per era, `subscriptions/listen` routing, and session-less enveloped POSTs on HTTP.
- **First registered direct over npx (superseded below).** `claude mcp remove teams -s user` + `claude mcp add teams -s user -- npx -y mcp-teams@latest` (stdio). The old entry is backed up in `~/.claude/backups/mcp-teams-entry-2026-11-27.json`, with the whole file in `claude.json-2026-11-27.bak` next to it. The manager lists `~/.claude.json` in its `install-http.json`, so check that it doesn't write its entry back.
- **Checked in headless Claude Code 2.1.332** (`claude -p --mcp-config <teams only> --strict-mcp-config --debug-file …`, no Teams calls): `ListMcpResourcesTool` lists `skill://catch-up/SKILL.md`, `skill://meeting-recap/SKILL.md` and `skill://troubleshoot/SKILL.md`, with `hasResources: true`, connected in 1.8–2.1 s.
- **Startup race:** on the first try the server took 4355 ms to start (`npx` checks the registry for `@latest`), so its `server/discover` answer came after Claude Code's probe bound. Claude Code then connected on 2025 with `hasResources: false`, logging "answered the server/discover probe after its bound … not remembering it as a legacy peer". The next starts, with a warm npm cache, made it. A slow start (cold cache, slow network, right after a release) can still land a session on 2025 without skills. An installed binary (`npm i -g mcp-teams`) or a pinned version would avoid the registry check.
- **Now the global install (current).** `npm i -g mcp-teams@latest` (0.3.100, `/usr/local/bin/mcp-teams`), then `claude mcp remove teams -s user` + `claude mcp add teams -s user -- mcp-teams` (stdio, no args). Backups in `~/.claude/backups`: `mcp-teams-entry-2026-11-27.json` (the manager's HTTP entry), `mcp-teams-entry-2026-11-27-npx.json` (the npx entry), and the whole file as `claude.json-2026-11-27.bak` / `claude.json-2026-11-27-npx.bak`. Three headless Claude Code 2.1.332 starts on the real user config (`--debug-file`, `mcp__teams__*` disallowed, no Teams calls) connected in 1249, 1550 and 1002 ms, each with `hasResources: true` and `ListMcpResourcesTool` listing `skill://catch-up/SKILL.md`, `skill://meeting-recap/SKILL.md` and `skill://troubleshoot/SKILL.md`. None logged the "after its bound" line. **The global copy doesn't follow releases: after each release, run `npm i -g mcp-teams@latest`.**
- **2026-11-29, headless Claude Code on the real user config** (`--debug-file`, no Teams calls): `teams` connected over stdio in 1073 ms, with `hasResources: true` and `"protocolEra":"modern"` (2026-07-28; the log doesn't print the version string, and `newoutlook` shows `legacy`). `ListMcpResourcesTool` lists the three `skill://` resources. In the long-running interactive session, a `/mcp` reconnect didn't take effect: that session had no `teams` child and listed no resources, so start a new session to pick up a changed entry.
- **The manager never rewrites client configs on its own** (`~/orca/mcp-servers`: only the CLI's `install`, `uninstall` and `migrate` write them; `manager.ts` and `supervisor.ts` don't import the install code; no timer, watch or upgrade hook). Its `install-http.json` is a record of the entries before it installed, for `uninstall`. But `install` with no names defaults to `teams`, `newoutlook` and `onedrive` (`src/install.ts:100`), rewrites a plain stdio entry and has no exclude flag. So **always name servers: `node ~/.mcp-local-manager/launch.cjs install newoutlook onedrive --dry-run`**, then without `--dry-run`. Removing `teams` from `servers.json` or `uninstall teams` would stop the manager serving it to everyone. A real opt-out would be an exclude list read in `installCli.ts` and checked in `entriesOf` (`install.ts`).
- **Other AI apps, before 2026-11-29:** Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json`) and Antigravity (`~/.gemini/antigravity/mcp_config.json`) reached `teams` through the manager (`launch.cjs connect teams -- npx -y mcp-teams@latest`). The second Claude Code profile (`~/.claude-work/.claude.json`) went through the manager over HTTP. Gemini CLI (`~/.gemini/settings.json`), Cursor (`~/.cursor/mcp.json`) and Codex (`~/.codex/config.toml`) ran `npx -y mcp-teams@latest`.
- **Repointed on 2026-11-29 with `repoint-teams.py --apply`** (a session scratchpad script; Claude Desktop was quit first, as it overwrites its config while running). Every `teams` entry is now `command: /usr/local/bin/node`, `args: ["/usr/local/bin/mcp-teams"]`, plus `type: stdio` in `.claude-work`. Plain `mcp-teams` would start through `#!/usr/bin/env node`, and a GUI app's PATH usually lacks `/usr/local/bin`. The symlink survives `npm i -g` upgrades. Backups in `~/.claude/backups`: each whole file as `<file>-<app>-2026-11-29.bak` and each old entry as `mcp-teams-entry-<app>-2026-11-29.json`. Each file was checked against its backup, and only `teams` changed. Each app picks it up on its next start. Claude Desktop and Antigravity now run their own `teams` process instead of sharing the manager's.
- **agy** (Antigravity CLI) reads `~/.gemini/config/mcp_config.json`, which `repoint-teams.py` didn't list. It already has `teams` = `/usr/local/bin/node /usr/local/bin/mcp-teams` (modified 07:15 CET by the repoint itself: `~/.gemini/antigravity/mcp_config.json` is a symlink to `~/.gemini/config/mcp_config.json`, so `repoint-teams.py` wrote it through the link).
- **The manager's `teams` child is still in use** (pid 42263, `npx mcp-teams@latest`, from 2026-11-27, checked 07:45 CET on 2026-11-29). Its clients are the Claude Code sessions started on 2026-11-27 (pids 13951, 17082, 61244 and 17826, connected over HTTP; their start times match manager clients 22, 24, 26 and 31) and agy pid 33373 (through `launch.cjs connect teams`, pid 33465). These sessions keep the manager's 2025-era `teams` without skills, even after a `/mcp` reconnect, until they're restarted. **Don't kill it or use the manager's `restart`.** A kill with clients connected counts as a crash and is respawned with back-off, and `restart` spawns a new child. The manager stops a child 2 min after its last client leaves (`src/idle.ts`) and spawns one only on a client's request (`src/supervisor.ts`). No config points at it for `teams` any more, so once those sessions close it stays stopped. `newoutlook` and `onedrive` keep running under the manager either way.
- **Old sessions ended at 07:56Z (08:56 CET).** On the user's request, after checking that each pid was still the same 2026-11-27 process, Claude Code 13951, 17082 and 61244 and agy 33373 got SIGTERM. All were gone within 9 s, with agy's `connect teams` 33465. The manager logged their `teams` and `onedrive` clients leaving at 07:56:45–07:57:18Z. The npx `teams` child 42263 is now held only by session 17826 (ttys010), and should stop about 2 min after that session ends.
- **onedrive restarted at 07:44Z as pid 31618** (was 59421): the manager logged `launch target changed name=onedrive reason=local` (its build changed), unrelated to the SIGTERMs. `newoutlook` is still 57749.
- **The per-app `mcp-teams` check is done (08:06–09:30 CET).**
  - **Claude Desktop** (pid 3067) runs two `/usr/local/bin/node /usr/local/bin/mcp-teams` (3797 and 3962), each under its `disclaimer` helper (3794, 3959). Its `~/Library/Logs/Claude/mcp-server-teams.log` shows `Using MCP server command: /usr/local/bin/node` and `Server started and connected successfully` at 08:06:44Z.
  - **Antigravity** (pid 3112) runs one (4218), under its `language_server` (4147).
  - **The manager:** no app has been a `teams` client in `manager.log` since 07:58Z.
  - **The apps were only not running, not crashing.** Claude Desktop's `main.log` has nothing between the scripted quit at 06:15:36Z and a launch at 08:06Z. Antigravity's previous start was 2026-08-04. There are no crash reports. The repointed `teams` entry isn't the cause, so there was no rollback.
  - **Cursor isn't installed:** no `Cursor.app` in `/Applications` or `~/Applications`. Only `~/.cursor/mcp.json` is left, already pointing at the global `mcp-teams`.
- **The npx `teams` child 42263 (42169)** was still running at 09:51 and 12:11 CET, because session 17826 (ttys010) was still running. At 11:31Z the manager restarted `teams` because `npx mcp-teams@latest` resolved to a new release (`launch target changed name=teams reason=npm`), and stopped 42169. Its child was then **22447** (generation 5). The manager looks for a newer `mcp-teams@latest` at :31 past the hour and restarts `teams` when there is one, while a client holds it. That gave 22447 → 97907 at 13:31Z (0.3.102), → 82474 at 15:31Z (0.3.103), → **22674** at 18:31Z (0.3.104, generation 8). As of 19:43 CET it was still held by session 17826 (ttys010), which hadn't ended. That npx child is gone since the manager was replaced (see above); session 17826 was still running at 05:31 CET on 2026-11-30. `onedrive` restarted again (build changed) and is now pid 69747; `newoutlook` is still 57749. `onedrive` restarted again at 11:04Z as pid 14476 (`launch target changed`, generation 9). It should stop about 2 min after that session ends: check `ps` and `manager.log` for the stop.
- **Branches:** the 17 local branches fully merged into `origin/main` are deleted, none with a worktree: 15 `worktree-agent-*`, `fix/156-handshake-closed-reason` and `test/210-real-heartbeat`. `origin/test/210-real-heartbeat` (PR #228, merged) is deleted too. The eight remote branches that were merged with no open PR (`docs/212-handover-reset-note`, `docs/readme-log-rotation`, `feat/219-extension-version-line`, `fix/170-hublog-async-writes`, `fix/172-send-to-closed-extension`, `fix/179-search-transcripts-requests`, `fix/180-get-version-async-reg`, `fix/193-oversized-tcp-answer`) were rechecked as merged and deleted on the user's OK. After `fetch --prune`, only `origin/main` is left on origin.

### Windows PC, 2026-11-30 (after a reboot)

- The checkout `C:\Orca_Project\mcp-teams` is on `main` = `origin/main` (`2c58c42`), and `dist/build.json` is **0.3.105**, build `0011e1fa0017`. `npm view mcp-teams version` is 0.3.105, so nothing newer was there to install.
- The extension is **1.2.2** in both `extension/manifest.json` and `~/.mcp-teams/extension`, and Chrome shows the mcp-teams bridge at 1.2.2.
- `get_version`: server 0.3.105 (same build), hub 0.3.105, `restartNeeded: false`, extension 1.2.2 with `extensionSupported: true` and no `missingFeatures`, bridge connected, all four Teams services captured.
- So the "built at 0.3.97" notes for the PC (2026-11-23 below) are out of date, and so is step 1 of that section's "Next" (putting 0.3.98 into use). The Edge check, #241, #242 and #173 are unchanged.

### Why: Skills over MCP

- Anthropic's article of 2026-11-24, ["Skills over MCP, tasks and more"](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more), announced Skills over MCP (beta), Tasks (GA), Elicitation (GA) and File Uploads (soon).
- The user chose Skills. Tasks and Elicitation are later candidates (see "Next").

### #269 and #270

- **#269** (`enhancement`, open): Skills over MCP: move to MCP SDK v2 and ship catch-up, meeting-recap and troubleshoot.
- **`c67395a`** `feat(skills): Skills over MCP on MCP SDK v2 (#269)`:
  - `@modelcontextprotocol/sdk` 1.32 → `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0, with the official `v1-to-v2` codemod. The Skills extension needs protocol 2026-07-28, which only v2 has. The codemod's `.tool()` flags in `listCache.test.ts` were false positives on the test helper `s.tool`.
  - `serveStdio` replaces `server.connect(new StdioServerTransport())` in `src/index.ts`. The drain calls `stdio.close()`; the lifecycle wiring (signals, stdin `close`, `watchParent`, `watchStdout`) is unchanged.
  - `safeWith` (`src/tools.ts`) maps `ctx.mcpReq.signal` onto the handlers' `{ signal }`, so cancelling still withdraws the extension call.
  - The skills are in `skills/` (`catch-up`, `meeting-recap`, `troubleshoot`), loaded by `src/skills.ts` (`loadSkills`; a broken folder only warns). `package.json` `files` now has `skills`.
  - Tests: `test/unit/skills.test.ts` and `test/system/skills.test.ts`. Docs: ADR 0004 (`docs/adr/0004-mcp-sdk-v2-and-skills.md`) and a README "Skills" section.
  - The tool contract snapshot (`test/system/__snapshots__/tools.json`) changed only in `$schema` (draft-07 → 2020-12).
  - `npm test` (Node 24) 1109 passed, and the Node 20 run (v20.20.2) 1109 passed, 89 files each.
- **`9f31cb0`** `refactor(tools): give every tool's inputSchema as z.object(...)`, written test-first by a worktree subagent:
  - Every `inputSchema` is `z.object(...)`, so `src/tools.ts` uses none of v2's deprecated raw-shape overloads. `loggedRegister` returns a new `RegisterTool` type; `test/unit/toolSchemas.test.ts` fails on any raw shape. The snapshot is unchanged.
  - Node 24 and Node 20.20.2: 1111 passed each, 90 files.
- **Review fixes** `1944973`, `a469744`, `9f41aa8`, `e6e7bd3` (below).
- **CI** passed on `c67395a`, `9f31cb0` and `e6e7bd3`.
- No file under `extension/` changed, so the extension stays 1.2.0.

### Review findings on #270

A separate subagent ran a code review: no blockers in the migration, cancellation or lifecycle. A worktree subagent fixed all six findings test-first (each check failed first); #270's description lists them under "Review". The one design choice: skills attach only when `serveStdio` hands the factory `era: "modern"` (`attachSkills` in `src/skills.ts`), so a 2025 client gets no resources capability and no `skill://` resources. A `server/discover` probe instance is always built as modern and discarded on a 2025 fallback. ADR 0004 decision 2 records it.

Noted, not fixed:
- No GLOSSARY "Skill" entry, and `docs/testing.md` doesn't list the skills tests.
- No system test starts the server without `skills/`.
- The reviewer's style smells: `attachSkills` as a middle man, and `Extra`'s name.

### Next

1. **#270:** done (see above).
2. **Check in a real Claude Code** (v2.1.331 or later; `/mcp` should show Protocol 2026-07-28) that `/teams:catch-up` and the other two skills appear. Now possible with the published 0.3.100 (`npx -y mcp-teams@latest`). Restart the session's `teams` server first. Ask the user before any call that reads Teams data. Resources: done in headless Claude Code (see "Skills and Claude Code on the Mac"). Left: `/mcp` and the `/teams:*` slash commands in an interactive session, which only the user can open.
3. **Startup time (measured 2026-11-27 on the Mac, Node 24.22.3, warm npx cache, isolated `TEAMS_MCP_HOME`):** Claude Code's docs say a stdio server that takes more than 3 s to start may need an installed binary instead of `npx`. Medians from spawn, with the worst run in brackets:
   - #270 built, `node dist/index.js`, pinned to 2026-07-28: connected in 348 ms (398), tools listed at 686 ms (762).
   - #270 packed (`npm pack`), `npx -y --package=<tgz> mcp-teams`, pinned: connected 1219 ms (1791), tools listed 2364 ms (2992). On a 2025 connection: 1256 / 1267 ms.
   - Published 0.3.99 over `npx -y mcp-teams@0.3.99` (2025 connection only, as it's SDK v1): 1493 / 1503 ms.
   - The first `tools/list` on a 2026-07-28 connection costs ~320 ms on the server side (a raw `tools/list` request shows it too, so the client's validators aren't the cause); later ones take ~5 ms, and on a 2025 connection it's ~10 ms. Likely the lazy zod → JSON Schema 2020-12 conversion. Not fixed: it's paid once and the total stays under 3 s with a warm cache. A cold cache (the first start after a release) adds the download.
   - To call a local tarball, use `npx -y --package=<abs path>.tgz mcp-teams`: `npx -y <abs path>.tgz` tries to run the file and fails with "Permission denied", which a client sees as the connection closing during the `server/discover` probe.
4. **Optional, from the review:** a GLOSSARY "Skill" entry, the skills tests in `docs/testing.md`, a system test without `skills/`.
5. **Later candidates from the same article:** Tasks for `search_transcripts`/`read_transcript`, and Elicitation as a companion to the send confirmation.
6. **#268:** done (merged, no release).
7. The Windows PC's steps, #241, #242 and #173 are unchanged: see "Next" in the 2026-11-23 section below.

### Rules learned in this session

- **The Trail hook:** the Trail (graft) PreToolUse hook blocked a `gh issue create` whose body had "skills" next to words like "update", replying "`trail skills update` takes only the skill's name and --offer <id>". Put such text in a scratchpad file and pass it with `--body-file` (or `git commit -F`). The same goes for any Bash command carrying that text, including a heredoc that writes a file.
- **Test lock:** parallel full suites on the Mac still run under `lockf -t 7200 <scratchpad>/npm-test.lock npm test`. The Node 20 run (`npx -y -p node@20 -c 'node --version && npm test'`) printed v20.20.2 on the Mac, unlike the Windows PC.
- **The v1-to-v2 codemod** flags `.tool()` calls by name; check each flag against the code before changing it.

### Suggested skills

- `superpowers:verification-before-completion`: before reporting #270's merge and release, check the merge commit, the `version.yml` run and the npm version yourself.
- `tdd`: for the optional review items (the system test without `skills/`) and for Tasks or Elicitation, in a subagent with `isolation: "worktree"`.
- `domain-modeling`: for the GLOSSARY "Skill" entry.
- `code-review`: in a fresh subagent, on any follow-up PR before it is merged.
- `superpowers:brainstorming`: before starting Tasks or Elicitation, which change how calls behave for the user.

## Session of 2026-11-23 (Windows PC), with notes from 2026-11-26


Repo: `HeeyunCho/mcp-teams`, checkout `C:\Orca_Project\mcp-teams`. It is the live install: every session's `teams` server runs its `dist/index.js`. `main` = `origin/main` = `c94edb6` (merge of #265 on 2026-11-26; last release still **0.3.98, extension 1.2.0**, `9c7f1e2`). See "2026-11-26" below for #264 and #265, and for the PRs that were still open.

**The live install is built at 0.3.97, not 0.3.98** (out of date: on 2026-11-30 it is built at 0.3.105, see "Windows PC, 2026-11-30" above). It was built at `d80cb19`, and `npm run build` wasn't run after #262. All running servers were still 0.3.96 at the last check (12:02Z). See "Next" for the steps.

Steps 1–3 of "Starting on the Windows PC" below are done. Step 4, the extension live check, is done for Chrome only; Edge is left.

### The 0.3.81 → 0.3.96 update on this PC

- `git pull --ff-only` (92 commits), `npm install` (0 vulnerabilities), `npm run build`: `dist/build.json` 0.3.96 `cbe2a5764d66`.
- **`reload_extension` alone left the extension at 1.0.0.** Chrome loads the installed copy `~/.mcp-teams/extension`, not the repo's `extension/` (1.1.1 on disk). Only a 0.3.96 server copies the new extension there at start (`syncExtension`, `src/index.ts:83` and `:109`). All servers still ran 0.3.80, so the reload reloaded 1.0.0. Once the first restarted session started a 0.3.96 server, the copy was synced and the extension came up as 1.1.1. So step 2 below only works after one session runs the new build. After an update that changes the extension: restart one session first, then reload the extension (or let the new hub's reconnect do it).
- **Hand-over to the 0.3.96 hub:** the 0.3.80 hub (pid 100724) logged `handover v=0.3.80 role=hub to=0.3.96` at 06:45:13Z. The 0.3.96 server (pid 272828) got `hub-closed code=1012`, took the port about 0.14 s later and logged `extension-connected ext=1.1.1`. 100724 joined it as a peer. Later, as sessions were restarted, two 0.3.96 hubs ended with their sessions (`stdin-closed`, peers saw `hub-closed code=1005`). Each time a peer took over within about 0.2 s, and every peer reconnected within about 0.5 s. No peer was left on an ex-hub (netstat matched the `role` lines). The hub at the end was pid 119256, with seven 0.3.96 peers. No server older than 0.3.96 was left.
- `get_version` on this session: server 0.3.96, `restartNeeded: false`, extension 1.1.1, `extensionSupported: true`, no `missingFeatures`, all four services captured.
- **`npm test` on `main` at 0.3.96 passed:** 86/86 files, 1,076 tests passed, 22 skipped, about 783 s (Node v26.3.0, `--fileParallelism=false`). It ran while the live servers were up, and it didn't disturb them.
- **#173:** no comment. Since the update, the only unreadable status line was the 0.3.80 hub's `kind=closed` while the extension reloaded at the hand-over, not a timeout. The reads after it took 17–87 ms.

### After #258 was written (07:10–07:25Z)

- **#258 merged** as `0d52bda` (merge commit, `--match-head-commit`, CI green, `closingIssuesReferences` empty). The branch `docs/handoff-2026-11-23` is deleted locally and on origin. Its scratchpad worktree is removed.
- **Open-work item 2, done for Chrome:**
  - One read works on extension 1.1.1: `list_chats` returned 79 chats, and `read_messages` on a 1:1 chat returned 2 messages.
  - `api_traffic` recorded that read's chatsvc request (GET `…/conversations/…/messages`, 200), plus csa and config requests. Recording is off again and cleared.
  - The web store zip from `node scripts/package-extension.mjs`, built from a `git archive` copy outside the repo: 14 files, manifest 1.1.1, no `key`, `host_permissions` exactly the five `EXTENSION_HOSTS` from `extension/teams.js`.
- **Live check at 07:22Z:** hub pid 119256, eight servers, all 0.3.96. The hub's status reads took ms=185 and ms=84, with no timeout. Two peer `loop-delay` lines showed stalls of about 1.3 s and 1.5 s on an idle loop, the same pattern #173 has recorded since 2026-11-18. No new #173 comment.
- **Not explained:** another session's server (pid 48756) logged 5 `read_messages` failures with `ok=no kind=other` at 07:12:16–22Z, just before the services were captured again at 07:12Z. That session then ended. `server.log` doesn't give the cause. Reads from this session worked afterwards. Watch for it again; it isn't #173 material.

### Later on 2026-11-23 (about 07:30–13:00Z)

**Merged and released.** Each PR was merged with a merge commit, `--match-head-commit` and CI green, one at a time:

| PR | Merge | Release | What |
|---|---|---|---|
| #259 | `f2cd86c` | none (docs) | The "After #258" notes above |
| #260 | `efa5e1a` | **0.3.97** (`f1d7b4f`, extension stays 1.1.1) | For #256: the `Missing from manifest.json host_permissions` error in `scripts/package-extension.mjs` now says how to fix it, and README's Security notes say "the five hosts' permissions" and that the sideloaded copy keeps their `api_traffic` entries while recording. One fresh-subagent review: ready, three nits not applied |
| #261 | `d80cb19` | none (docs) | The Node 20 run on this PC (see "Node versions" in "This Windows PC") |
| #262 | `181be25` | **0.3.98, extension 1.2.0** (`9c7f1e2`, tags `v0.3.98`, `ext-v1.2.0`) | For #253; see below |

**#262 (#253):**
- Each extension copy names its profile with `profile` = HMAC-SHA-256 of `profile:<oid>`, keyed with the pairing token (base64url, 43 characters). `oid` is the Teams user's object id that `captureSession` already records.
- It goes in the hello when known. When the copy first sees the account, or it changes, it also sends `{type:"profile"}`, but only to a hub that proved itself in its welcome.
- The hub keeps only `^[\w-]{43}$` values and passes them to peers through `ext-state`. The native relay replays the last profile frame after a hub handover.
- `browsersWithTwoCopies` pairs copies that name the same profile or where either names none. Older extensions fall back to per-browser grouping.
- The rule and its limits are in `docs/extension-ids.md`. GLOSSARY.md has a new "Profile" entry.
- It took two fresh-subagent reviews:
  - The first found that the profile was read only at connect, before Teams signs in. That's fixed by the `{type:"profile"}` message.
  - The second found a `contoso.com` fixture and an untested welcome-time send; both are fixed.
- Tests: `npm test` on Node 26, 1,086 passed. On Node 20.20.2, 5 failures in untouched files (`EPIPE`/`ENOTEMPTY` file locks, a 1,002 ms reading against 1,000 ms, and line-endings 5 s timeouts); the 4 files passed 3/3 alone.

**Issues done:** #260 closed issue 256, and #262 closed issue 253.

**#221** (outside PR, `fix/epipe-client-gone`): [commented](https://github.com/HeeyunCho/mcp-teams/pull/221#issuecomment-7105132889) with a per-hunk table.
- All 10 hunks are covered on `main` by #222 and #235, more strictly.
- The one behaviour `main` lacks, ending on a stderr failure (`stderr-closed`), is left out on purpose: stderr isn't the MCP channel.
- The PR is `CONFLICTING`. It is still open, for the user to close as superseded.

**#173:** [commented](https://github.com/HeeyunCho/mcp-teams/issues/173#issuecomment-7100430225) that the status-read timeouts are back on 0.3.96 hubs, the first reading on 0.3.96:
- pid 119256 (hub until 11:02Z): 2 timeouts at ms=15016–15023, 5 slow reads at ms=3318–12426.
- pid 271652 (hub from 11:02:26Z): 5 timeouts at ms=15023–15173, 4 slow reads at ms=3448–11160.
- There were no `loop-delay` lines.
- **Caveat:** from about 11:12Z the Chrome Teams tab was stuck at sign-in, and `get_version` showed no signed-in call after 11:43:54Z. So some of 271652's timeouts may only be a tab with no session.

**Live state at about 12:02Z:**
- The hub is pid 271652.
- There are 9 servers, all 0.3.96, each with `restart-needed onDisk=0.3.97`. Two of them (295080 and 289300) run under one `claude.exe` (pid 26756); neither was killed.
- The Chrome Teams tab needs signing in again.

**Edge (open-work item 2): still left.** Edge's Default profile has the sideloaded copy installed (id `iolllncadcdlmihknnomfhcadbnnignl`, path `~/.mcp-teams/extension`), but it is **disabled** in `edge://extensions` (`disable_reasons: [1]` in `Secure Preferences`). Only Chrome's copy connects. The browser tools here drive Chrome only, so the user has to switch it on and sign in to Teams in Edge.

### End of the session (after #263, about 15:00–15:45Z)

- **#263 merged** as `8bb0638` (this file's "Later on 2026-11-23" section). Its branch and scratchpad worktree are removed.
- **#221 closed** as superseded by #222 and #235, with a [thank-you comment](https://github.com/HeeyunCho/mcp-teams/pull/221#issuecomment-7105684779). The contributor's branch is on their fork and was left alone.
- **Roadmap #25 updated** for 0.3.81–0.3.98:
  - 14 Done-table rows;
  - a new "0.3.81 to 0.3.98" section, with each closed issue ticked next to its PR and release;
  - still-open items: #241, #242, #173 and the Edge check;
  - #177–#179 and #230 ticked in their older lines.
  - Every unticked item left in #25 is an issue that is still open.
- **Triage (read-only):** 28 open issues, all with a triage label (12 `ready-for-agent`, 15 `ready-for-human`, 1 `needs-info`), and none covered by 0.3.97 or 0.3.98. Notes:
  - #217 (pair web store installs over native messaging) is still blocked on #123's step that turns `nativeHost` on.
  - #195's "parse the hello's JSON once" item is still open; `src/hub.ts` moved in #262, so its line numbers are stale.
  - #173's unticked checklist items all point at closed issues. Ticking them is the user's call; not done.
  - #142's latest automated report describes 0.3.80 running against 0.3.96 on disk, so it is stale.

### 2026-11-26 (#264, #265)

- **#264 merged** as `bc6e853`: the "End of the session" notes above.
- **#265 merged** as `c94edb6`: the README now has pictures, in `docs/images/`:
  - `send-flow.gif` (656 KB, 12.5 s) under the intro: ask → confirmation window → Send. It was made with HyperFrames around the real confirmation window; the chat panel and data are made up, and a caption says so.
  - In Setup: `setup-terminal.png`, a first run of setup laid out from `src/setup.ts`'s own messages, not a capture of a real run, with a generic `C:\Users\you` path. Also `popup-connected.png` and `popup-waiting.png`.
  - In "Sending always needs your click": `confirm-send.png`.
  - The popup and confirmation PNGs are screenshots of the unchanged `extension/popup.html` and `confirm.html`, with `chrome.*` stubbed to return made-up data.
- **`version.yml`** now ignores `docs/images/**` as well as `**.md`, so image-only README changes don't start a release.
- **#265's merge commit carries `[skip ci]`**, because it changed `version.yml` itself and would otherwise have bumped and published 0.3.99 for a docs change. So #265 cut **no 0.3.99**; #267 did later (see the top). The push-time secret scan was skipped for that one commit; it had passed on the PR.
- **The image tooling was scratchpad-only in #265:** the Playwright capture script, the setup terminal page and the HyperFrames project were not committed. #267 (`chore/readme-images-script`) added them under `scripts/readme-images/` with `npm run readme-images`; it merged as `b31583e` and released 0.3.99.

### Next

1. **Put 0.3.98 into use:**
   - `npm ci` and `npm run build` in the checkout.
   - Restart one session first, so a new server copies extension 1.2.0 into `~/.mcp-teams/extension`, then reload the extension. 1.2.0 adds no permission.
   - Restart the other sessions, the hub's last. Sign in again in the Chrome Teams tab.
2. **Edge:** once the user has switched the copy on and signed in to Teams there, check that `get_version` reports Edge. Then run `list_chats` and `read_messages` on one chat, check `api_traffic` records them, and turn recording off and clear it. With both copies on 1.2.0, also check the "two copies" note: no note for two copies in different profiles.
3. **#241** (`ready-for-agent`): a search of one named meeting has no request budget, so many transcripts behind 429 waits can pass the tool's 300 s timeout and lose every match. The brief is in the issue: stop by the request's `deadline` and return partial matches, with a note of how many transcripts weren't searched.
4. **#242** (`ready-for-agent`), #232's leftovers:
   - back off repeated 1012 refusals;
   - `close()` should close connections still at their challenge;
   - decide on the optional peer-side check, or record why not.
5. **#173:** after the rebuild and once Teams is signed in, check whether the hub's status reads still time out. Ask the user whether to tick its checklist items that point at closed issues.
6. **Optional, from the triage:** refresh #195's line references against 0.3.98 before an agent picks it up.

### Rules learned in this session

- After an update that changes the extension, `reload_extension` loads whatever is in `~/.mcp-teams/extension`. Only a new server copies the new extension there when it starts. So restart one session on the new build first, then reload.
- Before reusing a branch name for a handoff PR, check `gh pr list --head <branch>`. The Mac session had already opened #258 on `docs/handoff-2026-11-23`. Add a commit to that PR, don't force-push it.
- `npm test` (about 13 min) can run in this checkout while the live servers are up. It didn't disturb them.
- **The Node 20 run on this PC** is the unpacked binary first on `PATH`, not `npx` ("Node versions" in "This Windows PC"). Under load it sees timing and Windows file-lock flakes in files the change doesn't touch: `setup` #138 `EPERM`, `drain` #112, `sessionGone` #234 `ENOTEMPTY`, `lineEndings` timeouts. Rerun those files alone.
- **Memory:** one full `npm test` was stopped by Claude Code for low memory while a reviewer's suite also ran. Run one full suite at a time across the session and its subagents, and check free memory first (about 3.6 GB free was enough).
- **A review round that only fixes what the reviewer listed** can go to the PR without a third review, after reading the diff yourself and rerunning both suites.
- **A harness-locked subagent worktree:** check the lock's pid is this session's `claude.exe` (walk the parent chain), then `git worktree unlock` and `remove`. The harness branch `worktree-agent-<id>` is local only; delete it too.
- **Closing keywords:** check PR bodies, comments, issue edits and handoff diffs with ``grep -inE '\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b[*_`: ]*#[0-9]'``. Allowing `*`, `_` and backticks between the keyword and the issue number catches a bold label followed by an issue number. Only a PR meant to close its issue names it after "Fixes".
- **Editing #25:** fetch the body from the checkout, edit it with a script, and run `gh issue edit` only behind `test $(wc -l < f) -gt 150 && test $(wc -c < f) -gt 38000`. The body is about 197 lines and 43 KB now.
- **Subagent reports can be stale:** a read-only subagent read #25 before this session's edit landed. Recheck anything it says about a thing you changed meanwhile.
- **Releases from docs:** every `docs:` commit bumps the patch version unless the push changes only `**.md` or `docs/images/**`. To keep a docs-only merge that touches anything else from releasing, put `[skip ci]` in the merge commit's subject (`gh pr merge --merge --subject "… [skip ci]"`). Merge only after the PR's own checks pass.

### Suggested skills

- `tdd`: for #241 and #242. Run it in a subagent with `isolation: "worktree"`, and have it run `npm ci` and `npm run build` in its worktree first.
- `code-review`: for the PRs from those issues, as a fresh subagent and never the author. For a second round, use another fresh one.
- `diagnosing-bugs`: for #173 after the rebuild, or if the `read_messages` `kind=other` failures come back.
- `resolving-merge-conflicts`: if an open PR goes CONFLICTING after a neighbour merges.
- `claude-in-chrome`: only for checking Teams in Chrome. Edge can't be driven from here.

## Session of 2026-11-22/23 (Mac; written for the Windows PC)

Resume notes for the next agent. Repo: `HeeyunCho/mcp-teams`. On the Mac the checkout is `~/orca/mcp-teams` (git; scn is not used here). `origin/main` = `4d314d7` (0.3.96, extension 1.1.1) plus this docs PR. On the Mac only `main` is checked out; no other worktrees, and no open PR from this session.

### Starting on the Windows PC (office)

The PC's live install is `C:\Orca_Project\mcp-teams` (see "This Windows PC" below). It was last rebuilt on 0.3.80 (2026-11-18), so it is 16 releases behind and its extension is 1.0.0.

1. `git pull` in `C:\Orca_Project\mcp-teams` (expect `main` at this docs PR's merge or later), then `npm ci` and `npm run build`.
2. `node dist/index.js reload-extension`, then check `get_version`: server 0.3.96, extension **1.1.1**. Extension 1.1.0 (#223) dropped the `tabs` permission and narrowed the host permissions, so Chrome or Edge may ask the user to approve the change. If reads fail after the reload, open a Teams tab and sign in again.
3. Running servers keep their old build until each session fully restarts (`/mcp` → Reconnect didn't replace a process on 2026-11-12). Restart the hub's session last.
4. Then do item 2 of "Open work" (the extension 1.1.1 live check) here, in Chrome and Edge.

Mac-only notes in this section that don't carry over:
- `lockf` (the shared test lock) is macOS-only. On Windows, run full suites one at a time instead.
- The Node 20 run: `npx -y -p node@20 -c 'node --version && npm test'` does **not** work on the Windows PC. On 2026-11-23 it printed `v26.3.0` and silently ran the suite on Node 26. Use an unpacked Node 20 binary first on `PATH`, checked against `SHASUMS256.txt` and verified with `node --version` (steps under "Node versions" in "This Windows PC").
- jq on Git Bash rejects `\[` inside `test()`; pipe to `grep`.

### What happened (2026-11-22)

**Released** (each merged with `--match-head-commit`, one at a time, waiting for each `version.yml` run before the next merge):

| Release | Commit | PR | For | What changed |
|---|---|---|---|---|
| 0.3.85 | `1ec9770` | #228 (`1618bf7`) | #210 | The nativeHost system tests that serve a session or a relaying host use `REAL_HEARTBEAT`, which ends the "#123 … 1 MB" load flake |
| 0.3.86 (extension **1.0.1**) | `50f0d2c` | #227 (`b1e2383`) | #179 | `search_transcripts`: the 100-request budget limits only the search across meetings. A search of one named meeting reads all its transcripts, and a cut-short note gives the real page count (`readSessions` and the meeting-chat cache keep it). First bump of the extension's own line (ADR 0003) |
| 0.3.87 | `2ff79ea` | #226 (`f84d7ff`) | #177 | Old `.rotating` files (a day untouched) are removed at the next rotation. `escapeRegExp` is exported once, by `src/hubLog.ts` (`bridge.ts` imports it; the other way round would be a cycle), and `docs/testing.md`'s unit row names its two Windows-only exceptions |
| 0.3.88 (extension stays 1.0.1) | `44c63b9` | #224 (`02f0388`) | #216 | Trusted extension ids: the sideloaded copy plus each web store's; `scripts/package-extension.mjs` writes the web store zip (manifest without `"key"`). The #230 role check stays first in `acceptExtension` (`src/bridge.ts:1107`, and `onConnection` at `:1028`); "store copy/install" → "web store copy/install" |
| 0.3.89 (extension **1.0.2**) | `0811113` | #237 (`6e74613`) | #178 | The worker's transcript cache keeps slim entries and counts their real bytes. 55% less heap held (10 × 600 entries: 3.78 → 1.72 MB; 20 × 600: 7.57 → 3.38 MB, median of 5, Node 24); the count tracks the heap within 2–4%. `scripts/measure-worker-cache.mjs` (#190's heap check) and its line in `docs/testing.md`'s Memory section came with it. `TRANSCRIPT_ENTRY_BYTES` stays 128 (measured 133–140 B) |
| 0.3.90 (extension stays 1.0.2) | `06e0f98` | #243 (`9b609be`) | #230, #216 | Test only, in `test/integration/lateHelloAfterHandover.test.ts`: an ex-hub refuses with 1012 a late hello from a trusted web store id (fictional id `abcdefghijklmnopabcdefghijklmnop`), and a serving hub with the same trusted ids accepts it. The red check showed what it pins: a trusted id gets no exemption from the role check before it is accepted. Moving the check within the origin logic still passes, since that logic accepts nothing early; moving it after the accept fails |
| 0.3.91 (extension **1.1.0**) | `62fd2e5` | #223 (`c1be71c`) | #218 | The extension asks only for the five Teams/SharePoint hosts, drops the `tabs` permission and gates the probe. The minor bump on the extension's line is for the narrowed permissions. Merged at the user's request; #218 closed |
| 0.3.92 (extension stays 1.1.0) | `93c2734` | #248 (`afcb3fe`) | #246 | Test only: a meeting chat that reaches 2,000 messages on page 8 of a 20-page read gets "newest 8 pages" in the cut-short note. The code was already right; reporting `maxPages` instead of `read.pages` makes it fail |
| 0.3.93 (extension stays 1.1.0) | `c04344d` | #251 (`c30c39f`) | #250 | Test only: nativeHost's "#216: still refuses an id that isn't trusted…" is an `it.each` over the three origins, each waiting for the host's exit, not a welcome. The wait that gave up was `host()`'s 8 s welcome wait (`test/helpers/nativeHost.ts:230`, "timed out waiting for welcome from the host"): a refused host only exits, and under load its start took about 8 s. Reproduced with a preload that slows only the host's start |
| 0.3.94 (extension **1.1.1**) | `c2e67a1` | #249 (`bd7df06`) | #239 | Option B: the repo manifest (the sideloaded copy, which `setup` installs) keeps `api_traffic`'s 13 host patterns; `webStoreManifest()` in `scripts/package-extension.mjs` writes the web store zip with only the five `EXTENSION_HOSTS` (now in `extension/teams.js`) and no `key`, and throws `Missing from manifest.json host_permissions: …` if one of the five is missing. The `api_traffic` wording (`src/sessionNote.ts`, `src/tools.ts`, the tool snapshot) and README's Security notes say which copy records. New GLOSSARY entry "Sideloaded copy". Two fresh-subagent reviews: the first found README's "five hosts only" wrong for setup's copy, fixed in `6654991`; the second said ready |
| 0.3.95 (extension stays 1.1.1) | `1d131ac` | #252 (`819760f`) | #245 (items 1, 2, 4) | No behaviour change: `normalizeOrigin` (`src/extension.ts`) replaces the four trailing-slash copies; the sideloaded origin string is `SIDELOADED_ORIGIN` (no `UNPACKED_EXTENSION_ORIGIN` alias) and the bridge's regex `ANY_EXTENSION_ORIGIN`; `store` → `webStore`, and the tests' `WEB_STORE_ID`/`WEB_STORE_ORIGIN`. It says "Part of #245"; #245 was then closed by hand (item 3 is #253) |
| 0.3.96 (extension stays 1.1.1) | `4d314d7` | #257 (`0a767c6`) | #210 | Test only: nativeHost's "#123: refuses a caller other than our extension" and "#123: with nativeHost off" start the host with `host(…, false)` and wait for its exit, as #251 did, not for `host()`'s 8 s welcome. With a preload slowing only the hub's start by 9 s, the old form failed at about 8 s and the new one passed 3/3. Both full runs passed with no flakes. Trade-off: a host that hangs instead of exiting now fails at the 30 s test timeout with a generic message |

Docs only (no release): #238, #240, #244, #247, #254 and #255, the earlier resume notes, and this one.

**Issues opened** (all `ready-for-agent`, each linked as a sub-issue with `gh api …/sub_issues`):
- **#239** (sub-issue of #218): option B for `api_traffic`'s hosts. Keep them in the repo manifest, drop them only in the web store zip (`scripts/package-extension.mjs`), and fix the stale `api_traffic` wording at `src/sessionNote.ts:71` and `src/tools.ts:253`. Unblocked now that #223 is merged.
- **#241** (sub-issue of #179, also `performance`): a search of one named meeting has no request budget, so many transcripts behind 429 waits can pass the tool's 300 s timeout (`src/tools.ts:413`) and lose every match. Brief: stop by the request's `deadline` and return partial matches with a note of how many transcripts weren't searched.
- **#242** (sub-issue of #230): #232's leftovers. Back off repeated 1012 refusals (first retry stays quick, reuse #175's backoff); `close()` should close connections still at their challenge (`src/bridge.ts:1952` vs `stopServing` at `:1296`); decide on the optional peer-side check (drop a hub that welcomed with `extension: null` and turns out to be a peer), and record why if not.
- **#245** (sub-issue of #216, **closed** 2026-11-23 with a comment: items 1, 2 and 4 landed in #252, item 3 moved to #253): #224's leftovers. One trailing-slash helper for the four copies (`src/extension.ts:51`, `src/bridge.ts:784`, `:1113`, `src/hub.ts:66`); separate names for the two `EXTENSION_ORIGIN`s (the string at `src/extension.ts:34`, the regex at `src/bridge.ts:134`); "two copies" grouped by profile, not browser; "store" → "web store" in `browsersWithTwoCopies`' parameter and the tests' `STORE_ID`/`STORE_ORIGIN` (`hubSocket.test.ts:28-29`, `extension.test.ts:147`).
- **#246** (sub-issue of #179): a test that a meeting chat cut at 2,000 messages (page 8 of a 20-page read) gets "newest 8 pages" in the cut-short note. `readSessions` (`extension/background.js:1343`) stops at 2,000 messages or the page cap; the existing tests (`meetings.test.ts:362`, `:446`) cover only the cap. Done by #248.
- **#250** (sub-issue of #210): the nativeHost "#216" refusal load flake. Done by #251.
- **#253** (sub-issue of #216): #245's item 3. The server can't group "two copies" by profile: each copy's `instance` UUID lives in its own `chrome.storage.local` (`extension/background.js:2347-2355`), so two copies in one profile already differ in it. The brief: find a per-profile value both copies can read (e.g. a hash of the Teams account the worker keys its caches by), send it hashed as an optional hello field (`:2417`, `:2498`), group by it in `browsersWithTwoCopies`, keep per-browser grouping for older extensions; or, if none works, reword the note.
- **#256** (sub-issue of #239): #249's review nits that could mislead. README's Security notes (`README.md:184`): say "the five hosts' permissions" instead of the ambiguous "those host permissions", and add that the sideloaded copy also keeps `api_traffic` entries for the five hosts while recording. The `Missing from manifest.json host_permissions: …` error (`scripts/package-extension.mjs:125`) should say how to fix it, with a test.

**#223 (#218):** merged as `c1be71c` → 0.3.91 (extension 1.1.0), after `origin/main` was merged into it twice (no rebase; the README conflict kept #223's "Two development aids are off…" paragraph, then #224's trusted-ids paragraph). `feat/218-narrow-host-permissions` is deleted on origin.

**#252 (#245 items 1, 2 and 4):** went **CONFLICTING** when #251 landed (not #249): the only conflict was `test/system/nativeHost.test.ts`, resolved by keeping #251's `it.each` refusal tests with `SIDELOADED_ORIGIN`. A worktree subagent merged `origin/main` in (no rebase) at `6804ec0`; #249's changes merged cleanly, and its `_storeHosts`/`storeRest` in `packageExtension.test.ts` became `_webStoreHosts`/`webStoreRest`. Both full runs passed with no flakes. Merged as `819760f` → 0.3.95. #245 was closed by hand afterwards; its item 3 is #253.

**Worktrees removed** (all with their merged branches): the Orca worktree `fix-149-keepalive-drop-logs` (at the user's request, through Orca), `.claude/worktrees/fix-178-cache-bytes`, `pr226-rotating`, `agent-a8002e5d1f0dfcde0`, and #243's subagent worktree. `fix/178-transcript-cache-bytes`, `test/230-late-trusted-hello` `feat/218-narrow-host-permissions`, `test/246-chat-cut-2000`, `test/250-native-refusal-flake`, `fix/239-web-store-traffic-hosts`, `refactor/245-origin-helpers` and `test/210-native-exit-waits` are deleted on origin, and their subagent worktrees removed.

**Flakes seen** (none in the code under change; all passed alone):
- CI on #238: `diagnose.test.ts` "expected 299 to be ≥ 300". `gh run rerun <id> --failed` passed.
- Node 20 locally: `readMessagesCut.test.ts` 1.4 (#185) and `byteCache.test.ts` 3.4. Unlocked solo reruns were flaky too; under the test lock both passed 3/3.
- Node 24 locally, during #243: `setup.test.ts` "#24" (5 s timeout) and `heartbeat.test.ts` 2.3, at a load average around 300. New to the list.
- Node 24 locally, later: nativeHost welcome-wait timeouts (8 in one run, the #250 cause, before #251 landed), and `meetings` 3.4/#179, `sessionGone` #234, `capabilities` #115 and `sendGate` 22 in one run of #249's fix. Each passed 3/3 alone.

### Open work, in priority order

1. **Windows PC catch-up:** done on 2026-11-23 (see "Resume here" at the top).
2. **Extension live check (the user's; done for Chrome on 1.1.1, Edge left, see "Resume here"):** reload the sideloaded copy in Chrome and Edge, then check sign-in, a read, and that `api_traffic` records. Build the web store zip (`node scripts/package-extension.mjs`) and check its manifest has the five hosts and no `key`.
3. **#241, #242:** `ready-for-agent`. (#256 was done by #260 and #253 by #262 on 2026-11-23; see "Resume here".)
4. **#221** (outside contributor, `fix/epipe-client-gone`): commented on 2026-11-23 that `main` already covers it. It is left open for the user to close as superseded.
5. **#249 nits not filed** (judgement calls): the `SHIPPED_HOSTS`/`trafficHosts` names; `TEAMS_URLS`/`TAB_URLS` in `background.js` are hand-written subsets of `EXTENSION_HOSTS`. (The three that could mislead are #256; #251's two welcome-wait tests are done by #257.)
6. **#237 judgement calls** (none filed): fixture GUIDs not in the `00000000-` form; the Stream fixture duplicated in the unit and integration tests; the "first `spokenLanguageTag`" rule and the kept-field list in two places (`slimTranscript` and `background.js`); `let language = false` would read better as `languageKept`.
7. **Older work:** the 2026-11-18 and 2026-11-17 sections below (#173 readings, the `ready-for-agent` lanes, items waiting on the user, #25's roadmap, which doesn't record 0.3.81 onwards).

### Rules learned in this session

- `gh pr merge --match-head-commit` needs the full 40-character SHA.
- Merge one PR at a time and wait for its `version.yml` run before the next. Two bumps at once make one fail (#174/#175).
- After a merge, recheck the other open PRs: #226, #224 and #223 each went CONFLICTING after neighbours merged. Bring them up to date by merging `origin/main`, check no text was lost in the resolution, test both Node versions, and push. Right after `main` moves, `mergeable` reads `UNKNOWN` for a few seconds; recheck before acting.
- Subagents running test suites at the same time take a shared lock: `lockf -t 7200 <scratchpad>/npm-test.lock npm test`. Run solo reruns under the lock too; unlocked ones flake under load.
- One test file on Node 20 (Mac): `npx -y -p node@20 -c 'node node_modules/vitest/vitest.mjs run <file>'` (a nested `npx vitest` fails). On the Windows PC this silently runs Node 26; use the unpacked binary ("Node versions" in "This Windows PC").
- The harness locks a subagent's worktree (`git worktree list` shows `locked`). After the subagent has finished and its work is pushed, check the lock's pid is this session, then `git worktree unlock` and `git worktree remove`.
- An Orca worktree is removed with `orca worktree rm --worktree path:<path> --delete-branch`, so Orca's list stays right, and only when the user asks.
- Sub-issues: gh 2.89 has no `--parent`. Use `gh api --method POST repos/HeeyunCho/mcp-teams/issues/<parent>/sub_issues -F sub_issue_id=<database id>` and start the body with "Part of #N". In zsh, `set -- $pair` doesn't word-split; pass the two numbers as separate arguments.
- A red check in `/tdd` can show a test pins less than intended (#243). Say what it really guarantees in the PR rather than the brief's wording.
- When a review gates a merge in the same batch, start the review first, merge the independent PR meanwhile, and merge the reviewed one only on "ready" (#249).
- A subagent may label the default Node (24 here) wrongly; check `node --version` in its worktree before reporting.

### What happened (2026-11-21), earlier in this session

The user reported orphaned MCP server processes slowing the Mac when several Claude Code sessions are open. Findings and fixes, all on GitHub:

- **Orphan exit fix:** issue #234 → PR #235 (merged, v0.3.83). New `src/lifecycle.ts`: a hard-exit timer on SIGINT/SIGTERM/SIGHUP, a parent-PID watchdog (it also watches `npm exec`'s parent, but only under npx: `npm_command=exec`), and stdout EPIPE ends the session once as `stdout-closed`. Mirrors HeeyunCho/mcp-newoutlook#288.
- **EPIPE loop:** #215 → PR #222 (merged, v0.3.82).
- **Signal reason during the drain with `TEAMS_MCP_DRAIN_MS=0`:** PR #236 (merged, v0.3.84).
- **The short-lived 0.3.74 servers** came from Orca's Antigravity usage poll (`agy -p /usage`) loading `~/.gemini/config/mcp_config.json`, which pointed at the stale repo `dist/`. That config is now managed by the user and other sessions. The global CLAUDE.md "Orphans" section records its current state. **Don't re-add graft there** until trailhq/Trail-Code#894 is fixed.
- `~/.claude/hooks/mcp-orphan-check.sh` now skips the codebase-memory-mcp daemon and graft/trail's `sync-run.js`/`stale-count-run.js`. Backup: `~/.claude/hooks/mcp-orphan-check.sh.bak-before-cbm-daemon-exclusion-20261121222913`.
- **Flaky test diagnosis:** `nativeHost.test.ts` "#123 … 1 MB" fails under load with "The mcp-teams hub restarted". It's a test timing issue (200 ms test heartbeat → `no-pong` drop at `src/bridge.ts:1450` → `LOST_CALL.hubRestarted` at `:1601`), not a hub bug. PR #228 (#210) already moves it, and seven other nativeHost tests, to `REAL_HEARTBEAT`. Confirmed: with `stall(600)` in the handler the 200 ms ping fails 3/3, and `REAL_HEARTBEAT` passes 3/3.
- **Known load flakes on `main`**, which pass when run alone: `byteCache.test.ts` 3.4 (shrunk by #178), `meetings.test.ts` 2.1, `diagnose.test.ts` 299 ms. Run full suites one at a time; other sessions also run vitest on this Mac.

### Working rules the user set in this session

- Never force-push; bring branches up to date by merging `origin/main` (no rebase). Merge PRs with `--match-head-commit <sha>`, then report the version the release bot (`version.yml`) cuts.
- Before pushing, run `npm test` and the Node 20 run, one at a time. On the Mac the Node 20 run is `npx -y -p node@20 -c 'node --version && npm test'`. On the Windows PC that silently runs Node 26, so use the unpacked binary instead ("Node versions" in "This Windows PC"). Check for orphaned MCP processes first (the global CLAUDE.md command).
- Reviews: `/code-review` as two fresh subagents (Standards and Spec), never by the author. File-changing work bigger than a small fix goes to a subagent with `isolation: "worktree"`. Remove a worktree only after its work is pushed or merged.
- Ask before killing any process. Never kill one whose parent is alive.

### Suggested skills

- `code-review` for #221 and the PRs from #241, #242, #253 and #256.
- `tdd` for #241, #242, #253 and #256.
- `diagnosing-bugs` if a flake shows up that isn't in the known list above.
- `resolving-merge-conflicts` if an open PR goes CONFLICTING after a neighbour merges.
- `domain-modeling` if a new term comes up ("Sideloaded copy" is in GLOSSARY.md since #249).

## Earlier handoff: mcp-teams after 0.3.74–0.3.81 (#182, #170, #180, #149, #193, #172, #219 and #230), updated 2026-11-18 on the Windows PC

Repo: GitHub `HeeyunCho/mcp-teams`. PRs 1–4 of #123 (the native-messaging host) are on `main`, all **off by default** (`nativeHost` off). Next is PR 5, which turns it on. The last release is **0.3.81** (`6be1eb8`, #232 for #230; extension still **1.0.0**). 0.3.80 (`02cefeb`) started the extension's own version line at 1.0.0 (#219); 0.3.74 to 0.3.79 are listed in "Releases 0.3.74 to 0.3.80" under Now (2026-11-18). 0.3.73 (`5e5b9d9`) has #202 for #200; 0.3.72 (`71f49e2`) has #174 and #175; 0.3.71 (`9bf7434`) has #165 and #166 (dependency bumps only), 0.3.70 (`d5cacdd`) has #163, 0.3.69 (`d35759e`) has #159, 0.3.68 (`60f005f`) has #158, 0.3.67 (`aa90cf4`) has #157, 0.3.66 (`367f198`) has #154.

## Resume here (session of 2026-11-18, Windows PC)

The last release is **0.3.81** (`6be1eb8`), with #232 for #230; the extension is unchanged at 1.0.0. This PC still runs the 0.3.80 build (`cc045f062611`): `main` was pulled but not rebuilt after 0.3.81.

**Done today:**
- Pulled and rebuilt 0.3.80 here. Docs PRs #229 and #231, and #25 updated for 0.3.74–0.3.80 and #230.
- Diagnosed #230, a peer stuck on an ex-hub after a hand-over, from live logs. Fixed it test-first in **#232** (merged as `4031e09`, released in 0.3.81). See "#230" in Now (2026-11-18) below.
- Two comments on #173 with the first #182 readings: [hub not blocked](https://github.com/HeeyunCho/mcp-teams/issues/173#issuecomment-6971669066), and [`loop-delay` on short-lived peers](https://github.com/HeeyunCho/mcp-teams/issues/173#issuecomment-6973316226).

**Where the state lives (read these, don't re-derive):**
- **Issue #25, the roadmap:** the sections "After the 0.3.80 rebuild (2026-11-18)", "CPU/memory audit (2026-11-16) and its follow-ups" and "Older follow-ups rechecked against 0.3.72". #25 doesn't record #232 or 0.3.81 yet; tick #230 there.
- **This file:** "Now (2026-11-18)" below. The 2026-11-17 resume notes and their lane order follow it.
- **`gh issue list`:** 33 open issues: 15 `ready-for-agent`, 17 `ready-for-human`, 1 `needs-info`.
- **`gh pr list`:** 7 open PRs, all opened outside this session: #221–#224 and #226–#228 (#215 EPIPE, extension hosts and ids, #177, #179, #210). One of them, #221, is from an outside contributor. None is reviewed here yet.

### Next steps
1. **Put 0.3.81 into use here.** Run `npm ci`, `npm run build` and `node dist/index.js reload-extension`, then fully restart every Claude session (`/mcp` Reconnect keeps the old process). Until every server runs 0.3.81, a peer can still get stuck on an ex-hub. Restarting the stuck peer's session, or the ex-hub's, clears it.
   - At about 08:30Z, one 0.3.73 server (pid 44316, a Claude Code session started from cmd.exe) was still running, with three 0.3.80 peers (30516, 32016, 113396) stuck on it.
   - Check for stuck peers by comparing `netstat -ano | grep 47393` (who holds each connection) with the `role … hub=` lines in `~/.mcp-teams/server.log`.
2. **Watch #173 with #182's fields.** Every slow hub read so far had low `eldMax` and `elu` 0, so the hub isn't blocked; the wait is on the extension or Teams. The `loop-delay` lines came from one-shot peers (likely scheduled `claude -p` jobs that exit with `stdin-closed`) in their first minute. Next: whether those stalls are start-up work or machine load.
3. **Review the open PRs** with a fresh-subagent `/code-review` each, before merging.
4. **#230's leftovers** (from #232's description; no issue yet):
   - the quick 1012 retry has no backoff;
   - `close()` doesn't close connections still at their challenge;
   - the optional peer-side check (drop a hub that welcomed with `extension: null` and turns out to be a peer).
5. **Still waiting on the user:** #122's service-worker console results, and the items under "Waiting on the user" below.

### Rules learned today
- **Never run `gh issue view/edit` outside the repo folder.** In the scratchpad, `gh issue view 25 … > file` failed ("not a git repository"), the empty file went to `gh issue edit --body-file`, and #25's body was wiped. It was restored from `userContentEdits` (GraphQL). So:
  - run `gh` from the checkout, or pass `-R HeeyunCho/mcp-teams`;
  - guard every body edit with a size check, e.g. `test $(wc -l < file) -gt 150 && gh issue edit …`.
- **A pull is safe, a build isn't:** pulling `main` here changes only sources. `npm run build` changes `dist/`, which new sessions start from.
- **A failing repro test isn't merged alone:** it would turn `main`'s CI red. It goes in with its fix (#230's test went in #232).

### Suggested skills
- `diagnosing-bugs` for anything new in `server.log` (#173, #124, #162).
- `tdd` for `ready-for-agent` issues; `code-review` from a fresh subagent before every merge.
- `handoff` at the end of the next session.

---

## Session of 2026-11-17 (after the PC reboot)

This day was mostly triage and bookkeeping: GitHub issues, and this file through docs PRs #181, #184, #191, #194, #196, #197, #198, #199, #201 and the #200 handoff PR. **One code change:** #202 for #200, released as **0.3.73** (`5e5b9d9`); see "#202" in Now. There are no other open PRs, no extra worktrees, and no local branches apart from `main`.

**Where the state lives (read these, don't re-derive):**
- **Issue #25, the roadmap:** the sections "CPU/memory audit (2026-11-16) and its follow-ups" and "Older follow-ups rechecked against 0.3.72 (2026-11-17)". They list every open issue with what's left and a link to its latest checklist comment.
- **This file:** "Now (2026-11-17)", "Open issues and decisions" and "Next up", below.
- **`gh issue list`:** 34 open issues. 19 are `ready-for-agent`, 14 `ready-for-human` and 1 `needs-info` (#124).

### After the reboot (checked 2026-11-17, boot at 11:16:51Z)
1. **`get_version`:** server, extension and hub on 0.3.72, `restartNeeded: false`, versions match. **No 0.3.70 servers are left:** pids 4196 and 69468 are gone, every running server started after the boot, and `server.log` has no 0.3.70 line since then. #142 needs nothing more for this.
2. **`server.log` from the reboot on:**
   - **#124:** the first server started at 11:18:27Z. The hub that stayed (pid 28076, started 11:19:06Z) logged `extension-connected` **19 s after it started** (11:19:25Z). There was no long gap, so nothing new for #124.
   - **#162:** `tabs=1 captured=yes` (all four services) at the hub's **first status read**, 11:20:15Z, which was slow (ms=9093). Nothing new for #162.
   - **#173/#182:** two `status=unreadable kind=timeout` lines on the hub, **ms=15011** (11:22:21Z) and **ms=15008** (11:28:21Z), plus four slow reads at 2866–9093 ms. So the timeouts also show up on a process only minutes old. [Comment on #173](https://github.com/HeeyunCho/mcp-teams/issues/173#issuecomment-6946978869).
3. **#122: the manual Chrome check did not pass, so #122 stays open.** Recording was on and the user ran Teams search in the Chrome Teams tab, twice. Neither listing had a `substrate` call (the second had 7 entries on 5 other hosts). `substrate` and `chatsvc` stayed captured but weren't refreshed after about 11:18Z, and `server.log` says `stale=yes` from 11:30Z. The next step is in #122's [latest comment](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6946978380): record with `filter: "search"`, and look in the tab's own Network panel for the search request's host.
   - **Third try** (`record: true, clear: true`, a new query typed into the search box): **no request recorded at all** during the search minute, not even with `filter: "search"`. `substrate` was still not refreshed. `chatsvc` moved, but because the hourly health check posted its report to the notes chat (`48:notes`) at 11:41:49Z, not because of search. [Comment](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6947082168).
   - **Diagnosis** (read-only, [comment](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6947197521)):
     - `api_traffic` uses `chrome.webRequest` only, with the types `xmlhttprequest` (which covers `fetch`), `other` and `media` (`extension/background.js:239`), on a host list that includes `substrate.office.com` (`extension/teams.js:840-848`).
     - Both the recorder and the session capture drop any request whose initiator isn't the Teams origin (`background.js:242` and `:40`).
     - `lastTeamsCall` is set by the same handler after that gate (`:245`), and it **didn't move during the search minute**. So the extension saw no Teams-origin request of those types at all; the search wasn't merely filtered out by host.
     - Ranked causes: (1) search goes out as a `websocket` or `ping`, or from a frame or worker with another initiator; (2) Teams answers from a local index or cache; (3) the typing happened in a browser or profile that isn't connected (unlikely: `get_version` showed one browser).
     - The user's DevTools Network check (host, Type and Initiator of the search request) decides between them.
   - **#200**: `api_traffic` couldn't see `websocket` or `ping` requests, and the webRequest fake ignored `types`. **Fixed by #202 (0.3.73)**; see "#202" in Now.
   - **DevTools result:** the search request is a `fetch` to `substrate.office.com` with initiator `https://teams.cloud.microsoft`, which the recorder should see. That rules out causes 1 and 2; cause 3 (a tab the connected extension doesn't see) is left. The user confirmed mcp-teams is enabled in that profile. One recording with DevTools open settles it ([comment](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6948667503)).
   - **After the 0.3.73 reload:** the extension heard **no Teams-origin request from 13:22:11Z to 13:36:24Z**: `lastTeamsCall` was frozen, `api_traffic` recorded 0, and `sessionCaptured` was false, though `teamsTabs` was 1. Then, with no reload, it heard 8 requests (`csa` and `chatsvc`) and captured a session again. [Comment](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6949346906).
   - **Read-only diagnosis** ([comment](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6949813109)):
     - The listeners are registered synchronously, first thing in the worker (`extension/background.js:2576-2577` → `:2549-2552`), and nothing removes them. A throw would have stopped `connect()`, and the extension did connect.
     - `teamsTabs` counts discarded tabs too (`status()`, `:1359`), so `teamsTabs: 1` doesn't mean the tab was awake.
     - Ranked causes: (1) the tab was frozen or discarded (Memory Saver); (2) the actions happened in another profile or incognito; (3) the tab was idle; (4) the listeners were missing, which the 13:36 burst rules out.
     - Not a recorder bug, so no issue was opened. The user's console checks (`hasListeners()`, the tabs' `discarded`/`frozen`/`windowId`, `chrome://discards`, Memory Saver) decide between causes 1 and 2.

### Suggested order for the `ready-for-agent` work
From the 2026-11-17 recheck of #185–#190 and #192. This isn't recorded on #25 yet; add it there. The four lanes can run in parallel; inside each lane, the order matters.
- **A, measure-memory:**
  1. #185's freed port and #190 items 1–3 in one PR;
  2. #185's load loop early, since #186, #187 and #149 use it; then the Node 20 `readMessagesCut` flake.
  3. Separately: #190's heap check first, then #178 together with #190's byte-count item, so `extension/background.js:1225` changes once.
- **B, bridge send path:**
  1. #172 together with #192's "(unknown)" item, which is the same recheck after `pickExtension`;
  2. then #188;
  3. then the rest of #192.
- **C, tests:** #187, then #186 (shared read-only `running` getter), or both in one PR. #149 runs alongside.
- **D, extension worker:** #189, then #183 item 3 once the user decides it. #77's test nits can run alongside.
- **Other pairs:**
  - #177 before #170: same `rotate()`/`hubLog()` and test file.
  - #180 and #195 one after the other: both change `nativeHostReport`/`get_version`.
  - #193 with or before #169.
  - Move the `getVersion` test helper once under #195, for all six copies; #103 notes it too.
- **`docs/testing.md`** is edited by #185, #189, #190 and #192, so whichever lands later rebases.

### Waiting on the user (don't do these unattended)
- #22's gap 2: fail a replaced connection's calls at once, or give them a grace period.
- #183's five items: each has a recommendation in its latest comment.
- #103's two rules.
- #23: which Node versions CI runs.
- #35: its kept decision items.
- #21: open the ADR 0002 launcher issue, and drop the idea of gating send safety on a declared feature or keep it.
- #123 PR 5: the manual Windows and macOS checks.

### Rules learned today
- **Closing keywords:** never write fix/fixes/close/closes/closed/resolve(s) right before `#NNN` in a PR description, commit message or comment unless that PR really fixes it. #176 closed #169 by accident, and a draft PR description of mine nearly did it again.
  - Before creating anything, run `grep -inE '\b(fix(e[sd])?|close[sd]?|resolve[sd]?):? +#[0-9]' <file>`.
  - Before merging, run `gh pr view N --json closingIssuesReferences`; it must be `[]` for docs PRs.
- **Editing issue bodies:** fetch the body, change it with a small script that asserts each anchor appears exactly once, diff, then `gh issue edit --body-file`.
  - Write the file with `newline=''`. Python on Windows otherwise writes CRLF, and the diff shows every line as changed.
  - Two subagents must never edit the same issue body at once. The main session makes all #25 edits.
- **Docs PRs follow one pattern:**
  1. `git worktree add -b docs/<name> <scratchpad>/wt-<name> origin/main`, edit, commit, push;
  2. open the PR with a keyword-free description and wait for CI (test, test-windows, gitleaks);
  3. `gh pr merge N --merge --match-head-commit <sha>`;
  4. remove the worktree, delete the branch on origin and locally, then pull.

  This checkout is the live install; a docs-only pull needs no rebuild.
- **jq on Windows Git Bash** rejects `\[` inside `test()` patterns. Pipe to `grep` instead.

### Suggested skills
- `tdd` (or `superpowers:test-driven-development`) for any `ready-for-agent` issue: a red test first, per #25's process rules.
- `code-review` from a fresh subagent before every merge. The reviewer is never the author.
- `superpowers:using-git-worktrees`, or the Agent tool with `isolation: "worktree"`, for code changes. Run `npm ci` in a new worktree first.
- `diagnosing-bugs` if the post-reboot log shows something new for #124, #162 or #173.
- `superpowers:finishing-a-development-branch` when a fix branch is ready to merge.
- `handoff` again at the end of the next session.

## Now (2026-11-18)

### Releases 0.3.74 to 0.3.80

Each code PR below was merged into `main` and released by `version.yml`. The two docs PRs (#213, #220) published no release, because the workflow ignores `**.md`.

| Release | Commit | PR | For | What changed |
|---|---|---|---|---|
| 0.3.74 | `3517dd9` | #206 (`cb6cb74`) | #182 | `server.log` logs event-loop delay. Slow and unreadable `teams` lines carry `eld`, `eldMax` and `elu`, and a `loop-delay` line marks a watch period whose max delay was 1 s or more (`src/loopDelay.ts`, `src/serverLog.ts`). An `eldMax` near the read's `ms` means the server itself was blocked; a low `eldMax` and `elu` mean it was waiting on the extension or Teams |
| 0.3.75 | `e7177b6` | #207 (`1fe29a8`) | #170 | `hubLog()` makes one blocking file call per line instead of three: it keeps an estimated size and reads the real size every 50 lines or once the estimate passes the cap. `server.log` can now run a little past 1 MB before it rotates; README updated by #213 (`1e53709`, docs only) |
| 0.3.76 | `b0d63ba` | #208 (`27dc863`) | #180 | With `nativeHost` on, `get_version` reads the HKCU keys with an async `execFile` (10 s timeout) instead of `execFileSync(reg.exe)`, so it no longer blocks the hub's event loop. `setup` stays synchronous |
| 0.3.77 | `61251d7` | #209 (`ecf004a`) | #149 | Keep-alive drops leave a line: `extension-dropped reason=no-pong` in `hub.log`, `peer-dropped reason=no-pong` or `reason=backlog` in `server.log`, `hub-closed code=1006 reason=hub-silent`, and `relay-closed code=…`. System tests that don't test pings moved off the 200 ms test heartbeat |
| 0.3.78 | `4c650e5` | #211 (`12ac4ab`) | #193 | Over TCP, an answer bigger than the receiver's declared `maxMessageBytes` fails only that call, with a short too-large error. The connection and its other calls carry on. Shared size helpers are in the new `extension/sizes.js` |
| 0.3.79 | `4aa7f53` | #214 (`1fc1cc2`) | #172 | The hub never sends a call to an extension that closed while `pickExtension` waited. The call fails at once as not sent, and takes no turn, instead of timing out as "may have run" |
| — | — | #220 (`be37b01`) | #212 | Docs only: a README note that `ERR_CONNECTION_RESET` and 426 during a hub hand-over are harmless. The kernel resets connections still queued on the closing listener; the extension recovers and no call is lost |
| 0.3.80 | `02cefeb` | #225 (`2b3457a`) | #219 | The extension has its own version line, starting at **1.0.0** (ADR `docs/adr/0003-extension-version-line.md`). See below |

All eight issues (#182, #170, #180, #149, #193, #172, #212, #219) are closed.

### The extension 1.0.0 line (#219, 0.3.80)

- **Two version lines.** The package (`package.json`, tags `vX.Y.Z`) moves on every release. The extension (`extension/manifest.json`, tags `ext-vX.Y.Z`) moves only when files under `extension/` changed since its last tag. The release commit names both, e.g. `chore(release): v0.3.80 (extension 1.0.0)`.
- **Why 1.0.0:** it must stay above 0.3.79, the last extension version bumped with the package, because the folder sync and `reloadIfUpdatedOnDisk` never downgrade.
- **Features, not versions.** The server checks the features the extension declares in hello (`capabilities.features`): `cancelSend` (from 0.2.13) and `sizeCheck` (from 0.3.78). They're listed in `EXTENSION_FEATURES` (`src/bridge.ts`) and `extension/features.js`, and a unit test keeps the two in step. An extension that declares none (every one up to 0.3.79) gets the features its version had.
- **The send gate checks `cancelSend`.** `MIN_EXTENSION` (0.1.0) is the one version floor.
- **`get_version`:** a 0.3.80 server reports `extensionSupported` and `missingFeatures` instead of `versionsMatch`. An older server still shows `versionsMatch: false` against extension 1.0.0; that is expected, not a fault.
- **New rule:** every new extension request method or changed shape gets a feature string in both lists in the same change. Ship the extension change first.

### This PC after the 0.3.80 rebuild (2026-11-18, about 07:02Z)

- `npm ci`, `npm run build` (build `cc045f062611`) and `node dist/index.js reload-extension`. The first reload hit a hub restart; the retry reported `Extension reloaded: 1.0.0 → 1.0.0`.
- **Hub:** pid 92768 (0.3.80) took over at 07:02:13Z, and accepted extension 1.0.0 at 07:02:14Z (`extension-connected ext=1.0.0`). Teams was captured again by 07:03:11Z.
- **Still on old code:** six 0.3.72 servers (28076, 5068, 6796, 15800, 46912, 42664) and six 0.3.73 servers (44316, 50852, 69956, 65472, 72272, 37216) were running as peers. Each needs its session fully restarted; `/mcp` Reconnect keeps the process.
- **After the restarts (about 08:30Z):** the hub is pid 106712 (0.3.80); `get_version` shows extension 1.0.0, `extensionSupported: true` and `restartNeeded: false`. One 0.3.73 server (44316) is still running, because its session wasn't restarted.

### #230, a peer stuck on an ex-hub after a hand-over (fixed by #232, released in 0.3.81)

- **What happens:** a hub hands over and stops serving, but a server that got its challenge just before still sends its peer-hello. The ex-hub accepts it with no extension and keeps pinging it, so the peer's hub-silent watchdog (#149) never fires. The peer stays at "waiting for extension" until one of the two processes exits.
- **Seen live three times on 2026-11-18:**
  - a 0.3.72 peer (pid 6796) joined ex-hub 46912 55 ms after its hand-over at 07:20:33Z;
  - a 0.3.80 peer (pid 62956) joined ex-hub 28076 44 ms after its hand-over at 07:35:24Z, still stuck about 126,000 ms later;
  - three 0.3.80 peers (30516, 32016, 113396) joined ex-hub 44316 (0.3.73) about 68 ms after its hand-over at 07:35:24Z, still stuck at 08:32Z.
- **`main` is affected:**
  - `onConnection` in `src/bridge.ts` never checks the role before `acceptPeer`.
  - `stopServing` closes only authenticated sockets and peers.
  - `wss.close()` leaves connected clients open.
- **Repro test:** `test/integration/lateHelloAfterHandover.test.ts`, commit `dda8066` on local branch `worktree-agent-a8839a45f20eddd79` (worktree `.claude/worktrees/agent-a8839a45f20eddd79`, not pushed). It fails on `main`: the ex-hub welcomes the late peer and sends 14 pings in 3 s. It isn't merged on its own, because it would turn CI red; it goes in with the fix.
- **Fix direction (in the issue):**
  - refuse `hello` and `peer-hello` unless `role === "hub"`, closing with code 1012;
  - have `stopServing` close every accepted connection;
  - make `acceptPeer` and `startPeerBeat` do nothing unless the server is the hub.
- **Untested:** a late extension `hello` can probably take the same path.
- **Fixed by #232** (`4031e09`, released in 0.3.81 as `6be1eb8`). An ex-hub now turns away a late `hello` or `peer-hello` with 1012. When it stops serving, it closes connections still at their challenge. It takes no peers or extensions, and pings no peers. A server refused with 1012 retries in 100–500 ms, with no port-in-use error. Five tests are in `test/integration/lateHelloAfterHandover.test.ts`. The repro branch and both worktrees are removed.
- **Until every server runs 0.3.81:** restart the stuck peer's session, or the ex-hub's.

---

## Now (2026-11-17)

### #202, `api_traffic` sees WebSocket handshakes and beacons (for #200)
Merged as `a0e2bff`, released as 0.3.73 (`5e5b9d9`, tag `v0.3.73`). Rebuilt here at about 13:08Z (build `3daff63d2b0a`), then `node dist/index.js reload-extension`. The extension came back as 0.3.73 at 13:10:05Z with no prompt. Running servers stay on 0.3.72 until each session reconnects (`restartNeeded: true`).
- `test/helpers/fakeChrome.ts`: a webRequest listener hears a request only if its filter's `types` include the request's type, as Chrome does.
- `extension/background.js`:
  - `trafficFilter` also takes `websocket` and `ping` (one `TRAFFIC_ONLY_TYPES` constant);
  - it also takes the `wss://` URLs Chrome reports handshakes under (`TRAFFIC_WS_URLS` in `extension/teams.js`, the same hosts as `TRAFFIC_URLS`);
  - the Teams-origin gate and the session-capture filter are unchanged.
- **Not last calls:** a `websocket` or `ping` request doesn't move `lastTeamsCall`/`lastSignedInCall`. A trouter socket opens once and stays open, and a beacon is often sent as the page goes away.
- `extension/manifest.json`: `wss://` host permissions for the same seven hosts. The extension is loaded unpacked, so a reload picks them up without a prompt.
- **A socket opened before recording started is never seen:** only the handshake is visible, and trouter opens at page load. Start recording, then reload the Teams tab.
- Written test-first by a subagent and reviewed twice by separate subagents. The first review found that `https://` patterns never match `wss://`; that's fixed. The second review found no blockers. Tests: 65 passed in the touched files on Node 26 and Node 20; 515 passed in `test/integration` on Node 20; 927 passed in the full `npm test`. CI passed.
- **Live check, done as far as Teams allows** ([comment](https://github.com/HeeyunCho/mcp-teams/issues/200#issuecomment-6949306279)):
  - **Seen:** two `websocket` entries with **status 101**. They're on regional hosts (`pub-ent-…-t.trouter.teams.microsoft.com`); `go.trouter.teams.microsoft.com` only answers a pre-connect check, as an `xmlhttprequest`.
  - **Not seen yet: a `ping` entry.** A second try recorded nothing at all, because the extension didn't hear the tab then (see #122 in Resume here) ([comment](https://github.com/HeeyunCho/mcp-teams/issues/200#issuecomment-6949565618)).
  - `lastTeamsCall` not moving on a handshake has no clean live evidence yet; `test/integration/teamsCalls.test.ts` covers it.
  - **Third try** (the extra tab closed, the main one closed and reopened; [comment](https://github.com/HeeyunCho/mcp-teams/issues/200#issuecomment-6950173042)): 26 entries, including the page load.
    - `websocket` with status 101 again: `pub-ent-euno-03-t…` count 3, `pub-ent-euno-14-t…` count 2.
    - **Still no `ping`:** Teams sends its telemetry as XHR POSTs (`teams.events.data.microsoft.com`, `browser.events.data.microsoft.com`), so the web client seems not to use `sendBeacon`.
    - `lastTeamsCall` stayed on an XHR host, never a trouter host, across five handshakes.
    - Nothing more to check live.

### A lost send at 13:46:15Z, and the hub's status reads on 0.3.73
- **The lost send** ([comment on #188](https://github.com/HeeyunCho/mcp-teams/issues/188#issuecomment-6953285362)):
  - A `send_message` from Claude Desktop's health-check session (pid 9608, a 0.3.72 peer) failed with `kind=lost-call` after ms=182533 at 13:46:15Z.
  - Around it, the extension dropped twice: `extension-closed` code 1001 at 13:46:29Z and 13:49:08Z, each followed by `handshake-closed` code 4401 (`auth timeout`) and a reconnect.
  - **The 14:41 CET (13:41Z) health-check report never reached the notes chat.** So "may have been sent" was reported for a call that wasn't, which is #188's territory.
- **The fresh 0.3.73 hub (pid 44316, from 13:21:18Z) is just as slow** ([comment on #173](https://github.com/HeeyunCho/mcp-teams/issues/173#issuecomment-6953278882)):
  - By 15:55Z: 17 timeouts (about 15 s each) and 18 slow reads (2720–9895 ms) out of 49 `teams` lines.
  - Runs of failed reads up to `failures=10`.
  - A 0.3.73 peer (pid 38116) was slow at the same moment as the hub (15:41:30Z).
  - So it isn't the old hub process. #182 (event-loop delay logging) is the next step.
- **Servers at 15:55Z:** six 0.3.72 servers still run (28076, 5068, 6796, 15800, 46912 and 42664), one of them this Claude Code session's. Pid 9608 (Claude Desktop) has exited. The newer servers are 0.3.73.

| PR | Change | State |
|---|---|---|
| #174 | Fixes #168: the native host's `FrameDecoder` (`src/native.ts`) allocates a frame once its 4-byte length is read and copies stdin chunks into it, instead of `Buffer.concat` per 64 KB chunk (a 20 MB frame copied about 3.4 GB, now 20 MB). `src/hub.ts` limits stdin frames to `MAX_FROM_EXTENSION_BYTES` (64 MiB, Chrome's cap for extension → host) instead of `MAX_MESSAGE_BYTES` (256 MB). Latent while `nativeHost` is off | Merged as `64186d7`. Its Version bump run failed by design (#175 merged meanwhile, atomic push refused); #175's run released both |
| #175 | Fixes #171: a server in role=none (can neither join nor listen) retries after `retryMs` (2 s) doubling to `retryMaxMs` (30 s), with ±50% jitter capped at `retryMaxMs`, reset by `setRole()` on becoming hub or peer. New options `retryMaxMs` and `random` (jitter source). `docs/testing.md` names its test as the one bridge test on a fake clock | Merged as `aa730db`, released in 0.3.72 (`71f49e2`, tag `v0.3.72`) by `version.yml` |

Both: written test-first by a subagent in an Agent worktree, reviewed by a separate subagent (`/code-review`, Standards and Spec; no blockers), checked on Node v26.3.0 and v20.20.2 (#174: 5 files, 82 passed, 2 skipped; #175: 7 files, 121 passed, 1 skipped), and CI passed (test, test-windows, gitleaks).

### #174, what the review changed

- The first version lost the rest of a chunk when `onFrame` threw (the host's `uncaughtException` handler only logs, so it would read on from the wrong offset), and a `push` from inside `onFrame` read its bytes before the outer chunk's rest. The unread rest is now kept until `onFrame` returns; a test for each. The copy test's bound is one copy per byte.
- **Nits left:** `MAX_FROM_EXTENSION_BYTES` is private to `hub.ts` while `MAX_TO_EXTENSION_BYTES` is exported from `native.ts`; a frame's buffer (up to 64 MiB) is allocated when its header arrives. The host's welcome still advertises `maxMessageBytes: MAX_MESSAGE_BYTES` (256 MB), which belongs to #169.

### #175, what the review changed

- The cap first applied before the jitter, so a wait at the cap reached about 45 s; it now applies after. The fake-timer test, against `docs/testing.md`'s real-timer rule, is now a documented exception (#171 asked for fake timers).
- **Trade-off accepted:** after the port holder goes, a role=none server can take up to 30 s to notice, and its calls keep the old `listenError` ("restart the other AI sessions…") until then. A call in role=none could start an attempt early (follow-up if wanted).
- **Nits left:** only the peer reset path is tested; the "no attempt before" check waits one `setImmediate`; `random` jitters only this retry, not `restartHub` or a peer's 0.1–0.5 s retry; `settle()` could move to `test/helpers/timing.ts`; "role=none" has no GLOSSARY entry.

### The CPU/memory audit (2026-11-16)

A read-only subagent audited `main` at 0.3.71: no unbounded growth in the hot paths and no tight loop on this PC today. Filed with `needs-triage`:

| Issue | Finding | State |
|---|---|---|
| #168 | Native `FrameDecoder` copied per chunk (quadratic), limit 256 MB | Fixed by #174 |
| #169 | `MAX_MESSAGE_BYTES` 256 MB (`bridge.ts`, extension) for a base64 attachment path Teams doesn't have; applies before the token is proved; about 32 MB suggested | Open |
| #170 | `hub.log`: `mkdirSync` + `statSync` + `appendFileSync` per line on the hub's thread; the native host logs every frame | Open |
| #171 | role=none retried every 2 s forever | Fixed by #175 |
| #172 | `send()` writes to a closed socket: with two browsers, an extension closing during `pickExtension` leaves a turn entry and the call waits out its timeout | Open |
| #173 | Tracking: leftover `.rotating` files, the transcript cache counting text not memory, `search_transcripts` up to about 1,000 Teams requests, `get_version`'s sync `reg.exe`; and from `server.log`, frequent 15 s status-read timeouts, a hub silent for about 60 s on 2026-11-12, a possible native-host restart loop | Open |

The audit found safe: pending-call and turn tables, timers and listeners, the peer send buffer and relay limits, the extension's 0.5–30 s backoff, the 60 s state watch (hub only), log volume, and the extension's caches.

### Triage round (2026-11-17, after 0.3.72)

Labels and comments only, no code. Each issue was checked against `main` at 0.3.72, and each got a triage comment. There's no `triage` skill here, so the triage followed `docs/agents/triage-labels.md`.

| Issue | Now | Why |
|---|---|---|
| #170 | `ready-for-agent`, `performance` | `hubLog()` still makes three blocking file calls per line. A fix must keep rotation correct under the #152/#163 lock (an in-memory size is only a hint; recheck under the lock) |
| #172 | `ready-for-agent`, `bug` | `send()` (`src/bridge.ts`, about line 1652) still writes without a `readyState` check, and `runCall` doesn't recheck the socket between `pickExtension` and `takeTurn` |
| #149 | `ready-for-agent` | #159 did the handshake part. Left: keep-alive drops (`startKeepAlive`, `startPeerBeat`) write no `hub.log` line, and the system tests on the 200 ms test heartbeat aren't checked one by one |
| #173 | `ready-for-human` | Tracking issue, all 7 items still apply. Its 4 low findings are split into #177–#180 (below). The 3 "cause unknown" items stay here and need the live `server.log` |
| #21 | `ready-for-human` | The "Part of" umbrella. What's left is in #123 and #111; close it when #123 ships |
| #142 | `ready-for-human` | Not stale: `restart-needed v=0.3.71 onDisk=0.3.72` at 06:59:39Z, and 0.3.70/0.3.71 servers still running at 07:25Z. Same cause as #111/#96; kept open so the hourly health check's reports land there. Close it with #111 |
| #162 | `ready-for-human` | Not stale: on 0.3.72, `tabs=0 captured=no` from `extension-connected` at 07:03:10Z to the first capture at 07:31:55Z (about 29 min, through four hub handovers). That's past #160's 15 min threshold. Needs the live browser and its logs |
| #124 | still `needs-info` | On 0.3.72 the extension closed once (`extension-closed code=1001` at 07:15:00Z on hub 42868) and rejoined at 07:16:03Z, about 63 s. That's too short to show either way. The comment of 2026-11-17 lists what's still needed: a long occurrence on 0.3.66 or later with its `server.log` lines, the extension's service-worker console at that moment, and whether it only follows a release |

- **Split out of #173, all `ready-for-agent` and checked against 0.3.72:** #177 (`bug`: leftover `.rotating` files never deleted, `src/hubLog.ts` `rotate()`), #178 (`performance`: the extension's transcript cache counts response text, not the parsed JSON it keeps), #179 (`performance`: one `search_transcripts` call can make about 1,000 Teams requests; its timeout is 300 s, not the 120 s #173 said), #180 (`performance`: `get_version` blocks on `execFileSync(reg.exe)` when `nativeHost` is on).
- **Closed issues tidied:** `needs-triage` removed from #168 and #171 (and from #169, since reopened).
- **#169 was closed by accident and is reopened** (`ready-for-agent`). Merging #176 closed it at 07:09:27Z, because #176's description said "fix #169" and GitHub reads that as a closing keyword. No commit changed the limit: `src/bridge.ts:136` is still 256 MB, and `get_version` on 0.3.72 reports `maxMessageBytes: 268435456`. **In PR descriptions and commit messages, don't write "fix/fixes/close/resolve #NNN" unless the PR really fixes it.**
- **#182** (`performance`, `ready-for-agent`, filed 2026-11-17): log event-loop delay and utilisation in `server.log`. It serves #173's three "cause unknown" items (the 15 s status-read timeouts, the hub silent for about 60 s, a possible native-host restart loop) by showing whether the server's own event loop was blocked.
- **#77 and #103 rechecked against 0.3.72** ([#77 checklist](https://github.com/HeeyunCho/mcp-teams/issues/77#issuecomment-6943292684), [#103 checklist](https://github.com/HeeyunCho/mcp-teams/issues/103#issuecomment-6943293165)). #77 stays `ready-for-agent`. What's left for an agent: a `read_messages` cursor carries no account (`extension/teams.js:218-243`); a switch before the first page isn't caught (`extension/background.js:1381` runs before the `:1308` snapshot); and three #141 test nits. Its four judgement items moved to **#183** (`ready-for-human`). **#103 is now `ready-for-human`:** five refactors with no behaviour change, and two rules to decide (the stuck rule's 5-minute gap, recovery-tab calls counting as Teams-tab calls).
- **#25** (the roadmap): a "CPU/memory audit" checklist section (#168 and #171 ticked; #169, #170, #172, #177–#180 and #182 open), plus a section listing #77 and #103 after their recheck. #76 and #88 are marked closed there.
- **Closure audit:** all 19 issues closed since 2026-11-03 (other than #169) were closed by their real fix or by hand with a comment, so none was reopened. Handoff PRs #155, #161 and #164 had also listed issues after a closing keyword (#145 and #153, #148 and #156, #152). That did nothing, because each issue's fix PR had closed it earlier the same day. See the rule under "How the user wants work done".
- **#22, #23 and #35 rechecked against 0.3.72** ([#22 checklist](https://github.com/HeeyunCho/mcp-teams/issues/22#issuecomment-6943657089), [#23 checklist](https://github.com/HeeyunCho/mcp-teams/issues/23#issuecomment-6943657591), [#35 checklist](https://github.com/HeeyunCho/mcp-teams/issues/35#issuecomment-6943658291)). All three stay `ready-for-human`.
  - **#22:** gap 1 is done (#42). **Gap 2 needs a decision:** when a browser connection is replaced, `src/bridge.ts:1018-1036` fails the old connection's calls at once, with no grace period, and #25 doesn't record option (a) or (b) yet. Also left: the `hubInfo` data clump, and concrete leftovers (two missing peer tests, the "(unknown)" wording at `:1572-1573`, the version regex written out three times, test smells).
  - **#23:** the harness's freePort race is done (#43). Its three concrete items moved to **#185** (`tests`, `ready-for-agent`): `scripts/measure-memory.mjs:244-252` still picks a port and frees it, no load loop is committed or documented, and the Node 20 `readMessagesCut` flake. Kept in #23: which Node versions CI runs, and live checks of chatsvc message ids and channel features.
  - **#35:** the main item (#41) and items A and E are done; #86 also did `waitForCapture`'s listeners after a cancel without saying so. Its concrete leftovers moved to five `ready-for-agent` issues: **#186** (tests: queued turns through a hub restart, peer drops and rejoins, a closed last Teams tab), **#187** (tests: deterministic heartbeat and fair-share tests, tidier send-window and worker tests), **#188** (`send-safety`: not-sent reporting and wording), **#189** (extension worker: name lookups, `waitForCapture`'s unhandled rejection, the 401 tab, `pageFetch`'s origin check) and **#190** (measure-memory leftovers, a worker-cache heap check, `docs/testing.md` gaps). Kept in #35, needing a decision: items C and D, positional parameters (the `sendTo` part is #183), the `tooLarge` cast, the duplicated 2 s floor, the `lostCall` source-scan blind spots, a dropped peer's slots freed early, `hubTurn`'s single `resume`, item F, and three concrete items whose right change isn't clear.
  - **#25** lists #22, #23, #35, #183 and #185–#190 under "Older follow-ups rechecked against 0.3.72".
- **#22's concrete items are now #192** (`send-safety`, `tests`, `ready-for-agent`):
  - two missing peer tests;
  - the "(unknown)" refusal at `src/bridge.ts:1572-1573`, which must stay a "nothing was sent" refusal;
  - one version parser instead of the `x.y.z` regex written out three times;
  - the refusal naming the browser;
  - test tidying (the tests should import the existing `MIN_SEND_EXTENSION`).

  Gap 2 and the `hubInfo` question stay in #22.
- **#21, #111, #96 and #122 rechecked against 0.3.72** ([#21](https://github.com/HeeyunCho/mcp-teams/issues/21#issuecomment-6944021813), [#111](https://github.com/HeeyunCho/mcp-teams/issues/111#issuecomment-6944022775), [#96](https://github.com/HeeyunCho/mcp-teams/issues/96#issuecomment-6944023424), [#122](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6944024021)). All four stay open and `ready-for-human`.
  - **#21:** the ADRs, the handshake (#115), hub draining (#112) and #123 PRs 1–4 are done. New finding, filed as **#193** (`bug`, `ready-for-agent`): over TCP, one oversized answer fails every call on that extension or peer. There's no size check before the WebSocket send (`extension/background.js:2306`; the native path has one since `702669a`), and the bridge calls `rejectAll` (`src/bridge.ts:961`, and `:1432` on a peer). It goes with #169, since lowering the limit makes it likelier. Also left: #123 PR 5's manual checks, no issue yet for the ADR 0002 launcher, and whether to drop the idea of gating send safety on a declared feature.
  - **#111:** it happened again on 0.3.72 today (`restart-needed v=0.3.71 onDisk=0.3.72` at 06:59:39Z; 0.3.70/0.3.71 servers passed the hub around until their sessions ended, the last at 09:21:48Z), but Teams stayed reachable. A hub still hands over only to a newer x.y.z version (`src/bridge.ts:1129`). It needs #123 PR 5 and the launcher, then one release watched recovering on its own.
  - **#96:** detection and the reported version are done (#97). Nothing triggers a takeover after a pull or build, and takeovers compare x.y.z only (`src/bridge.ts:375`). This also needs #123 PR 5 and the launcher.
  - **#122:** #129 is done. Only the user's manual Chrome check is left. As partial evidence, `get_version` on 0.3.72 shows all four services captured, and since #129 only the Teams page can set them.
  - **#25** lists all of these, with #192 and #193, under "Older follow-ups rechecked against 0.3.72".
- **#124, #142, #162 and #123 rechecked against 0.3.72 and `server.log`** ([#124](https://github.com/HeeyunCho/mcp-teams/issues/124#issuecomment-6944425483), [#142](https://github.com/HeeyunCho/mcp-teams/issues/142#issuecomment-6944426050), [#162](https://github.com/HeeyunCho/mcp-teams/issues/162#issuecomment-6944426753), [#123](https://github.com/HeeyunCho/mcp-teams/issues/123#issuecomment-6944427388)).
  - **#124** (still `needs-info`): **no extension from 06:43:49Z to 07:03:10Z, about 19 min**, while a 0.3.71 hub listened (62476, then 91216 from 06:47:46Z). It started about 15 min before the 0.3.72 rebuild. Both `reload-extension` runs ended `reload-failed` (07:00:00Z, 07:01:43Z), and a 4401 auth timeout came at 07:02:48Z. That gives the long occurrence with log lines. Still missing: the service-worker console at such a time, and whether it only follows a release. Since then, one drop came back in 132 ms (09:32:06Z). Shut after about a week of health checks without a long gap.
  - **#142** (`ready-for-human`): **two 0.3.70 servers are still running, pids 4196 and 69468** (started 2026-11-16 at 06:44Z and 10:28Z; confirmed by a process check). `restart-needed` is logged once per process (`src/serverLog.ts:301-305`), so a server two releases behind writes no new line. Count start lines with no exit instead. Shut with #111 once #123 ships.
  - **#162** (`ready-for-human`): **quiet since 07:31:55Z.** Every status read to 09:30Z had a tab and a session, apart from one 1-minute gap after the 132 ms reconnect (#160's transient). Shut after about a week, including a release, without a loss over 15 min.
  - **#123** is now `ready-for-human`: what's left is PR 5 and its preconditions. Its concrete review leftovers moved to **#195** (`ready-for-agent`).
  - **#25** lists all five under "Older follow-ups rechecked against 0.3.72", and its audit section has today's #149, #170, #172 and #173 rechecks.
- **Second pass on #77, #103 and #183** ([#77](https://github.com/HeeyunCho/mcp-teams/issues/77#issuecomment-6946160147), [#103](https://github.com/HeeyunCho/mcp-teams/issues/103#issuecomment-6946160750), [#183](https://github.com/HeeyunCho/mcp-teams/issues/183#issuecomment-6946161425)). No code had changed since the morning recheck, so every line number held. Labels unchanged.
  - **#77** (`ready-for-agent`): **the cursor item moved to #183 as item 5**, since tying a cursor to an account changes which cursors get refused. Left for an agent: the switch before the first page, and the three #141 test nits. #77's body says so.
  - **#103** (`ready-for-human`): the `getVersion` test helper is copied **six** times, not four. #195 lists four, so move all six once under #195, then tick it on #103. Recommendations for its two rules: a separate gap of about 60 s for "stuck", and not counting the recovery tab's calls as Teams-tab calls.
  - **#183** (`ready-for-human`): five items, each with options and a recommendation; item 5 is now in the body.
    1. Keep the four account-unsure checks, and test each send path.
    2. A test that every handler is in `READS` or a named non-read list, and decide `probe`.
    3. An options object for `sendTo`, after or with #189.
    4. Keep `OLD_TOKEN_WINDOW_MS` as one constant, as decided on 2026-11-09.
    5. A keyed tag (an HMAC under a key in `chrome.storage.session`), so a cursor is refused after an account switch. Cursors from before a browser restart would be refused too.
- **Repo tidy:** Dependabot #166 had merged on 2026-11-16, but its branch `dependabot/npm_and_yarn/hono-4.13.18` was left on origin. Its head (`8b43592`) is in `main`, so the branch was deleted (it can be restored from #166). origin now has only `main`. Locally, the `wt-diag` scratchpad worktree and the five merged `worktree-agent-*` branches were removed.

## Earlier on 2026-11-16

| PR | Change | State |
|---|---|---|
| #166 | Dependabot: `hono` 4.13.13 → 4.13.18 (lockfile only; it comes in through `@modelcontextprotocol/sdk`). Closes Dependabot alerts #8–#12 (`csrf()` and `text/ping`, `mount()` path bypass, `css` helper escaping, RegExpRouter wildcard middleware, `validator('form')` with multipart) | Merged as `b76983d`. Its Version bump run failed by design: #165 had merged meanwhile, so the atomic push was refused and #165's run released both |
| #165 | Dependabot: `@hono/node-server` 2.1.4 → 2.1.8 (lockfile only, same path). Closes Dependabot alerts #6–#7 (backslash read as a path separator, unhandled `ECONNRESET` during a WebSocket upgrade) | Merged as `425dddb`, released in 0.3.71 (`9bf7434`, tag `v0.3.71`, on npm) by `version.yml`. No Dependabot alerts open after it |

## Earlier on 2026-11-12

| PR | Change | State |
|---|---|---|
| #157 | `npx mcp-teams setup` also registers the `teams` server with **Antigravity CLI**: detected by `~/.gemini/antigravity-cli`, written to `~/.gemini/config/mcp_config.json` (`mcpServers`). `src/clients.ts`, `test/unit/clients.test.ts`, README | Merged as `ee5de35`, released in 0.3.67 (`aa90cf4`) |
| #158 | Fixes #148: after awaiting `teams.pairingProof(...)`, the challenge branch in `extension/background.js` checks `ws === socket && readyState === OPEN` again before sending `hello`, as the welcome branch already did. Test: the `#148` case in `test/integration/workerConnection.test.ts` | Merged as `4f2fcc3`, released in 0.3.68 (`60f005f`). #148 is closed |
| #161 | The previous handoff (docs only) | Merged as `f4324ad`, no release |
| #163 | Fixes #152: `rotate()` in `src/hubLog.ts` runs under an exclusive lock (below) | Merged as `b4789c6`, released in 0.3.70 (`d5cacdd`). #152 is closed. CI passed first time (test, test-windows, gitleaks) |
| #159 | Fixes #156, part of #149: `handshake-closed` in `server.log` also logs `reason`, `ms`, `hello` and `port` (below) | Merged as `b7e7e11`, released in 0.3.69 (`d35759e`). Closes #156. Local: full `npm test` 909 passed; affected files on Node 20.20.2 78/78. CI: gitleaks and test-windows passed; Linux `test` first failed on the #152 rotation race (2999 of 3000), passed on re-run |

### #159, why a handshake was refused

- **Line:** `handshake-closed v=… role=hub code=4401 reason="auth timeout" via=tcp ms=308 hello=none port=53724`. Field order `code reason via ms hello port`.
- **`reason`:** the reason the hub refused with, recorded by `refuse()` in `src/bridge.ts` (a stalled client never answers the close, so its event would say 1006). `serverLog.ts` checks it against `CLOSE_REASONS` and writes `other` for anything else, so nothing a client sends is logged. `code` is the code the hub refused with; when the client left first, the event's code and `reason=other`.
- **`ms`:** time since the connection opened. **`hello`:** `hello`, `peer-hello` or `none`. **`port`:** the TCP remote port (none on the socket and native transports).
- **De-duplication:** an extension retrying a bad token every 30 s still logs once; the change check ignores `ms` and `port`.
- **Review** (fresh subagents, Standards and Spec): no blockers. Fixed before merge: the unused `native.ts` close-reason change reverted, the duplicate reason check in `bridge.ts` (`closeReason`) removed, the PR body corrected. Posted on #156 as follow-ups:
  - `"not now"` and `"too slow"` are in `CLOSE_REASONS` but close accepted connections, so they never reach `handshake-closed`;
  - logging the refusal code loses a stalled worker's `1006`;
  - slugs instead of quoted reason text would drop `write()`'s special case and decouple the log from the wire text;
  - `"hello" | "peer-hello" | "none"` is spelled out in both `bridge.ts` and `serverLog.ts`;
  - a legacy extension that leaves during its 1 s before 4426 logs `reason=other`, undocumented.

### #163, rotation under a lock (fixes #152)

- **Cause:** a process that found the log already rotated set the small file aside, appended it back and deleted it. A line another process wrote late, through the log it had opened before, went into the deleted copy.
- **Fix:** only the process that creates `<file>.lock` with `wx` rotates, and it checks the size again under the lock. One that finds the lock taken skips rotating for that line. Nothing is copied back or deleted, so a late line stays in the moved file (`.1` or the `.rotating` fallback). A lock older than 30 s counts as left by a dead process and is removed. README mentions `server.log.lock` and `hub.log.lock`.
- **Reproduction:** the 10-process system test never failed on this PC (0 of 30 loaded runs on the old code). The deterministic unit test in `test/unit/hubLog.test.ts` (late writer around `rotate()`) failed on the old code and is the "before" evidence. Watch CI's `test` job for the 10-process test.
- **Follow-ups on #152** (closed; reopen or file new if worked on): the stale-lock check can unlink a live lock (dead rotator plus three processes timed exactly); any `openSync("wx")` error counts as "lock held", not only `EEXIST`.

### #160, closed: the health check ran during a worker restart

- #160 (07:51 CET) was triaged from `server.log` and closed as `wontfix` (transient); the timeline is in the #160 comment. The first `get_version` hit a stuck socket that the extension replaced (`extension-closed code=4000`), then a worker restart (`code=1001`, 06:52:40Z) emptied the captures; all four came back by 07:02:34Z with no user action. Nothing pointed to a sleeping tab.
- **Captures and worker restarts** (posted on #153, which is closed): from 2026-11-11 11:39Z to 2026-11-12 12:47Z, 24 × 1001, 12 × 4000, 3 × 1005, and 70 × `status=unreadable` on 2026-11-12. Only 6 of the 24 restarts were followed by `captured=no`; those recovered in about 10–19 minutes, one (11:31Z) in about 76. Why some restarts keep the captures isn't visible in `server.log`. If this is worked on, open a new issue (the restarts themselves, and the gap without a session).

## Earlier on 2026-11-11

| PR | Change | State |
|---|---|---|
| #150 | Fixes #145: the relay-deadline test in `test/system/nativeHost.test.ts` runs the real 20 s heartbeat. The 200 ms test heartbeat (`TEAMS_MCP_HUB_KEEPALIVE_MS=200`) had cut connections that a loaded machine kept busy; under 20 busy loops on Node 20 it went from 5 failures in 30 runs to 0 in 30. Test only | Merged as `89cc4ad`, released in 0.3.65 (`6504879`) |
| #151 | The previous handoff (docs only) | Merged as `7fb6edb`, no release. Its Linux `test` job first failed on #152, passed on re-run |
| #154 | Fixes #153: the status read's log in `server.log` (below). Review: no blockers; 2 should-fix items fixed | Merged as `6f29a09`, released in 0.3.66 (`367f198`). Merged without waiting for more CI: its own CI had passed; locally unit/serverLog (28) and integration/diagnose (9) passed, and system/serverLog failed once on the #152 rotation race (not touched by #154), then passed 3 of 3 |

### #154, the status read log

- An unreadable read logs its kind and duration: `status=unreadable kind=<timeout|closed|not-connected|not-hub|aborted|error> ms=<n> failures=<n>`.
  - `bridge.ts` exports `NOT_READ`; the kinds come from the bridge's own message constants (`LOST_CALL.timedOut`, `NOT_READ`). The message texts are unchanged and never written.
- **Failures are counted:** logged on the 1st, every 10th, and when the kind changes. The first failure after an `extension-connected` or a `role` change is logged at once. The first read that works again logs `after=<n>`.
- Every `teams` line carries `ms`. A read slower than 2.5 s logs `slow=yes` even when nothing changed (the 1st and every 10th in a row). That covers `get_version`'s status read too, which waits up to 60 s.
- **The background read's timeout is 15 s, not 5 s.** It runs once a minute and holds no turn.
- **Account:** none → A is `first`, not a false `changed`; A → B is `changed`; a sign-out is its own `account=none` line.
- **Follow-ups (not blocking):**
  - a role-none server whose port is taken logs `kind=error`;
  - fast reads that change nothing leave no `ms`.

### #153, what the diagnosis found

- Every `unreadable` was the 5 s timeout, about 5.1 s after a tick of the 60 s timer. It was intermittent; a peer's `get_version` through the same hub seconds later read fine.
- Inferred cause (not proven): slow answers from the real Chrome worker, near the `extension-closed code=1001` closes that come every few minutes.
- The `account=changed` came from an earlier successful read with no account.

### Open bugs from 2026-11-11

- **#148:** fixed by #158 (0.3.68), closed. Old entries on the extension's Errors page stay until "Clear all".
- **#149** (follow-up from #145's review): #159 covers its handshake part. Still open: keep-alive drops write no `hub.log` line. Other system tests on `FAST.keepAliveMs` (200 ms; linger, takeover, `extensionNative`) to audit one by one.
- **#152:** fixed by #163 (0.3.70), closed. Follow-ups in "#163" above.
- **#142** (`needs-triage`): an hourly Hub health report on 2026-11-10 17:44Z, `restartNeeded` with server 0.3.57 running and 0.3.58 on disk. That is the known stale-server case (#111/#96).

### csa/mt captures (no issue needed for now)

*As of 2026-11-12: `csa` and `mt` were captured after the 0.3.68 and 0.3.69 reloads, and `server.log` shows them coming back by themselves after worker restarts. Hypothesis (b) is ruled out. No issue filed; file one only if `csa`/`mt` stay null again for longer than about 15 minutes after the last `extension-connected`. The DevTools check is no longer needed. Background from 2026-11-11 below.*

- After sign-in only `chatsvc` was captured. `substrate` was captured from the Teams page at 12:49:54Z, so #129's `isTeamsOrigin` passes Teams' page requests. `csa` and `mt` stayed null.
- A read-only `list_teams` opened the helper tab. It made no signed-in call (only config, telemetry, `/manifest.json`) and failed after 82 s with "team list session is not available". The user's tab made no `chatsvc` call since 11:56:57Z.
- **Hypotheses:**
  - (a) the startup helper tab closes once `chatsvc` is captured, before `csa`/`mt` are called, and the user's tab predates the 0.3.65 extension update and never calls them again;
  - (b) Teams no longer calls `csa`/`mt` on every load.
- `api_traffic` uses the same `isTeamsOrigin` filter, so it can't tell "not called" from "rejected".
- **Waiting on** the user's Chrome DevTools Network check on the Teams tab: F5, filter `api/csa`, look at the Initiator.

### CI

- **GitHub Actions minutes** for the account are used up until 2026-12-01. CI may not run on new PRs (#154's did run and pass); merges before then may be without CI. Run the full local checks (typecheck, `npm test`, the Node 20 run) before merging.

## Merged earlier on 2026-11-11

| PR | Change | State |
|---|---|---|
| #144 | Fixes #138: on Windows, a printed command whose first word is quoted starts with `& `. cmd.exe rejects a leading `&`, so the hint adds "(PowerShell; in cmd.exe, leave out the leading &)". Review: no blockers, two test nits fixed (`c409dfb`) | Merged as `3bbd5ad`, released in 0.3.63 (`87ef6b8`) |
| #146 | #123 PR 4: setup registration, `batPath`, moved node / gone `hub.js` / missing HKCU key reporting, the `nativeMessaging` permission. Off by default | Merged as `347ec95`, released in 0.3.63 (`87ef6b8`) |
| #147 | Fixes #143: every server writes `~/.mcp-teams/server.log` | Merged as `aa2c1fa`, released in 0.3.64 (`bb24f47`). gitleaks first failed on the redaction test's made-up JWT (`test/unit/serverLog.test.ts:140`); it is in `.gitleaksignore` (`3689810`). Main was merged in for conflicts with #146 in `src/tools.ts` and `docs/testing.md` (`e8bdafe`) |

### The outage of 2026-11-11, 01:04–07:17 (CET)

- The user saw Teams not working from about 01:04 until the PC was restarted at 07:17. **Nothing recorded the cause:**
  - Claude Desktop's `%LOCALAPPDATA%\Claude\Logs\mcp-server-teams.log` had no tool calls and no errors between 23:19Z and 06:17Z, only a server restart at 02:30Z.
  - No Claude Code session called Teams.
  - Windows logs had nothing at 01:04. The Teams Meeting Add-in MSI repairs (00:55, 04:55) and the Claude VM service restart (03:30) aren't linked.
  - `~/.mcp-teams/hub.log` doesn't exist while `nativeHost` is off.
  - After the restart, `get_version` was healthy (session captured 06:19Z).
- Filed as **#143**; **#147** adds `~/.mcp-teams/server.log`.
- **Next outage: copy `~/.mcp-teams/server.log` (and `server.log.1`) BEFORE restarting or reconnecting anything.** Also Claude Desktop's teams log, and for #124 the service worker's state in `chrome://extensions` and `Get-NetTCPConnection -LocalPort 47393`.

### #147, `server.log`

- **Events:** `start`/`exit`, `role`, `handover`, `extension-connected` (with `ext=`), `extension-closed`, `extension-dropped reason=no-pong`, `handshake-closed` (4401/4403/4409/4426), `hub-closed`, `teams` on change (with `stale=`), `restart-needed`, failed tools and tools over 20 s.
- The hub reads the Teams state in the background every 60 s, so a night with no tool calls still shows the Teams state.
- Metadata only: fixed fields, each checked against a pattern; no message text, names, tokens or ids.
- **Rotation** (`src/hubLog.ts`, shared with `hub.log`): only the process that creates `<file>.lock` exclusively moves the log to `.1` (#152; before that, each process claimed the file and a small claim was appended back, which lost a late line). A real race lost lines before #143 (967 of 3,000 kept). A log that can't replace `.1` (for example antivirus holding it) moves aside as `<file>.<pid>-<random>.rotating`. A lock older than 30 s is treated as left by a dead process and removed.
- **Follow-ups (not blocking):**
  - clean up old `.rotating` files;
  - a repeated refusal logs once, so "still failing" and "stopped trying" look the same;
  - 4401 is shared by a bad token and an auth timeout;
  - the native host (`dist/hub.js`) doesn't pass the new events;
  - `teams` lines repeat across pids, since each server's own `get_version` writes one.

### #146, #123 PR 4

- `nativeMessaging` in `extension/manifest.json` (without it `connectNative` is undefined in real Chrome, so PR 3 never ran natively).
- New `src/nativehost.ts`: a host manifest per browser, a launcher (`mcp-teams-hub.bat` on Windows) and HKCU keys for Chrome and Edge via `%SystemRoot%\System32\reg.exe`. `batPath` names paths through `%USERPROFILE%`/`%LOCALAPPDATA%`/`%APPDATA%`; a path still non-ASCII registers nothing.
- `get_version` gets a `nativeHost` field (`registered`, `nodeMissing`, `hubMissing`, `keyMissing`, `hint`) only with the switch on.
- The HKCU key is read with `reg export` (UTF-16LE file), because `reg query`'s output under code page 949 garbled a Hangul home path.
- **Follow-ups:**
  - **PR 5 must register by default together with the switch;**
  - switching off leaves an earlier registration in place;
  - with the switch on, `get_version` runs `reg.exe` twice synchronously (about 0.1 s each);
  - `refreshNativeHosts` (for `npm run update`) isn't ported;
  - the README doesn't cover the moved-node or non-ASCII path behaviour;
  - manual check: Chrome may warn about the new permission;
  - still open from the PR 3 review: 4403 reporting in `get_version`, and `transport: null` with no extension connected.

## Open issues and decisions (2026-11-17, out of date)

> **History, not the current list.** Checked on 2026-12-31: of the issues below, only #96, #103, #111, #122, #123 and #173 are still open. For what is open now, see the top section or run `gh issue list`.

- **#123** (native host, `ready-for-human` since 2026-11-17, [checklist](https://github.com/HeeyunCho/mcp-teams/issues/123#issuecomment-6944427388)): PRs 1–4 merged (#127, #130, #140, #146). Left here: PR 5 and its preconditions. Those are the manual Windows and macOS checks (not run on this PC; `nativeHost` is off), #169, #193, #180, #195 and #173's possible restart loop.
- **#195** (`ready-for-agent`, split out of #123): the PR 3 and #130 review leftovers, each with file:line:
  - the 4403 missing from `get_version` (`src/bridge.ts:932-933`);
  - `transport` null with no extension (`src/tools.ts:213`);
  - `skipNative` applying once;
  - no native welcome deadline;
  - TCP overwriting a failed native proof's `lastError`;
  - `Reassembler` with no tests or set limit (`extension/chunks.js:18-62`);
  - one answer over 1 MB tripping the takeover cap (`src/hub.ts:307` with `:250`);
  - the undocumented signing oracle;
  - dedup and style.

  The wrong Outlook commits in `f32d2f3`, `eedcd82` and `6b66869` are merged history: nothing to do.
- **#77** (`ready-for-agent`, [rechecked 2026-11-17](https://github.com/HeeyunCho/mcp-teams/issues/77#issuecomment-6943292684), [second pass](https://github.com/HeeyunCho/mcp-teams/issues/77#issuecomment-6946160147)): the switch before the first page isn't caught (the cursor item moved to #183 as item 5), and three #141 test nits (7/7c race a real 1 s Retry-After if the process stalls over 1 s; the 2b `setTimeout` spy matches exactly 1000 ms; `requestWithTurn` has no `deadline`).
- **#183** (`ready-for-human`, split out of #77, [second pass](https://github.com/HeeyunCho/mcp-teams/issues/183#issuecomment-6946161425)): the unsure guard copied at four send paths, the hand-kept `READS` list, `sendTo`'s 12 parameters, `OLD_TOKEN_WINDOW_MS` also setting how long the unsure state lasts, and (item 5) tying a `read_messages` cursor to its account. Each has a recommendation; see "Second pass" in Now.
- **#103** (`ready-for-human` since 2026-11-17, [checklist](https://github.com/HeeyunCho/mcp-teams/issues/103#issuecomment-6943293165)): the three leftovers are done (#139). Still open: refactor notes from the #107 review (the `getVersion` test setup duplicated, now in six test files, to be moved once under #195 ([second pass](https://github.com/HeeyunCho/mcp-teams/issues/103#issuecomment-6946160750)); `{at, host}` spelled out in five places, including `src/serverLog.ts`; the "signed in" rule copied, `teamsCalls` naming three things) and behaviour notes (the 5-minute gap in the stuck rule, background-tab calls counting as Teams-tab calls).
- **#22** (`ready-for-human`): **gap 2 needs your decision** (fail a replaced connection's calls at once, or give them a grace period); see "#22, #23 and #35 rechecked" in Now. Its concrete items are #192 (`ready-for-agent`).
- **#23** and **#35** (`ready-for-human`): only decision and live-check items are left; their concrete work is #185 and #186–#190 (`ready-for-agent`).
- **#21** (`ready-for-human`, the Phase 4 umbrella): left are #123 PR 5, the launcher issue to open, and the send-safety gating question. **#193** (`ready-for-agent`): over TCP, one oversized answer fails every call on the connection; do it with or before #169.
- **#122** (`ready-for-human`, rechecked 2026-11-17): the user's manual Chrome check after #129 **ran after the reboot and did not pass**: Teams search in the Chrome tab recorded no `substrate` call, and `substrate`/`chatsvc` weren't refreshed (see "After the reboot" in Resume here). A third try recorded no request at all, and the [diagnosis](https://github.com/HeeyunCho/mcp-teams/issues/122#issuecomment-6947197521) ranks three causes. The user's DevTools Network check (host, Type and Initiator of the search request) decides between them. The recorder's blind spot is #200 (`ready-for-agent`).
  - Today both were seen captured from the Teams page (`chatsvc`, and `substrate` at 12:49:54Z), but not as this check; `csa`/`mt` were not (see "csa/mt captures" in Now).
- **#124** (`needs-info`): the extension stayed disconnected while a hub listened. The 2026-11-10 16:45 episode is in Earlier. On 2026-11-17 it was gone for about 19 min (06:43–07:03Z); see "#124, #142, #162 and #123 rechecked" in Now.
- **#111/#96** (`ready-for-human`, rechecked 2026-11-17): close with the native host and launcher (#123, ADR 0002). #111 happened again on 0.3.72 today without taking Teams down. #142 (`ready-for-human`) is another instance and collects the health check's reports.
- **#162** (`ready-for-human`): no Teams capture for about 29 min on 0.3.72, then quiet from 07:31:55Z; see "Triage round" and the rechecks in Now.
- **#149, #170, #172** (`ready-for-agent`): see "Triage round" in Now. **#182** (`ready-for-agent`): event-loop delay logging for #173's cause-unknown items.
- **#173** (`ready-for-human`, the audit's tracking issue): its low findings are split into #177–#180 (`ready-for-agent`). **#169** (`ready-for-agent`, reopened; see "Triage round"): the 256 MB limit is unchanged. #168's 64 MiB (done) and #169 matter before `nativeHost` is on by default.
- **Closed:** #76 (#137), #134 (#136), #138 (#144), #143 (#147), #145 (#150), #148 (#158), #152 (#163), #153 (#154), #156 (#159), #160 (transient, `wontfix`), #168 (#174), #171 (#175).
- **Outlook:** the pipe-name collision for non-ASCII usernames is mcp-newoutlook#178.

## Next up (2026-11-17, out of date)

> **History, not the current plan.** The next step is in the top section. Item 5 shipped in 0.4.0, and item 6 is #304.

1. **Get every server onto 0.3.72** (see "This Windows PC"): rebuild, `reload-extension`, then a full restart of each session (`/mcp` → Reconnect did not replace any process on 2026-11-12), Claude Desktop last. Done by the reboot on 2026-11-17: every server is on 0.3.72 and the two 0.3.70 servers (pids 4196 and 69468) are gone. Still to do: check `server.log` for the first `handshake-closed` lines with `reason`/`ms`/`hello`/`port` (written only by a hub of 0.3.69 or later).
2. **The rest of #149** (keep-alive drops leave no `hub.log` line; the system tests on the 200 ms test heartbeat), the #156 follow-ups from the #159 review, and the #152 follow-ups from #163.
3. **The audit's `ready-for-agent` fixes:** #170, #172, #177–#180 (split out of #173) and #182 (event-loop delay logging). Settle #169's 256 MB limit before #123 PR 5, together with #193 (an oversized answer over TCP failing every call).
4. **Worker restarts emptying the captures** (Now, "#160"): open an issue if it should be worked on.
5. **#123 PR 5:** turn `nativeHost` on by default, with setup registering by default; `feat!:` → 0.4.0. It waits for the manual checks on Windows and the Mac (including Chrome's permission warning from #146), and for #169, #193, #180 and #195. Read the #123 comments first.
6. **Versioned launcher (0.5.0, ADR 0002).** Open the issue from the ADR first.
7. #122: one recording with DevTools open (see Resume here); the #202 live check (see "#202" in Now); the `ready-for-agent` leftovers on #77, #185, #186–#190 and #192; the `ready-for-human` decisions on #103, #183, #22's gap 2, #23 and #35 (above).

Run `gh issue list` for the full backlog. #96 is the umbrella issue that PRs reference as "Part of" (#21, the other one, is closed).

## This Windows PC (checked 2026-11-17)

> **Versions, pids and server lists here are history.** Last recorded state: 0.3.127 on 2026-12-15 (see the Windows PC sections of that date); no update to 0.4.0 is recorded. Still useful: the log path, the `tsc` exit code, worktrees and the Node 20 steps.

- **Live install:** `C:\Orca_Project\mcp-teams` is the live install. Every session's `teams` server runs its `dist/index.js`, and Chrome's Teams extension loads a copy of its `extension/` folder.
  - Rebuilt on 2026-11-11 at 12:41 on 0.3.65 (`5ef6c32bb59a`). The user then reconnected every session (`C:\PM_HUB_DB` last), restarted Claude Desktop, reloaded the extension and signed in. All 12 servers ran 0.3.65 by 13:05; the hub moved to the NAVERWORKS session (pid 75600).
  - Rebuilt again after #154 at 14:54 on 0.3.66 (`367f198`, build `e06bb586f16f`). All 13 running servers predate it (Claude Code sessions in PM-HUB, Jev-Agentic-Loops, Downloads, system-manager, mcp-atlassian, local-plugins, mcp-teams, mcp-newoutlook, NAVERWORKS (the hub, pid 75600), C:PM_HUB_DB and one more started 14:38; Claude Desktop's two) and need `/mcp` → teams → Reconnect, the hub's session last.
  - Rebuilt on 2026-11-12 at 11:32 on 0.3.68 (`60f005f`, `npm ci` + `npm run build`, build `cddbbae74f1c`), then `node dist/index.js reload-extension` ("hub restarted"; `~/.mcp-teams/extension` is 0.3.68). All 12 running servers predate it and still ran 0.3.66: Claude Code sessions in PM-HUB, Downloads (two), filemanager, mcp-newoutlook, mcp-teams, MeetNotes, `C:\PM_HUB_DB`, a `claude -p` run, local-plugins (the hub, pid 87248), and Claude Desktop's two. Each needs `/mcp` → teams → Reconnect. By 12:15 the `claude -p` run and one of Claude Desktop's servers had exited; Desktop started a 0.3.68 server at 11:41 (pid 105344), which took over as hub, and `csa`, `mt` and `chatsvc` were captured again. Ten 0.3.66 servers were left (Desktop's other one, pid 8380, among them); restart Claude Desktop last, since it holds the hub. Right after the reload `get_version` showed extension 0.3.68 with `restartNeeded: true` and the status read timed out.
  - Rebuilt on 2026-11-12 at 13:48 on 0.3.69 (`f4324ad`, build `e691dd5ba895`), then `reload-extension`; `~/.mcp-teams/extension` is 0.3.69. The 0.3.69 reload made the hub change hands twice in a second (12:48:38Z, `hub-closed code=1012`); Claude Desktop's 0.3.68 server (pid 105344) ended up as hub again.
  - **The user's `/mcp` → teams → Reconnect in every session (about 14:00) replaced no process:** the same pids ran on, with no new `start` line in `server.log`. At about 15:00 all 14 servers were older than the build: the hub 105344 (0.3.68, Desktop), two `claude -p` runs on 0.3.68 logging `restart-needed onDisk=0.3.69`, and 0.3.66 for the rest (PM-HUB, Downloads, filemanager, local-plugins, mcp-newoutlook, mcp-teams, MeetNotes, `C:\PM_HUB_DB`, Desktop's pid 8380, two more `claude -p` runs). Restart each session fully instead (or check whether `/mcp` offers a restart), Claude Desktop last.
  - **After #163 the checkout was pulled to 0.3.70 (`d5cacdd`) but not rebuilt:** `dist/` is 0.3.69 while `extension/manifest.json` says 0.3.70. Rebuild (`npm ci`, `npm run build`, `node dist/index.js reload-extension`) before restarting sessions.
  - Rebuilt on 2026-11-16 at 12:34 CET on 0.3.71 (`9bf7434`, `npm ci` + `npm run build`, build `cd024402cd0a`; `hono` 4.13.18, `@hono/node-server` 2.1.8), then `node dist/index.js reload-extension` ("hub restarted"); the extension came back as 0.3.71 at 11:38:40Z. All 12 running servers predate the build and still run 0.3.70. **The hub is the `mcp-atlassian` Claude Code session (pid 60680), not Claude Desktop.** The others: Claude Code in local-plugins, PM-HUB, NAVERWORKS, `C:\PM_HUB_DB`, everything-compare, mcp-newoutlook and mcp-teams; Claude Desktop's two (7944, 44968); a `claude -p` run under a non-interactive PowerShell (36424); and a pm-hub-sync `claude -p` run (64328). Restart each one fully, the hub's session last.
  - Rebuilt on 2026-11-17 at 07:59 CET on 0.3.72 (`71f49e2`, `npm ci` + `npm run build`, build `1274f3433802`; #174 and #175). `node dist/index.js reload-extension` answered "The extension is not connected" twice (06:59:59Z, 07:01:43Z): the extension had been gone since `extension-closed code=1001` at 06:43:49Z, before the build. `~/.mcp-teams/extension` was synced to 0.3.72 anyway, and the extension came back by itself as 0.3.72 at 07:03:10Z, with no Teams tab open (`tabs=0`). Meanwhile the hub changed hands about eight times in 3 s (07:01:44Z, `handover … to=0.3.72` and `hub-closed code=1012`), ending with a pm-hub-sync `claude -p` run's 0.3.72 server (pid 126448) as hub. Claude Desktop had no `teams` server running. Six servers predate the build: 0.3.70 in PM-HUB, NAVERWORKS, `C:\PM_HUB_DB`, mcp-newoutlook and mcp-teams, and 0.3.71 in markitdown. The hub, a `claude -p` run, will exit by itself and the hub will move to another server.
  - **Watch out during hand-overs:** old servers kept taking port 47393 back. A new hub stepped down 0.3.58 hubs about 10 times in 3 s.
  - **Chrome loads the extension from `~/.mcp-teams/extension`,** which a *starting* server syncs from the checkout (`syncExtension` in `src/index.ts`). A rebuild alone doesn't update it. `node dist/index.js reload-extension` syncs it (on this PC it answers "hub restarted"; the extension reloads and reconnects within about 5 s). The `reload_extension` tool only reloads from the copy.
  - **Running servers keep their old code** until each session reconnects with `/mcp`. Reconnect the hub's session last; the hub moves between sessions. To list stale servers, compare each `node … mcp-teams/dist/index.js` process's start time with `dist/index.js`'s write time; `~/.claude/sessions/<parent pid>.json` gives a Claude Code session's folder.
  - After an extension reload no Teams session is captured until the Teams tab loads chats again.
- **Claude Desktop's teams log:** `%LOCALAPPDATA%\Claude\Logs\mcp-server-teams.log` (not `%APPDATA%`).
- **Memory:** often only about 2 GB of 27 GB free. Timing tests can then fail (`drain.test.ts` once on Node 20 during #147; #145 before #150); rerun the file alone.
- **`npx tsc` can return exit code 0 on type errors here** (a wrapper prints `npm notice run … npx`). Gate on `node node_modules/typescript/bin/tsc --noEmit` and `node node_modules/typescript/bin/tsc -p tsconfig.test.json --noEmit` instead.
- **Stray branches:** none since 2026-11-17. The five merged `worktree-agent-*` branches and the `wt-diag` scratchpad worktree were removed, and the main checkout is the only worktree.
- **Worktrees:** an Agent-tool worktree starts with an empty `node_modules`. Run `npm ci` in it before testing; otherwise vitest resolves from the main checkout.
- **Node versions:** default `node` is v26. **No `npx` form gives Node 20 here, and it fails silently.** `npx -y node@20 -v` prints `v26.3.0`. On 2026-11-23 (#256), `npx -y -p node@20 -c 'node --version && npm test'` also printed `v26.3.0` and ran the whole suite on Node 26, with no error. npm 12.0.2's cached `node@20` package has only its installer script and no binary, so npx falls back to the system Node. Don't count an `npx` run as the Node 20 run.
  - **The Node 20 run on this PC:** an unpacked Node 20 binary first on `PATH`. In Git Bash:
    1. In a new empty folder outside the repo (e.g. the scratchpad), download `node-v20.20.2-win-x64.zip` and `SHASUMS256.txt` from `https://nodejs.org/dist/v20.20.2/`.
    2. Check it: `sha256sum node-v20.20.2-win-x64.zip` must equal the `node-v20.20.2-win-x64.zip` line of `grep win-x64.zip SHASUMS256.txt`. If not, delete it and stop.
    3. `unzip -q node-v20.20.2-win-x64.zip`, then, in the checkout or worktree: `export PATH="<folder>/node-v20.20.2-win-x64:$PATH"`.
    4. Verify: `node --version` and `npm exec -c 'node --version'` must both print `v20.20.2`. The second checks what npm's child processes get. If either prints v26, the `PATH` is wrong; don't run the tests. Use `-c` here: `npm exec -- node --version` fetches the npm package `node` and printed `v27.0.0-alpha.0.1.1` on 2026-11-23.
    5. `npm test` in the same shell. For one file: `node node_modules/vitest/vitest.mjs run --fileParallelism=false <file>`.
  - An unpacked v20.20.2 from the official zip is at `%USERPROFILE%\AppData\Local\Temp\claude\4b73b95594a054db\17972b37-7e83-4ce8-8b9d-3b36d890ee62\scratchpad\node20\node-v20.20.2-win-x64\` (on 2026-11-23 it was there, its zip matched `SHASUMS256.txt`, and both checks in step 4 printed `v20.20.2`). It's in a session scratchpad and may disappear; if so, repeat steps 1–3. Still do step 4 each time.
- System tests run the built `dist/hub.js`, so **run `npm run build` first**; a stale `dist/` fails the welcome test with the old `serverVersion`.

## Earlier

- **Merged on 2026-11-10,** each with a fresh-subagent review and CI: #133 (handoff, docs only), #135 (0.3.59, `msFromEnv()` takes only plain digits for `TEAMS_MCP_HUB_*_MS`, #123 nits), #136 (docs, fixes #134: the extension's `ERR_CONNECTION_REFUSED` lines are expected while no server listens), #137 (0.3.60, fixes #76: on Windows `quote()` double-quotes an argument with `'` or `;`), #139 (0.3.61, #103 leftovers), #141 (0.3.62, #77 test leftovers), #140 (0.3.62, #123 PR 3: the extension's `connectNative` first with TCP fallback, chunk joining in `extension/chunks.js`, `transport` in `get_version`).
- **#130, the native host (#123 PR 2),** merged 2026-11-10 as `05e027b` (0.3.58): `dist/hub.js` with Chrome's 4-byte framing and the 1 MB split; the serving and relaying host with the 30 s linger and `~/.mcp-teams/hub.log`; the peer-only TCP listener on 47393, which refuses extensions with 4403; the Windows pipe `\\.\pipe\mcp-teams-<ASCII>-<sha256 8 hex>`. Proofs are bound to their channel (`client`/`server`, `client:socket`/`server:socket`); a relaying host verifies the pipe's holder against its own nonce; the relay deadline is `569f39a`/`28ee536`, with tests in `c862dab`. The 0.3.52 test installs the real `mcp-teams@0.3.52` and checks the hand-over of 47393.
- **Merged on 2026-11-09/10:** #121 (0.3.53, the failed-call note's status read waits 3 s), #125 (0.3.54, the unsure account, #77), #127 (0.3.55, #123 PR 1, the transport interface), #129 (0.3.56, `captureSession` only from the Teams page, #122).
- **Merged on 2026-11-08:** #108 (0.3.49), #109 (0.3.50), #110 (0.3.51), #118 (0.3.52, the hub drains in-flight calls for up to 5 s, `TEAMS_MCP_DRAIN_MS`; closed #112). #112's leftovers: port citations name a PR, not a commit (ADR 0001 §7); a late queued send can flash its confirmation window; no test for a step-down during a drain; "drain" isn't in `GLOSSARY.md`; peers don't re-send refused calls through the next hub.
- **#124 episode, 2026-11-10 about 16:45:** Claude Desktop's teams server reported "Server teams unavailable", then ran 0.3.56 with the bridge "waiting for extension". Port 47393 had the hub (pid 30504, the mcp-atlassian session's server) and 8 connections, all mcp-teams servers, none from Chrome. About a minute later the extension was connected again; it isn't known whether by itself. `background.js:2104` in Chrome's console is the extension's `new WebSocket(...)`; an error there is most likely Chrome's connection-refused line while no hub listens (#134), so noise.
- **ADRs on main:** `docs/adr/0001-where-the-hub-lives.md` (native-messaging host plus TCP fallback) and `docs/adr/0002-versioned-launcher.md`, with their terms in `GLOSSARY.md`. Read them before any hub or launcher work. Delivery order: #112 drain (done) → #115 handshake (done) → native host (0.4.0) → launcher (0.5.0).
- **Releases are cut by hand** (ADR 0005, since 2026-12-01); a merge never releases. Ask the maintainer first, then run `gh workflow run version.yml --ref main -f level=auto` (or `patch`, `minor`, `major`, `republish`). It bumps the version, tags it and publishes to npm with trusted publishing (OIDC). npm can take a minute or two to show it (`npm view mcp-teams version --prefer-online`).

## This Mac (checked 2026-11-08, about 08:10 local time)

> **Versions here are history.** Last recorded state: 0.4.0 on 2026-12-16, installed globally with `npm i -g mcp-teams@<version> --prefer-online`.

- **Versions:** the hub on port 47393 and the extension both ran 0.3.52; the shared npx cache held 0.3.52. `get_version` reported `restartNeeded: false` and `versionsMatch: true`.
- **Teams session:** captured, all four services. After the extension reloaded its captures were empty, and its own recovery brought the session back within about 90 s.
- **Other sessions** (scion, MeetNotes, PM-HUB, local-plugins, mcp-newoutlook) ran old mcp-teams servers; they join as peers and pick up new code only when each reconnects.
- **Claude Desktop:** its teams log is `~/Library/Logs/Claude/mcp-server-teams.log`.

## How the user wants work done

- **Routing:**
  - do short mechanical work directly;
  - send reviews and research to subagents (the reviewer is never the author);
  - give a subagent that changes files its own worktree (`isolation: "worktree"`);
  - use Orca only for long parallel work.
- **Report** which way each task ran and what is left to review or merge.
- **Branch flow:**
  - branch from `main`;
  - if `main` moved, merge `main` into the branch (never rebase and force-push);
  - typecheck (`npx tsc --noEmit` and `npx tsc -p tsconfig.test.json --noEmit`), `npm test`, and the Node 20 run;
  - push.
- **PRs:**
  - open a PR with "Part of #NNN", naming the open umbrella issue that applies (#304 for the launcher; #21 is closed);
  - **closing keywords:** in a PR description or commit message, put "fix", "fixes", "close", "closes" or "resolve" (or their other forms) right before an issue number only when that PR really fixes the issue. GitHub closes the issue on merge. A handoff or docs PR never uses them. Write "settle #NNN next" or "#NNN is still open" instead. On 2026-11-17 handoff PR #176 said "fix" right before #169 and closed it by accident. Handoff PRs #155, #161 and #164 did the same harmlessly, because those issues were already closed. Before merging, check that `gh pr view N --json closingIssuesReferences` lists only the issues the PR fixes (none for docs);
  - get a fresh-subagent review;
  - fix should-fix items that are small, and post the rest on the issue;
  - wait for CI (`test`, which passes only when all four `npm test` jobs on ubuntu/windows and Node 20/24 do, and `gitleaks`);
  - merge with a merge commit and `--match-head-commit <full 40-char SHA>`;
  - delete the remote and local branches;
  - remove a worktree only after its merge succeeded (`git worktree unlock` first for Agent-tool worktrees);
  - pull `main`.
- **Use git and GitHub PRs;** ask the maintainer before using scn (the rule "git, not scn" was dated until 2026-11-17, and all recent work used git). Never print or use scn tokens or the admin token.
- **Attribution:**
  - commits end with the session's own `Co-Authored-By:` line;
  - PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Testing on this Mac

- **Check `uptime` first.** Other projects' test runs can push the load average to 500–850. A full local `npm test` then fails only timing tests (byteCache, heartbeat, meetings, sendWindow, watchdog), and each passes when its file runs alone.
- **When the load is high:**
  - typecheck;
  - run the touched test files on Node 22 and on Node 20 (`npx -y node@20 node_modules/vitest/vitest.mjs run --fileParallelism=false <files>`);
  - rerun a failure alone;
  - treat CI as the full run. Don't wait for the load to drop.
- **Gate a push on each command's own exit code** (`set -e`), never on a `| grep` of its output.

## Useful checks

- **Hub owner:** `lsof -nP -iTCP:47393` on the Mac, `Get-NetTCPConnection -LocalPort 47393` on Windows. The listener is the hub; Chrome's connection to it is the extension.
- **Live state:** the `teams` MCP tool `get_version` reports the server, extension and hub versions, the bridge state and `transport`, `restartNeeded`, the Teams session, and `nativeHost` (unless switched off).
  - Without the tools, pipe `initialize`, then `notifications/initialized`, then a `tools/call get_version` into the server's `dist/index.js` (on the Mac, `node /usr/local/lib/node_modules/mcp-teams/dist/index.js`). It joins the bridge as a peer.
- **Logs:** `~/.mcp-teams/server.log` (from 0.3.64; the `teams` line's `kind`/`ms`/`failures`/`after`/`slow` from #154); `~/.mcp-teams/hub.log` (the native host, on by default since 0.4.0); Claude Desktop's teams log (paths above).
- **Versions on disk:**
  - `~/.mcp-teams/extension/manifest.json` (extension folder);
  - `/usr/local/lib/node_modules/mcp-teams/package.json` (the Mac's global install).

## Suggested skills

- `grill-with-docs` (calls `grilling` and `domain-modeling`): before planning a new design. The launcher issue exists already (#304).
- `tdd`: for each implementation issue.
- `code-review`: review each branch in a fresh subagent before merge.
- `diagnosing-bugs`: if Teams or the bridge breaks again; start from `server.log`.
- `orca-cli`: only for long parallel work.
