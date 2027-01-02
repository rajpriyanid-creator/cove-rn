/**
 * Pluggable durable storage adapters for Cove zero-knowledge relay:
 * - State stores:
 *     1. PostgresStateStore (Neon / any Postgres via DATABASE_URL) — production durable
 *     2. JsonFileStateStore (atomic unique-tmp + fsync + fail-closed) — local dev & tests
 * - Blob stores:
 *     1. S3BlobStore (zero-dep AWS SigV4 for Cloudflare R2 / S3) — production durable
 *     2. LocalFsBlobStore (streaming atomic write + orphan sweep) — local dev & tests
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { safeBlobId } from './validators.js';

const ACKED_ID_TTL_MS = 5 * 60 * 1000;
const QUARANTINE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_QUARANTINE_ITEMS = 500;
const NONCE_TTL_MS = 5 * 60 * 1000;
const CALL_SIGNAL_TTL_MS = 45 * 1000;

export function scopedAckKey(recipientDeviceId, envelopeId) {
  return `${recipientDeviceId}:${envelopeId}`;
}

export class JsonFileStateStore {
  constructor(stateFile) {
    this.stateFile = stateFile;
    this.kind = 'file';
    this.devices = new Map();
    this.tokenIndex = new Map();
    this.invites = new Map(); // codeHash -> { inviteId, creatorDeviceId, expiresAt }
    this.pairings = new Map(); // deviceId -> Map<peerId, { conversationId, pairedAt }>
    this.pendingEnvelopes = new Map(); // recipientDeviceId -> Envelope[]
    this.recentAckedIds = new Map(); // `${recipientDeviceId}:${envelopeId}` -> ackedAt
    this.quarantine = new Map(); // `${recipientDeviceId}:${envelopeId}` -> { recipientDeviceId, envelopeId, senderDeviceId, reason, quarantinedAt, expiresAt }
    this.blobs = new Map(); // blobId -> { blobId, senderDeviceId, recipientDeviceId, sizeBytes, expiresAt }
    this.nonces = new Map(); // nonceHash -> { deviceId, expiresAt }
    this.pushTokens = new Map(); // deviceId -> { token, platform, updatedAt }
    this.privacyPrefs = new Map(); // deviceId -> { showLastSeen: boolean }
    this.pendingCallSignals = new Map(); // recipientDeviceId -> [{ fromDeviceId, envelope, expiresAt }]
    this.saveTimer = null;
    this.saveInFlight = false;
    this.saveDirty = false;
    this.loaded = false;
  }

  _indexDevice(dev) {
    const prev = this.devices.get(dev.deviceId);
    if (prev?.tokenHash) this.tokenIndex.delete(prev.tokenHash);
    this.devices.set(dev.deviceId, dev);
    if (dev.tokenHash) this.tokenIndex.set(dev.tokenHash, dev);
  }

  async init() {
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    if (!fs.existsSync(this.stateFile)) {
      this.loaded = true;
      return;
    }
    const rawText = await fsp.readFile(this.stateFile, 'utf8');
    // Fail-closed: corrupt JSON throws instead of wiping state on next save
    const raw = JSON.parse(rawText);
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Corrupt relay state file: ${this.stateFile}`);
    }
    for (const d of raw.devices || []) this._indexDevice(d);
    for (const [k, v] of raw.invites || []) this.invites.set(k, v);
    for (const [owner, list] of raw.pairings || []) this.pairings.set(owner, new Map(list));
    for (const [rec, list] of raw.pendingEnvelopes || []) this.pendingEnvelopes.set(rec, list);
    for (const [k, ts] of raw.recentAckedIds || []) this.recentAckedIds.set(k, ts);
    for (const [k, v] of raw.quarantine || []) this.quarantine.set(k, v);
    for (const b of raw.blobs || []) this.blobs.set(b.blobId, b);
    for (const [k, v] of raw.nonces || []) this.nonces.set(k, v);
    for (const [k, v] of raw.pushTokens || []) this.pushTokens.set(k, v);
    for (const [k, v] of raw.privacyPrefs || []) this.privacyPrefs.set(k, v);
    this.loaded = true;
    await this.sweepExpired(Date.now());
  }

  scheduleSave() {
    if (!this.loaded) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch((err) => {
        console.error('State flush error:', err?.message || err);
      });
    }, 250);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  async flush() {
    if (!this.loaded) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.saveInFlight) {
      this.saveDirty = true;
      while (this.saveInFlight) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (!this.saveDirty) return;
    }
    this.saveInFlight = true;
    this.saveDirty = false;
    const tmp = `${this.stateFile}.${crypto.randomUUID()}.tmp`;
    let fh = null;
    try {
      const snapshot = {
        version: 2,
        devices: Array.from(this.devices.values()),
        invites: Array.from(this.invites.entries()),
        pairings: Array.from(this.pairings.entries()).map(([k, m]) => [k, Array.from(m.entries())]),
        pendingEnvelopes: Array.from(this.pendingEnvelopes.entries()),
        recentAckedIds: Array.from(this.recentAckedIds.entries()),
        quarantine: Array.from(this.quarantine.entries()),
        blobs: Array.from(this.blobs.values()),
        nonces: Array.from(this.nonces.entries()),
        pushTokens: Array.from(this.pushTokens.entries()),
        privacyPrefs: Array.from(this.privacyPrefs.entries()),
      };
      fh = await fsp.open(tmp, 'w', 0o600);
      await fh.writeFile(JSON.stringify(snapshot), 'utf8');
      await fh.sync();
      await fh.close();
      fh = null;
      await fsp.rename(tmp, this.stateFile);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    } finally {
      this.saveInFlight = false;
    }
    if (this.saveDirty) {
      await this.flush();
    }
  }

  async close() {
    await this.flush();
  }

  async saveNonce(nonceHash, deviceId, expiresAt) {
    this.nonces.set(nonceHash, { deviceId, expiresAt });
    this.scheduleSave();
  }

  async consumeNonce(nonceHash, deviceId, now) {
    const rec = this.nonces.get(nonceHash);
    if (!rec) return false;
    this.nonces.delete(nonceHash);
    this.scheduleSave();
    if (rec.deviceId !== deviceId) return false;
    if (!Number.isFinite(rec.expiresAt) || rec.expiresAt <= now) return false;
    return true;
  }

  async getDevice(deviceId) {
    return this.devices.get(deviceId) || null;
  }

  async getDeviceByTokenHash(tokenHash) {
    return this.tokenIndex.get(tokenHash) || null;
  }

  async insertDeviceIfAbsent(dev) {
    if (this.devices.has(dev.deviceId)) return false;
    this._indexDevice(dev);
    await this.flush();
    return true;
  }

  async upsertDevice(dev) {
    this._indexDevice(dev);
    await this.flush();
  }

  async touchDeviceLastSeen(deviceId, ts) {
    const dev = this.devices.get(deviceId);
    if (dev) {
      dev.lastSeenAt = ts;
      this.scheduleSave();
    }
  }

  async saveInvite(codeHash, invite) {
    this.invites.set(codeHash, invite);
    await this.flush();
  }

  async countActiveInvites(deviceId, now) {
    let count = 0;
    for (const inv of this.invites.values()) {
      if (inv.creatorDeviceId === deviceId && inv.expiresAt > now) count++;
    }
    return count;
  }

  async consumeInvite(codeHash, now) {
    const inv = this.invites.get(codeHash);
    if (!inv) return null;
    this.invites.delete(codeHash);
    await this.flush();
    if (!Number.isFinite(inv.expiresAt) || inv.expiresAt <= now) return null;
    return inv;
  }

  async getInvite(codeHash) {
    return this.invites.get(codeHash) || null;
  }

  async deleteInvite(codeHash) {
    this.invites.delete(codeHash);
    this.scheduleSave();
  }

  async savePairing(a, b, meta) {
    if (!this.pairings.has(a)) this.pairings.set(a, new Map());
    if (!this.pairings.has(b)) this.pairings.set(b, new Map());
    this.pairings.get(a).set(b, meta);
    this.pairings.get(b).set(a, meta);
    await this.flush();
  }

  async deletePairing(a, b) {
    this.pairings.get(a)?.delete(b);
    this.pairings.get(b)?.delete(a);
    this.scheduleSave();
  }

  async isPaired(a, b) {
    return Boolean(this.pairings.get(a)?.has(b));
  }

  async listPeersFor(deviceId) {
    const map = this.pairings.get(deviceId);
    return map ? Array.from(map.entries()) : [];
  }

  async getPendingEnvelopes(deviceId) {
    const now = Date.now();
    return (this.pendingEnvelopes.get(deviceId) || [])
      .filter((e) => Number.isFinite(e.expiresAt) && e.expiresAt > now)
      .map(({ _sizeBytes, deliveryAttempts, ...clean }) => clean);
  }

  async enqueueEnvelope(env, limits) {
    const ackKey = scopedAckKey(env.recipientDeviceId, env.id);
    if (this.recentAckedIds.has(ackKey) || this.quarantine.has(ackKey)) {
      return { stored: false, duplicate: true };
    }
    const list = this.pendingEnvelopes.get(env.recipientDeviceId) || [];
    if (list.some((e) => e.id === env.id)) {
      return { stored: false, duplicate: true };
    }
    if (list.length >= limits.maxPerDevice) {
      return { stored: false, error: 'Queue full', status: 429 };
    }
    const fromSender = list.filter((e) => e.senderDeviceId === env.senderDeviceId).length;
    if (fromSender >= limits.maxPerSender) {
      return { stored: false, error: 'Sender queue quota reached', status: 429 };
    }
    const envBytes = Buffer.byteLength(JSON.stringify(env), 'utf8');
    const curBytes = list.reduce((sum, e) => sum + (e._sizeBytes || Buffer.byteLength(JSON.stringify(e), 'utf8')), 0);
    if (curBytes + envBytes > limits.maxBytesPerDevice) {
      return { stored: false, error: 'Queue byte quota reached', status: 429 };
    }
    list.push({ ...env, _sizeBytes: envBytes, deliveryAttempts: 0 });
    this.pendingEnvelopes.set(env.recipientDeviceId, list);
    await this.flush();
    return { stored: true, duplicate: false };
  }

  async ackEnvelopes(deviceId, ids, now) {
    const list = this.pendingEnvelopes.get(deviceId) || [];
    const owned = new Set(list.map((e) => e.id));
    const toRemove = new Set();
    for (const id of ids) {
      if (owned.has(id)) {
        toRemove.add(id);
        this.recentAckedIds.set(scopedAckKey(deviceId, id), now);
      }
    }
    if (toRemove.size === 0) return list.length;
    const remaining = list.filter((e) => !toRemove.has(e.id));
    if (remaining.length === 0) this.pendingEnvelopes.delete(deviceId);
    else this.pendingEnvelopes.set(deviceId, remaining);
    await this.flush();
    return remaining.length;
  }

  async rejectEnvelopes(deviceId, items, now) {
    const list = this.pendingEnvelopes.get(deviceId) || [];
    const byId = new Map(list.map((e) => [e.id, e]));
    const removeIds = new Set();
    for (const { id, reason } of items) {
      const env = byId.get(id);
      if (!env) continue;
      removeIds.add(id);
      const qKey = scopedAckKey(deviceId, id);
      if (this.quarantine.size >= MAX_QUARANTINE_ITEMS) {
        const first = this.quarantine.keys().next().value;
        if (first) this.quarantine.delete(first);
      }
      this.quarantine.set(qKey, {
        recipientDeviceId: deviceId,
        envelopeId: id,
        senderDeviceId: env.senderDeviceId,
        reason,
        quarantinedAt: now,
        expiresAt: now + QUARANTINE_TTL_MS,
      });
      this.recentAckedIds.set(qKey, now);
    }
    if (removeIds.size === 0) return list.length;
    const remaining = list.filter((e) => !removeIds.has(e.id));
    if (remaining.length === 0) this.pendingEnvelopes.delete(deviceId);
    else this.pendingEnvelopes.set(deviceId, remaining);
    await this.flush();
    return remaining.length;
  }

  async deleteEnvelopesBetween(a, b) {
    const dropFrom = (owner, other) => {
      const list = this.pendingEnvelopes.get(owner);
      if (!list) return;
      const kept = list.filter((e) => e.senderDeviceId !== other);
      if (kept.length === 0) this.pendingEnvelopes.delete(owner);
      else this.pendingEnvelopes.set(owner, kept);
    };
    dropFrom(a, b);
    dropFrom(b, a);
    this.scheduleSave();
  }

  async getBlobMeta(blobId) {
    return this.blobs.get(blobId) || null;
  }

  async saveBlobMeta(meta) {
    if (this.blobs.has(meta.blobId)) {
      return { ok: false, conflict: true };
    }
    this.blobs.set(meta.blobId, meta);
    this.scheduleSave();
    return { ok: true };
  }

  async deleteBlobMeta(blobId) {
    const existed = this.blobs.delete(blobId);
    if (existed) await this.flush();
    return existed;
  }

  async listBlobsBetween(a, b) {
    const out = [];
    for (const meta of this.blobs.values()) {
      const pairMatch =
        (meta.senderDeviceId === a && meta.recipientDeviceId === b) ||
        (meta.senderDeviceId === b && meta.recipientDeviceId === a);
      if (pairMatch) out.push(meta);
    }
    return out;
  }

  async getBlobUsage(deviceId) {
    let deviceBytes = 0;
    let deviceCount = 0;
    let globalBytes = 0;
    let globalCount = 0;
    for (const meta of this.blobs.values()) {
      globalBytes += meta.sizeBytes || 0;
      globalCount++;
      if (meta.senderDeviceId === deviceId) {
        deviceBytes += meta.sizeBytes || 0;
        deviceCount++;
      }
    }
    return { deviceBytes, deviceCount, globalBytes, globalCount };
  }

  async listAllBlobIds() {
    return new Set(this.blobs.keys());
  }

  async setPushToken(deviceId, token, platform = 'android') {
    if (!token) {
      this.pushTokens.delete(deviceId);
    } else {
      this.pushTokens.set(deviceId, { token, platform, updatedAt: Date.now() });
    }
    await this.flush();
  }

  async getPushToken(deviceId) {
    return this.pushTokens.get(deviceId)?.token || null;
  }

  async setShowLastSeen(deviceId, showLastSeen) {
    this.privacyPrefs.set(deviceId, { showLastSeen: Boolean(showLastSeen) });
    await this.flush();
  }

  async getShowLastSeen(deviceId) {
    const rec = this.privacyPrefs.get(deviceId);
    return rec ? rec.showLastSeen !== false : true;
  }

  async bufferCallSignal(recipientDeviceId, fromDeviceId, envelope, ttlMs = CALL_SIGNAL_TTL_MS) {
    const now = Date.now();
    const list = (this.pendingCallSignals.get(recipientDeviceId) || []).filter((x) => x.expiresAt > now);
    if (list.length >= 64) list.shift();
    list.push({ fromDeviceId, envelope, expiresAt: now + ttlMs });
    this.pendingCallSignals.set(recipientDeviceId, list);
  }

  async popBufferedCallSignals(recipientDeviceId) {
    const now = Date.now();
    const list = (this.pendingCallSignals.get(recipientDeviceId) || []).filter((x) => x.expiresAt > now);
    this.pendingCallSignals.delete(recipientDeviceId);
    return list;
  }

  async sweepExpired(now = Date.now()) {
    let changed = false;
    const expiredBlobIds = [];
    for (const [k, v] of this.nonces.entries()) {
      if (!Number.isFinite(v.expiresAt) || v.expiresAt <= now) {
        this.nonces.delete(k);
        changed = true;
      }
    }
    for (const [k, v] of this.invites.entries()) {
      if (!Number.isFinite(v.expiresAt) || v.expiresAt <= now) {
        this.invites.delete(k);
        changed = true;
      }
    }
    for (const [k, ts] of this.recentAckedIds.entries()) {
      if (!Number.isFinite(ts) || now - ts > ACKED_ID_TTL_MS) {
        this.recentAckedIds.delete(k);
        changed = true;
      }
    }
    for (const [k, q] of this.quarantine.entries()) {
      if (!Number.isFinite(q.expiresAt) || q.expiresAt <= now) {
        this.quarantine.delete(k);
        changed = true;
      }
    }
    for (const [devId, list] of this.pendingEnvelopes.entries()) {
      // Strictly purge falsy / NaN / expired entries (fixes old `e.expiresAt || now + 1` bug)
      const kept = list.filter((e) => Number.isFinite(e.expiresAt) && e.expiresAt > now);
      if (kept.length !== list.length) {
        changed = true;
        if (kept.length === 0) this.pendingEnvelopes.delete(devId);
        else this.pendingEnvelopes.set(devId, kept);
      }
    }
    for (const [id, meta] of this.blobs.entries()) {
      if (!Number.isFinite(meta.expiresAt) || meta.expiresAt <= now) {
        expiredBlobIds.push(id);
        this.blobs.delete(id);
        changed = true;
      }
    }
    for (const [recId, list] of this.pendingCallSignals.entries()) {
      const kept = list.filter((x) => x.expiresAt > now);
      if (kept.length === 0) this.pendingCallSignals.delete(recId);
      else this.pendingCallSignals.set(recId, kept);
    }
    if (changed) this.scheduleSave();
    return expiredBlobIds;
  }
}

/**
 * Production Postgres/Neon StateStore (enabled automatically when DATABASE_URL is set).
 * Uses transactional atomic nonce/invite consumption and versioned migrations.
 */
export class PostgresStateStore {
  constructor(databaseUrl) {
    this.databaseUrl = databaseUrl;
    this.kind = 'postgres';
    this.pool = null;
  }

  async init() {
    const pgMod = await import('pg');
    const Pool = pgMod.default?.Pool || pgMod.Pool;
    this.pool = new Pool({
      connectionString: this.databaseUrl,
      max: Number(process.env.PG_POOL_MAX || 8),
      ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: true },
    });
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        token_hash TEXT UNIQUE NOT NULL,
        public_keys JSONB NOT NULL,
        last_seen_at BIGINT
      );
      CREATE TABLE IF NOT EXISTS nonces (
        nonce_hash TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        expires_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        code_hash TEXT PRIMARY KEY,
        invite_id TEXT NOT NULL,
        creator_device_id TEXT NOT NULL,
        expires_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairings (
        device_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        paired_at BIGINT NOT NULL,
        PRIMARY KEY (device_id, peer_id)
      );
      CREATE TABLE IF NOT EXISTS pending_envelopes (
        recipient_device_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        sender_device_id TEXT NOT NULL,
        envelope JSONB NOT NULL,
        size_bytes INTEGER NOT NULL,
        expires_at BIGINT NOT NULL,
        delivery_attempts INTEGER NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (recipient_device_id, envelope_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pending_env_rec ON pending_envelopes(recipient_device_id, created_at);
      CREATE TABLE IF NOT EXISTS recent_acked_ids (
        recipient_device_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        acked_at BIGINT NOT NULL,
        PRIMARY KEY (recipient_device_id, envelope_id)
      );
      CREATE TABLE IF NOT EXISTS quarantine (
        recipient_device_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        sender_device_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        quarantined_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY (recipient_device_id, envelope_id)
      );
      CREATE TABLE IF NOT EXISTS blob_meta (
        blob_id TEXT PRIMARY KEY,
        sender_device_id TEXT NOT NULL,
        recipient_device_id TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_tokens (
        device_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'android',
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS privacy_prefs (
        device_id TEXT PRIMARY KEY,
        show_last_seen BOOLEAN NOT NULL DEFAULT TRUE
      );
      CREATE TABLE IF NOT EXISTS pending_call_signals (
        id BIGSERIAL PRIMARY KEY,
        recipient_device_id TEXT NOT NULL,
        from_device_id TEXT NOT NULL,
        envelope JSONB NOT NULL,
        expires_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_sig_rec ON pending_call_signals(recipient_device_id, expires_at);
      INSERT INTO schema_migrations (version, applied_at)
      VALUES (2, $1) ON CONFLICT (version) DO NOTHING;
    `, [Date.now()]);
  }

  async flush() {}
  async close() {
    if (this.pool) await this.pool.end();
  }

  async saveNonce(nonceHash, deviceId, expiresAt) {
    await this.pool.query(
      'INSERT INTO nonces (nonce_hash, device_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (nonce_hash) DO UPDATE SET device_id = $2, expires_at = $3',
      [nonceHash, deviceId, expiresAt],
    );
  }

  async consumeNonce(nonceHash, deviceId, now) {
    const res = await this.pool.query(
      'DELETE FROM nonces WHERE nonce_hash = $1 RETURNING device_id, expires_at',
      [nonceHash],
    );
    const row = res.rows[0];
    if (!row) return false;
    return row.device_id === deviceId && Number(row.expires_at) > now;
  }

  _mapDevice(row) {
    if (!row) return null;
    return {
      deviceId: row.device_id,
      tokenHash: row.token_hash,
      publicKeys: row.public_keys,
      lastSeenAt: row.last_seen_at !== null ? Number(row.last_seen_at) : null,
    };
  }

  async getDevice(deviceId) {
    const r = await this.pool.query('SELECT * FROM devices WHERE device_id = $1', [deviceId]);
    return this._mapDevice(r.rows[0]);
  }

  async getDeviceByTokenHash(tokenHash) {
    const r = await this.pool.query('SELECT * FROM devices WHERE token_hash = $1', [tokenHash]);
    return this._mapDevice(r.rows[0]);
  }

  async insertDeviceIfAbsent(dev) {
    const r = await this.pool.query(
      `INSERT INTO devices (device_id, token_hash, public_keys, last_seen_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (device_id) DO NOTHING`,
      [dev.deviceId, dev.tokenHash, JSON.stringify(dev.publicKeys), dev.lastSeenAt],
    );
    return r.rowCount > 0;
  }

  async upsertDevice(dev) {
    await this.pool.query(
      `INSERT INTO devices (device_id, token_hash, public_keys, last_seen_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (device_id) DO UPDATE SET
         token_hash = EXCLUDED.token_hash,
         last_seen_at = EXCLUDED.last_seen_at
       WHERE devices.public_keys->>'fingerprint' = EXCLUDED.public_keys->>'fingerprint'`,
      [dev.deviceId, dev.tokenHash, JSON.stringify(dev.publicKeys), dev.lastSeenAt],
    );
  }

  async touchDeviceLastSeen(deviceId, ts) {
    await this.pool.query('UPDATE devices SET last_seen_at = $2 WHERE device_id = $1', [deviceId, ts]);
  }

  async saveInvite(codeHash, invite) {
    await this.pool.query(
      'INSERT INTO invites (code_hash, invite_id, creator_device_id, expires_at) VALUES ($1, $2, $3, $4)',
      [codeHash, invite.inviteId, invite.creatorDeviceId, invite.expiresAt],
    );
  }

  async countActiveInvites(deviceId, now) {
    const r = await this.pool.query(
      'SELECT COUNT(*)::int AS c FROM invites WHERE creator_device_id = $1 AND expires_at > $2',
      [deviceId, now],
    );
    return r.rows[0]?.c || 0;
  }

  async consumeInvite(codeHash, now) {
    const r = await this.pool.query(
      'DELETE FROM invites WHERE code_hash = $1 RETURNING invite_id, creator_device_id, expires_at',
      [codeHash],
    );
    const row = r.rows[0];
    if (!row || Number(row.expires_at) <= now) return null;
    return {
      inviteId: row.invite_id,
      creatorDeviceId: row.creator_device_id,
      expiresAt: Number(row.expires_at),
    };
  }

  async getInvite(codeHash) {
    const r = await this.pool.query('SELECT * FROM invites WHERE code_hash = $1', [codeHash]);
    const row = r.rows[0];
    if (!row) return null;
    return {
      inviteId: row.invite_id,
      creatorDeviceId: row.creator_device_id,
      expiresAt: Number(row.expires_at),
    };
  }

  async deleteInvite(codeHash) {
    await this.pool.query('DELETE FROM invites WHERE code_hash = $1', [codeHash]);
  }

  async savePairing(a, b, meta) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO pairings (device_id, peer_id, conversation_id, paired_at) VALUES ($1,$2,$3,$4) ON CONFLICT (device_id, peer_id) DO UPDATE SET conversation_id=$3, paired_at=$4',
        [a, b, meta.conversationId, meta.pairedAt],
      );
      await client.query(
        'INSERT INTO pairings (device_id, peer_id, conversation_id, paired_at) VALUES ($1,$2,$3,$4) ON CONFLICT (device_id, peer_id) DO UPDATE SET conversation_id=$3, paired_at=$4',
        [b, a, meta.conversationId, meta.pairedAt],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deletePairing(a, b) {
    await this.pool.query(
      'DELETE FROM pairings WHERE (device_id = $1 AND peer_id = $2) OR (device_id = $2 AND peer_id = $1)',
      [a, b],
    );
  }

  async isPaired(a, b) {
    const r = await this.pool.query(
      'SELECT 1 FROM pairings WHERE device_id = $1 AND peer_id = $2 LIMIT 1',
      [a, b],
    );
    return r.rowCount > 0;
  }

  async listPeersFor(deviceId) {
    const r = await this.pool.query(
      'SELECT peer_id, conversation_id, paired_at FROM pairings WHERE device_id = $1',
      [deviceId],
    );
    return r.rows.map((row) => [
      row.peer_id,
      { conversationId: row.conversation_id, pairedAt: Number(row.paired_at) },
    ]);
  }

  async getPendingEnvelopes(deviceId) {
    const r = await this.pool.query(
      'SELECT envelope FROM pending_envelopes WHERE recipient_device_id = $1 AND expires_at > $2 ORDER BY created_at ASC',
      [deviceId, Date.now()],
    );
    return r.rows.map((row) => row.envelope);
  }

  async enqueueEnvelope(env, limits) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ack = await client.query(
        'SELECT 1 FROM recent_acked_ids WHERE recipient_device_id=$1 AND envelope_id=$2 UNION SELECT 1 FROM quarantine WHERE recipient_device_id=$1 AND envelope_id=$2 LIMIT 1',
        [env.recipientDeviceId, env.id],
      );
      if (ack.rowCount > 0) {
        await client.query('ROLLBACK');
        return { stored: false, duplicate: true };
      }
      const dup = await client.query(
        'SELECT 1 FROM pending_envelopes WHERE recipient_device_id=$1 AND envelope_id=$2 LIMIT 1',
        [env.recipientDeviceId, env.id],
      );
      if (dup.rowCount > 0) {
        await client.query('ROLLBACK');
        return { stored: false, duplicate: true };
      }
      const stats = await client.query(
        `SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(size_bytes), 0)::bigint AS total_bytes,
          COUNT(*) FILTER (WHERE sender_device_id = $2)::int AS sender_count
         FROM pending_envelopes WHERE recipient_device_id = $1`,
        [env.recipientDeviceId, env.senderDeviceId],
      );
      const s = stats.rows[0];
      const envBytes = Buffer.byteLength(JSON.stringify(env), 'utf8');
      if (s.total >= limits.maxPerDevice) {
        await client.query('ROLLBACK');
        return { stored: false, error: 'Queue full', status: 429 };
      }
      if (s.sender_count >= limits.maxPerSender) {
        await client.query('ROLLBACK');
        return { stored: false, error: 'Sender queue quota reached', status: 429 };
      }
      if (Number(s.total_bytes) + envBytes > limits.maxBytesPerDevice) {
        await client.query('ROLLBACK');
        return { stored: false, error: 'Queue byte quota reached', status: 429 };
      }
      const ins = await client.query(
        `INSERT INTO pending_envelopes (recipient_device_id, envelope_id, sender_device_id, envelope, size_bytes, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (recipient_device_id, envelope_id) DO NOTHING
         RETURNING envelope_id`,
        [env.recipientDeviceId, env.id, env.senderDeviceId, JSON.stringify(env), envBytes, env.expiresAt, Date.now()],
      );
      if (ins.rowCount === 0) {
        await client.query('ROLLBACK');
        return { stored: false, duplicate: true };
      }
      await client.query('COMMIT');
      return { stored: true, duplicate: false };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async ackEnvelopes(deviceId, ids, now) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const del = await client.query(
        'DELETE FROM pending_envelopes WHERE recipient_device_id = $1 AND envelope_id = ANY($2::text[]) RETURNING envelope_id',
        [deviceId, ids],
      );
      for (const row of del.rows) {
        await client.query(
          'INSERT INTO recent_acked_ids (recipient_device_id, envelope_id, acked_at) VALUES ($1,$2,$3) ON CONFLICT (recipient_device_id, envelope_id) DO UPDATE SET acked_at = $3',
          [deviceId, row.envelope_id, now],
        );
      }
      const rem = await client.query(
        'SELECT COUNT(*)::int AS c FROM pending_envelopes WHERE recipient_device_id = $1',
        [deviceId],
      );
      await client.query('COMMIT');
      return rem.rows[0]?.c || 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async rejectEnvelopes(deviceId, items, now) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const { id, reason } of items) {
        const del = await client.query(
          'DELETE FROM pending_envelopes WHERE recipient_device_id = $1 AND envelope_id = $2 RETURNING sender_device_id',
          [deviceId, id],
        );
        if (del.rowCount > 0) {
          await client.query(
            `INSERT INTO quarantine (recipient_device_id, envelope_id, sender_device_id, reason, quarantined_at, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (recipient_device_id, envelope_id) DO UPDATE SET reason=$4, expires_at=$6`,
            [deviceId, id, del.rows[0].sender_device_id, reason, now, now + QUARANTINE_TTL_MS],
          );
          await client.query(
            'INSERT INTO recent_acked_ids (recipient_device_id, envelope_id, acked_at) VALUES ($1,$2,$3) ON CONFLICT (recipient_device_id, envelope_id) DO UPDATE SET acked_at = $3',
            [deviceId, id, now],
          );
        }
      }
      const rem = await client.query(
        'SELECT COUNT(*)::int AS c FROM pending_envelopes WHERE recipient_device_id = $1',
        [deviceId],
      );
      await client.query('COMMIT');
      return rem.rows[0]?.c || 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteEnvelopesBetween(a, b) {
    await this.pool.query(
      'DELETE FROM pending_envelopes WHERE (recipient_device_id=$1 AND sender_device_id=$2) OR (recipient_device_id=$2 AND sender_device_id=$1)',
      [a, b],
    );
  }

  async getBlobMeta(blobId) {
    const r = await this.pool.query('SELECT * FROM blob_meta WHERE blob_id = $1', [blobId]);
    const row = r.rows[0];
    if (!row) return null;
    return {
      blobId: row.blob_id,
      senderDeviceId: row.sender_device_id,
      recipientDeviceId: row.recipient_device_id,
      sizeBytes: Number(row.size_bytes),
      expiresAt: Number(row.expires_at),
    };
  }

  async saveBlobMeta(meta) {
    const r = await this.pool.query(
      'INSERT INTO blob_meta (blob_id, sender_device_id, recipient_device_id, size_bytes, expires_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (blob_id) DO NOTHING',
      [meta.blobId, meta.senderDeviceId, meta.recipientDeviceId, meta.sizeBytes, meta.expiresAt],
    );
    return r.rowCount > 0 ? { ok: true } : { ok: false, conflict: true };
  }

  async deleteBlobMeta(blobId) {
    const r = await this.pool.query('DELETE FROM blob_meta WHERE blob_id = $1', [blobId]);
    return r.rowCount > 0;
  }

  async listBlobsBetween(a, b) {
    const r = await this.pool.query(
      'SELECT * FROM blob_meta WHERE (sender_device_id=$1 AND recipient_device_id=$2) OR (sender_device_id=$2 AND recipient_device_id=$1)',
      [a, b],
    );
    return r.rows.map((row) => ({
      blobId: row.blob_id,
      senderDeviceId: row.sender_device_id,
      recipientDeviceId: row.recipient_device_id,
      sizeBytes: Number(row.size_bytes),
      expiresAt: Number(row.expires_at),
    }));
  }

  async getBlobUsage(deviceId) {
    const r = await this.pool.query(
      `SELECT
        COUNT(*)::int AS global_count,
        COALESCE(SUM(size_bytes), 0)::bigint AS global_bytes,
        COUNT(*) FILTER (WHERE sender_device_id = $1)::int AS device_count,
        COALESCE(SUM(size_bytes) FILTER (WHERE sender_device_id = $1), 0)::bigint AS device_bytes
       FROM blob_meta`,
      [deviceId],
    );
    const s = r.rows[0];
    return {
      deviceBytes: Number(s.device_bytes),
      deviceCount: s.device_count,
      globalBytes: Number(s.global_bytes),
      globalCount: s.global_count,
    };
  }

  async listAllBlobIds() {
    const r = await this.pool.query('SELECT blob_id FROM blob_meta');
    return new Set(r.rows.map((row) => row.blob_id));
  }

  async setPushToken(deviceId, token, platform = 'android') {
    if (!token) {
      await this.pool.query('DELETE FROM push_tokens WHERE device_id = $1', [deviceId]);
    } else {
      await this.pool.query(
        'INSERT INTO push_tokens (device_id, token, platform, updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT (device_id) DO UPDATE SET token=$2, platform=$3, updated_at=$4',
        [deviceId, token, platform, Date.now()],
      );
    }
  }

  async getPushToken(deviceId) {
    const r = await this.pool.query('SELECT token FROM push_tokens WHERE device_id = $1', [deviceId]);
    return r.rows[0]?.token || null;
  }

  async setShowLastSeen(deviceId, showLastSeen) {
    await this.pool.query(
      'INSERT INTO privacy_prefs (device_id, show_last_seen) VALUES ($1,$2) ON CONFLICT (device_id) DO UPDATE SET show_last_seen=$2',
      [deviceId, Boolean(showLastSeen)],
    );
  }

  async getShowLastSeen(deviceId) {
    const r = await this.pool.query('SELECT show_last_seen FROM privacy_prefs WHERE device_id = $1', [deviceId]);
    return r.rowCount === 0 ? true : Boolean(r.rows[0].show_last_seen);
  }

  async bufferCallSignal(recipientDeviceId, fromDeviceId, envelope, ttlMs = CALL_SIGNAL_TTL_MS) {
    await this.pool.query(
      'INSERT INTO pending_call_signals (recipient_device_id, from_device_id, envelope, expires_at) VALUES ($1,$2,$3,$4)',
      [recipientDeviceId, fromDeviceId, JSON.stringify(envelope), Date.now() + ttlMs],
    );
  }

  async popBufferedCallSignals(recipientDeviceId) {
    const r = await this.pool.query(
      'DELETE FROM pending_call_signals WHERE recipient_device_id = $1 RETURNING from_device_id, envelope, expires_at',
      [recipientDeviceId],
    );
    const now = Date.now();
    return r.rows
      .filter((row) => Number(row.expires_at) > now)
      .map((row) => ({
        fromDeviceId: row.from_device_id,
        envelope: row.envelope,
        expiresAt: Number(row.expires_at),
      }));
  }

  async sweepExpired(now = Date.now()) {
    await this.pool.query('DELETE FROM pending_call_signals WHERE expires_at <= $1', [now]);
    await this.pool.query('DELETE FROM nonces WHERE expires_at <= $1', [now]);
    await this.pool.query('DELETE FROM invites WHERE expires_at <= $1', [now]);
    await this.pool.query('DELETE FROM recent_acked_ids WHERE acked_at <= $1', [now - ACKED_ID_TTL_MS]);
    await this.pool.query('DELETE FROM quarantine WHERE expires_at <= $1', [now]);
    await this.pool.query('DELETE FROM pending_envelopes WHERE expires_at <= $1', [now]);
    const expBlobs = await this.pool.query(
      'DELETE FROM blob_meta WHERE expires_at <= $1 RETURNING blob_id',
      [now],
    );
    return expBlobs.rows.map((r) => r.blob_id);
  }
}

export class LocalFsBlobStore {
  constructor(blobsDir) {
    this.blobsDir = path.resolve(blobsDir);
    this.kind = 'local-fs';
    this.activeUploads = new Set();
  }

  _filePath(blobId) {
    const safe = safeBlobId(blobId);
    if (!safe) return null;
    const resolved = path.resolve(this.blobsDir, `${safe}.bin`);
    if (!resolved.startsWith(this.blobsDir + path.sep)) return null;
    return resolved;
  }

  async init(knownBlobIds) {
    await fsp.mkdir(this.blobsDir, { recursive: true });
    // Sweep orphaned .tmp and .bin files not present in state store
    const entries = await fsp.readdir(this.blobsDir).catch(() => []);
    for (const name of entries) {
      if (name.endsWith('.tmp')) {
        await fsp.unlink(path.join(this.blobsDir, name)).catch(() => {});
      } else if (name.endsWith('.bin') && knownBlobIds) {
        const id = name.slice(0, -4);
        if (!knownBlobIds.has(id)) {
          await fsp.unlink(path.join(this.blobsDir, name)).catch(() => {});
        }
      }
    }
  }

  reserve(blobId) {
    if (this.activeUploads.has(blobId)) return false;
    this.activeUploads.add(blobId);
    return true;
  }

  release(blobId) {
    this.activeUploads.delete(blobId);
  }

  async putFromStream(blobId, req, maxBytes, timeoutMs = 60_000) {
    const fp = this._filePath(blobId);
    if (!fp) throw Object.assign(new Error('Invalid blob path'), { status: 400 });
    const tmpFp = `${fp}.${crypto.randomUUID()}.tmp`;

    return new Promise((resolve, reject) => {
      let bytes = 0;
      let done = false;
      const out = fs.createWriteStream(tmpFp, { mode: 0o600 });
      const idleTimer = setTimeout(() => {
        fail(Object.assign(new Error('Upload timed out'), { status: 408 }));
        req.destroy();
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(idleTimer);
        out.destroy();
        fsp.unlink(tmpFp).catch(() => {});
      };

      const fail = (err) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      };

      req.on('data', (chunk) => {
        idleTimer.refresh();
        bytes += chunk.length;
        if (bytes > maxBytes) {
          fail(Object.assign(new Error('Encrypted blob exceeds size limit'), { status: 413 }));
          req.destroy();
        }
      });
      req.on('aborted', () => fail(Object.assign(new Error('Upload aborted'), { status: 499 })));
      req.on('close', () => {
        if (!req.complete) fail(Object.assign(new Error('Upload closed early'), { status: 499 }));
      });
      req.on('error', () => fail(Object.assign(new Error('Upload stream error'), { status: 500 })));
      out.on('error', () => fail(Object.assign(new Error('Storage write error'), { status: 500 })));
      out.on('finish', async () => {
        if (done) return;
        clearTimeout(idleTimer);
        if (bytes === 0) {
          return fail(Object.assign(new Error('Empty encrypted blob'), { status: 400 }));
        }
        try {
          await fsp.rename(tmpFp, fp);
          done = true;
          resolve(bytes);
        } catch (err) {
          fail(Object.assign(new Error('Failed to finalize blob'), { status: 500, cause: err }));
        }
      });

      req.pipe(out);
    });
  }

  async openReadStream(blobId) {
    const fp = this._filePath(blobId);
    if (!fp) return null;
    try {
      await fsp.access(fp);
      return fs.createReadStream(fp);
    } catch {
      return null;
    }
  }

  async delete(blobId) {
    const fp = this._filePath(blobId);
    if (fp) await fsp.unlink(fp).catch(() => {});
  }
}

/**
 * Zero-dependency AWS SigV4 BlobStore for Cloudflare R2 or any S3-compatible bucket.
 * Configured via R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.
 */
export class S3BlobStore {
  constructor({ endpoint, bucket, accessKeyId, secretAccessKey, region = 'auto' }) {
    this.endpoint = endpoint.replace(/\/+$/, '');
    this.bucket = bucket;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.region = region;
    this.kind = 's3-r2';
    this.activeUploads = new Set();
  }

  async init() {}

  reserve(blobId) {
    if (this.activeUploads.has(blobId)) return false;
    this.activeUploads.add(blobId);
    return true;
  }

  release(blobId) {
    this.activeUploads.delete(blobId);
  }

  _objectKey(blobId) {
    const safe = safeBlobId(blobId);
    if (!safe) return null;
    return `blobs/${safe}.bin`;
  }

  _sign({ method, key, payloadHash, contentType, contentLength }) {
    const url = new URL(`${this.endpoint}/${this.bucket}/${key}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const service = 's3';
    const host = url.host;

    const headers = {
      host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
    };
    if (contentType) headers['content-type'] = contentType;
    if (contentLength !== undefined) headers['content-length'] = String(contentLength);

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [
      method,
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${this.region}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');

    const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
    const kDate = hmac(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    delete headers.host;
    return { url: url.toString(), headers };
  }

  async putFromStream(blobId, req, maxBytes, timeoutMs = 60_000) {
    const key = this._objectKey(blobId);
    if (!key) throw Object.assign(new Error('Invalid blob key'), { status: 400 });

    const chunks = [];
    let bytes = 0;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(Object.assign(new Error('Upload timed out'), { status: 408 }));
        req.destroy();
      }, timeoutMs);
      req.on('data', (chunk) => {
        timer.refresh();
        bytes += chunk.length;
        if (bytes > maxBytes) {
          clearTimeout(timer);
          reject(Object.assign(new Error('Encrypted blob exceeds size limit'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        clearTimeout(timer);
        resolve();
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    if (bytes === 0) throw Object.assign(new Error('Empty encrypted blob'), { status: 400 });

    const body = Buffer.concat(chunks, bytes);
    const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
    const { url, headers } = this._sign({
      method: 'PUT',
      key,
      payloadHash,
      contentType: 'application/octet-stream',
      contentLength: body.length,
    });
    const res = await fetch(url, { method: 'PUT', headers, body });
    if (!res.ok) {
      throw Object.assign(new Error(`Object storage PUT failed (${res.status})`), { status: 502 });
    }
    return body.length;
  }

  async openReadStream(blobId) {
    const key = this._objectKey(blobId);
    if (!key) return null;
    const { url, headers } = this._sign({
      method: 'GET',
      key,
      payloadHash: 'UNSIGNED-PAYLOAD',
    });
    const res = await fetch(url, { method: 'GET', headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Object storage GET failed (${res.status})`);
    const { Readable } = await import('node:stream');
    return Readable.fromWeb(res.body);
  }

  async delete(blobId) {
    const key = this._objectKey(blobId);
    if (!key) return;
    const { url, headers } = this._sign({
      method: 'DELETE',
      key,
      payloadHash: 'UNSIGNED-PAYLOAD',
    });
    await fetch(url, { method: 'DELETE', headers }).catch(() => {});
  }
}

export async function createRelayStores({ dataDir }) {
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  const r2Endpoint = (process.env.R2_ENDPOINT || '').trim();
  const r2Bucket = (process.env.R2_BUCKET || '').trim();
  const r2Access = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const r2Secret = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const requireDurable = process.env.REQUIRE_DURABLE_STORAGE === 'true';

  const hasR2 = Boolean(r2Endpoint && r2Bucket && r2Access && r2Secret);

  if (requireDurable && (!databaseUrl || !hasR2)) {
    throw new Error(
      'REQUIRE_DURABLE_STORAGE=true requires DATABASE_URL and R2_ENDPOINT/R2_BUCKET/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY',
    );
  }

  const stateStore = databaseUrl
    ? new PostgresStateStore(databaseUrl)
    : new JsonFileStateStore(path.join(dataDir, 'relay_state.json'));

  await stateStore.init();

  const blobStore = hasR2
    ? new S3BlobStore({
        endpoint: r2Endpoint,
        bucket: r2Bucket,
        accessKeyId: r2Access,
        secretAccessKey: r2Secret,
        region: process.env.R2_REGION || 'auto',
      })
    : new LocalFsBlobStore(path.join(dataDir, 'blobs'));

  const knownBlobIds = await stateStore.listAllBlobIds();
  await blobStore.init(knownBlobIds);

  return { stateStore, blobStore, nonceTtlMs: NONCE_TTL_MS };
}
