'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ONE_TB_BYTES = 1099511627776; // Exact 1,024 GiB (1 TB binary)
const MAX_JSON_BODY = 2 * 1024 * 1024; // 2 MB metadata/text payload cap per request
const MAX_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB max per single binary upload chunk
const UPLOAD_ROOT = path.join(os.tmpdir(), 'beamvault_uploads');

function randomToken(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function safePassEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function safeFileName(name) {
  return String(name || 'download')
    .replace(/[\r\n"\\]/g, '_')
    .slice(0, 128);
}

function removePathSafe(targetPath) {
  try {
    if (targetPath && fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

function createBeamVaultServer() {
  const rooms = new Map(); // roomId -> room object
  const publicIndexPath = path.join(__dirname, '..', 'public', 'index.html');
  fs.mkdirSync(UPLOAD_ROOT, { recursive: true });

  function getRoomUploadDir(roomId) {
    return path.join(UPLOAD_ROOT, roomId);
  }

  function findRoomByPass(pass) {
    for (const room of rooms.values()) {
      if (!room.closed && safePassEqual(room.pass, pass)) {
        return room;
      }
    }
    return null;
  }

  function getRoomUsedBytes(room) {
    return room.items.reduce((sum, item) => sum + (item.size || 0), 0);
  }

  function sanitizeItem(item) {
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      size: item.size,
      mime: item.mime,
      ...(item.kind === 'text' ? { textContent: item.textContent } : {}),
      simulated: Boolean(item.simulated),
      uploadedBytes: item.uploadedBytes || 0,
      ready: Boolean(item.ready),
      addedAt: item.addedAt,
    };
  }

  function sanitizeRoomForPeer(room, includePass = false) {
    const usedBytes = getRoomUsedBytes(room);
    return {
      id: room.id,
      name: room.name,
      ...(includePass ? { pass: room.pass } : {}),
      createdAt: room.createdAt,
      durationSec: room.durationSec,
      expiresAt: room.expiresAt,
      joinable: !room.closed && Date.now() < room.expiresAt,
      closed: room.closed,
      usedBytes,
      maxBytes: ONE_TB_BYTES,
      items: room.items.map(sanitizeItem),
      receivers: room.receivers.map((r) => ({
        id: r.id,
        name: r.name,
        network: r.network,
        joinedAt: r.joinedAt,
      })),
    };
  }

  function requireHost(req, room) {
    const token = req.headers['x-host-token'];
    return typeof token === 'string' && safePassEqual(token, room.hostToken);
  }

  function requireParticipant(req, room, queryToken) {
    if (requireHost(req, room)) return { role: 'host', peerId: 'host' };
    const peerToken = req.headers['x-receiver-token'] || queryToken;
    if (typeof peerToken === 'string') {
      if (safePassEqual(peerToken, room.hostToken)) return { role: 'host', peerId: 'host' };
      const receiver = room.receivers.find((r) => safePassEqual(r.token, peerToken));
      if (receiver) return { role: 'receiver', peerId: receiver.id };
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname;
    const method = req.method;

    try {
      // Static web UI
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        if (fs.existsSync(publicIndexPath)) {
          const html = fs.readFileSync(publicIndexPath);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }
        return sendJson(res, 200, { service: 'BeamVault Signaling Server', status: 'ok' });
      }

      // SEO: robots.txt
      if (method === 'GET' && pathname === '/robots.txt') {
        const proto = req.headers['x-forwarded-proto'] || 'https';
        const host = req.headers.host || 'beamvault.onrender.com';
        const body = `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${proto}://${host}/sitemap.xml\n`;
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(body);
        return;
      }

      // SEO: sitemap.xml
      if (method === 'GET' && pathname === '/sitemap.xml') {
        const proto = req.headers['x-forwarded-proto'] || 'https';
        const host = req.headers.host || 'beamvault.onrender.com';
        const xml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          '  <url>',
          `    <loc>${proto}://${host}/</loc>`,
          '    <changefreq>weekly</changefreq>',
          '    <priority>1.0</priority>',
          '  </url>',
          '</urlset>',
          '',
        ].join('\n');
        res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { status: 'ok', activeRooms: rooms.size, maxSessionBytes: ONE_TB_BYTES });
      }

      // POST /api/rooms — Create room (1 sender)
      if (method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const name = String(body.name || 'Quick Transfer Room').trim().slice(0, 48);
        const pass = String(body.pass || '').trim();
        const durationSec = Number(body.durationSec);

        if (pass.length < 4 || pass.length > 24) {
          return sendJson(res, 400, { error: 'INVALID_PASS', message: 'Passcode must be between 4 and 24 characters.' });
        }
        if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 86400) {
          return sendJson(res, 400, { error: 'INVALID_DURATION', message: 'Duration must be between 1 and 86400 seconds.' });
        }
        if (findRoomByPass(pass)) {
          return sendJson(res, 409, { error: 'PASS_IN_USE', message: 'A room with this passcode is already active.' });
        }

        const now = Date.now();
        const room = {
          id: 'rm_' + randomToken(8),
          name: name || 'Quick Transfer Room',
          pass,
          hostToken: randomToken(20),
          createdAt: now,
          durationSec,
          expiresAt: now + durationSec * 1000,
          closed: false,
          items: [],
          receivers: [],
          signals: [],
        };
        rooms.set(room.id, room);

        return sendJson(res, 201, {
          room: sanitizeRoomForPeer(room, true),
          hostToken: room.hostToken,
        });
      }

      // POST /api/rooms/join — Receiver joins with passcode
      if (method === 'POST' && pathname === '/api/rooms/join') {
        const body = await readJsonBody(req);
        const pass = String(body.pass || '').trim();
        const deviceName = String(body.deviceName || 'Receiver Device').trim().slice(0, 32) || 'Receiver Device';
        const network = String(body.network || 'Remote • Cross-Network').trim().slice(0, 40);

        const room = findRoomByPass(pass);
        if (!room || room.closed) {
          return sendJson(res, 404, {
            error: 'ROOM_NOT_FOUND',
            message: 'Room does not exist',
          });
        }

        if (Date.now() >= room.expiresAt) {
          return sendJson(res, 410, {
            error: 'JOIN_WINDOW_EXPIRED',
            message: 'Connection window expired. This room is no longer accepting new receivers.',
          });
        }

        const receiver = {
          id: 'rcv_' + randomToken(6),
          token: randomToken(16),
          name: deviceName,
          network,
          joinedAt: new Date().toISOString(),
        };
        room.receivers.push(receiver);

        return sendJson(res, 200, {
          receiverId: receiver.id,
          receiverToken: receiver.token,
          room: sanitizeRoomForPeer(room, false),
        });
      }

      // Room-scoped routes: /api/rooms/:id/...
      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(.*))?$/);
      if (roomMatch) {
        const roomId = roomMatch[1];
        const subPath = roomMatch[2] || '';
        const room = rooms.get(roomId);

        if (!room || room.closed) {
          return sendJson(res, 404, { error: 'ROOM_NOT_FOUND', message: 'Room does not exist' });
        }

        // GET /api/rooms/:id/state
        if (method === 'GET' && subPath === 'state') {
          const auth = requireParticipant(req, room, urlObj.searchParams.get('token'));
          if (!auth) return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Unauthorized room access' });
          return sendJson(res, 200, {
            role: auth.role,
            room: sanitizeRoomForPeer(room, auth.role === 'host'),
          });
        }

        // POST /api/rooms/:id/items — Single sender creates text/file item metadata
        if (method === 'POST' && subPath === 'items') {
          if (!requireHost(req, room)) {
            return sendJson(res, 403, { error: 'HOST_ONLY', message: 'Only the single room sender can share files or text.' });
          }
          const body = await readJsonBody(req);
          const kind = ['text', 'image', 'video', 'document'].includes(body.kind) ? body.kind : 'document';
          const name = String(body.name || 'Untitled').trim().slice(0, 128);
          const textContent = kind === 'text' ? String(body.textContent || '') : undefined;
          const simulated = Boolean(body.simulated);
          const size = kind === 'text'
            ? Buffer.byteLength(textContent || '', 'utf8')
            : Number(body.size);

          if (!Number.isFinite(size) || size < 0) {
            return sendJson(res, 400, { error: 'INVALID_SIZE', message: 'Invalid item size.' });
          }

          const currentBytes = getRoomUsedBytes(room);
          if (currentBytes + size > ONE_TB_BYTES) {
            return sendJson(res, 413, {
              error: 'QUOTA_EXCEEDED',
              message: 'Exceeds the 1 TB (1,024 GB) session transfer limit.',
              usedBytes: currentBytes,
              maxBytes: ONE_TB_BYTES,
            });
          }

          const itemId = 'itm_' + randomToken(6);
          const isImmediatelyReady = kind === 'text' || simulated || size === 0;
          const item = {
            id: itemId,
            kind,
            name: name || 'Untitled',
            size,
            mime: String(body.mime || (kind === 'text' ? 'text/plain' : 'application/octet-stream')),
            ...(kind === 'text' ? { textContent } : {}),
            simulated,
            filePath: null,
            uploadedBytes: isImmediatelyReady ? size : 0,
            ready: isImmediatelyReady,
            addedAt: new Date().toISOString(),
          };
          room.items.unshift(item);
          return sendJson(res, 201, { item: sanitizeItem(item), usedBytes: getRoomUsedBytes(room), maxBytes: ONE_TB_BYTES });
        }

        // POST /api/rooms/:id/items/:itemId/chunk — Stream raw binary chunk to disk
        const chunkMatch = subPath.match(/^items\/([^/]+)\/chunk$/);
        if (method === 'POST' && chunkMatch) {
          if (!requireHost(req, room)) {
            return sendJson(res, 403, { error: 'HOST_ONLY', message: 'Only the sender can upload file chunks.' });
          }
          const itemId = chunkMatch[1];
          const item = room.items.find((i) => i.id === itemId);
          if (!item || item.kind === 'text' || item.simulated) {
            return sendJson(res, 404, { error: 'ITEM_NOT_FOUND', message: 'Uploadable file item not found.' });
          }

          const roomDir = getRoomUploadDir(room.id);
          fs.mkdirSync(roomDir, { recursive: true });
          const filePath = path.join(roomDir, item.id);
          item.filePath = filePath;

          let chunkBytes = 0;
          await new Promise((resolve, reject) => {
            const ws = fs.createWriteStream(filePath, { flags: 'a' });
            let settled = false;
            const fail = (err) => {
              if (settled) return;
              settled = true;
              ws.destroy();
              reject(err);
            };
            req.on('data', (buf) => {
              chunkBytes += buf.length;
              if (chunkBytes > MAX_CHUNK_BYTES) {
                fail(Object.assign(new Error('Chunk exceeds 8 MB limit'), { statusCode: 413 }));
                req.destroy();
                return;
              }
              if (!ws.write(buf)) {
                req.pause();
                ws.once('drain', () => req.resume());
              }
            });
            req.on('end', () => ws.end());
            req.on('error', fail);
            ws.on('error', fail);
            ws.on('finish', () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            });
          });

          item.uploadedBytes += chunkBytes;
          const isFinal = req.headers['x-chunk-final'] === 'true' || item.uploadedBytes >= item.size;
          if (isFinal) {
            item.ready = true;
          }
          return sendJson(res, 200, {
            itemId: item.id,
            uploadedBytes: item.uploadedBytes,
            size: item.size,
            ready: item.ready,
          });
        }

        // GET /api/rooms/:id/items/:itemId/download — Stream real binary file (supports Range for video playback)
        const dlMatch = subPath.match(/^items\/([^/]+)\/download$/);
        if (method === 'GET' && dlMatch) {
          const auth = requireParticipant(req, room, urlObj.searchParams.get('token'));
          if (!auth) return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Unauthorized download.' });

          const itemId = dlMatch[1];
          const item = room.items.find((i) => i.id === itemId);
          if (!item || !item.filePath || !fs.existsSync(item.filePath)) {
            return sendJson(res, 404, { error: 'FILE_NOT_READY', message: 'File data is not available yet.' });
          }

          const stat = fs.statSync(item.filePath);
          const totalSize = stat.size;
          const forceDownload = urlObj.searchParams.get('download') === '1';
          const disposition = forceDownload
            ? `attachment; filename="${safeFileName(item.name)}"`
            : `inline; filename="${safeFileName(item.name)}"`;
          const rangeHeader = req.headers.range;

          if (rangeHeader && !forceDownload) {
            const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
            if (match) {
              const start = match[1] ? parseInt(match[1], 10) : 0;
              const end = match[2] ? Math.min(parseInt(match[2], 10), totalSize - 1) : totalSize - 1;
              if (start >= totalSize || start > end) {
                res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
                res.end();
                return;
              }
              res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${totalSize}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': end - start + 1,
                'Content-Type': item.mime || 'application/octet-stream',
                'Content-Disposition': disposition,
                'Cache-Control': 'no-store',
              });
              fs.createReadStream(item.filePath, { start, end }).pipe(res);
              return;
            }
          }

          res.writeHead(200, {
            'Content-Type': item.mime || 'application/octet-stream',
            'Content-Length': totalSize,
            'Accept-Ranges': 'bytes',
            'Content-Disposition': disposition,
            'Cache-Control': 'no-store',
          });
          fs.createReadStream(item.filePath).pipe(res);
          return;
        }

        // DELETE /api/rooms/:id/items/:itemId
        const itemDelMatch = subPath.match(/^items\/([^/]+)$/);
        if (method === 'DELETE' && itemDelMatch) {
          if (!requireHost(req, room)) {
            return sendJson(res, 403, { error: 'HOST_ONLY', message: 'Only the sender can remove items.' });
          }
          const itemId = itemDelMatch[1];
          const target = room.items.find((i) => i.id === itemId);
          if (!target) {
            return sendJson(res, 404, { error: 'ITEM_NOT_FOUND', message: 'Item not found.' });
          }
          if (target.filePath) removePathSafe(target.filePath);
          room.items = room.items.filter((i) => i.id !== itemId);
          return sendJson(res, 200, { deleted: itemId, usedBytes: getRoomUsedBytes(room) });
        }

        // POST /api/rooms/:id/extend — Host extends join window
        if (method === 'POST' && subPath === 'extend') {
          if (!requireHost(req, room)) {
            return sendJson(res, 403, { error: 'HOST_ONLY', message: 'Only the sender can extend the join window.' });
          }
          const body = await readJsonBody(req);
          const extraSec = Number(body.extraSec || 300);
          if (!Number.isFinite(extraSec) || extraSec <= 0 || extraSec > 86400) {
            return sendJson(res, 400, { error: 'INVALID_DURATION', message: 'Invalid extension duration.' });
          }
          const base = Math.max(Date.now(), room.expiresAt);
          room.expiresAt = base + extraSec * 1000;
          room.durationSec = Math.max(room.durationSec, Math.ceil((room.expiresAt - Date.now()) / 1000));
          return sendJson(res, 200, { expiresAt: room.expiresAt, durationSec: room.durationSec, joinable: true });
        }

        // DELETE /api/rooms/:id/receivers/:receiverId — Kick or leave
        const rcvMatch = subPath.match(/^receivers\/([^/]+)$/);
        if (method === 'DELETE' && rcvMatch) {
          const targetId = rcvMatch[1];
          const auth = requireParticipant(req, room);
          if (!auth) return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Unauthorized.' });
          if (auth.role !== 'host' && auth.peerId !== targetId) {
            return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Receivers can only disconnect themselves.' });
          }
          room.receivers = room.receivers.filter((r) => r.id !== targetId);
          return sendJson(res, 200, { disconnected: targetId, remainingReceivers: room.receivers.length });
        }

        // POST /api/rooms/:id/signal — WebRTC SDP/ICE signaling relay
        if (method === 'POST' && subPath === 'signal') {
          const auth = requireParticipant(req, room);
          if (!auth) return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Unauthorized.' });
          const body = await readJsonBody(req);
          const to = String(body.to || '').trim();
          if (!to || !body.payload) {
            return sendJson(res, 400, { error: 'INVALID_SIGNAL', message: 'Missing recipient or payload.' });
          }
          const sig = {
            id: 'sig_' + randomToken(6),
            from: auth.peerId,
            to,
            payload: body.payload,
            createdAt: Date.now(),
          };
          room.signals.push(sig);
          return sendJson(res, 201, { signalId: sig.id });
        }

        // GET /api/rooms/:id/signals — Drain pending WebRTC signals for caller
        if (method === 'GET' && subPath === 'signals') {
          const auth = requireParticipant(req, room);
          if (!auth) return sendJson(res, 403, { error: 'FORBIDDEN', message: 'Unauthorized.' });
          const mine = room.signals.filter((s) => s.to === auth.peerId);
          room.signals = room.signals.filter((s) => s.to !== auth.peerId);
          return sendJson(res, 200, { signals: mine });
        }

        // DELETE /api/rooms/:id — Host closes room & wipes temp files
        if (method === 'DELETE' && subPath === '') {
          if (!requireHost(req, room)) {
            return sendJson(res, 403, { error: 'HOST_ONLY', message: 'Only the sender can close the room.' });
          }
          room.closed = true;
          removePathSafe(getRoomUploadDir(room.id));
          rooms.delete(room.id);
          return sendJson(res, 200, { closed: true, roomId: room.id });
        }
      }

      return sendJson(res, 404, { error: 'NOT_FOUND', message: 'Endpoint not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, {
        error: 'SERVER_ERROR',
        message: err.message || 'Internal server error',
      });
    }
  });

  return { server, rooms };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createBeamVaultServer();
  server.listen(port, () => {
    console.log(`BeamVault open-source server running at http://localhost:${port}`);
  });
}

module.exports = { createBeamVaultServer, ONE_TB_BYTES };
