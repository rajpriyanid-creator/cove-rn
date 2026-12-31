import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

const DATA_DIR = path.resolve(__dirname, 'data');
const BLOB_DIR = path.resolve(DATA_DIR, 'relay_blobs');
const STATE_FILE = path.resolve(DATA_DIR, 'relay_state.json');

const ENVELOPE_TTL_MS = Number(process.env.ENVELOPE_TTL_MS || 7 * 24 * 60 * 60 * 1000);
const MEDIA_BLOB_TTL_MS = Number(process.env.MEDIA_BLOB_TTL_MS || 3 * 24 * 60 * 60 * 1000);
const INVITE_TTL_MS = 15 * 60 * 1000;
const MAX_BLOB_BYTES = Number(process.env.MAX_BLOB_BYTES || 100 * 1024 * 1024);
const MAX_ENVELOPE_BYTES = 128 * 1024;
const CLEANUP_INTERVAL_MS = 60 * 1000;

const SAFE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SAFE_CODE_RE = /^[A-Z2-9]{6,10}$/;
const SAFE_SHA256_RE = /^[a-f0-9]{64}$/i;

fs.mkdirSync(BLOB_DIR, { recursive: true });

interface PublicKeyBundle {
  ecdhPublicJwk: Record<string, unknown>;
  ecdsaPublicJwk: Record<string, unknown>;
  fingerprint: string;
}

interface DeviceRecord {
  deviceId: string;
  tokenHash: string;
  publicKeys: PublicKeyBundle;
  createdAt: number;
  lastSeenAt: number;
  pairedWith: Record<string, { conversationId: string; pairedAt: number }>;
  revoked: boolean;
}

interface InviteRecord {
  inviteId: string;
  codeHash: string;
  creatorDeviceId: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
}

interface StoredEnvelope {
  id: string;
  conversationId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  ciphertext: string;
  iv: string;
  signature: string;
  sentAt: number;
  expiresAt: number;
  kind: 'msg' | 'receipt' | 'edit' | 'delete' | 'reaction' | 'revoke';
}

interface BlobRecord {
  blobId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  conversationId: string;
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  ciphertextSha256: string;
  completed: boolean;
  createdAt: number;
  expiresAt: number;
}

interface RelayState {
  devices: Record<string, DeviceRecord>;
  invites: Record<string, InviteRecord>;
  envelopes: Record<string, StoredEnvelope>;
  blobs: Record<string, BlobRecord>;
}

function emptyState(): RelayState {
  return { devices: {}, invites: {}, envelopes: {}, blobs: {} };
}

function loadState(): RelayState {
  try {
    if (!fs.existsSync(STATE_FILE)) return emptyState();
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RelayState>;
    return {
      devices: parsed.devices ?? {},
      invites: parsed.invites ?? {},
      envelopes: parsed.envelopes ?? {},
      blobs: parsed.blobs ?? {},
    };
  } catch {
    return emptyState();
  }
}

let state: RelayState = loadState();
let persistTimer: NodeJS.Timeout | null = null;

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch (err) {
      console.error('Failed to persist relay state:', err instanceof Error ? err.message : 'unknown');
    }
  }, 150);
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function generateInviteCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function resolveBlobPath(blobId: string, suffix: string): string | null {
  if (!SAFE_ID_RE.test(blobId)) return null;
  const target = path.resolve(BLOB_DIR, `${blobId}${suffix}`);
  if (!target.startsWith(BLOB_DIR + path.sep)) return null;
  return target;
}

function deleteBlobFiles(blobId: string): void {
  const rec = state.blobs[blobId];
  const fullPath = resolveBlobPath(blobId, '.bin');
  if (fullPath && fs.existsSync(fullPath)) {
    try { fs.unlinkSync(fullPath); } catch { /* ignore */ }
  }
  if (rec) {
    for (let i = 0; i < rec.totalChunks; i++) {
      const chunkPath = resolveBlobPath(blobId, `.part.${i}`);
      if (chunkPath && fs.existsSync(chunkPath)) {
        try { fs.unlinkSync(chunkPath); } catch { /* ignore */ }
      }
    }
  }
}

function cleanupExpired(): void {
  const now = Date.now();
  let changed = false;

  for (const [id, inv] of Object.entries(state.invites)) {
    if (inv.used || inv.expiresAt <= now) {
      delete state.invites[id];
      changed = true;
    }
  }
  for (const [id, env] of Object.entries(state.envelopes)) {
    if (env.expiresAt <= now) {
      delete state.envelopes[id];
      changed = true;
    }
  }
  for (const [id, blob] of Object.entries(state.blobs)) {
    if (blob.expiresAt <= now) {
      deleteBlobFiles(id);
      delete state.blobs[id];
      changed = true;
    }
  }
  if (changed) schedulePersist();
}

const cleanupInterval = setInterval(cleanupExpired, CLEANUP_INTERVAL_MS);
cleanupInterval.unref?.();

// Simple in-memory rate limiter (per IP + bucket)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count += 1;
  return true;
}

const rateSweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (v.resetAt <= now) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000);
rateSweep.unref?.();

function authenticateBearer(req: express.Request): DeviceRecord | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  const deviceId = String(req.headers['x-device-id'] || '').trim();
  if (!SAFE_ID_RE.test(deviceId) || token.length < 16) return null;
  const dev = state.devices[deviceId];
  if (!dev || dev.revoked) return null;
  const candidateHash = sha256Hex(token);
  if (!timingSafeEqualHex(dev.tokenHash, candidateHash)) return null;
  return dev;
}

// Track live WebSocket connections per device
const activeSockets = new Map<string, Set<WebSocket>>();

function isDeviceOnline(deviceId: string): boolean {
  const set = activeSockets.get(deviceId);
  if (!set || set.size === 0) return false;
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) return true;
  }
  return false;
}

function sendToDevice(deviceId: string, payload: unknown): boolean {
  const set = activeSockets.get(deviceId);
  if (!set || set.size === 0) return false;
  const raw = JSON.stringify(payload);
  let delivered = false;
  for (const ws of set) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(raw);
      delivered = true;
    }
  }
  return delivered;
}

function notifyPresence(deviceId: string, online: boolean): void {
  const dev = state.devices[deviceId];
  if (!dev) return;
  const lastSeenAt = online ? null : dev.lastSeenAt;
  for (const peerId of Object.keys(dev.pairedWith)) {
    sendToDevice(peerId, { type: 'presence', deviceId, online, lastSeenAt });
  }
}

function isValidJwk(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && typeof (val as { kty?: unknown }).kty === 'string');
}

function isValidEnvelope(val: unknown): val is StoredEnvelope {
  if (!val || typeof val !== 'object') return false;
  const e = val as Record<string, unknown>;
  if (typeof e.id !== 'string' || !SAFE_ID_RE.test(e.id)) return false;
  if (typeof e.conversationId !== 'string' || !SAFE_ID_RE.test(e.conversationId)) return false;
  if (typeof e.senderDeviceId !== 'string' || !SAFE_ID_RE.test(e.senderDeviceId)) return false;
  if (typeof e.recipientDeviceId !== 'string' || !SAFE_ID_RE.test(e.recipientDeviceId)) return false;
  if (typeof e.ciphertext !== 'string' || e.ciphertext.length > MAX_ENVELOPE_BYTES) return false;
  if (typeof e.iv !== 'string' || e.iv.length < 8 || e.iv.length > 64) return false;
  if (typeof e.signature !== 'string' || e.signature.length < 16 || e.signature.length > 512) return false;
  if (typeof e.sentAt !== 'number' || !Number.isFinite(e.sentAt)) return false;
  const validKinds = ['msg', 'receipt', 'edit', 'delete', 'reaction', 'revoke'];
  if (typeof e.kind !== 'string' || !validKinds.includes(e.kind)) return false;
  return true;
}

function buildIceServers(): { iceServers: Array<Record<string, unknown>>; hasTurn: boolean } {
  const iceServers: Array<Record<string, unknown>> = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];
  let hasTurn = false;
  const turnUrl = process.env.TURN_URL?.trim();
  const turnSecret = process.env.TURN_SECRET?.trim();
  const turnUser = process.env.TURN_USERNAME?.trim();
  const turnCred = process.env.TURN_CREDENTIAL?.trim();

  if (turnUrl && turnSecret) {
    // Short-lived coturn REST API credentials (1 hour TTL)
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const username = `${expiry}:cove`;
    const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
    iceServers.push({ urls: [turnUrl], username, credential });
    hasTurn = true;
  } else if (turnUrl && turnUser && turnCred) {
    iceServers.push({ urls: [turnUrl], username: turnUser, credential: turnCred });
    hasTurn = true;
  }
  return { iceServers, hasTurn };
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use('/api', express.json({ limit: '512kb' }));

  // Public health check (zero private info)
  app.get('/api/health', (_req, res) => {
    cleanupExpired();
    res.json({
      ok: true,
      serverTime: Date.now(),
      relayMode: 'zero-knowledge-ephemeral',
      queuedEnvelopes: Object.keys(state.envelopes).length,
      temporaryBlobs: Object.keys(state.blobs).length,
    });
  });

  // Device registration (public keys only)
  app.post('/api/devices/register', (req, res) => {
    const ip = req.ip || 'unknown';
    if (!checkRateLimit(`reg:${ip}`, 25, 60 * 1000)) {
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    const { deviceId, publicKeys } = req.body ?? {};
    if (typeof deviceId !== 'string' || !SAFE_ID_RE.test(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId' });
      return;
    }
    if (
      !publicKeys ||
      !isValidJwk(publicKeys.ecdhPublicJwk) ||
      !isValidJwk(publicKeys.ecdsaPublicJwk) ||
      typeof publicKeys.fingerprint !== 'string' ||
      publicKeys.fingerprint.length < 8 ||
      publicKeys.fingerprint.length > 128
    ) {
      res.status(400).json({ error: 'Invalid publicKeys bundle' });
      return;
    }

    const existing = state.devices[deviceId];
    if (existing && !existing.revoked) {
      // Allow re-auth only if presenting matching current token (prevents device hijacking)
      const authed = authenticateBearer(req);
      if (!authed || authed.deviceId !== deviceId) {
        res.status(409).json({ error: 'Device ID already registered' });
        return;
      }
      res.json({
        deviceId,
        authToken: String(req.headers.authorization).slice(7).trim(),
        serverTime: Date.now(),
      });
      return;
    }

    const authToken = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    state.devices[deviceId] = {
      deviceId,
      tokenHash: sha256Hex(authToken),
      publicKeys: {
        ecdhPublicJwk: publicKeys.ecdhPublicJwk,
        ecdsaPublicJwk: publicKeys.ecdsaPublicJwk,
        fingerprint: publicKeys.fingerprint,
      },
      createdAt: now,
      lastSeenAt: now,
      pairedWith: {},
      revoked: false,
    };
    schedulePersist();

    res.status(201).json({ deviceId, authToken, serverTime: now });
  });

  // Create short-lived pairing invite code
  app.post('/api/pairing/invite', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!checkRateLimit(`inv:${dev.deviceId}`, 15, 60 * 1000)) {
      res.status(429).json({ error: 'Too many invites requested' });
      return;
    }
    cleanupExpired();

    let code = generateInviteCode();
    let codeHash = sha256Hex(code);
    for (let i = 0; i < 5; i++) {
      const collision = Object.values(state.invites).some((x) => !x.used && x.codeHash === codeHash);
      if (!collision) break;
      code = generateInviteCode();
      codeHash = sha256Hex(code);
    }

    const inviteId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + INVITE_TTL_MS;
    state.invites[inviteId] = {
      inviteId,
      codeHash,
      creatorDeviceId: dev.deviceId,
      createdAt: now,
      expiresAt,
      used: false,
    };
    schedulePersist();
    res.status(201).json({ code, inviteId, expiresAt });
  });

  // Accept pairing invite code
  app.post('/api/pairing/accept', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!checkRateLimit(`acc:${dev.deviceId}`, 20, 60 * 1000)) {
      res.status(429).json({ error: 'Too many attempts' });
      return;
    }
    cleanupExpired();

    const rawCode = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!SAFE_CODE_RE.test(rawCode)) {
      res.status(400).json({ error: 'Invalid pairing code format' });
      return;
    }
    const targetHash = sha256Hex(rawCode);
    const invite = Object.values(state.invites).find(
      (i) => !i.used && i.expiresAt > Date.now() && timingSafeEqualHex(i.codeHash, targetHash)
    );
    if (!invite) {
      res.status(404).json({ error: 'Pairing code expired or not found' });
      return;
    }
    if (invite.creatorDeviceId === dev.deviceId) {
      res.status(400).json({ error: 'Cannot pair a device with itself' });
      return;
    }
    const creator = state.devices[invite.creatorDeviceId];
    if (!creator || creator.revoked) {
      res.status(404).json({ error: 'Inviting device is unavailable' });
      return;
    }

    invite.used = true;
    const now = Date.now();
    const sorted = [creator.deviceId, dev.deviceId].sort().join(':');
    const conversationId = sha256Hex(sorted).slice(0, 32);

    creator.pairedWith[dev.deviceId] = { conversationId, pairedAt: now };
    dev.pairedWith[creator.deviceId] = { conversationId, pairedAt: now };
    schedulePersist();

    sendToDevice(creator.deviceId, {
      type: 'peer:paired',
      conversationId,
      peer: {
        deviceId: dev.deviceId,
        publicKeys: dev.publicKeys,
        pairedAt: now,
        online: isDeviceOnline(dev.deviceId),
        lastSeenAt: dev.lastSeenAt,
      },
    });

    res.json({
      conversationId,
      peer: {
        deviceId: creator.deviceId,
        publicKeys: creator.publicKeys,
        pairedAt: now,
        online: isDeviceOnline(creator.deviceId),
        lastSeenAt: creator.lastSeenAt,
      },
    });
  });

  // List paired peers (public keys + routing presence only)
  app.get('/api/peers', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const peers = Object.entries(dev.pairedWith)
      .map(([peerId, meta]) => {
        const peer = state.devices[peerId];
        if (!peer || peer.revoked) return null;
        return {
          deviceId: peer.deviceId,
          publicKeys: peer.publicKeys,
          pairedAt: meta.pairedAt,
          conversationId: meta.conversationId,
          online: isDeviceOnline(peer.deviceId),
          lastSeenAt: peer.lastSeenAt,
        };
      })
      .filter(Boolean);
    res.json({ peers });
  });

  // Unpair / revoke a peer device
  app.post('/api/pairing/revoke', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const peerDeviceId = String(req.body?.peerDeviceId || '').trim();
    if (!SAFE_ID_RE.test(peerDeviceId)) {
      res.status(400).json({ error: 'Invalid peerDeviceId' });
      return;
    }
    delete dev.pairedWith[peerDeviceId];
    const peer = state.devices[peerDeviceId];
    if (peer) {
      delete peer.pairedWith[dev.deviceId];
    }
    // Remove queued envelopes between the pair
    for (const [id, env] of Object.entries(state.envelopes)) {
      const between =
        (env.senderDeviceId === dev.deviceId && env.recipientDeviceId === peerDeviceId) ||
        (env.senderDeviceId === peerDeviceId && env.recipientDeviceId === dev.deviceId);
      if (between) delete state.envelopes[id];
    }
    schedulePersist();
    sendToDevice(peerDeviceId, { type: 'peer:revoked', deviceId: dev.deviceId });
    res.json({ ok: true });
  });

  // Pull queued encrypted envelopes (for offline catch-up)
  app.get('/api/envelopes', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    cleanupExpired();
    const list = Object.values(state.envelopes)
      .filter((e) => e.recipientDeviceId === dev.deviceId && e.expiresAt > Date.now())
      .sort((a, b) => a.sentAt - b.sentAt);
    res.json({ envelopes: list });
  });

  // HTTP fallback to submit an encrypted envelope (useful when WS is reconnecting)
  app.post('/api/envelopes', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!checkRateLimit(`env:${dev.deviceId}`, 120, 60 * 1000)) {
      res.status(429).json({ error: 'Rate limit exceeded' });
      return;
    }
    const env = req.body?.envelope;
    if (!isValidEnvelope(env)) {
      res.status(400).json({ error: 'Invalid envelope' });
      return;
    }
    if (env.senderDeviceId !== dev.deviceId) {
      res.status(403).json({ error: 'Sender mismatch' });
      return;
    }
    if (!dev.pairedWith[env.recipientDeviceId]) {
      res.status(403).json({ error: 'Recipient not paired' });
      return;
    }
    const stored: StoredEnvelope = {
      ...env,
      expiresAt: Math.min(env.expiresAt || Date.now() + ENVELOPE_TTL_MS, Date.now() + ENVELOPE_TTL_MS),
    };
    state.envelopes[stored.id] = stored;
    schedulePersist();
    const deliveredLive = sendToDevice(stored.recipientDeviceId, { type: 'envelope:new', envelope: stored });
    res.status(201).json({ id: stored.id, stored: true, deliveredLive });
  });

  // Acknowledge & delete delivered envelopes immediately
  app.post('/api/envelopes/ack', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const ids = Array.isArray(req.body?.envelopeIds) ? req.body.envelopeIds : [];
    let deleted = 0;
    for (const rawId of ids) {
      const id = String(rawId || '');
      const env = state.envelopes[id];
      if (env && env.recipientDeviceId === dev.deviceId) {
        delete state.envelopes[id];
        deleted += 1;
      }
    }
    if (deleted > 0) schedulePersist();
    res.json({ deleted });
  });

  // Encrypted media blob upload (chunked + resumable + SHA-256 verified)
  app.post('/api/blobs/init', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const {
      blobId,
      conversationId,
      recipientDeviceId,
      totalBytes,
      chunkSize,
      totalChunks,
      ciphertextSha256,
      ttlMs,
    } = req.body ?? {};

    if (
      typeof blobId !== 'string' || !SAFE_ID_RE.test(blobId) ||
      typeof conversationId !== 'string' || !SAFE_ID_RE.test(conversationId) ||
      typeof recipientDeviceId !== 'string' || !SAFE_ID_RE.test(recipientDeviceId) ||
      !SAFE_SHA256_RE.test(String(ciphertextSha256 || ''))
    ) {
      res.status(400).json({ error: 'Invalid blob metadata' });
      return;
    }
    if (!dev.pairedWith[recipientDeviceId]) {
      res.status(403).json({ error: 'Recipient not paired' });
      return;
    }
    if (
      typeof totalBytes !== 'number' || totalBytes <= 0 || totalBytes > MAX_BLOB_BYTES ||
      typeof chunkSize !== 'number' || chunkSize <= 0 || chunkSize > 2 * 1024 * 1024 ||
      typeof totalChunks !== 'number' || totalChunks <= 0 || totalChunks > 2000
    ) {
      res.status(400).json({ error: 'Invalid blob size or chunking parameters' });
      return;
    }

    const existing = state.blobs[blobId];
    if (existing) {
      if (existing.senderDeviceId !== dev.deviceId) {
        res.status(403).json({ error: 'Blob ID owned by another device' });
        return;
      }
      res.json({ meta: existing });
      return;
    }

    const now = Date.now();
    const boundedTtl = Math.min(Math.max(Number(ttlMs || MEDIA_BLOB_TTL_MS), 60_000), MEDIA_BLOB_TTL_MS);
    const meta: BlobRecord = {
      blobId,
      senderDeviceId: dev.deviceId,
      recipientDeviceId,
      conversationId,
      totalBytes,
      chunkSize,
      totalChunks,
      receivedChunks: [],
      ciphertextSha256: ciphertextSha256.toLowerCase(),
      completed: false,
      createdAt: now,
      expiresAt: now + boundedTtl,
    };
    state.blobs[blobId] = meta;
    schedulePersist();
    res.status(201).json({ meta });
  });

  app.get('/api/blobs/:blobId/status', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const meta = state.blobs[req.params.blobId];
    if (!meta || meta.expiresAt <= Date.now()) {
      res.status(404).json({ error: 'Blob not found or expired' });
      return;
    }
    if (meta.senderDeviceId !== dev.deviceId && meta.recipientDeviceId !== dev.deviceId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    res.json({ meta });
  });

  app.put(
    '/api/blobs/:blobId/chunk/:index',
    express.raw({ type: 'application/octet-stream', limit: '2mb' }),
    (req, res) => {
      const dev = authenticateBearer(req);
      if (!dev) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const meta = state.blobs[req.params.blobId];
      if (!meta || meta.expiresAt <= Date.now()) {
        res.status(404).json({ error: 'Blob not found or expired' });
        return;
      }
      if (meta.senderDeviceId !== dev.deviceId) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      const index = Number(req.params.index);
      if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
        res.status(400).json({ error: 'Invalid chunk index' });
        return;
      }
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        res.status(400).json({ error: 'Empty chunk payload' });
        return;
      }
      const chunkPath = resolveBlobPath(meta.blobId, `.part.${index}`);
      if (!chunkPath) {
        res.status(400).json({ error: 'Invalid blob path' });
        return;
      }
      fs.writeFileSync(chunkPath, buf);
      if (!meta.receivedChunks.includes(index)) {
        meta.receivedChunks.push(index);
        meta.receivedChunks.sort((a, b) => a - b);
        schedulePersist();
      }
      res.json({ index, receivedCount: meta.receivedChunks.length, totalChunks: meta.totalChunks });
    }
  );

  app.post('/api/blobs/:blobId/complete', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const meta = state.blobs[req.params.blobId];
    if (!meta || meta.expiresAt <= Date.now()) {
      res.status(404).json({ error: 'Blob not found or expired' });
      return;
    }
    if (meta.senderDeviceId !== dev.deviceId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    if (meta.completed) {
      res.json({ meta });
      return;
    }
    if (meta.receivedChunks.length !== meta.totalChunks) {
      res.status(400).json({
        error: `Missing chunks: received ${meta.receivedChunks.length}/${meta.totalChunks}`,
      });
      return;
    }
    const finalPath = resolveBlobPath(meta.blobId, '.bin');
    if (!finalPath) {
      res.status(400).json({ error: 'Invalid path' });
      return;
    }
    const hash = crypto.createHash('sha256');
    const outFd = fs.openSync(finalPath, 'w');
    let written = 0;
    try {
      for (let i = 0; i < meta.totalChunks; i++) {
        const partPath = resolveBlobPath(meta.blobId, `.part.${i}`);
        if (!partPath || !fs.existsSync(partPath)) {
          throw new Error(`Missing chunk file ${i}`);
        }
        const chunkBuf = fs.readFileSync(partPath);
        hash.update(chunkBuf);
        fs.writeSync(outFd, chunkBuf);
        written += chunkBuf.length;
      }
    } catch (err) {
      fs.closeSync(outFd);
      try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Assembly failed' });
      return;
    }
    fs.closeSync(outFd);

    const computedSha = hash.digest('hex').toLowerCase();
    if (computedSha !== meta.ciphertextSha256 || written !== meta.totalBytes) {
      try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
      res.status(422).json({ error: 'Integrity check failed (SHA-256 or byte size mismatch)' });
      return;
    }

    // Remove temporary chunk files after assembly
    for (let i = 0; i < meta.totalChunks; i++) {
      const partPath = resolveBlobPath(meta.blobId, `.part.${i}`);
      if (partPath && fs.existsSync(partPath)) {
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
      }
    }
    meta.completed = true;
    schedulePersist();
    res.json({ meta });
  });

  app.get('/api/blobs/:blobId', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const meta = state.blobs[req.params.blobId];
    if (!meta || !meta.completed || meta.expiresAt <= Date.now()) {
      res.status(404).json({ error: 'Blob not found or expired' });
      return;
    }
    if (meta.senderDeviceId !== dev.deviceId && meta.recipientDeviceId !== dev.deviceId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const finalPath = resolveBlobPath(meta.blobId, '.bin');
    if (!finalPath || !fs.existsSync(finalPath)) {
      res.status(404).json({ error: 'Blob payload unavailable' });
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Ciphertext-Sha256', meta.ciphertextSha256);
    res.setHeader('Content-Length', String(meta.totalBytes));
    fs.createReadStream(finalPath).pipe(res);
  });

  // Delete temporary server ciphertext after recipient acknowledges download
  app.delete('/api/blobs/:blobId', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const meta = state.blobs[req.params.blobId];
    if (!meta) {
      res.json({ ok: true });
      return;
    }
    if (meta.senderDeviceId !== dev.deviceId && meta.recipientDeviceId !== dev.deviceId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    deleteBlobFiles(meta.blobId);
    delete state.blobs[meta.blobId];
    schedulePersist();
    res.json({ ok: true, deleted: true });
  });

  // WebRTC ICE server config (supports short-lived HMAC TURN creds via env)
  app.get('/api/ice-servers', (req, res) => {
    const dev = authenticateBearer(req);
    if (!dev) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.json(buildIceServers());
  });

  // Create HTTP server + attach WebSocket relay on /ws
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

  wss.on('connection', (ws) => {
    let authedDeviceId: string | null = null;
    const authTimeout = setTimeout(() => {
      if (!authedDeviceId) {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Authentication timeout' }));
        ws.close(4001, 'Auth timeout');
      }
    }, 10_000);

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
        return;
      }

      if (msg.type === 'auth') {
        const deviceId = String(msg.deviceId || '').trim();
        const token = String(msg.token || '').trim();
        const dev = state.devices[deviceId];
        if (!SAFE_ID_RE.test(deviceId) || !dev || dev.revoked || !timingSafeEqualHex(dev.tokenHash, sha256Hex(token))) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid credentials' }));
          ws.close(4003, 'Unauthorized');
          return;
        }
        clearTimeout(authTimeout);
        authedDeviceId = deviceId;
        dev.lastSeenAt = Date.now();
        let set = activeSockets.get(deviceId);
        if (!set) {
          set = new Set();
          activeSockets.set(deviceId, set);
        }
        set.add(ws);

        const peerOnline: Record<string, boolean> = {};
        for (const peerId of Object.keys(dev.pairedWith)) {
          peerOnline[peerId] = isDeviceOnline(peerId);
        }
        ws.send(JSON.stringify({ type: 'auth:ok', deviceId, serverTime: Date.now(), peerOnline }));
        notifyPresence(deviceId, true);

        // Deliver any queued encrypted envelopes immediately
        const pending = Object.values(state.envelopes)
          .filter((e) => e.recipientDeviceId === deviceId && e.expiresAt > Date.now())
          .sort((a, b) => a.sentAt - b.sentAt);
        for (const env of pending) {
          ws.send(JSON.stringify({ type: 'envelope:new', envelope: env }));
        }
        return;
      }

      if (!authedDeviceId) {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Not authenticated' }));
        return;
      }

      const senderDev = state.devices[authedDeviceId];
      if (!senderDev || senderDev.revoked) {
        ws.close(4003, 'Device revoked');
        return;
      }
      senderDev.lastSeenAt = Date.now();

      if (msg.type === 'envelope:send') {
        const env = msg.envelope;
        if (!isValidEnvelope(env)) {
          ws.send(JSON.stringify({ type: 'envelope:error', id: String((env as { id?: string })?.id || ''), error: 'Invalid envelope' }));
          return;
        }
        if (env.senderDeviceId !== authedDeviceId || !senderDev.pairedWith[env.recipientDeviceId]) {
          ws.send(JSON.stringify({ type: 'envelope:error', id: env.id, error: 'Recipient not paired' }));
          return;
        }
        const stored: StoredEnvelope = {
          ...env,
          expiresAt: Math.min(env.expiresAt || Date.now() + ENVELOPE_TTL_MS, Date.now() + ENVELOPE_TTL_MS),
        };
        state.envelopes[stored.id] = stored;
        schedulePersist();
        const deliveredLive = sendToDevice(stored.recipientDeviceId, { type: 'envelope:new', envelope: stored });
        ws.send(JSON.stringify({ type: 'envelope:sent', id: stored.id, stored: true, deliveredLive }));
        return;
      }

      if (msg.type === 'envelope:ack') {
        const ids = Array.isArray(msg.envelopeIds) ? msg.envelopeIds : [];
        let changed = false;
        for (const rawId of ids) {
          const id = String(rawId || '');
          const env = state.envelopes[id];
          if (env && env.recipientDeviceId === authedDeviceId) {
            delete state.envelopes[id];
            changed = true;
          }
        }
        if (changed) schedulePersist();
        return;
      }

      if (msg.type === 'typing') {
        const toDeviceId = String(msg.toDeviceId || '');
        const conversationId = String(msg.conversationId || '');
        if (senderDev.pairedWith[toDeviceId]) {
          sendToDevice(toDeviceId, {
            type: 'typing',
            fromDeviceId: authedDeviceId,
            conversationId,
            isTyping: Boolean(msg.isTyping),
          });
        }
        return;
      }

      if (msg.type === 'signal') {
        const toDeviceId = String(msg.toDeviceId || '');
        if (senderDev.pairedWith[toDeviceId] && msg.signal && typeof msg.signal === 'object') {
          sendToDevice(toDeviceId, {
            type: 'signal',
            fromDeviceId: authedDeviceId,
            signal: msg.signal,
          });
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (!authedDeviceId) return;
      const set = activeSockets.get(authedDeviceId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          activeSockets.delete(authedDeviceId);
          const dev = state.devices[authedDeviceId];
          if (dev) {
            dev.lastSeenAt = Date.now();
            schedulePersist();
          }
          notifyPresence(authedDeviceId, false);
        }
      }
    });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, HOST, () => {
    console.log(`Cove relay server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Server boot failed:', err);
  process.exit(1);
});
