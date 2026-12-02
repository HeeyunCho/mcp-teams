# README images

What builds the images in [`docs/images/`](../../docs/images) that the main README shows. Run it from the repo root:

```sh
npm run readme-images                    # rewrites docs/images/*
npm run readme-images -- --out <dir>     # writes the six files to <dir> instead
```

| File | What it is |
| --- | --- |
| `build.mjs` | The entry point. Runs `capture.mjs`, renders the composition in `send-flow/` with the new `confirm-send.png` copied into a temporary copy of it, converts the video to `send-flow.gif` with ffmpeg, does the same with `how-to/` (its `assets/` get the new `confirm-send.png`, `popup-connected.png` and `setup-terminal.png`) for `how-to.gif`, then puts all six files in the output folder. Everything is made in a temporary folder, which is removed afterwards. The six files are copied into the output folder under temporary names first and renamed over the old ones only once all six copies are there, so a run that fails before then leaves the output folder as it was. A rename can still fail part way (e.g. a file held open by a viewer on Windows); the error then says which files were already replaced. |
| `capture.mjs` | Opens the extension's own `extension/popup.html` and `extension/confirm.html`, unchanged, in Chrome with `chrome.runtime.sendMessage` and `chrome.storage.local` stubbed, and screenshots them at 2x: `popup-connected.png`, `popup-waiting.png`, `confirm-send.png`. Also screenshots `terminal.html` as `setup-terminal.png`, with a transparent background outside the window's rounded corners. Can run alone: `node scripts/readme-images/capture.mjs [outDir]`. |
| `terminal.html` | A static terminal-styled page with `npx mcp-teams setup`'s first-run output, typed in from the messages in `src/setup.ts`. Update it by hand when those messages change. |
| `send-flow/index.html` | A [HyperFrames](https://www.npmjs.com/package/hyperframes) composition (1200x680, 12.5 s, GSAP): ask, the confirm window (`confirm-send.png`), the click on Send. |
| `how-to/` | The how-to video at the top of the main README: a HyperFrames project (1920x1080, 42 s, silent, one scene per file in `compositions/`): 23 unread chats, `npx mcp-teams setup` (`setup-terminal.png`), the extension connected (`popup-connected.png`), a question and its answer, a reply, the confirm window (`confirm-send.png`), the click on Send. `SPEC.md` holds its numbers, `STORYLINES.md` the two storylines not built. Preview and edit it with `npm run dev` and check it with `npm run check` in that folder; its `package.json` scripts pin the HyperFrames version, and `build.mjs` renders with that same pin. The GIF is 12 fps at 960 px wide, about 3.7 MB. |

All the data is made up: the channel, the chats, the people, the messages, the versions (0.3.98, extension 1.2.0) and the paths (`C:\Users\you\...`). Nothing here talks to Teams or to an installed extension.

## What it needs

- **Google Chrome** installed. Playwright (a devDependency, pinned) drives it with `channel: "chrome"`; Playwright's own browsers aren't downloaded or used.
- **ffmpeg** on `PATH`.
- **Network**: `npx` fetches the pinned HyperFrames version (`HYPERFRAMES` in `build.mjs` for send-flow, the `dev` script of `how-to/package.json` for how-to), and the compositions load GSAP from cdn.jsdelivr.net. HyperFrames runs with `HYPERFRAMES_NO_TELEMETRY=1`.

The script stops with a message saying which is missing. It also stops if a page throws, logs a console error or doesn't render its data within 5 s, or if popup.js or confirm.js sends a message type the stub has no answer for: update the stub in `capture.mjs` then. The new files won't be byte-identical to the committed ones even when nothing changed; commit them only when the pictures did. The GIFs (`send-flow.gif`, `how-to.gif`) are re-encoded to new bytes on every run even when their frames are the same, so `git status` always lists them: compare them by eye before committing. After committing images, check the README on github.com in dark mode too: a PNG with opaque corners (as `setup-terminal.png` once had) shows as light wedges there.
