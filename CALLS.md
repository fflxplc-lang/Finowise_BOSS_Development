# Voice & video calls and meetings

Calls are built into the BOSS chat (Communications › Chat):

- **📞 / 🎥** in any chat's header starts a voice or video call. In a group chat, it calls the whole group.
- The **Calls** tab shows your call history.
- The **Meetings** tab has *Meet now*, *Schedule*, and lists of upcoming, ongoing and completed meetings.
- A meeting link (`/?view=chat&meeting=…`) opens the meeting in BOSS. People still have to
  sign in, and anyone not on the invite list waits for the host to let them in.

## How it works

| Piece | What it is |
|---|---|
| `calls.js` | Server side: calls, meetings, reminders, host controls, TURN logins, LiveKit tokens. Built on `chat.js`, so it uses the same sign-in, team directory and permissions. |
| `public/boss-calls.js` | The page: incoming-call card, call screen, devices, screen sharing, in-call chat, Calls and Meetings tabs. |
| `public/lib/livekit/` | The LiveKit browser library (Apache-2.0), loaded only for calls that use LiveKit. |
| `chat.db` | Calls, participants, meetings and invites, beside `data.json`. |

- **Media** is WebRTC, encrypted between browsers by the browser itself (DTLS-SRTP).
- **Signalling:** browsers set up a call by exchanging offers, answers and network candidates,
  and BOSS sends ring, join, leave and mute notices. All of this goes over each person's
  existing chat stream (Server-Sent Events) plus small POSTs. It works through the current
  nginx setup, the same way chat does.
- **One-to-one calls** go browser to browser. **Small groups** go browser to browser too
  ("mesh"), up to a size set in the settings (default 6).
- **Meetings and larger groups** go through **LiveKit**, an SFU (a server that forwards each
  person's audio and video to everyone else). Each person sends their media once and
  LiveKit passes it on.

### Why LiveKit and not mediasoup

mediasoup compiles a C++ worker when it's installed. CLAUDE.md rules that out on this VPS
(no native dependencies). LiveKit runs as its own program, and BOSS only signs a short-lived
access token for each person it lets into a room. No extra npm package is needed.

## What to set up on the server

Both pieces are optional. Calls work without them, but:

1. **Without TURN**, some calls between different networks won't connect.
2. **Without LiveKit**, group calls and meetings are limited to the browser-to-browser size (up to 8).

### TURN (coturn)

```bash
sudo apt install coturn
```

1. Copy `deploy/turn/turnserver.conf.example` to `/etc/turnserver.conf` and set a long random
   `static-auth-secret`.
2. Open UDP/TCP 3478 (and 5349 for TLS) and UDP 49160–49200 in the firewall.
3. In BOSS › Chat › ⚙ › Network:
   - **TURN servers:** `turn:turn.freedomlifex.in:3478`
   - **TURN sign-in:** Shared secret, using the same secret as in the config.

BOSS then gives each caller a TURN login that expires after 8 hours.

### LiveKit

1. Get `livekit-server` (the official release, or `go build ./cmd/server` from
   github.com/livekit/livekit-server) and put it in `/usr/local/bin`.
2. Copy `deploy/livekit/livekit.yaml.example` to `/etc/livekit/livekit.yaml` and set a key and
   a long random secret.
3. Install `deploy/livekit/livekit.service` as a systemd unit, then run
   `systemctl enable --now livekit`.
4. Add `deploy/livekit/nginx.conf` as a new nginx site (its own subdomain, e.g.
   `meet.freedomlifex.in`), then run certbot for HTTPS. LiveKit's own signalling is a WebSocket,
   so this site passes the Upgrade headers. The BOSS site's nginx config doesn't change.
5. Open TCP 7881 and UDP 7882 in the firewall.
6. In BOSS › Chat › ⚙ › Meeting server: pick LiveKit and enter `wss://meet.freedomlifex.in`
   with the key and secret. Leave *Test the meeting server when saving* ticked.

## Permissions

- Calling uses chat's rules. Only people who can chat can call, and only within their directory.
- A call belongs to a conversation or a meeting. Nobody outside it can join it, signal into
  it, read it, or end it.
- **Meeting access:**
  - Invited people and the host join directly.
  - With "anyone in the firm", every chat user can join.
  - Anyone else waits for the host.
  - A locked call admits only invited people.
  - Someone the host removed can't rejoin unless the host lets them back in.
- **Host controls:** the host can mute one person or everyone, remove people, admit or deny
  people waiting, lock or unlock the call, invite more people, and end the call for everyone.
  Removal is also enforced on the LiveKit server.
- **Settings:** under ⚙ on the Chat page, administrator accounts can switch calling, video and
  screen sharing on or off, choose who can create meetings, and set the ring time, the group
  size limit, STUN/TURN and LiveKit. Secrets are write-only: the page only shows whether one is set.
- **Devices:** the browser asks before using the microphone or camera. If permission is
  refused, the person joins without that device and can still listen.

## Tests

`tests/suites/calls.js` uses three browsers with Chromium's fake camera and microphone, so
real audio and video cross between them.

The meeting steps run against a real LiveKit server when one is available: set
`LIVEKIT_BIN=/path/to/livekit-server`, or have `livekit-server` on the PATH. Without one,
those steps run browser to browser and the suite says so.
