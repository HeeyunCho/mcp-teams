# SPEC: How to use mcp-teams (storyline A)

```text
GOAL:    the viewer knows the three steps (run setup, ask, click Send) and that nothing posts without their click
OUTPUT:  HyperFrames, 1920 x 1080, 30 fps; delivered as a 960 px, 12 fps GIF for the README, plus the MP4
TIME:    42 s x 30 = 1260 frames; silent (README GIF autoplays muted)
LOOK:    ground #eef0f4 flat, no texture; ink #1b1b1f, secondary ink #4d4f5c;
         accent #5b4dd6 (the extension's Send button) on one word or one mark per shot only;
         unread badge #c4314b; success #2b7f35; waiting #a26000.
         Display Inter 900, 96-120 px, tracking -2%; titles Inter 900 64 px; body Inter 400/700 28-30 px;
         commands and tool calls JetBrains Mono 26-56 px.
         Medium: desktop app windows. White, radius 18 px, shadow 0 18px 48px rgba(20,20,40,.14).
         The real screenshots (terminal, popup, confirm window) are shown as they are.
OBJECTS: a Teams-like chat list (avatars with initials, names, previews, red unread badges);
         the real setup terminal; the real extension popup; an AI app chat window (user bubble in accent,
         grey tool-call chips with a green check, grey answer bubble); the real confirm window; a cursor arrow.
MOTION:  enter = power3.out 0.45-0.6 s; pop = back.out(1.6) 0.35 s; move = power2.inOut; exit = power2.in 0.3 s;
         terminal output prints in steps(14); typing = 1 char per 0.045 s; staggers 0.12-0.35 s.
SHOTS:   0-5    hook: "Thursday, 09:02", counter 0→23 (accent), chat rows drop in; "and a meeting you missed"
         5-15   setup: "Set it up once", terminal prints, 3 lines highlighted (registered, extension installed, Ready);
                then "Load the extension once" and the popup "Connected to MCP server"
         15-24  ask: "Then ask your AI app"; "What did I miss in Teams today?" typed; 3 tool chips; triaged answer;
                title becomes "It reads chats, channels and meetings"
         24-35  send: "Reply to Jordan with the checklist." typed; send_message waiting; the confirm window opens;
                "Nothing posts until you click Send" (accent "you"); cursor clicks Send; "Posted" reply
         35-42  end: "Ask about Teams. Approve every send." and the command `npx mcp-teams setup` typed, held 3 s
BANNED:  dark void, glow, gradients, glass, cream paper + serif, pill chips, corner labels, three cards in a row,
         docked logo, everything fading and sliding up, titles that drift after they land
QA:      frames 2, 9, 13, 20, 27, 31, 34, 41 s: text readable, nothing outside the action-safe box,
         the confirm window fully visible and the cursor on its Send button at 31 s
```
