/**
 * Cove Zero-Knowledge Relay (Phase 1 hardened & durable).
 *
 * Security invariants:
 * - Zero plaintext messages, captions, media, or SDP/ICE ever touch this server.
 * - Single-use nonce + ECDSA P-256 Proof-of-Possession on device registration & re-registration.
 * - Server recomputes P-256 fingerprint & verifies curve membership; stored keys cannot be replaced.
 * - Call signaling requires encrypted + signed envelopes (kind: 'signal'); plaintext SDP/ICE rejected.
 * - Pluggable durable storage: Neon Postgres (DATABASE_URL) + Cloudflare R2 (R2_*) or atomic local FS.
 * - Never silently drops queued envelopes (returns 429); recipient-scoped ACK & quarantine stores.
 * - Strict allowlist schema validation, blob ownership, revoke blob cleanup, rate limits, short TURN TTL.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { FcmPushSender } from './push.js';
import { expressRateLimit, RateLimiter } from './rate_limit.js';
import { createRelayStores } from './storage.js';
import {
  convIdFor,
  isPlainObject,
  isValidDeviceId,
  safeBlobId,
  sha256Hex,
  validateAckIds,
  validateEnvelopeInput,
  validatePublicKeyBundle,
  validateRejectItems,
  validateTimingSafeEqual,
  verifyRegistrationPoP,
} from './validators.js';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');

const INVITE_TTL_MS = 15 * 60 * 1000;
const ENVELOPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BLOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENVELOPES_PER_DEVICE = Number(process.env.MAX_ENVELOPES_PER_DEVICE || 500);
const MAX_ENVELOPES_PER_SENDER = Number(process.env.MAX_ENVELOPES_PER_SENDER || 250);
const MAX_QUEUE_BYTES_PER_DEVICE = Number(process.env.MAX_QUEUE_BYTES_PER_DEVICE || 12 * 1024 * 1024);
const MAX_BLOB_BYTES = Number(process.env.MAX_BLOB_BYTES || 20 * 1024 * 1024);
const MAX_BLOBS_BYTES_PER_DEVICE = Number(process.env.MAX_BLOBS_BYTES_PER_DEVICE || 100 * 1024 * 1024);
const MAX_BLOBS_BYTES_GLOBAL = Number(process.env.MAX_BLOBS_BYTES_GLOBAL || 500 * 1024 * 1024);
const MAX_ACTIVE_INVITES_PER_DEVICE = 3;
const MAX_WS_PER_IP = 12;
const MAX_WS_UNAUTHED = 40;
const WS_BACKPRESSURE_LIMIT = 512 * 1024;
const PO_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;

const RATE_REGISTER_PER_MIN = Number(process.env.RATE_LIMIT_REGISTER_PER_MIN || 10);
const RATE_ENVELOPES_PER_MIN = Number(process.env.RATE_LIMIT_ENVELOPES_PER_MIN || 120);
const RATE_MEDIA_PER_MIN = Number(process.env.RATE_LIMIT_MEDIA_PER_MIN || 20);
const RATE_ICE_PER_HOUR = Number(process.env.RATE_LIMIT_ICE_PER_HOUR || 30);

const REGISTRATION_SECRET = (process.env.REGISTRATION_SECRET || '').trim();
const CORS_ALLOWED = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const REQUIRE_PAIRING_FOR_TURN = process.env.REQUIRE_PAIRING_FOR_TURN === 'true';

const DEFAULT_TURN_URLS =
  'turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:80?transport=tcp,turn:global.relay.metered.ca:443,turns:global.relay.metered.ca:443?transport=tcp';

function generateInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8); // ~40 bits entropy (up from 30 bits)
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

async function main() {
  const { stateStore, blobStore, nonceTtlMs } = await createRelayStores({ dataDir: DATA_DIR });
  const pushSender = new FcmPushSender(process.env.FCM_SERVICE_ACCOUNT_JSON || '');
  const limiter = new RateLimiter();
  const sockets = new Map(); // deviceId -> WebSocket
  const wsByIp = new Map(); // ip -> count
  let unauthedWsCount = 0;

  const sweepTimer = setInterval(async () => {
    try {
      const expiredBlobIds = await stateStore.sweepExpired(Date.now());
      for (const blobId of expiredBlobIds) {
        await blobStore.delete(blobId);
      }
      limiter.sweep(Date.now());
    } catch (err) {
      console.error('Sweep error:', err?.message || err);
    }
  }, 60_000);
  sweepTimer.unref();

  function sendWs(deviceId, payload) {
    const ws = sockets.get(deviceId);
    if (!ws || ws.readyState !== 1) return false;
    if (ws.bufferedAmount > WS_BACKPRESSURE_LIMIT) return false;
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

  async function peerPayload(peerId, pairMeta) {
    const d = await stateStore.getDevice(peerId);
    if (!d) return null;
    const showLastSeen = await stateStore.getShowLastSeen(peerId);
    return {
      deviceId: peerId,
      publicKeys: d.publicKeys,
      pairedAt: pairMeta.pairedAt,
      online: sockets.has(peerId),
      lastSeenAt: showLastSeen ? (d.lastSeenAt ?? null) : null,
    };
  }

  function triggerWakePush(deviceId, eventType, extra) {
    if (!pushSender.enabled) return;
    stateStore
      .getPushToken(deviceId)
      .then((tok) => (tok ? pushSender.sendWakePush(tok, eventType, extra) : null))
      .catch(() => {});
  }

  function requireRegistrationSecret(req, res, next) {
    if (!REGISTRATION_SECRET) return next();
    const provided = String(req.headers['x-registration-secret'] || '').trim();
    if (!validateTimingSafeEqual(provided, REGISTRATION_SECRET)) {
      return res.status(401).json({ error: 'Invalid or missing registration secret' });
    }
    return next();
  }

  async function authMiddleware(req, res, next) {
    try {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (!token) return res.status(401).json({ error: 'Missing bearer token' });
      const dev = await stateStore.getDeviceByTokenHash(sha256Hex(token));
      if (!dev) return res.status(401).json({ error: 'Invalid token' });
      req.device = dev;
      return next();
    } catch {
      return res.status(500).json({ error: 'Authentication service error' });
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers on every response
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const origin = req.headers.origin;
    if (origin && CORS_ALLOWED.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Recipient-Id, X-Registration-Secret',
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return origin && CORS_ALLOWED.includes(origin) ? res.sendStatus(204) : res.sendStatus(403);
    return next();
  });

  const jsonSmall = express.json({ limit: '16kb' });
  const jsonEnvelope = express.json({ limit: '160kb' });

  const nonceLimiter = expressRateLimit(limiter, {
    prefix: 'nonce',
    maxHits: RATE_REGISTER_PER_MIN,
    windowMs: 60_000,
    keyFn: (req) => req.ip || 'unknown',
  });
  const registerLimiter = expressRateLimit(limiter, {
    prefix: 'reg',
    maxHits: RATE_REGISTER_PER_MIN,
    windowMs: 60_000,
    keyFn: (req) => req.ip || 'unknown',
  });
  const inviteLimiter = expressRateLimit(limiter, {
    prefix: 'inv',
    maxHits: 8,
    windowMs: 60_000,
  });
  const acceptLimiter = expressRateLimit(limiter, {
    prefix: 'acc',
    maxHits: 6,
    windowMs: 60_000,
  });
  const envelopeLimiter = expressRateLimit(limiter, {
    prefix: 'env',
    maxHits: RATE_ENVELOPES_PER_MIN,
    windowMs: 60_000,
  });
  const mediaLimiter = expressRateLimit(limiter, {
    prefix: 'media',
    maxHits: RATE_MEDIA_PER_MIN,
    windowMs: 60_000,
  });
  const iceLimiter = expressRateLimit(limiter, {
    prefix: 'ice',
    maxHits: RATE_ICE_PER_HOUR,
    windowMs: 60 * 60 * 1000,
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'cove-relay',
      serverTime: Date.now(),
      storage: stateStore.kind,
      blobStorage: blobStore.kind,
    });
  });

  // 1.1 Single-use challenge nonce for ECDSA Proof-of-Possession registration
  app.get('/api/auth/nonce', requireRegistrationSecret, nonceLimiter, async (req, res) => {
    try {
      const deviceId = String(req.query?.deviceId || '');
      if (!isValidDeviceId(deviceId)) {
        return res.status(400).json({ error: 'Invalid deviceId' });
      }
      const nonce = crypto.randomBytes(24).toString('base64url');
      const now = Date.now();
      await stateStore.saveNonce(sha256Hex(nonce), deviceId, now + nonceTtlMs);
      return res.json({ nonce, serverTime: now, expiresAt: now + nonceTtlMs });
    } catch {
      return res.status(500).json({ error: 'Could not issue challenge nonce' });
    }
  });

  // 1.1 Proof-of-Possession registration & key-pinned re-registration
  app.post('/api/devices/register', requireRegistrationSecret, registerLimiter, jsonSmall, async (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ error: 'Invalid request body' });
      }
      const { deviceId, publicKeys, nonce, timestamp, signature } = req.body;
      if (!isValidDeviceId(deviceId)) {
        return res.status(400).json({ error: 'Invalid deviceId format' });
      }
      const validatedKeys = validatePublicKeyBundle(publicKeys);
      if (!validatedKeys.ok) {
        return res.status(validatedKeys.status || 400).json({ error: validatedKeys.error });
      }
      if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 128) {
        return res.status(400).json({ error: 'Missing registration nonce' });
      }
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
        return res.status(400).json({ error: 'Missing registration timestamp' });
      }
      const now = Date.now();
      if (Math.abs(now - timestamp) > PO_TIMESTAMP_SKEW_MS) {
        return res.status(401).json({ error: 'Registration timestamp expired' });
      }

      const nonceValid = await stateStore.consumeNonce(sha256Hex(nonce), deviceId, now);
      if (!nonceValid) {
        return res.status(401).json({ error: 'Invalid, expired, or replayed nonce' });
      }

      const existing = await stateStore.getDevice(deviceId);
      if (existing) {
        // NEVER replace stored keys for an existing deviceId
        if (existing.publicKeys?.fingerprint !== validatedKeys.bundle.fingerprint) {
          return res.status(409).json({ error: 'Device ID already bound to a different key' });
        }
        // Verify PoP against the STORED ECDSA key
        const popOk = verifyRegistrationPoP({
          ecdsaJwk: existing.publicKeys.ecdsaPublicJwk,
          nonce,
          timestamp,
          deviceId,
          bundleHash: validatedKeys.bundleHash,
          signatureB64: signature,
        });
        if (!popOk) {
          return res.status(401).json({ error: 'Invalid proof-of-possession signature' });
        }
      } else {
        const popOk = verifyRegistrationPoP({
          ecdsaJwk: validatedKeys.bundle.ecdsaPublicJwk,
          nonce,
          timestamp,
          deviceId,
          bundleHash: validatedKeys.bundleHash,
          signatureB64: signature,
        });
        if (!popOk) {
          return res.status(401).json({ error: 'Invalid proof-of-possession signature' });
        }
      }

      const authToken = crypto.randomBytes(32).toString('base64url');
      if (existing) {
        await stateStore.upsertDevice({
          deviceId,
          tokenHash: sha256Hex(authToken),
          publicKeys: existing.publicKeys,
          lastSeenAt: now,
        });
      } else {
        const inserted = await stateStore.insertDeviceIfAbsent({
          deviceId,
          tokenHash: sha256Hex(authToken),
          publicKeys: validatedKeys.bundle,
          lastSeenAt: now,
        });
        if (!inserted) {
          return res.status(409).json({ error: 'Device ID already registered' });
        }
      }
      return res.json({ deviceId, authToken, serverTime: now });
    } catch {
      return res.status(500).json({ error: 'Registration error' });
    }
  });

  app.post('/api/devices/push-token', authMiddleware, jsonSmall, async (req, res) => {
    try {
      const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      if (token.length > 4096) return res.status(400).json({ error: 'Invalid push token' });
      await stateStore.setPushToken(req.device.deviceId, token || null, 'android');
      return res.json({ ok: true, pushEnabled: pushSender.enabled });
    } catch {
      return res.status(500).json({ error: 'Could not save push token' });
    }
  });

  app.post('/api/devices/presence-privacy', authMiddleware, jsonSmall, async (req, res) => {
    try {
      const showLastSeen = req.body?.showLastSeen !== false;
      await stateStore.setShowLastSeen(req.device.deviceId, showLastSeen);
      return res.json({ ok: true, showLastSeen });
    } catch {
      return res.status(500).json({ error: 'Could not update presence privacy' });
    }
  });

  app.post('/api/pairing/invite', authMiddleware, inviteLimiter, async (req, res) => {
    try {
      const now = Date.now();
      const activeCount = await stateStore.countActiveInvites(req.device.deviceId, now);
      if (activeCount >= MAX_ACTIVE_INVITES_PER_DEVICE) {
        return res.status(429).json({ error: 'Too many active invites' });
      }
      const code = generateInviteCode();
      const inviteId = `inv_${crypto.randomBytes(6).toString('hex')}`;
      const expiresAt = now + INVITE_TTL_MS;
      await stateStore.saveInvite(sha256Hex(code), {
        inviteId,
        creatorDeviceId: req.device.deviceId,
        expiresAt,
      });
      return res.json({ code, inviteId, expiresAt });
    } catch {
      return res.status(500).json({ error: 'Invite creation failed' });
    }
  });

  app.post('/api/pairing/accept', authMiddleware, acceptLimiter, jsonSmall, async (req, res) => {
    try {
      const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
      if (!/^[A-Z2-9]{6,12}$/.test(code)) {
        return res.status(400).json({ error: 'Invalid pairing code format' });
      }
      const hash = sha256Hex(code);
      const now = Date.now();
      const invite = await stateStore.consumeInvite(hash, now);
      if (!invite) {
        const failRes = limiter.check(`accfail:${req.device.deviceId}`, 5, 10 * 60 * 1000, now);
        if (!failRes.allowed) {
          limiter.lock(`acc:${req.device.deviceId}`, 15 * 60 * 1000, now);
        }
        return res.status(404).json({ error: 'Invalid or expired pairing code' });
      }
      if (invite.creatorDeviceId === req.device.deviceId) {
        // Restore valid self-tested invite so owner doesn't lose their own code accidentally
        if (invite.expiresAt > now) await stateStore.saveInvite(hash, invite);
        return res.status(400).json({ error: 'Cannot pair a device with itself' });
      }
      const creator = await stateStore.getDevice(invite.creatorDeviceId);
      if (!creator) {
        return res.status(404).json({ error: 'Inviting device no longer registered' });
      }

      const convId = convIdFor(invite.creatorDeviceId, req.device.deviceId);
      await stateStore.savePairing(invite.creatorDeviceId, req.device.deviceId, {
        conversationId: convId,
        pairedAt: now,
      });

      const peerForCreator = await peerPayload(req.device.deviceId, { pairedAt: now });
      const peerForAcceptor = await peerPayload(invite.creatorDeviceId, { pairedAt: now });
      if (peerForCreator) {
        sendWs(invite.creatorDeviceId, { type: 'peer:paired', peer: peerForCreator, conversationId: convId });
      }
      return res.json({ peer: peerForAcceptor, conversationId: convId });
    } catch {
      return res.status(500).json({ error: 'Pairing failed' });
    }
  });

  app.get('/api/peers', authMiddleware, async (req, res) => {
    try {
      const peers = [];
      const list = await stateStore.listPeersFor(req.device.deviceId);
      for (const [peerId, meta] of list) {
        const p = await peerPayload(peerId, meta);
        if (p) peers.push(p);
      }
      return res.json({ peers });
    } catch {
      return res.status(500).json({ error: 'Could not list peers' });
    }
  });

  app.post('/api/pairing/revoke', authMiddleware, jsonSmall, async (req, res) => {
    try {
      const peerDeviceId = typeof req.body?.peerDeviceId === 'string' ? req.body.peerDeviceId : '';
      if (!isValidDeviceId(peerDeviceId)) {
        return res.status(400).json({ error: 'Invalid peerDeviceId' });
      }
      const wasPaired = await stateStore.isPaired(req.device.deviceId, peerDeviceId);
      if (!wasPaired) {
        return res.json({ ok: true });
      }
      await stateStore.deletePairing(req.device.deviceId, peerDeviceId);
      await stateStore.deleteEnvelopesBetween(req.device.deviceId, peerDeviceId);

      // Delete all encrypted blobs between the revoked pair immediately (fixes audit leak)
      const pairBlobs = await stateStore.listBlobsBetween(req.device.deviceId, peerDeviceId);
      for (const meta of pairBlobs) {
        await stateStore.deleteBlobMeta(meta.blobId);
        await blobStore.delete(meta.blobId);
      }

      sendWs(peerDeviceId, { type: 'peer:revoked', deviceId: req.device.deviceId });
      return res.json({ ok: true });
    } catch {
      return res.status(500).json({ error: 'Revoke failed' });
    }
  });

  app.get('/api/envelopes', authMiddleware, async (req, res) => {
    try {
      const envelopes = await stateStore.getPendingEnvelopes(req.device.deviceId);
      return res.json({ envelopes });
    } catch {
      return res.status(500).json({ error: 'Could not fetch envelopes' });
    }
  });

  app.post('/api/envelopes', authMiddleware, envelopeLimiter, jsonEnvelope, async (req, res) => {
    try {
      const now = Date.now();
      const validated = validateEnvelopeInput(req.body?.envelope, req.device.deviceId, now, ENVELOPE_TTL_MS);
      if (!validated.ok) {
        return res.status(400).json({ error: validated.error });
      }
      const env = validated.envelope;
      const paired = await stateStore.isPaired(req.device.deviceId, env.recipientDeviceId);
      if (!paired) {
        return res.status(403).json({ error: 'Recipient not paired' });
      }
      const result = await stateStore.enqueueEnvelope(env, {
        maxPerDevice: MAX_ENVELOPES_PER_DEVICE,
        maxPerSender: MAX_ENVELOPES_PER_SENDER,
        maxBytesPerDevice: MAX_QUEUE_BYTES_PER_DEVICE,
      });
      if (result.error) {
        return res.status(result.status || 429).json({ error: result.error });
      }
      const deliveredLive = result.stored
        ? sendWs(env.recipientDeviceId, { type: 'envelope:new', envelope: env })
        : false;
      if (result.stored && !deliveredLive && env.kind === 'msg') {
        triggerWakePush(env.recipientDeviceId, 'new_message');
      }
      return res.json({
        id: env.id,
        stored: result.stored,
        duplicate: Boolean(result.duplicate),
        deliveredLive,
      });
    } catch {
      return res.status(500).json({ error: 'Could not store envelope' });
    }
  });

  app.post('/api/envelopes/ack', authMiddleware, jsonSmall, async (req, res) => {
    try {
      const validated = validateAckIds(req.body?.envelopeIds);
      if (!validated.ok) return res.status(400).json({ error: validated.error });
      const remaining = await stateStore.ackEnvelopes(req.device.deviceId, validated.ids, Date.now());
      return res.json({ ok: true, remaining });
    } catch {
      return res.status(500).json({ error: 'ACK failed' });
    }
  });

  app.post('/api/envelopes/reject', authMiddleware, jsonSmall, async (req, res) => {
    try {
      const validated = validateRejectItems(req.body?.items);
      if (!validated.ok) return res.status(400).json({ error: validated.error });
      const remaining = await stateStore.rejectEnvelopes(req.device.deviceId, validated.items, Date.now());
      return res.json({ ok: true, remaining });
    } catch {
      return res.status(500).json({ error: 'Reject failed' });
    }
  });

  app.put('/api/media/:blobId', authMiddleware, mediaLimiter, async (req, res) => {
    const blobId = safeBlobId(req.params.blobId);
    const recipientDeviceId = String(req.headers['x-recipient-id'] || '');
    if (!blobId) return res.status(400).json({ error: 'Invalid blobId' });

    let reserved = false;
    let storedFile = false;
    try {
      if (!isValidDeviceId(recipientDeviceId) || !(await stateStore.isPaired(req.device.deviceId, recipientDeviceId))) {
        return res.status(403).json({ error: 'Recipient not paired' });
      }

      const contentLengthHeader = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_BLOB_BYTES) {
        return res.status(413).json({ error: 'Encrypted blob exceeds size limit' });
      }

      const existing = await stateStore.getBlobMeta(blobId);
      if (existing || !blobStore.reserve(blobId)) {
        return res.status(409).json({ error: 'Blob ID already exists' });
      }
      reserved = true;

      const preUsage = await stateStore.getBlobUsage(req.device.deviceId);
      const projected = Number.isFinite(contentLengthHeader) && contentLengthHeader > 0 ? contentLengthHeader : 0;
      if (preUsage.deviceBytes + projected > MAX_BLOBS_BYTES_PER_DEVICE || preUsage.globalBytes + projected > MAX_BLOBS_BYTES_GLOBAL) {
        return res.status(507).json({ error: 'Storage quota exceeded' });
      }

      const bytes = await blobStore.putFromStream(blobId, req, MAX_BLOB_BYTES, 60_000);
      storedFile = true;

      // Re-check quota using actual streamed bytes (blocks chunked Transfer-Encoding bypass)
      const postUsage = await stateStore.getBlobUsage(req.device.deviceId);
      if (postUsage.deviceBytes + bytes > MAX_BLOBS_BYTES_PER_DEVICE || postUsage.globalBytes + bytes > MAX_BLOBS_BYTES_GLOBAL) {
        await blobStore.delete(blobId);
        storedFile = false;
        return res.status(507).json({ error: 'Storage quota exceeded' });
      }

      const saveRes = await stateStore.saveBlobMeta({
        blobId,
        senderDeviceId: req.device.deviceId,
        recipientDeviceId,
        sizeBytes: bytes,
        expiresAt: Date.now() + BLOB_TTL_MS,
      });
      if (!saveRes.ok) {
        await blobStore.delete(blobId);
        storedFile = false;
        return res.status(409).json({ error: 'Blob ID conflict' });
      }
      storedFile = false;
      return res.json({ blobId, sizeBytes: bytes, stored: true });
    } catch (err) {
      if (storedFile) await blobStore.delete(blobId).catch(() => {});
      const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      if (!res.headersSent) {
        return res.status(status).json({ error: err?.message || 'Upload failed' });
      }
    } finally {
      if (reserved) blobStore.release(blobId);
    }
  });

  app.get('/api/media/:blobId', authMiddleware, async (req, res) => {
    try {
      const blobId = safeBlobId(req.params.blobId);
      if (!blobId) return res.status(400).json({ error: 'Invalid blobId' });
      const meta = await stateStore.getBlobMeta(blobId);
      if (!meta || !Number.isFinite(meta.expiresAt) || meta.expiresAt <= Date.now()) {
        if (meta) {
          await stateStore.deleteBlobMeta(blobId);
          await blobStore.delete(blobId);
        }
        return res.status(404).json({ error: 'Blob not found or expired' });
      }
      const isParty = meta.recipientDeviceId === req.device.deviceId || meta.senderDeviceId === req.device.deviceId;
      if (!isParty) return res.status(403).json({ error: 'Forbidden' });
      if (!(await stateStore.isPaired(meta.senderDeviceId, meta.recipientDeviceId))) {
        return res.status(403).json({ error: 'Pairing revoked' });
      }
      const stream = await blobStore.openReadStream(blobId);
      if (!stream) {
        await stateStore.deleteBlobMeta(blobId);
        return res.status(404).json({ error: 'Blob missing in storage' });
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(meta.sizeBytes));
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      stream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: 'Blob read failed' });
    }
  });

  app.delete('/api/media/:blobId', authMiddleware, async (req, res) => {
    try {
      const blobId = safeBlobId(req.params.blobId);
      if (!blobId) return res.status(400).json({ error: 'Invalid blobId' });
      const meta = await stateStore.getBlobMeta(blobId);
      if (!meta) return res.status(404).json({ error: 'Blob not found' });
      if (meta.recipientDeviceId !== req.device.deviceId && meta.senderDeviceId !== req.device.deviceId) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      await stateStore.deleteBlobMeta(blobId);
      await blobStore.delete(blobId);
      return res.json({ ok: true });
    } catch {
      return res.status(500).json({ error: 'Blob delete failed' });
    }
  });

  app.get('/api/ice-servers', authMiddleware, iceLimiter, async (req, res) => {
    try {
      if (REQUIRE_PAIRING_FOR_TURN) {
        const peers = await stateStore.listPeersFor(req.device.deviceId);
        if (peers.length === 0) {
          return res.status(403).json({ error: 'Pairing required for TURN relay' });
        }
      }
      const iceServers = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ];
      let hasTurn = false;
      let ttlSeconds = null;
      let expiresAt = null;
      const nowSec = Math.floor(Date.now() / 1000);

      if (process.env.TURN_URL && process.env.TURN_SECRET) {
        const rawTtl = Number(process.env.TURN_TTL_SECONDS || 600);
        ttlSeconds = Math.max(60, Math.min(900, Number.isFinite(rawTtl) ? Math.floor(rawTtl) : 600));
        const expSec = nowSec + ttlSeconds;
        const safeUser = req.device.deviceId.replace(/[^A-Za-z0-9_-]/g, '');
        const username = `${expSec}:${safeUser}`;
        const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
        iceServers.push({ urls: process.env.TURN_URL, username, credential });
        hasTurn = true;
        expiresAt = expSec * 1000;
      } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
        const rawUrls = process.env.TURN_URLS || DEFAULT_TURN_URLS;
        iceServers.push({
          urls: rawUrls.split(',').map((s) => s.trim()).filter(Boolean),
          username: process.env.TURN_USERNAME.trim(),
          credential: process.env.TURN_CREDENTIAL.trim(),
        });
        hasTurn = true;
        ttlSeconds = 300;
        expiresAt = (nowSec + ttlSeconds) * 1000;
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ iceServers, hasTurn, ttlSeconds, expiresAt });
    } catch {
      return res.status(500).json({ error: 'ICE config unavailable' });
    }
  });

  // Clean JSON parse error handler (prevents stack trace leaks)
  app.use((err, _req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ error: 'Malformed JSON body' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Payload too large' });
    }
    return next(err);
  });

  const server = http.createServer(app);
  server.requestTimeout = 70_000;
  server.headersTimeout = 15_000;

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 192 * 1024 });

  const wsHeartbeat = setInterval(() => {
    for (const [devId, ws] of sockets.entries()) {
      if (ws.isAlive === false) {
        sockets.delete(devId);
        try {
          ws.terminate();
        } catch {}
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, 30_000);
  wsHeartbeat.unref();

  wss.on('connection', (ws, req) => {
    // Use rightmost X-Forwarded-For entry (appended by Render proxy) to prevent client spoofing
    const xff = String(req.headers['x-forwarded-for'] || '').trim();
    const xffParts = xff ? xff.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const ip = xffParts.length > 0 ? xffParts[xffParts.length - 1] : String(req.socket.remoteAddress || 'unknown');
    const curIpCount = wsByIp.get(ip) || 0;
    if (curIpCount >= MAX_WS_PER_IP || unauthedWsCount >= MAX_WS_UNAUTHED) {
      try {
        ws.close(1013, 'Connection limit reached');
      } catch {}
      return;
    }
    wsByIp.set(ip, curIpCount + 1);
    unauthedWsCount++;
    let decrementedUnauthed = false;
    const markAuthed = () => {
      if (!decrementedUnauthed) {
        decrementedUnauthed = true;
        unauthedWsCount = Math.max(0, unauthedWsCount - 1);
      }
    };

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('error', () => {
      try {
        ws.terminate();
      } catch {}
    });

    let authedDeviceId = null;
    let authPending = false;
    const authTimeout = setTimeout(() => {
      if (!authedDeviceId) {
        try {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Authentication timeout' }));
          ws.terminate();
        } catch {}
      }
    }, 10_000);

    ws.on('message', async (raw) => {
      try {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        // Fixes critical crash when client sends JSON `null`, arrays, or primitives
        if (!isPlainObject(msg) || typeof msg.type !== 'string') {
          return;
        }

        if (msg.type === 'ping') {
          if (authedDeviceId) ws.isAlive = true;
          try {
            ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
          } catch {}
          return;
        }

        if (msg.type === 'auth') {
          if (authedDeviceId || authPending) {
            try {
              ws.send(JSON.stringify({ type: 'auth:error', error: 'Already authenticated' }));
            } catch {}
            return;
          }
          authPending = true;
          const token = typeof msg.token === 'string' ? msg.token : '';
          const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : '';
          let dev = null;
          try {
            dev = token ? await stateStore.getDeviceByTokenHash(sha256Hex(token)) : null;
          } finally {
            authPending = false;
          }
          if (!dev || dev.deviceId !== deviceId) {
            try {
              ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid credentials' }));
              ws.terminate();
            } catch {}
            return;
          }
        clearTimeout(authTimeout);
        markAuthed();
        authedDeviceId = dev.deviceId;
        ws.isAlive = true;

        // Close any superseded stale socket cleanly
        const prevWs = sockets.get(authedDeviceId);
        if (prevWs && prevWs !== ws) {
          try {
            prevWs.terminate();
          } catch {}
        }
        sockets.set(authedDeviceId, ws);
        await stateStore.touchDeviceLastSeen(authedDeviceId, Date.now());

        const peerOnline = {};
        const myPeers = await stateStore.listPeersFor(authedDeviceId);
        for (const [peerId] of myPeers) {
          peerOnline[peerId] = sockets.has(peerId);
          sendWs(peerId, { type: 'presence', deviceId: authedDeviceId, online: true, lastSeenAt: null });
        }
        try {
          ws.send(JSON.stringify({ type: 'auth:ok', deviceId: authedDeviceId, serverTime: Date.now(), peerOnline }));
        } catch {}

        const queued = await stateStore.getPendingEnvelopes(authedDeviceId);
        for (const env of queued) {
          if (ws.bufferedAmount > WS_BACKPRESSURE_LIMIT) break;
          sendWs(authedDeviceId, { type: 'envelope:new', envelope: env });
        }
        // Flush any 45s buffered encrypted call signals for waking callees
        const bufferedSignals = await stateStore.popBufferedCallSignals(authedDeviceId);
        for (const sig of bufferedSignals) {
          if (ws.bufferedAmount > WS_BACKPRESSURE_LIMIT) break;
          sendWs(authedDeviceId, {
            type: 'signal',
            fromDeviceId: sig.fromDeviceId,
            envelope: sig.envelope,
          });
        }
        return;
      }

      if (!authedDeviceId) {
        try {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Not authenticated' }));
        } catch {}
        return;
      }

      ws.isAlive = true;
      const wsRate = limiter.check(`wsmsg:${authedDeviceId}`, 180, 60_000);
      if (!wsRate.allowed) {
        try {
          ws.send(JSON.stringify({ type: 'error', code: 'RATE_LIMITED', retryAfterSec: wsRate.retryAfterSec }));
        } catch {}
        return;
      }

      if (msg.type === 'envelope:send') {
        const now = Date.now();
        const envId = isPlainObject(msg.envelope) && typeof msg.envelope.id === 'string' ? msg.envelope.id : '';
        const validated = validateEnvelopeInput(msg.envelope, authedDeviceId, now, ENVELOPE_TTL_MS);
        if (!validated.ok) {
          try {
            ws.send(JSON.stringify({ type: 'envelope:error', id: envId, error: validated.error }));
          } catch {}
          return;
        }
        const env = validated.envelope;
        if (!(await stateStore.isPaired(authedDeviceId, env.recipientDeviceId))) {
          try {
            ws.send(JSON.stringify({ type: 'envelope:error', id: env.id, error: 'Recipient not paired' }));
          } catch {}
          return;
        }
        const result = await stateStore.enqueueEnvelope(env, {
          maxPerDevice: MAX_ENVELOPES_PER_DEVICE,
          maxPerSender: MAX_ENVELOPES_PER_SENDER,
          maxBytesPerDevice: MAX_QUEUE_BYTES_PER_DEVICE,
        });
        if (result.error) {
          try {
            ws.send(JSON.stringify({ type: 'envelope:error', id: env.id, status: result.status || 429, error: result.error }));
          } catch {}
          return;
        }
        const deliveredLive = result.stored
          ? sendWs(env.recipientDeviceId, { type: 'envelope:new', envelope: env })
          : false;
        if (result.stored && !deliveredLive && env.kind === 'msg') {
          triggerWakePush(env.recipientDeviceId, 'new_message');
        }
        try {
          ws.send(
            JSON.stringify({
              type: 'envelope:sent',
              id: env.id,
              stored: result.stored,
              duplicate: Boolean(result.duplicate),
              deliveredLive,
            }),
          );
        } catch {}
        return;
      }

      if (msg.type === 'envelope:ack') {
        const validated = validateAckIds(msg.envelopeIds);
        if (!validated.ok) return;
        await stateStore.ackEnvelopes(authedDeviceId, validated.ids, Date.now());
        return;
      }

      if (msg.type === 'envelope:reject') {
        const validated = validateRejectItems(msg.items);
        if (!validated.ok) return;
        await stateStore.rejectEnvelopes(authedDeviceId, validated.items, Date.now());
        return;
      }

      if (msg.type === 'typing') {
        if (typeof msg.toDeviceId !== 'string' || typeof msg.conversationId !== 'string') return;
        if (!(await stateStore.isPaired(authedDeviceId, msg.toDeviceId))) return;
        if (msg.conversationId !== convIdFor(authedDeviceId, msg.toDeviceId)) return;
        sendWs(msg.toDeviceId, {
          type: 'typing',
          fromDeviceId: authedDeviceId,
          conversationId: msg.conversationId,
          isTyping: Boolean(msg.isTyping),
        });
        return;
      }

      // 1.2 Call signaling strictly requires encrypted + signed envelopes (no plaintext SDP/ICE)
      if (msg.type === 'signal') {
        if (typeof msg.toDeviceId !== 'string' || !isValidDeviceId(msg.toDeviceId)) {
          try {
            ws.send(JSON.stringify({ type: 'signal:error', error: 'Invalid recipient' }));
          } catch {}
          return;
        }
        if (!(await stateStore.isPaired(authedDeviceId, msg.toDeviceId))) {
          try {
            ws.send(JSON.stringify({ type: 'signal:error', error: 'Recipient not paired' }));
          } catch {}
          return;
        }
        if (!msg.envelope || msg.signal !== undefined) {
          try {
            ws.send(
              JSON.stringify({
                type: 'signal:error',
                code: 'PLAINTEXT_SIGNAL_REJECTED',
                error: 'Call signaling must be end-to-end encrypted and signed',
              }),
            );
          } catch {}
          return;
        }
        const validated = validateEnvelopeInput(msg.envelope, authedDeviceId, Date.now(), 2 * 60 * 1000, {
          requireKind: 'signal',
        });
        if (!validated.ok || validated.envelope.recipientDeviceId !== msg.toDeviceId) {
          try {
            ws.send(JSON.stringify({ type: 'signal:error', error: validated.ok ? 'Recipient mismatch' : validated.error }));
          } catch {}
          return;
        }
        const deliveredSignal = sendWs(msg.toDeviceId, {
          type: 'signal',
          fromDeviceId: authedDeviceId,
          envelope: validated.envelope,
        });
        if (!deliveredSignal) {
          // Hold encrypted call offer + ICE candidates for 45s so a waking callee connects
          await stateStore.bufferCallSignal(msg.toDeviceId, authedDeviceId, validated.envelope, 45_000);
          triggerWakePush(msg.toDeviceId, 'incoming_call', { callId: validated.envelope.id });
        }
      }
      } catch (err) {
        console.error('WS message handler error:', err?.message || err);
      }
    });

    ws.on('close', async () => {
      clearTimeout(authTimeout);
      markAuthed();
      const left = Math.max(0, (wsByIp.get(ip) || 1) - 1);
      if (left === 0) wsByIp.delete(ip);
      else wsByIp.set(ip, left);

      if (authedDeviceId && sockets.get(authedDeviceId) === ws) {
        sockets.delete(authedDeviceId);
        const lastSeenAt = Date.now();
        await stateStore.touchDeviceLastSeen(authedDeviceId, lastSeenAt).catch(() => {});
        const myPeers = await stateStore.listPeersFor(authedDeviceId).catch(() => []);
        const showLastSeen = await stateStore.getShowLastSeen(authedDeviceId).catch(() => true);
        for (const [peerId] of myPeers) {
          sendWs(peerId, {
            type: 'presence',
            deviceId: authedDeviceId,
            online: false,
            lastSeenAt: showLastSeen ? lastSeenAt : null,
          });
        }
      }
    });
  });

  let shuttingDown = false;
  async function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweepTimer);
    clearInterval(wsHeartbeat);
    for (const ws of sockets.values()) {
      try {
        ws.close(1001, 'Server restarting');
      } catch {}
    }
    sockets.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 2000).unref();
    });
    try {
      await stateStore.close();
    } catch (err) {
      console.error('Error flushing state on shutdown:', err?.message || err);
      process.exit(1);
    }
    console.log(`cove-relay stopped (${sig})`);
    process.exit(0);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  server.listen(PORT, () => {
    console.log(`cove-relay listening on :${PORT} (state=${stateStore.kind}, blobs=${blobStore.kind})`);
  });
}

main().catch((err) => {
  console.error('Fatal relay startup error:', err?.message || err);
  process.exit(1);
});
