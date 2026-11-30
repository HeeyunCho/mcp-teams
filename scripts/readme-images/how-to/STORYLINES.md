# How to use mcp-teams: storylines

The one thing: set it up once, ask your AI app about Teams, and nothing is posted until you click Send.
For the README, so it plays silent as a GIF (no voice, no music). All data is made up, like the other README images.

## A. Thursday morning catch-up (picked)

- **Device / form:** a moment in someone's day; one home stage (light grey desk) that the screens come and go on.
- **What the viewer sees:** 23 unread chats and a missed meeting. Setup in one command and one browser step. Then one question to the AI app, which reads the chats and the transcript. A reply goes out only after a click on the extension's real confirmation window.
- **First 2 s:** "Thursday, 09:02", a counter that runs up to **23** unread chats, and a chat list dropping in row by row.
- **Beats:** missed chats → `npx mcp-teams setup` (the real terminal output) → extension connected (the real popup) → "What did I miss?" → tool calls → triaged answer → "Reply to Jordan" → the real confirm window → click Send → posted → `npx mcp-teams setup`.
- **Look:** #eef0f4 ground, white app windows, ink #1b1b1f, the extension's Send purple #5b4dd6 as the only accent; Inter 900/700, JetBrains Mono for commands and tool calls.
- **Sound:** none. It is made to play muted as a README GIF.

## B. The bridge that grows

One diagram that grows: AI app ── server ── extension ── Teams tab, one part per beat. A single question travels through it as a dot and comes back as an answer. Then a send stops at the confirmation window until the click. Clear on the architecture, but weaker as a how-to.

## C. Type carries the argument

Giant kinetic type: "One command." "One click." "Ask anything." "You press Send." It cuts between colour fields and short flashes of the real screenshots. Bold, but it shows less of what using it is like.
