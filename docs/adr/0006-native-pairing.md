---
status: accepted
date: 2026-12-02
---

# A web store copy gets the pairing token from the native host

The extension and the server prove to each other that they know the pairing token (`proof()` in `src/bridge.ts`). The sideloaded copy reads the token from `pairing.json`, which setup and the server write into its folder. A web store copy has no such file and can't get one: its folder is inside the browser profile, is replaced on every update, and isn't ours to write. Without a token it could connect over neither transport. From #217 the native host hands the token over. The maintainer chose this on 2026-12-02 (#217, Q1 to Q4).

## Why the native port may carry the token

Handing the token over that port is no weaker than `pairing.json` (0600 in your home) or `config.json` (0600):

- The browser starts `com.mcp_teams.hub` only for an extension listed in the host manifest's `allowed_origins` (the trusted ids, [extension-ids.md](../extension-ids.md)), and `dist/hub.js` checks that origin again.
- Setup writes that manifest into your own browser profile folder (on Windows behind an `HKCU` key, the manifest in `%LOCALAPPDATA%\mcp-teams`), and the host launcher with mode 0700. Only you, or an administrator, can change which program the browser starts.
- The channel is the stdio pipe the browser opened between the two. Nothing else on the computer can read it.

A program that could subvert any of this can already read `config.json` and `pairing.json`.

## The rules

- The welcome carries `pairing: { token }` only on the native port (`via === "native"` in `src/bridge.ts`), or from a relaying host to its own extension (`src/hub.ts`, which holds the same `config.json`). Never on the TCP port or the hub socket.
- The extension keeps the proofs on every connection. A native welcome's proof is checked with the token it hands over; one with neither a token nor a valid proof is refused. A token in a TCP welcome is ignored: never read, saved or trusted.
- Which token a copy uses (the maintainer's order, 2026-12-02): first `pairing.json`'s, since the server rewrites that file; then the one the native host handed over; a token pasted into the popup only when there is neither.
- The extension saves a native token where the popup keeps a pasted one (`chrome.storage.local.token`, marked `tokenFrom: "native"`). When it differs from the saved token, pasted or handed over before, it replaces it, and the popup says the token was updated from the native host. The popup doesn't show a native token in its field, and its Save writes the token only when the user changed the field.
- A copy with a `pairing.json` token keeps using it; a native token that differs is only noted in the popup.
- A stale pasted token doesn't keep a copy from pairing: when a TCP hub refuses it (4401) or fails its proof, the next attempt goes to the native host, as for a copy without a token.
- Every welcome on the native port carries the token, not only the first.
- With no `pairing.json` and no token, the extension tries native first. If that attempt fails before its welcome (the host isn't registered, or `"nativeHost"` is off and it exits at once), it doesn't try again for an hour, or until the pairing changes. Reconnect in the popup, or reloading the extension, tries native again at once (for instance after setup or `config.json` turned the native host on).
- The token is never logged (`hub.log`, `server.log`) or shown (popup status, errors).
- When the native host isn't available (off, not registered, or a Windows path a `.bat` can't hold), the fallback is `npx mcp-teams token`, pasted into the popup (Advanced, Pairing token). Setup says so when it can't register the host, and the extension's refusals (no token, or a token the hub refused) name both ways.

## Considered

- **Retiring `pairing.json` for the sideloaded copy:** not now; it stays as it is. Whether it goes at 0.4.0 is noted on #123.
- **A one-time pairing code shown in the popup:** friendlier, but more to build; out of scope for #217.
- **The pasted token first, the native one under its own key:** a stale pasted token would then keep a copy the native host can pair from connecting over TCP for good.
- **The native token ahead of `pairing.json`:** it would shadow a sideloaded copy's `pairing.json` for good, for instance when the host reads another `config.json`.
