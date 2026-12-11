# Privacy policy: mcp-teams and the mcp-teams bridge extension

Effective 2026-12-11.

mcp-teams is an open-source MCP server, with a browser extension called the mcp-teams bridge, that lets an AI assistant on your computer work with Microsoft Teams on the web. This policy covers both. The source code is public: https://github.com/HeeyunCho/mcp-teams

## In short

- The developer collects no data. Neither the extension nor the server sends anything to the developer or to any server of theirs, and neither has analytics, telemetry, crash reporting or ads.
- The extension talks only to Microsoft Teams and SharePoint, using your own sign-in, and to the mcp-teams server on your own computer.
- What it reads from Teams goes to the AI app you connected to mcp-teams, at your request. That app's own privacy policy covers what it does with it.

## What the extension handles, and why

The extension's single purpose is to let your AI assistant read and search your Teams chats, channels, meetings and meeting transcripts, and to post the messages you confirm. To do that it handles:

- **Teams content:** messages, channel posts, files' links, meeting details and transcripts, and people's names, email addresses, job titles and departments, as your Teams account can see them. It reads them only when your AI assistant asks, and passes them to the mcp-teams server on your computer. Recent results may be kept in memory for up to a minute to avoid reading them again.
- **Sign-in tokens:** the extension notes the session tokens your Teams tab sends to Teams' services and uses them to make the same requests from inside that tab. They are kept in the browser's session storage, which the browser clears when it restarts, and are sent only back to the Microsoft service they came from. They are never sent to the mcp-teams server, your AI app or anyone else.
- **Network activity of the Teams tab:** the extension observes the Teams tab's requests to the Teams and SharePoint hosts to note those tokens, and keeps the time and host of the tab's last calls so it can tell whether Teams is signed in. It doesn't see the address of any other tab.
- **A pairing token:** a random secret shared with the mcp-teams server on your computer, kept in the extension's local storage, so the extension and the server can prove to each other that they belong together.
- **Your Teams account id:** kept in session storage to notice when you switch accounts and to group the extension's copies by browser profile, for which the local server gets only a keyed hash of it. (Teams results, such as a message's sender, can still carry Teams user ids, as Teams itself returns them.)

## Where it goes

- **Microsoft:** requests go to Microsoft Teams, Teams' chat service, Microsoft Search and SharePoint/OneDrive, as Teams on the web itself does, under Microsoft's terms and your organization's settings.
- **Your computer:** data goes to the mcp-teams server over 127.0.0.1 (loopback) or Chrome's native messaging, never over the network. The server writes a diagnostic log (`~/.mcp-teams/server.log`) of metadata only: times, versions and connection events, never message text, names, chat ids, tokens or who is signed in.
- **Your AI app:** the server returns what was read to the AI app you connected, such as Claude Code, Claude Desktop or Cursor. That app may send it to its AI provider. You choose the app and what it asks for.

Nothing is sold, shared with advertisers, or used for any purpose other than the one above, including creditworthiness or lending.

## Posting messages

The extension posts a message only after you click **Send** in its own confirmation window, where you can read and edit it first. The exceptions are notes to your own notes-to-self chat, and, if you turn on that option, messages to yourself alone.

## Keeping and deleting data

Sign-in tokens and cached results live only in browser memory or session storage and are gone when the browser restarts or the extension is reloaded. Removing the extension deletes everything it stored. Removing the `~/.mcp-teams` folder deletes the server's configuration and logs.

## Changes and contact

Changes to this policy are made in this file, and its history is public on GitHub. Questions: open an issue at https://github.com/HeeyunCho/mcp-teams/issues
