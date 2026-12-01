---
status: accepted
date: 2026-12-01
---

# Releases are cut by hand, not on every merge

Until 0.3.113 every merge into `main` ran `version.yml`, which bumped, tagged and published a release. From #317 a merge only lands the change, and a release is a deliberate run: `gh workflow run version.yml -f level=auto|patch|minor|major` (or `republish`), on `main` only. The maintainer chose this on 2026-12-01.

## Why

- **The patch number grew without meaning.** 0.3.x reached 0.3.113 in six weeks (2026-10-20 to 2026-12-01), close to three releases a day.
- **Many releases shipped nothing.** In 35 of those 113 releases nothing under `src/`, `extension/` or `skills/` changed. Each one still asked every machine for an `npm i -g` and a server restart.
- **Milestones had no clean way in.** On 0.x only a `type!:` commit bumps the minor version, so cutting 0.4.0 (native host, #123) or 0.5.0 (versioned launcher, #304) meant calling a change breaking when it isn't.

## The rules

- `auto` applies the commit-message rules (`scripts/bump-version.mjs`) to the commits since the last `vX.Y.Z` tag reachable from `main`. `ext-vX.Y.Z` tags don't count: they belong to the extension's own line (ADR 0003), which is unchanged.
- `patch`, `minor` and `major` apply that level, and to the extension too when it changed.
- With nothing committed since the last `v` tag, nothing is bumped.
- A tag whose version isn't on npm is a release whose publish failed. Any run then refuses to bump, and `republish` checks that tag out and publishes it as tagged, so a version is never skipped even when other changes merged after it. A tag that can never be published (the failure is in its own tree) is deleted by hand, and the next run releases past it.
- The workflow runs on `main` only; on any other branch it fails instead of being skipped quietly.
- Usually there is one release per working session (at handoff), or one right away for an urgent fix. A merged change waits on `main` until then.

## Considered

- **Skipping only the releases that ship nothing:** that would still leave about 13 releases a week.
- **A release PR (release-please style):** this batches the same way, but needs more tooling than one hand-run workflow.
- **`feat:` as a minor bump on 0.x:** the minor number would run past the planned 0.4 and 0.5 milestones within weeks.
