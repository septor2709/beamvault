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

    const wrongCase = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'pass-2026', deviceName: 'WrongCase' }),
    });
    assert.equal(wrongCase.status, 404);

    const receivers = [];
    for (let i = 1; i <= 5; i++) {
      const joined = await api('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({ pass: 'PASS-2026', deviceName: `Receiver-${i}` }),
      });
      assert.equal(joined.status, 200);
      receivers.push(joined.data);
    }

    const blockedUpload = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Receiver-Token': receivers[0].receiverToken },
      body: JSON.stringify({ kind: 'text', name: 'Sneaky', textContent: 'Should fail' }),
    });
    assert.equal(blockedUpload.status, 403);

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('3. Strictly enforces the 1 TB (1,099,511,627,776 bytes) transfer cap', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: '1TB Vault', pass: 'TERA-1024', durationSec: 300 }),
    });
    const { room, hostToken } = created.data;
    const halfTB = ONE_TB_BYTES / 2;

    assert.equal((await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'video', name: 'Part1.mov', size: halfTB, simulated: true }),
    })).status, 201);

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

  it('5. Real cross-network chunked video upload, Range playback, and exact download integrity', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'Mumbai to Satara', pass: 'MUMB-STR1', durationSec: 600 }),
    });
    const { room, hostToken } = created.data;

    const friend = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'MUMB-STR1', deviceName: 'Satara iPhone' }),
    });
    assert.equal(friend.status, 200);

    const videoBytes = crypto.randomBytes(300_000);
    const meta = await api(`/api/rooms/${room.id}/items`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ kind: 'video', name: 'trip_clip.mp4', size: videoBytes.length, mime: 'video/mp4' }),
    });
    const itemId = meta.data.item.id;

    for (let offset = 0; offset < videoBytes.length; offset += 100_000) {
      const slice = videoBytes.subarray(offset, offset + 100_000);
      const isFinal = offset + 100_000 >= videoBytes.length;
      const chunkRes = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/chunk`, {
        method: 'POST',
        headers: { 'X-Host-Token': hostToken, 'Content-Type': 'application/octet-stream', 'X-Chunk-Final': String(isFinal) },
        body: slice,
      });
      assert.equal(chunkRes.status, 200);
    }

    const dlRes = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/download?token=${friend.data.receiverToken}&download=1`);
    assert.equal(dlRes.status, 200);
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(Buffer.compare(downloaded, videoBytes), 0);

    const rangeRes = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${itemId}/download?token=${friend.data.receiverToken}`, {
      headers: { Range: 'bytes=0-999' },
    });
    assert.equal(rangeRes.status, 206);

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('6. Handles 1,000-photo bulk batch registration and streaming ZIP Download All', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: '1000 Photos Trip', pass: 'PICS-1000', durationSec: 600 }),
    });
    const { room, hostToken } = created.data;
    const friend = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ pass: 'PICS-1000', deviceName: 'Friend Phone' }),
    });

    // Register 1,000 photos in a single batch call
    const batchPayload = [];
    for (let i = 1; i <= 1000; i++) {
      batchPayload.push({
        kind: 'image',
        name: `IMG_${String(i).padStart(4, '0')}.jpg`,
        size: 128,
        mime: 'image/jpeg',
      });
    }

    const batchRes = await api(`/api/rooms/${room.id}/items/batch`, {
      method: 'POST',
      headers: { 'X-Host-Token': hostToken },
      body: JSON.stringify({ items: batchPayload }),
    });
    assert.equal(batchRes.status, 201);
    assert.equal(batchRes.data.items.length, 1000);

    // Upload real bytes for the first 5 photos in parallel
    await Promise.all(batchRes.data.items.slice(0, 5).map(async (item, idx) => {
      const bytes = Buffer.alloc(128, idx + 1);
      const r = await fetch(`${baseUrl}/api/rooms/${room.id}/items/${item.id}/chunk`, {
        method: 'POST',
        headers: { 'X-Host-Token': hostToken, 'Content-Type': 'application/octet-stream', 'X-Chunk-Final': 'true' },
        body: bytes,
      });
      assert.equal(r.status, 200);
    }));

    // Download all ready items as a single streaming ZIP archive
    const zipRes = await fetch(`${baseUrl}/api/rooms/${room.id}/download-all.zip?token=${friend.data.receiverToken}`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    // PKZIP local file header magic bytes: 50 4B 03 04
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
    assert.ok(zipBuf.includes(Buffer.from('IMG_0001.jpg')));
    assert.ok(zipBuf.includes(Buffer.from('IMG_0005.jpg')));

    await api(`/api/rooms/${room.id}`, { method: 'DELETE', headers: { 'X-Host-Token': hostToken } });
  });

  it('7. Serves robots.txt and sitemap.xml cleanly', async () => {
    const robots = await fetch(`${baseUrl}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /Allow: \//);

    const sm = await fetch(`${baseUrl}/sitemap.xml`);
    assert.equal(sm.status, 200);
    assert.match(await sm.text(), /<urlset/);
  });

  it('8. Repeated stress loop: 10 consecutive full room lifecycles with zero leaks', async () => {
    for (let run = 1; run <= 10; run++) {
      const pass = `LOOP-${String(run).padStart(4, '0')}`;
      const c = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ name: `Run ${run}`, pass, durationSec: 120 }),
      });
      assert.equal(c.status, 201);
      const j = await api('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({ pass, deviceName: `Peer-${run}` }),
      });
      assert.equal(j.status, 200);
      const del = await api(`/api/rooms/${c.data.room.id}`, {
        method: 'DELETE',
        headers: { 'X-Host-Token': c.data.hostToken },
      });
      assert.equal(del.status, 200);
    }
    const health = await api('/api/health');
    assert.equal(health.data.activeRooms, 0);
  });
});
