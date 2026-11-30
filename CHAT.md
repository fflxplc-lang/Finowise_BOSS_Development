# Internal chat

One-to-one and group conversations between team members, built into BOSS
(sidebar: Communications › Chat, and the 💬 button in the top bar).

## Where the code and the data are

- `chat.js` is the server side. `server.js` mounts it with one line.
- `public/index.html` has the page (search for `CHAT — the internal messaging page`).
- Messages, conversations and attachments are stored in **`chat.db`** (SQLite via the
  built-in `node:sqlite`, no native dependency). It sits beside `data.json` in the
  data folder (`CRM_CHAT_DB` overrides the path), so the deploy backups copy it and
  deploys never touch it. It is gitignored.
- Chat is **not** in `data.json`. That file is handed to every signed-in browser,
  and a private conversation must reach only the people in it.

## Who can see what

- Who you are comes from your session: the sign-in account, and the team member it is
  linked to. A sign-in with no team member has no chat.
- A conversation, its messages, its search results and its files are served only to
  its current members. Anyone else gets "not found", even for an id that exists.
- People removed from a group lose access to it. People added later don't see what was
  said before they joined, and a reply quoting an earlier message shows them only
  "an earlier message".
- The directory (who you can start a chat with, or add to a group) is read live from
  Team Members and the sign-in accounts: active members with an active sign-in, filtered
  by the firm's directory rule. New, deactivated or moved members show up straight away.

## Administration

Only an **administrator account** can change chat settings (`users.role = 'admin'` in
`users.db`, i.e. the Admin role in Team Members). Nothing in `data.json` controls chat,
because any signed-in browser can write to `data.json`. Settings are under the ⚙ button
on the Chat page:

- chat on/off for the firm, and which roles may use it;
- directory: everyone, own branch + reporting line, or reporting line only (an
  administrator can always be reached);
- who can create groups;
- edit and delete-for-everyone time limits, largest attachment (up to 15 MB);
- whether device notifications show the message text;
- switching chat off for individual people.

Admins see **usage figures only**: message counts per day, conversations, groups,
active senders, files and storage, who's online, and a log of settings changes. Message
content is never shown to them.

## Real time

Each open tab holds one Server-Sent Events stream (`/api/chat/stream`) addressed to that
person. It carries new messages, edits and deletions, delivery and read receipts,
typing, presence and group changes. SSE goes through the existing nginx config as it is
(the live-sync stream already does). WebSockets would need the proxy reconfigured on
the server. Anyone with no tab open gets a device push notification, if they allowed
notifications.

## Tests

`tests/suites/chat.js` uses three people, each signed in to their own browser.
