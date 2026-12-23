# BeamVault (Open Source)

BeamVault is an open-source, cross-network room-based file and text sharing web application (MIT Licensed). A single **Sender** creates a passcode-protected room with a timed join window, and multiple **Receivers** on any network can join using that passcode to receive text, documents, photos, videos, and large archives up to **1 TB (1,024 GB)** per session.
**Live Demo:** [https://beamvault.onrender.com](https://beamvault.onrender.com)

## Core Capabilities

- **Cross-Network Room Architecture**: Uses an HTTP signaling server (`server/server.js`) for WebRTC SDP/ICE peer negotiation so senders and receivers do not need to be on the same Wi-Fi/LAN.
- **1 Sender → Many Receivers**: Only the room host (authenticated with a host token) can broadcast files/text, extend the timer, kick peers, or close the room. Receivers are strictly receive-only.
- **Timed Receiver Join Window**: Configurable connection window (`1 min` to `1 hour`, extendable by the host). Once expired, new receivers are blocked while already-connected receivers remain connected.
- **Passcode Validation**: Entering an incorrect passcode immediately triggers a `"Room Does Not Exist"` popup (HTTP `404` on the signaling server) without leaking active rooms.
- **1 TB Session Limit**: Strict `1,099,511,627,776` byte (1,024 GB) quota enforcement per room with chunked streaming support.
- **Zero External Server Dependencies**: Runs on Node.js 18+ using only built-in modules (`node:http`, `node:crypto`, `node:fs`, `node:path`).

## Quick Start

```bash
# 1. Start the signaling & static web server (default port 3000)
npm start

# 2. Open in your browser
# http://localhost:3000

# 3. Run the automated end-to-end test suite
npm test
```

## Deploying Across Different Networks

To connect peers across separate ISPs, mobile data (4G/5G), or strict corporate NATs:
1. Deploy `server/server.js` behind HTTPS (e.g., Render, Fly.io, Railway, or a VPS with Caddy/Nginx).
2. Configure STUN/TURN servers (such as coturn) in your WebRTC `RTCPeerConnection` config for NAT traversal.

## REST Signaling API

- `POST /api/rooms` — Create a new room (`{ name, pass, durationSec }`).
- `POST /api/rooms/join` — Join an active room (`{ pass, deviceName }`). Returns `404` if passcode does not match, `410` if join window expired.
- `GET /api/rooms/:id/state` — Fetch room status, items, and connected peers.
- `POST /api/rooms/:id/items` — Host broadcasts a text or file item (enforces 1 TB cap & host token).
- `DELETE /api/rooms/:id/items/:itemId` — Host removes an item.
- `POST /api/rooms/:id/extend` — Host extends the join window.
- `POST /api/rooms/:id/signal` & `GET /api/rooms/:id/signals` — Exchange WebRTC SDP/ICE messages between host and receivers.
- `DELETE /api/rooms/:id` — Host closes the room.

## License

MIT — see [LICENSE](./LICENSE).
