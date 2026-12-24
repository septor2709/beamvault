import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createBeamVaultServer, ONE_TB_BYTES } = require('../server/server.js');

let server;
let baseUrl;

async function api(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, data };
}

describe('BeamVault Open-Source End-to-End Test Suite', () => {
  before(async () => {
    const instance = createBeamVaultServer();
    server = instance.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('1. Rejects wrong passcode with 404 "Room does not exist"', async () => {
    for (const badPass of ['WRONG-123', '0000', '', 'NONEXISTENT']) {
      const res = await api('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({ pass: badPass, deviceName: 'Tester' }),
      });
      assert.equal(res.status, 404);
      assert.equal(res.data.error, 'ROOM_NOT_FOUND');
      assert.match(res.data.message, /Room does not exist/i);
    }
  });

  it('2. Creates a room, connects 5 receivers across networks, and enforces single sender', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'Design Assets', pass: 'PASS-2026', durationSec: 300 }),
    });
    assert.equal(created.status, 201);
    const { room, hostToken } = created.data;
    assert.equal(room.pass, 'PASS-2026');

    const wrongCase = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'pass-2026', deviceName: 'WrongCase' }),
    });
    assert.equal(wrongCase.status, 404);

    const receivers = [];
    for (let i = 1; i <= 5; i++) {
      const joined = await api('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({
          pass: 'PASS-2026',
          deviceName: `Receiver-${i}`,
          network: i % 2 === 0 ? 'Remote • 5G' : 'Remote • Fiber',
        }),
      });
      assert.equal(joined.status, 200);
      assert.equal(joined.data.room.pass, undefined);
      receivers.push(joined.data);
    }

    const blockedUpload = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Receiver-Token': receivers[0].receiverToken },
      body: JSON.stringify({ kind: 'text', name: 'Sneaky', textContent: 'Should fail' }),
    });
    assert.equal(blockedUpload.status, 403);
    assert.equal(blockedUpload.data.error, 'HOST_ONLY');

    const payloads = [
      { kind: 'text', name: 'Welcome Note', textContent: 'Hello all 5 receivers!' },
      { kind: 'image', name: 'cover.png', size: 4_500_000, mime: 'image/png' },
      { kind: 'video', name: 'clip.mp4', size: 1_200_000_000, mime: 'video/mp4' },
      { kind: 'document', name: 'spec.pdf', size: 2_300_000, mime: 'application/pdf' },
    ];
    for (const p of payloads) {
      const addRes = await api(`/api/rooms/${room.id}/items`, {
        method: 'POST',
        headers: { 'X-Host-Token': hostToken },
        body: JSON.stringify(p),
      });
      assert.equal(addRes.status, 201);
    }

    for (const r of receivers) {
      const st = await api(`/api/rooms/${room.id}/state`, {
        headers: { 'X-Receiver-Token': r.receiverToken },
      });
      assert.equal(st.status, 200);
      assert.equal(st.data.room.items.length, 4);
      assert.equal(st.data.room.receivers.length, 5);
    }

    const closed = await api(`/api/rooms/${room.id}`, {
      method: 'DELETE',
      headers: { 'X-Host-Token': hostToken },
    });
    assert.equal(closed.status, 200);

    const afterClose = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'PASS-2026', deviceName: 'LatePeer' }),
    });
    assert.equal(afterClose.status, 404);
  });

  it('3. Strictly enforces the 1 TB (1,099,511,627,776 bytes) transfer cap', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: '1TB Vault', pass: 'TERA-1024', durationSec: 300 }),
    });
    const { room, hostToken } = created.data;

    const halfTB = ONE_TB_BYTES / 2;
    const r1 = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'video', name: 'Part1.mov', size: halfTB, simulated: true }),
    });
    assert.equal(r1.status, 201);

    const r2 = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'document', name: 'Part2.iso', size: halfTB, simulated: true }),
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.data.usedBytes, ONE_TB_BYTES);

    const r3 = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'text', name: 'Overflow', textContent: 'X' }),
    });
    assert.equal(r3.status, 413);
    assert.equal(r3.data.error, 'QUOTA_EXCEEDED');

    const del = await api(`/api/rooms/${room.id}/items/${r2.data.item.id}`, {
      method: 'DELETE',
      headers: { 'X-Host-Token': hostToken },
    });
    assert.equal(del.status, 200);

    const r4 = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'text', name: 'NowFits', textContent: 'Fits!' }),
    });
    assert.equal(r4.status, 201);

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('4. Blocks new receivers after join window expires, allows existing receivers, and supports +extend', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'Timed Room', pass: 'TIME-0001', durationSec: 0.25 }),
    });
    const { room, hostToken } = created.data;

    const early = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'TIME-0001', deviceName: 'EarlyBird' }),
    });
    assert.equal(early.status, 200);

    await new Promise((r) => setTimeout(r, 320));

    const late = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'TIME-0001', deviceName: 'LateComer' }),
    });
    assert.equal(late.status, 410);
    assert.equal(late.data.error, 'JOIN_WINDOW_EXPIRED');

    const earlyState = await api(`/api/rooms/${room.id}/state`, {
      headers: { 'X-Receiver-Token': early.data.receiverToken },
    });
    assert.equal(earlyState.status, 200);
    assert.equal(earlyState.data.room.joinable, false);

    const ext = await api(`/api/rooms/${room.id}/extend`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ extraSec: 60 }),
    });
    assert.equal(ext.status, 200);

    const lateRetry = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'TIME-0001', deviceName: 'LateComer' }),
    });
    assert.equal(lateRetry.status, 200);

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('5. Exchanges WebRTC SDP/ICE signals between host and receiver', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'WebRTC Room', pass: 'WRTC-9999', durationSec: 300 }),
    });
    const { room, hostToken } = created.data;
    const joined = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'WRTC-9999', deviceName: 'PeerA' }),
    });

    const sendOffer = await api(`/api/rooms/${room.id}/signal`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ to: joined.data.receiverId, payload: { type: 'offer', sdp: 'v=0...' } }),
    });
    assert.equal(sendOffer.status, 201);

    const pollRec = await api(`/api/rooms/${room.id}/signals`, {
      headers: { 'X-Receiver-Token': joined.data.receiverToken },
    });
    assert.equal(pollRec.status, 200);
    assert.equal(pollRec.data.signals.length, 1);

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('6. Real cross-network chunked video upload, Range playback, and exact download integrity', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'Mumbai to Satara', pass: 'MUMB-STR1', durationSec: 600 }),
    });
    assert.equal(created.status, 201);
    const { room, hostToken } = created.data;

    const friend = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'MUMB-STR1', deviceName: 'Satara iPhone' }),
    });
    assert.equal(friend.status, 200);

    // Create 300 KB fake video binary and upload in 3 chunks of 100 KB
    const videoBytes = crypto.randomBytes(300_000);
    const meta = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'video', name: 'trip_clip.mp4', size: videoBytes.length, mime: 'video/mp4' }),
    });
    assert.equal(meta.status, 201);
    const itemId = meta.data.item.id;
    assert.equal(meta.data.item.ready, false);

    for (let offset = 0; offset < videoBytes.length; offset += 100_000) {
      const slice = videoBytes.subarray(offset, offset + 100_000);
      const isFinal = offset + 100_000 >= videoBytes.length;
      const chunkRes = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/chunk`, {
        method: 'POST',
        headers: {
          'X-Host-Token': hostToken,
          'Content-Type': 'application/octet-stream',
          'X-Chunk-Final': isFinal ? 'true' : 'false',
        },
        body: slice,
      });
      assert.equal(chunkRes.status, 200);
      const chunkJson = await chunkRes.json();
      if (isFinal) assert.equal(chunkJson.ready, true);
    }

    // Unauthorized download without token must fail with 403
    const unauthDl = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/download`);
    assert.equal(unauthDl.status, 403);

    // Friend downloads full video and verifies byte-for-byte match
    const dlRes = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/download?token=${friend.data.receiverToken}&download=1`);
    assert.equal(dlRes.status, 200);
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(Buffer.compare(downloaded, videoBytes), 0, 'Downloaded video must match uploaded bytes exactly');

    // Friend requests HTTP Range for inline video playback
    const rangeRes = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/download?token=${friend.data.receiverToken}`, {
      headers: { Range: 'bytes=0-999' },
    });
    assert.equal(rangeRes.status, 206);
    const partial = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(partial.length, 1000);
    assert.equal(Buffer.compare(partial, videoBytes.subarray(0, 1000)), 0);

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('7. Serves robots.txt and sitemap.xml cleanly', async () => {
    const robots = await fetch(`${baseUrl}/robots.txt`);
    assert.equal(robots.status, 200);
    const robotsTxt = await robots.text();
    assert.match(robotsTxt, /Sitemap:/);

    const sm = await fetch(`${baseUrl}/sitemap.xml`);
    assert.equal(sm.status, 200);
    const smXml = await sm.text();
    assert.match(smXml, /<urlset/);
  });

  it('8. Repeated stress loop: 10 consecutive full room lifecycles with zero leaks', async () => {
    for (let run = 1; run <= 10; run++) {
      const pass = `LOOP-${String(run).padStart(4, '0')}`;
      const c = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ name: `Run ${run}`, pass, durationSec: 120 }),
      });
      assert.equal(c.status, 201);

      const j1 = await api('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({ pass, deviceName: `PeerA-${run}` }),
      });
      const j2 = await api('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({ pass, deviceName: `PeerB-${run}` }),
      });
      assert.equal(j1.status, 200);
      assert.equal(j2.status, 200);

      const add = await api(`/api/rooms/${c.data.room.id}/items`, {
        method: 'POST',
        headers: { 'X-Host-Token': c.data.hostToken },
        body: JSON.stringify({ kind: 'text', name: `Note ${run}`, textContent: `Payload ${run}` }),
      });
      assert.equal(add.status, 201);

      const kick = await api(`/api/rooms/${c.data.room.id}/receivers/${j2.data.receiverId}`, {
        method: 'DELETE',
        headers: { 'X-Host-Token': c.data.hostToken },
      });
      assert.equal(kick.status, 200);

      const del = await api(`/api/rooms/${c.data.room.id}`, {
        method: 'DELETE',
        headers: { 'X-Host-Token': c.data.hostToken },
      });
      assert.equal(del.status, 200);
    }

    const health = await api('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.activeRooms, 0);
  });
});
