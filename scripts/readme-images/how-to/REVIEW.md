# Review: How to use mcp-teams (storyline A)

- **Creative calls:** storyline A, "Thursday morning catch-up" (see `STORYLINES.md`; B, the growing bridge diagram, and C, kinetic type, weren't built). It's silent because it ships as a README GIF that plays muted. The terminal, popup and confirm window are the real screenshots from `capture.mjs`; everything else is drawn with made-up data.
- **Measured:** `hyperframes check` passes (`ok: true`). Snapshots at 0.5, 3, 8, 9.8, 12.5, 18.5, 22.5, 27, 27.3, 29, 30.9, 33.5, 40.5 and 41.75 s were looked at. The full `npm run readme-images` run produced `how-to.gif` (2.4 MB, 960 px, 12 fps).
- **Fixed after the first look:** the AI app's header was drawn over the confirm window (stacking), and "unread chats" ran under the chat panel.
- **Warnings kept on purpose:**
  - `film_silent`: the GIF has no sound.
  - Text under the confirm window: it's covered on purpose.
  - Avatar initials at 24 px: decorative.
  - Terminal text at about 21 px: it's the real screenshot, and the three lines that matter are highlighted.
- **Weakest shot:** the setup terminal at 5–10 s. Its text is small at GIF size. With more time it would push in on each highlighted line.
- **Not checked:** how the GIF looks on a phone-width GitHub page (it scales down to the column width).
