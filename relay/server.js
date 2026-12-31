import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const BLOBS_DIR = path.join(DATA_DIR, 'blobs');
const STATE_FILE = path.join(DATA_DIR, 'relay_state.json');

const INVITE_TTL_MS = 15 * 60 * 1000;
const ENVELOPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BLOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENVELOPES_PER_DEVICE = 500;
const MAX_BLOB_BYTES = 20 * 1024 * 1024; // 20 MB encrypted blob ceiling

fs.mkdirSync(BLOBS_DIR, { recursive: true });

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const convIdFor = (a, b) => `conv_${sha256([a, b].sort().join(':')).slice(0, 24)}`;
const safeBlobId = (raw) => (/^[A-Za-z0-9_-]{8,80}$/.test(String(raw || '')) ? String(raw) : null);

function blobFilePath(blobId) {
  const safe = safeBlobId(blobId);
  if (!safe) return null;
  const resolved = path.resolve(BLOBS_DIR, `${safe}.bin`);
  if (!resolved.startsWith(BLOBS_DIR + path.sep)) return null;
  return resolved;
}

function generateInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// Persistent zero-knowledge relay store (ciphertext + public routing metadata only)
const devices = new Map(); // deviceId -> { deviceId, tokenHash, publicKeys, lastSeenAt }
const invites = new Map(); // codeHash -> { inviteId, creatorDeviceId, expiresAt }
const pairings = new Map(); // deviceId -> Map<peerId, { conversationId, pairedAt }>
const pendingEnvelopes = new Map(); // recipientDeviceId -> EncryptedEnvelope[]
const blobs = new Map(); // blobId -> { blobId, senderDeviceId, recipientDeviceId, sizeBytes, expiresAt }
const sockets = new Map(); // deviceId -> WebSocket

let saveTimer = null;

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    for (const d of raw.devices || []) devices.set(d.deviceId, d);
    for (const [owner, list] of raw.pairings || []) {
      pairings.set(owner, new Map(list));
    }
    for (const [rec, list] of raw.pendingEnvelopes || []) {
      pendingEnvelopes.set(rec, list);
    }
    for (const b of raw.blobs || []) blobs.set(b.blobId, b);
  } catch (err) {
    console.warn('Could not load relay state:', err?.message || err);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const snapshot = {
        devices: Array.from(devices.values()),
        pairings: Array.from(pairings.entries()).map(([k, m]) => [k, Array.from(m.entries())]),
        pendingEnvelopes: Array.from(pendingEnvelopes.entries()),
        blobs: Array.from(blobs.values()),
      };
      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch (err) {
      console.warn('Could not persist relay state:', err?.message || err);
    }
  }, 400);
}

loadState();

function ensurePeerMap(deviceId) {
  if (!pairings.has(deviceId)) pairings.set(deviceId, new Map());
  return pairings.get(deviceId);
}

function isPaired(a, b) {
  return Boolean(pairings.get(a)?.has(b));
}

function sendWs(deviceId, payload) {
  const ws = sockets.get(deviceId);
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    sockets.delete(deviceId);
    try {
      ws.terminate();
    } catch {}
    return false;
  }
}

function peerPayload(peerId, pairMeta) {
  const d = devices.get(peerId);
  if (!d) return null;
  return {
    deviceId: peerId,
    publicKeys: d.publicKeys,
    pairedAt: pairMeta.pairedAt,
    online: sockets.has(peerId),
    lastSeenAt: d.lastSeenAt ?? null,
  };
}

function storeEnvelope(env) {
  const list = pendingEnvelopes.get(env.recipientDeviceId) || [];
  if (list.some((e) => e.id === env.id)) return;
  if (list.length >= MAX_ENVELOPES_PER_DEVICE) list.shift();
  list.push(env);
  pendingEnvelopes.set(env.recipientDeviceId, list);
  scheduleSave();
}

function removeBlobFile(blobId) {
  const fp = blobFilePath(blobId);
  if (fp) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
  }
}

function sweepExpired() {
  const now = Date.now();
  let changed = false;
  for (const [k, v] of invites.entries()) {
    if (v.expiresAt <= now) invites.delete(k);
  }
  for (const [devId, list] of pendingEnvelopes.entries()) {
    const kept = list.filter((e) => (e.expiresAt || now + 1) > now);
    if (kept.length !== list.length) {
      changed = true;
      if (kept.length === 0) pendingEnvelopes.delete(devId);
      else pendingEnvelopes.set(devId, kept);
    }
  }
  for (const [id, meta] of blobs.entries()) {
    if ((meta.expiresAt || now + 1) <= now) {
      removeBlobFile(id);
      blobs.delete(id);
      changed = true;
    }
  }
  if (changed) scheduleSave();
}
setInterval(sweepExpired, 60_000).unref();

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Missing bearer token' });
  const hash = sha256(token);
  const b = Buffer.from(hash, 'hex');
  for (const dev of devices.values()) {
    const a = Buffer.from(dev.tokenHash, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req.device = dev;
      return next();
    }
  }
  return res.status(401).json({ error: 'Invalid token' });
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Recipient-Id, X-Blob-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'cove-relay', serverTime: Date.now() });
});

app.post('/api/devices/register', (req, res) => {
  const { deviceId, publicKeys } = req.body || {};
  if (
    typeof deviceId !== 'string' ||
    deviceId.length < 4 ||
    !publicKeys?.ecdhPublicJwk ||
    !publicKeys?.ecdsaPublicJwk
  ) {
    return res.status(400).json({ error: 'Invalid device registration payload' });
  }
  const existing = devices.get(deviceId);
  if (existing) {
    // Allow re-registration only with the same public identity fingerprint
    const existingFp = existing.publicKeys?.fingerprint;
    const nextFp = publicKeys?.fingerprint;
    if (existingFp && nextFp && existingFp !== nextFp) {
      return res.status(409).json({ error: 'Device ID already bound to a different key' });
    }
  }
  const authToken = crypto.randomBytes(32).toString('base64url');
  devices.set(deviceId, {
    deviceId,
    tokenHash: sha256(authToken),
    publicKeys,
    lastSeenAt: Date.now(),
  });
  scheduleSave();
  res.json({ deviceId, authToken, serverTime: Date.now() });
});

app.post('/api/pairing/invite', authMiddleware, (req, res) => {
  const code = generateInviteCode();
  const inviteId = `inv_${crypto.randomBytes(6).toString('hex')}`;
  const expiresAt = Date.now() + INVITE_TTL_MS;
  invites.set(sha256(code), { inviteId, creatorDeviceId: req.device.deviceId, expiresAt });
  res.json({ code, inviteId, expiresAt });
});

app.post('/api/pairing/accept', authMiddleware, (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  const hash = sha256(code);
  const invite = invites.get(hash);
  if (!invite || invite.expiresAt <= Date.now()) {
    invites.delete(hash);
    return res.status(404).json({ error: 'Invalid or expired pairing code' });
  }
  if (invite.creatorDeviceId === req.device.deviceId) {
    return res.status(400).json({ error: 'Cannot pair a device with itself' });
  }
  const creatorDev = devices.get(invite.creatorDeviceId);
  if (!creatorDev) {
    invites.delete(hash);
    return res.status(404).json({ error: 'Inviting device no longer registered' });
  }
  invites.delete(hash);

  const now = Date.now();
  const convId = convIdFor(invite.creatorDeviceId, req.device.deviceId);
  ensurePeerMap(invite.creatorDeviceId).set(req.device.deviceId, { conversationId: convId, pairedAt: now });
  ensurePeerMap(req.device.deviceId).set(invite.creatorDeviceId, { conversationId: convId, pairedAt: now });
  scheduleSave();

  const peerForCreator = peerPayload(req.device.deviceId, { pairedAt: now });
  const peerForAcceptor = peerPayload(invite.creatorDeviceId, { pairedAt: now });
  if (peerForCreator) {
    sendWs(invite.creatorDeviceId, { type: 'peer:paired', peer: peerForCreator, conversationId: convId });
  }
  res.json({ peer: peerForAcceptor, conversationId: convId });
});

app.get('/api/peers', authMiddleware, (req, res) => {
  const peers = [];
  const map = pairings.get(req.device.deviceId);
  if (map) {
    for (const [peerId, meta] of map.entries()) {
      const p = peerPayload(peerId, meta);
      if (p) peers.push(p);
    }
  }
  res.json({ peers });
});

app.post('/api/pairing/revoke', authMiddleware, (req, res) => {
  const peerDeviceId = String(req.body?.peerDeviceId || '');
  pairings.get(req.device.deviceId)?.delete(peerDeviceId);
  pairings.get(peerDeviceId)?.delete(req.device.deviceId);
  scheduleSave();
  sendWs(peerDeviceId, { type: 'peer:revoked', deviceId: req.device.deviceId });
  res.json({ ok: true });
});

app.get('/api/envelopes', authMiddleware, (req, res) => {
  res.json({ envelopes: pendingEnvelopes.get(req.device.deviceId) || [] });
});

app.post('/api/envelopes', authMiddleware, (req, res) => {
  const env = req.body?.envelope;
  if (!env?.id || !env?.recipientDeviceId || !env?.ciphertext || !env?.iv || !env?.signature) {
    return res.status(400).json({ error: 'Invalid envelope' });
  }
  if (!isPaired(req.device.deviceId, env.recipientDeviceId)) {
    return res.status(403).json({ error: 'Recipient not paired' });
  }
  const stored = {
    ...env,
    senderDeviceId: req.device.deviceId,
    expiresAt: env.expiresAt || Date.now() + ENVELOPE_TTL_MS,
  };
  storeEnvelope(stored);
  const deliveredLive = sendWs(stored.recipientDeviceId, { type: 'envelope:new', envelope: stored });
  res.json({ id: stored.id, stored: true, deliveredLive });
});

app.post('/api/envelopes/ack', authMiddleware, (req, res) => {
  const ids = new Set(Array.isArray(req.body?.envelopeIds) ? req.body.envelopeIds : []);
  const list = pendingEnvelopes.get(req.device.deviceId) || [];
  const remaining = list.filter((e) => !ids.has(e.id));
  if (remaining.length === 0) pendingEnvelopes.delete(req.device.deviceId);
  else pendingEnvelopes.set(req.device.deviceId, remaining);
  scheduleSave();
  res.json({ ok: true, remaining: remaining.length });
});

// --- Encrypted Media Blob Transfer (ciphertext only, zero-knowledge, delete on ACK/TTL) ---

app.put(
  '/api/media/:blobId',
  authMiddleware,
  express.raw({ type: 'application/octet-stream', limit: MAX_BLOB_BYTES }),
  (req, res) => {
    const blobId = safeBlobId(req.params.blobId);
    const recipientDeviceId = String(req.headers['x-recipient-id'] || '');
    if (!blobId) return res.status(400).json({ error: 'Invalid blobId' });
    if (!recipientDeviceId || !isPaired(req.device.deviceId, recipientDeviceId)) {
      return res.status(403).json({ error: 'Recipient not paired' });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Empty encrypted blob' });
    }
    const fp = blobFilePath(blobId);
    if (!fp) return res.status(400).json({ error: 'Invalid blob path' });
    fs.writeFileSync(fp, req.body);
    blobs.set(blobId, {
      blobId,
      senderDeviceId: req.device.deviceId,
      recipientDeviceId,
      sizeBytes: req.body.length,
      expiresAt: Date.now() + BLOB_TTL_MS,
    });
    scheduleSave();
    res.json({ blobId, sizeBytes: req.body.length, stored: true });
  },
);

app.get('/api/media/:blobId', authMiddleware, (req, res) => {
  const blobId = safeBlobId(req.params.blobId);
  if (!blobId) return res.status(400).json({ error: 'Invalid blobId' });
  const meta = blobs.get(blobId);
  if (!meta) return res.status(404).json({ error: 'Blob not found or already deleted' });
  if (meta.recipientDeviceId !== req.device.deviceId && meta.senderDeviceId !== req.device.deviceId) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const fp = blobFilePath(blobId);
  if (!fp || !fs.existsSync(fp)) {
    blobs.delete(blobId);
    scheduleSave();
    return res.status(404).json({ error: 'Blob missing on disk' });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(meta.sizeBytes));
  fs.createReadStream(fp).pipe(res);
});

app.delete('/api/media/:blobId', authMiddleware, (req, res) => {
  const blobId = safeBlobId(req.params.blobId);
  if (!blobId) return res.status(400).json({ error: 'Invalid blobId' });
  const meta = blobs.get(blobId);
  if (!meta) return res.json({ ok: true });
  if (meta.recipientDeviceId !== req.device.deviceId && meta.senderDeviceId !== req.device.deviceId) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  removeBlobFile(blobId);
  blobs.delete(blobId);
  scheduleSave();
  res.json({ ok: true });
});

const DEFAULT_TURN_URLS =
  'turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:80?transport=tcp,turn:global.relay.metered.ca:443,turns:global.relay.metered.ca:443?transport=tcp';

app.get('/api/ice-servers', authMiddleware, (_req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  let hasTurn = false;
  if (process.env.TURN_URL && process.env.TURN_SECRET) {
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const username = `${expiry}:cove`;
    const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
    iceServers.push({ urls: process.env.TURN_URL, username, credential });
    hasTurn = true;
  } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    const rawUrls = process.env.TURN_URLS || DEFAULT_TURN_URLS;
    iceServers.push({
      urls: rawUrls.split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME.trim(),
      credential: process.env.TURN_CREDENTIAL.trim(),
    });
    hasTurn = true;
  }
  res.json({ iceServers, hasTurn });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws) => {
  let authedDeviceId = null;
  const authTimeout = setTimeout(() => {
    if (!authedDeviceId) {
      try {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Authentication timeout' }));
        ws.close();
      } catch {}
    }
  }, 10_000);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
      } catch {}
      return;
    }

    if (msg.type === 'auth') {
      const dev = devices.get(String(msg.deviceId || ''));
      const hash = sha256(String(msg.token || ''));
      const ok =
        dev &&
        crypto.timingSafeEqual(Buffer.from(dev.tokenHash, 'hex'), Buffer.from(hash, 'hex'));
      if (!ok) {
        try {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid credentials' }));
          ws.close();
        } catch {}
        return;
      }
      clearTimeout(authTimeout);
      authedDeviceId = dev.deviceId;
      dev.lastSeenAt = Date.now();
      sockets.set(authedDeviceId, ws);

      const peerOnline = {};
      const myPeers = pairings.get(authedDeviceId);
      if (myPeers) {
        for (const peerId of myPeers.keys()) {
          peerOnline[peerId] = sockets.has(peerId);
          sendWs(peerId, { type: 'presence', deviceId: authedDeviceId, online: true, lastSeenAt: null });
        }
      }
      try {
        ws.send(JSON.stringify({ type: 'auth:ok', deviceId: authedDeviceId, serverTime: Date.now(), peerOnline }));
      } catch {}

      for (const env of pendingEnvelopes.get(authedDeviceId) || []) {
        sendWs(authedDeviceId, { type: 'envelope:new', envelope: env });
      }
      return;
    }

    if (!authedDeviceId) {
      try {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Not authenticated' }));
      } catch {}
      return;
    }

    if (msg.type === 'envelope:send' && msg.envelope) {
      const env = msg.envelope;
      if (!env.id || !env.recipientDeviceId || !env.ciphertext || !env.iv || !env.signature) {
        try {
          ws.send(JSON.stringify({ type: 'envelope:error', id: String(env.id || ''), error: 'Invalid envelope' }));
        } catch {}
        return;
      }
      if (!isPaired(authedDeviceId, env.recipientDeviceId)) {
        try {
          ws.send(JSON.stringify({ type: 'envelope:error', id: String(env.id || ''), error: 'Recipient not paired' }));
        } catch {}
        return;
      }
      const stored = { ...env, senderDeviceId: authedDeviceId, expiresAt: env.expiresAt || Date.now() + ENVELOPE_TTL_MS };
      storeEnvelope(stored);
      const deliveredLive = sendWs(stored.recipientDeviceId, { type: 'envelope:new', envelope: stored });
      try {
        ws.send(JSON.stringify({ type: 'envelope:sent', id: stored.id, stored: true, deliveredLive }));
      } catch {}
      return;
    }

    if (msg.type === 'envelope:ack' && Array.isArray(msg.envelopeIds)) {
      const ids = new Set(msg.envelopeIds);
      const remaining = (pendingEnvelopes.get(authedDeviceId) || []).filter((e) => !ids.has(e.id));
      if (remaining.length === 0) pendingEnvelopes.delete(authedDeviceId);
      else pendingEnvelopes.set(authedDeviceId, remaining);
      scheduleSave();
      return;
    }

    if (msg.type === 'typing' && isPaired(authedDeviceId, msg.toDeviceId)) {
      sendWs(msg.toDeviceId, {
        type: 'typing',
        fromDeviceId: authedDeviceId,
        conversationId: msg.conversationId,
        isTyping: Boolean(msg.isTyping),
      });
      return;
    }

    if (msg.type === 'signal' && msg.signal && isPaired(authedDeviceId, msg.toDeviceId)) {
      sendWs(msg.toDeviceId, {
        type: 'signal',
        fromDeviceId: authedDeviceId,
        signal: msg.signal,
      });
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimeout);
    if (authedDeviceId && sockets.get(authedDeviceId) === ws) {
      sockets.delete(authedDeviceId);
      const dev = devices.get(authedDeviceId);
      const lastSeenAt = Date.now();
      if (dev) dev.lastSeenAt = lastSeenAt;
      const myPeers = pairings.get(authedDeviceId);
      if (myPeers) {
        for (const peerId of myPeers.keys()) {
          sendWs(peerId, { type: 'presence', deviceId: authedDeviceId, online: false, lastSeenAt });
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`cove-relay listening on :${PORT}`);
});
