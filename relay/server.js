import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 3000);
const INVITE_TTL_MS = 15 * 60 * 1000;
const ENVELOPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENVELOPES_PER_DEVICE = 500;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const convIdFor = (a, b) => `conv_${sha256([a, b].sort().join(':')).slice(0, 24)}`;

function generateInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// In-memory zero-knowledge relay store (ciphertext + public routing metadata only)
const devices = new Map(); // deviceId -> { deviceId, tokenHash, publicKeys, lastSeenAt }
const invites = new Map(); // codeHash -> { inviteId, creatorDeviceId, expiresAt }
const pairings = new Map(); // deviceId -> Map<peerId, { conversationId, pairedAt }>
const pendingEnvelopes = new Map(); // recipientDeviceId -> EncryptedEnvelope[]
const sockets = new Map(); // deviceId -> WebSocket

function getPeerMap(deviceId) {
  if (!pairings.has(deviceId)) pairings.set(deviceId, new Map());
  return pairings.get(deviceId);
}

function sendWs(deviceId, payload) {
  const ws = sockets.get(deviceId);
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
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
}

function sweepExpired() {
  const now = Date.now();
  for (const [k, v] of invites.entries()) {
    if (v.expiresAt <= now) invites.delete(k);
  }
  for (const [devId, list] of pendingEnvelopes.entries()) {
    const kept = list.filter((e) => (e.expiresAt || now + 1) > now);
    if (kept.length === 0) pendingEnvelopes.delete(devId);
    else pendingEnvelopes.set(devId, kept);
  }
}
setInterval(sweepExpired, 60_000).unref();

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Missing bearer token' });
  const hash = sha256(token);
  for (const dev of devices.values()) {
    const a = Buffer.from(dev.tokenHash, 'hex');
    const b = Buffer.from(hash, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req.device = dev;
      return next();
    }
  }
  return res.status(401).json({ error: 'Invalid token' });
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '512kb' }));

app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (_req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'cove-relay', serverTime: Date.now() });
});

app.post('/api/devices/register', (req, res) => {
  const { deviceId, publicKeys } = req.body || {};
  if (typeof deviceId !== 'string' || deviceId.length < 4 || !publicKeys?.ecdhPublicJwk || !publicKeys?.ecdsaPublicJwk) {
    return res.status(400).json({ error: 'Invalid device registration payload' });
  }
  const authToken = crypto.randomBytes(32).toString('base64url');
  devices.set(deviceId, {
    deviceId,
    tokenHash: sha256(authToken),
    publicKeys,
    lastSeenAt: Date.now(),
  });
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
  invites.delete(hash);

  const now = Date.now();
  const convId = convIdFor(invite.creatorDeviceId, req.device.deviceId);
  getPeerMap(invite.creatorDeviceId).set(req.device.deviceId, { conversationId: convId, pairedAt: now });
  getPeerMap(req.device.deviceId).set(invite.creatorDeviceId, { conversationId: convId, pairedAt: now });

  const peerForCreator = peerPayload(req.device.deviceId, { pairedAt: now });
  const peerForAcceptor = peerPayload(invite.creatorDeviceId, { pairedAt: now });
  if (peerForCreator) {
    sendWs(invite.creatorDeviceId, { type: 'peer:paired', peer: peerForCreator, conversationId: convId });
  }
  res.json({ peer: peerForAcceptor, conversationId: convId });
});

app.get('/api/peers', authMiddleware, (req, res) => {
  const peers = [];
  for (const [peerId, meta] of getPeerMap(req.device.deviceId).entries()) {
    const p = peerPayload(peerId, meta);
    if (p) peers.push(p);
  }
  res.json({ peers });
});

app.post('/api/pairing/revoke', authMiddleware, (req, res) => {
  const peerDeviceId = String(req.body?.peerDeviceId || '');
  getPeerMap(req.device.deviceId).delete(peerDeviceId);
  getPeerMap(peerDeviceId).delete(req.device.deviceId);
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
  if (!getPeerMap(req.device.deviceId).has(env.recipientDeviceId)) {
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
  res.json({ ok: true, remaining: remaining.length });
});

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
  }
  res.json({ iceServers, hasTurn });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws) => {
  let authedDeviceId = null;
  const authTimeout = setTimeout(() => {
    if (!authedDeviceId) {
      ws.send(JSON.stringify({ type: 'auth:error', error: 'Authentication timeout' }));
      ws.close();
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
      ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
      return;
    }

    if (msg.type === 'auth') {
      const dev = devices.get(String(msg.deviceId || ''));
      const hash = sha256(String(msg.token || ''));
      const ok =
        dev &&
        crypto.timingSafeEqual(Buffer.from(dev.tokenHash, 'hex'), Buffer.from(hash, 'hex'));
      if (!ok) {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid credentials' }));
        ws.close();
        return;
      }
      clearTimeout(authTimeout);
      authedDeviceId = dev.deviceId;
      dev.lastSeenAt = Date.now();
      sockets.set(authedDeviceId, ws);

      const peerOnline = {};
      for (const peerId of getPeerMap(authedDeviceId).keys()) {
        peerOnline[peerId] = sockets.has(peerId);
        sendWs(peerId, { type: 'presence', deviceId: authedDeviceId, online: true, lastSeenAt: null });
      }
      ws.send(JSON.stringify({ type: 'auth:ok', deviceId: authedDeviceId, serverTime: Date.now(), peerOnline }));

      for (const env of pendingEnvelopes.get(authedDeviceId) || []) {
        ws.send(JSON.stringify({ type: 'envelope:new', envelope: env }));
      }
      return;
    }

    if (!authedDeviceId) {
      ws.send(JSON.stringify({ type: 'auth:error', error: 'Not authenticated' }));
      return;
    }

    if (msg.type === 'envelope:send' && msg.envelope) {
      const env = msg.envelope;
      if (!getPeerMap(authedDeviceId).has(env.recipientDeviceId)) {
        ws.send(JSON.stringify({ type: 'envelope:error', id: String(env.id || ''), error: 'Recipient not paired' }));
        return;
      }
      const stored = { ...env, senderDeviceId: authedDeviceId, expiresAt: env.expiresAt || Date.now() + ENVELOPE_TTL_MS };
      storeEnvelope(stored);
      const deliveredLive = sendWs(stored.recipientDeviceId, { type: 'envelope:new', envelope: stored });
      ws.send(JSON.stringify({ type: 'envelope:sent', id: stored.id, stored: true, deliveredLive }));
      return;
    }

    if (msg.type === 'envelope:ack' && Array.isArray(msg.envelopeIds)) {
      const ids = new Set(msg.envelopeIds);
      const remaining = (pendingEnvelopes.get(authedDeviceId) || []).filter((e) => !ids.has(e.id));
      if (remaining.length === 0) pendingEnvelopes.delete(authedDeviceId);
      else pendingEnvelopes.set(authedDeviceId, remaining);
      return;
    }

    if (msg.type === 'typing' && getPeerMap(authedDeviceId).has(msg.toDeviceId)) {
      sendWs(msg.toDeviceId, {
        type: 'typing',
        fromDeviceId: authedDeviceId,
        conversationId: msg.conversationId,
        isTyping: Boolean(msg.isTyping),
      });
      return;
    }

    if (msg.type === 'signal' && msg.signal && getPeerMap(authedDeviceId).has(msg.toDeviceId)) {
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
      for (const peerId of getPeerMap(authedDeviceId).keys()) {
        sendWs(peerId, { type: 'presence', deviceId: authedDeviceId, online: false, lastSeenAt });
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`cove-relay listening on :${PORT}`);
});
