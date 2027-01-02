/**
 * Encrypted local SQLite (SQLCipher) storage with versioned migrations (Phase 1).
 *
 * Schema v2 preserves all v1.0–v1.5 rows and adds:
 * - Key pinning columns on paired_peers (verified, key_changed, previous_fingerprint)
 * - Durable media retry state on messages (media_ref_json, media_state)
 * - Separate outbound read receipt flag (read_receipt_sent)
 * - Cursor pagination index & full-DB starred messages query
 * - Vault file encryption flag (media_items.encrypted)
 * - Persistent outbox (edits, deletes, read receipts), tombstones, pending_edits, quarantine
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import { deleteVaultFile } from './media';

export const DEFAULT_SERVER_URL = 'https://cove-rn.onrender.com';
export const DEFAULT_TURN_URLS = [
  'turn:global.relay.metered.ca:80',
  'turn:global.relay.metered.ca:80?transport=tcp',
  'turn:global.relay.metered.ca:443',
  'turns:global.relay.metered.ca:443?transport=tcp',
];

export type MediaKind = 'photo' | 'video' | 'audio';
export type MediaDirection = 'sent' | 'received' | 'local';
export type MediaState = 'none' | 'pending' | 'done' | 'failed' | 'expired';
export type CallStatus = 'completed' | 'missed' | 'declined' | 'outgoing';
export type CallDirection = 'incoming' | 'outgoing';

export interface LocalProfile {
  deviceId: string;
  authToken: string;
  displayName: string;
  serverUrl: string;
  fingerprint: string;
}

export interface PairedPeer {
  deviceId: string;
  displayName: string;
  safetyNumber: string;
  pairedAt: number;
  lastSeenAt: number | null;
  conversationId: string | null;
  ecdhPublicJwk: string | null;
  ecdsaPublicJwk: string | null;
  fingerprint: string | null;
  verified?: boolean;
  keyChanged?: boolean;
  previousFingerprint?: string | null;
}

export interface StoredMessage {
  id: string;
  peerId: string;
  senderId: string;
  direction: 'sent' | 'received';
  text: string;
  replyToId: string | null;
  replyPreview: string | null;
  mediaId: string | null;
  mediaKind?: MediaKind | null;
  mediaRefJson?: string | null;
  mediaState?: MediaState;
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
  readReceiptSent?: boolean;
  editedAt: number | null;
  starred: boolean;
  createdAt: number;
}

export interface StoredMediaItem {
  id: string;
  kind: MediaKind;
  uri: string;
  title: string;
  mimeType: string;
  sizeBytes: number;
  saved: boolean;
  favourite: boolean;
  source: 'snap' | 'chat' | 'imported';
  direction: MediaDirection;
  encrypted?: boolean;
  createdAt: number;
}

export interface StoredCall {
  id: string;
  peerId: string;
  peerName: string;
  kind: 'audio' | 'video';
  direction: CallDirection;
  status: CallStatus;
  durationSec: number;
  createdAt: number;
}

export interface OutboxEntry {
  id: string;
  kind: 'edit' | 'delete' | 'receipt';
  peerId: string;
  targetId: string;
  payloadJson: string;
  attempts: number;
  nextRetryAt: number;
  createdAt: number;
}

export interface AppSettings {
  screenshotProtection: boolean;
  readReceipts: boolean;
  typingIndicator: boolean;
}

export interface StorageSecurityStatus {
  cipherActive: boolean;
  cipherVersion: string;
  keyInKeystore: boolean;
  secureDelete: boolean;
  messageCount: number;
  mediaCount: number;
  callCount: number;
  unencryptedMediaCount: number;
}

const DEFAULT_SETTINGS: AppSettings = {
  screenshotProtection: true,
  readReceipts: true,
  typingIndicator: true,
};

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const SECURE_KEYS = {
  dbKeyHex: 'cove_sqlcipher_key_hex_v1',
  deviceId: 'cove_device_id',
  authToken: 'cove_auth_token',
  displayName: 'cove_display_name',
  serverUrl: 'cove_server_url',
  fingerprint: 'cove_fingerprint',
  registrationSecret: 'cove_registration_secret',
  turnUsername: 'cove_turn_username',
  turnCredential: 'cove_turn_credential',
} as const;

const CURRENT_SCHEMA_VERSION = 2;

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let cachedCipherVersion = 'unavailable';
let cachedCipherActive = false;

let cachedProfile: LocalProfile | null = null;
let cachedSettings: AppSettings | null = null;
let cachedTurn: { username: string; credential: string } | null = null;
let cachedRegSecret: string | null = null;
let cachedDbKeyExists: boolean | null = null;

async function getOrCreateDbKeyHex(): Promise<string> {
  let keyHex = await SecureStore.getItemAsync(SECURE_KEYS.dbKeyHex, SECURE_STORE_OPTIONS);
  if (!keyHex || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    const bytes = await Crypto.getRandomBytesAsync(32);
    keyHex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    await SecureStore.setItemAsync(SECURE_KEYS.dbKeyHex, keyHex, SECURE_STORE_OPTIONS);
  }
  cachedDbKeyExists = true;
  return keyHex;
}

async function addColumnIfMissing(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const cols = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table});`);
  if (!cols.some((c) => c.name === column)) {
    await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

async function runMigrations(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS paired_peers (
      device_id TEXT PRIMARY KEY NOT NULL,
      display_name TEXT NOT NULL,
      safety_number TEXT NOT NULL,
      paired_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      conversation_id TEXT,
      ecdh_public_jwk TEXT,
      ecdsa_public_jwk TEXT,
      fingerprint TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      key_changed INTEGER NOT NULL DEFAULT 0,
      previous_fingerprint TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY NOT NULL,
      peer_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      text TEXT NOT NULL,
      reply_to_id TEXT,
      reply_preview TEXT,
      media_id TEXT,
      media_kind TEXT,
      media_ref_json TEXT,
      media_state TEXT NOT NULL DEFAULT 'none',
      status TEXT NOT NULL,
      read_receipt_sent INTEGER NOT NULL DEFAULT 0,
      edited_at INTEGER,
      starred INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_items (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      uri TEXT NOT NULL,
      title TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      saved INTEGER NOT NULL DEFAULT 0,
      favourite INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'local',
      encrypted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY NOT NULL,
      peer_id TEXT NOT NULL,
      peer_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      direction TEXT NOT NULL,
      status TEXT NOT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
  `);

  const verRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  const currentVersion = verRow?.user_version ?? 0;

  if (currentVersion < 2) {
    // Preserve all v1.0–v1.5 data safely (inspect PRAGMA table_info instead of blind catch)
    await addColumnIfMissing(db, 'paired_peers', 'conversation_id', 'TEXT');
    await addColumnIfMissing(db, 'paired_peers', 'ecdh_public_jwk', 'TEXT');
    await addColumnIfMissing(db, 'paired_peers', 'ecdsa_public_jwk', 'TEXT');
    await addColumnIfMissing(db, 'paired_peers', 'fingerprint', 'TEXT');
    await addColumnIfMissing(db, 'paired_peers', 'verified', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'paired_peers', 'key_changed', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'paired_peers', 'previous_fingerprint', 'TEXT');

    await addColumnIfMissing(db, 'messages', 'media_kind', 'TEXT');
    await addColumnIfMissing(db, 'messages', 'media_ref_json', 'TEXT');
    await addColumnIfMissing(db, 'messages', 'media_state', "TEXT NOT NULL DEFAULT 'none'");
    await addColumnIfMissing(db, 'messages', 'read_receipt_sent', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'messages', 'edited_at', 'INTEGER');
    await addColumnIfMissing(db, 'messages', 'starred', 'INTEGER NOT NULL DEFAULT 0');

    await addColumnIfMissing(db, 'media_items', 'direction', "TEXT NOT NULL DEFAULT 'local'");
    await addColumnIfMissing(db, 'media_items', 'encrypted', 'INTEGER NOT NULL DEFAULT 0');

    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(next_retry_at ASC);

      CREATE TABLE IF NOT EXISTS tombstones (
        message_id TEXT PRIMARY KEY NOT NULL,
        peer_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        deleted_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_edits (
        message_id TEXT PRIMARY KEY NOT NULL,
        sender_id TEXT NOT NULL,
        text TEXT NOT NULL,
        edited_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quarantine (
        envelope_id TEXT PRIMARY KEY NOT NULL,
        sender_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_peer_time_id
        ON messages(peer_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_peer_starred
        ON messages(peer_id, starred, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_media_created_at
        ON media_items(created_at DESC);

      UPDATE messages SET read_receipt_sent = 1 WHERE direction = 'received' AND status = 'read';
      UPDATE messages SET media_state = 'done' WHERE media_id IS NOT NULL AND media_state = 'none';
      PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};
    `);
  }
}

async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const dbKeyHex = await getOrCreateDbKeyHex();
      const db = await SQLite.openDatabaseAsync('cove_encrypted.db');

      await db.execAsync(`PRAGMA key = "x'${dbKeyHex}'";`);

      try {
        const cipherRow = await db.getFirstAsync<{ cipher_version?: string }>(
          'PRAGMA cipher_version;',
        );
        if (cipherRow?.cipher_version) {
          cachedCipherActive = true;
          cachedCipherVersion = `SQLCipher ${cipherRow.cipher_version} (AES-256)`;
        } else {
          cachedCipherActive = false;
          cachedCipherVersion = 'UNENCRYPTED SQLite (warning)';
        }
      } catch {
        cachedCipherActive = false;
        cachedCipherVersion = 'UNENCRYPTED SQLite (warning)';
      }

      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
        PRAGMA foreign_keys = ON;
        PRAGMA auto_vacuum = INCREMENTAL;
      `);

      await runMigrations(db);
      return db;
    })().catch((err) => {
      // Never poison dbPromise permanently on transient open failure
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

export async function getStorageSecurityStatus(): Promise<StorageSecurityStatus> {
  const db = await getDb();
  const [msgRow, mediaRow, callRow, unencRow] = await Promise.all([
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM messages'),
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM media_items'),
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM calls'),
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM media_items WHERE encrypted = 0'),
  ]);
  const keyExists =
    cachedDbKeyExists !== null
      ? cachedDbKeyExists
      : Boolean(await SecureStore.getItemAsync(SECURE_KEYS.dbKeyHex, SECURE_STORE_OPTIONS));
  cachedDbKeyExists = keyExists;
  return {
    cipherActive: cachedCipherActive,
    cipherVersion: cachedCipherVersion,
    keyInKeystore: keyExists,
    secureDelete: true,
    messageCount: msgRow?.c ?? 0,
    mediaCount: mediaRow?.c ?? 0,
    callCount: callRow?.c ?? 0,
    unencryptedMediaCount: unencRow?.c ?? 0,
  };
}

export async function vacuumDatabase(): Promise<void> {
  const db = await getDb();
  await db.execAsync('PRAGMA incremental_vacuum; VACUUM;');
}

export async function generateId(prefix = 'id'): Promise<string> {
  const bytes = await Crypto.getRandomBytesAsync(12);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export async function loadProfile(): Promise<LocalProfile> {
  if (cachedProfile) return cachedProfile;

  const [rawDeviceId, rawFp, rawTok, rawName, storedUrl] = await Promise.all([
    SecureStore.getItemAsync(SECURE_KEYS.deviceId, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.fingerprint, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.authToken, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.displayName, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.serverUrl, SECURE_STORE_OPTIONS),
  ]);

  let deviceId = rawDeviceId;
  if (!deviceId) {
    deviceId = await generateId('dev');
    await SecureStore.setItemAsync(SECURE_KEYS.deviceId, deviceId, SECURE_STORE_OPTIONS);
  }

  const envDefault = process.env.EXPO_PUBLIC_SERVER_URL ?? DEFAULT_SERVER_URL;
  const profile: LocalProfile = {
    deviceId,
    fingerprint: rawFp ?? '',
    authToken: rawTok ?? '',
    displayName: rawName ?? 'You',
    serverUrl: storedUrl && storedUrl.trim().length > 0 ? storedUrl : envDefault,
  };
  cachedProfile = profile;
  return profile;
}

export async function saveProfileField(
  field: Exclude<keyof typeof SECURE_KEYS, 'dbKeyHex'>,
  value: string,
): Promise<void> {
  const key = SECURE_KEYS[field];
  if (value.length === 0) {
    await SecureStore.deleteItemAsync(key, SECURE_STORE_OPTIONS);
  } else {
    await SecureStore.setItemAsync(key, value, SECURE_STORE_OPTIONS);
  }
  if (cachedProfile) {
    if (field === 'deviceId') cachedProfile = { ...cachedProfile, deviceId: value };
    if (field === 'authToken') cachedProfile = { ...cachedProfile, authToken: value };
    if (field === 'displayName') cachedProfile = { ...cachedProfile, displayName: value };
    if (field === 'serverUrl') cachedProfile = { ...cachedProfile, serverUrl: value };
    if (field === 'fingerprint') cachedProfile = { ...cachedProfile, fingerprint: value };
  }
  if (field === 'turnUsername' || field === 'turnCredential') {
    cachedTurn = null;
  }
  if (field === 'registrationSecret') {
    cachedRegSecret = value.trim();
  }
}

export async function loadRegistrationSecret(): Promise<string> {
  if (cachedRegSecret !== null) return cachedRegSecret;
  const raw = await SecureStore.getItemAsync(SECURE_KEYS.registrationSecret, SECURE_STORE_OPTIONS);
  cachedRegSecret = (raw ?? '').trim();
  return cachedRegSecret;
}

export async function loadTurnCredentials(): Promise<{ username: string; credential: string }> {
  if (cachedTurn) return cachedTurn;
  const [username, credential] = await Promise.all([
    SecureStore.getItemAsync(SECURE_KEYS.turnUsername, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.turnCredential, SECURE_STORE_OPTIONS),
  ]);
  cachedTurn = {
    username: (username ?? '').trim(),
    credential: (credential ?? '').trim(),
  };
  return cachedTurn;
}

export async function saveTurnCredentials(username: string, credential: string): Promise<void> {
  await Promise.all([
    saveProfileField('turnUsername', username.trim()),
    saveProfileField('turnCredential', credential.trim()),
  ]);
  cachedTurn = { username: username.trim(), credential: credential.trim() };
}

export async function loadSettings(): Promise<AppSettings> {
  if (cachedSettings) return cachedSettings;
  const db = await getDb();
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    'SELECT key, value FROM settings',
  );
  const merged: AppSettings = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    if (row.key === 'screenshotProtection') merged.screenshotProtection = row.value === 'true';
    if (row.key === 'readReceipts') merged.readReceipts = row.value === 'true';
    if (row.key === 'typingIndicator') merged.typingIndicator = row.value === 'true';
  }
  cachedSettings = merged;
  return merged;
}

export async function saveSetting<K extends keyof AppSettings>(
  key: K,
  value: AppSettings[K],
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, String(value)],
  );
  if (cachedSettings) {
    cachedSettings = { ...cachedSettings, [key]: value };
  }
}

interface RawPeerRow {
  device_id: string;
  display_name: string;
  safety_number: string;
  paired_at: number;
  last_seen_at: number | null;
  conversation_id: string | null;
  ecdh_public_jwk: string | null;
  ecdsa_public_jwk: string | null;
  fingerprint: string | null;
  verified: number;
  key_changed: number;
  previous_fingerprint: string | null;
}

function mapPeer(row: RawPeerRow): PairedPeer {
  return {
    deviceId: row.device_id,
    displayName: row.display_name,
    safetyNumber: row.safety_number,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
    conversationId: row.conversation_id ?? null,
    ecdhPublicJwk: row.ecdh_public_jwk ?? null,
    ecdsaPublicJwk: row.ecdsa_public_jwk ?? null,
    fingerprint: row.fingerprint ?? null,
    verified: row.verified === 1,
    keyChanged: row.key_changed === 1,
    previousFingerprint: row.previous_fingerprint ?? null,
  };
}

export async function getPrimaryPeer(): Promise<PairedPeer | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<RawPeerRow>(
    'SELECT * FROM paired_peers ORDER BY paired_at DESC LIMIT 1',
  );
  return row ? mapPeer(row) : null;
}

/**
 * 1.4 Key-pinned peer upsert.
 * If an existing peer's fingerprint changes, it DOES NOT overwrite stored keys;
 * instead it sets key_changed=1 and stores previous_fingerprint so UI warns the user.
 */
export async function upsertPeer(
  peer: PairedPeer,
  allowKeyRotation = false,
): Promise<{ peer: PairedPeer; keyChanged: boolean }> {
  const db = await getDb();
  const existing = await db.getFirstAsync<RawPeerRow>(
    'SELECT * FROM paired_peers WHERE device_id = ?',
    [peer.deviceId],
  );

  if (existing && !allowKeyRotation) {
    const keyMismatch =
      Boolean(existing.fingerprint && peer.fingerprint && existing.fingerprint !== peer.fingerprint) ||
      Boolean(existing.ecdh_public_jwk && peer.ecdhPublicJwk && existing.ecdh_public_jwk !== peer.ecdhPublicJwk) ||
      Boolean(existing.ecdsa_public_jwk && peer.ecdsaPublicJwk && existing.ecdsa_public_jwk !== peer.ecdsaPublicJwk);

    if (keyMismatch) {
      await db.runAsync(
        'UPDATE paired_peers SET key_changed = 1, verified = 0, previous_fingerprint = COALESCE(previous_fingerprint, fingerprint) WHERE device_id = ?',
        [peer.deviceId],
      );
      const updated = await db.getFirstAsync<RawPeerRow>(
        'SELECT * FROM paired_peers WHERE device_id = ?',
        [peer.deviceId],
      );
      return { peer: updated ? mapPeer(updated) : mapPeer(existing), keyChanged: true };
    }

    await db.runAsync(
      `UPDATE paired_peers SET
         last_seen_at = COALESCE(?, last_seen_at),
         conversation_id = COALESCE(?, conversation_id)
       WHERE device_id = ?`,
      [peer.lastSeenAt, peer.conversationId, peer.deviceId],
    );
    const updated = await db.getFirstAsync<RawPeerRow>(
      'SELECT * FROM paired_peers WHERE device_id = ?',
      [peer.deviceId],
    );
    return { peer: updated ? mapPeer(updated) : mapPeer(existing), keyChanged: false };
  }

  await db.runAsync(
    `INSERT INTO paired_peers (
       device_id, display_name, safety_number, paired_at, last_seen_at,
       conversation_id, ecdh_public_jwk, ecdsa_public_jwk, fingerprint,
       verified, key_changed, previous_fingerprint
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
     ON CONFLICT(device_id) DO UPDATE SET
       display_name = excluded.display_name,
       safety_number = excluded.safety_number,
       last_seen_at = excluded.last_seen_at,
       conversation_id = COALESCE(excluded.conversation_id, paired_peers.conversation_id),
       ecdh_public_jwk = excluded.ecdh_public_jwk,
       ecdsa_public_jwk = excluded.ecdsa_public_jwk,
       fingerprint = excluded.fingerprint,
       verified = excluded.verified,
       key_changed = 0,
       previous_fingerprint = NULL`,
    [
      peer.deviceId,
      peer.displayName,
      peer.safetyNumber,
      peer.pairedAt,
      peer.lastSeenAt,
      peer.conversationId,
      peer.ecdhPublicJwk,
      peer.ecdsaPublicJwk,
      peer.fingerprint,
      peer.verified ? 1 : 0,
    ],
  );
  const saved = await db.getFirstAsync<RawPeerRow>(
    'SELECT * FROM paired_peers WHERE device_id = ?',
    [peer.deviceId],
  );
  return { peer: saved ? mapPeer(saved) : peer, keyChanged: false };
}

export async function clearPeers(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM paired_peers');
}

interface RawMessageRow {
  id: string;
  peer_id: string;
  sender_id: string;
  direction: 'sent' | 'received';
  text: string;
  reply_to_id: string | null;
  reply_preview: string | null;
  media_id: string | null;
  media_kind: MediaKind | null;
  media_ref_json: string | null;
  media_state: MediaState | null;
  status: StoredMessage['status'];
  read_receipt_sent: number;
  edited_at: number | null;
  starred: number;
  created_at: number;
}

function mapMsg(r: RawMessageRow): StoredMessage {
  return {
    id: r.id,
    peerId: r.peer_id,
    senderId: r.sender_id,
    direction: r.direction,
    text: r.text,
    replyToId: r.reply_to_id,
    replyPreview: r.reply_preview,
    mediaId: r.media_id,
    mediaKind: r.media_kind ?? null,
    mediaRefJson: r.media_ref_json ?? null,
    mediaState: r.media_state ?? (r.media_id ? 'done' : 'none'),
    status: r.status,
    readReceiptSent: r.read_receipt_sent === 1,
    editedAt: r.edited_at ?? null,
    starred: r.starred === 1,
    createdAt: r.created_at,
  };
}

/**
 * 1.8 Cursor-paginated message query (no hard 150-message ceiling).
 */
export async function listMessagesPage(
  peerId: string,
  options: { limit?: number; beforeCreatedAt?: number; beforeId?: string } = {},
): Promise<{ items: StoredMessage[]; hasMore: boolean }> {
  const db = await getDb();
  const limit = Math.max(1, Math.min(200, options.limit ?? 80));
  let rows: RawMessageRow[];

  if (options.beforeCreatedAt !== undefined && options.beforeId) {
    rows = await db.getAllAsync<RawMessageRow>(
      `SELECT * FROM messages
       WHERE peer_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [peerId, options.beforeCreatedAt, options.beforeCreatedAt, options.beforeId, limit + 1],
    );
  } else {
    rows = await db.getAllAsync<RawMessageRow>(
      `SELECT * FROM messages
       WHERE peer_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [peerId, limit + 1],
    );
  }

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  slice.reverse();
  return { items: slice.map(mapMsg), hasMore };
}

export async function listMessages(peerId: string, limit = 150): Promise<StoredMessage[]> {
  const page = await listMessagesPage(peerId, { limit });
  return page.items;
}

/**
 * 1.8 Full-database starred query (never limited to recent 150 slice).
 */
export async function listStarredMessages(peerId: string, limit = 500): Promise<StoredMessage[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<RawMessageRow>(
    `SELECT * FROM messages
     WHERE peer_id = ? AND starred = 1
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
    [peerId, limit],
  );
  return rows.map(mapMsg);
}

export async function getMessageById(id: string): Promise<StoredMessage | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<RawMessageRow>('SELECT * FROM messages WHERE id = ?', [id]);
  return row ? mapMsg(row) : null;
}

export async function listPendingOutgoingMessages(peerId: string): Promise<StoredMessage[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<RawMessageRow>(
    "SELECT * FROM messages WHERE peer_id = ? AND direction = 'sent' AND status IN ('pending','failed') ORDER BY created_at ASC LIMIT 40",
    [peerId],
  );
  return rows.map(mapMsg);
}

export async function getMessageMeta(
  id: string,
): Promise<{ senderId: string; mediaId: string | null } | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ sender_id: string; media_id: string | null }>(
    'SELECT sender_id, media_id FROM messages WHERE id = ?',
    [id],
  );
  if (!row) return null;
  return { senderId: row.sender_id, mediaId: row.media_id };
}

/**
 * 1.6 Respects tombstones (never resurrects deleted messages) and applies buffered out-of-order edits.
 */
export async function saveMessage(msg: StoredMessage): Promise<boolean> {
  const db = await getDb();
  const tomb = await db.getFirstAsync<{ message_id: string }>(
    'SELECT message_id FROM tombstones WHERE message_id = ?',
    [msg.id],
  );
  if (tomb) return false;

  const pendingEdit = await db.getFirstAsync<{ sender_id: string; text: string; edited_at: number }>(
    'SELECT sender_id, text, edited_at FROM pending_edits WHERE message_id = ?',
    [msg.id],
  );

  let text = msg.text;
  let editedAt = msg.editedAt ?? null;
  if (pendingEdit && pendingEdit.sender_id === msg.senderId && pendingEdit.edited_at >= (editedAt ?? 0)) {
    text = pendingEdit.text;
    editedAt = pendingEdit.edited_at;
    await db.runAsync('DELETE FROM pending_edits WHERE message_id = ?', [msg.id]);
  }

  const res = await db.runAsync(
    `INSERT INTO messages (
      id, peer_id, sender_id, direction, text, reply_to_id, reply_preview,
      media_id, media_kind, media_ref_json, media_state, status, read_receipt_sent,
      edited_at, starred, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      text = CASE
        WHEN messages.edited_at IS NOT NULL AND (excluded.edited_at IS NULL OR excluded.edited_at < messages.edited_at)
        THEN messages.text
        ELSE excluded.text
      END,
      media_id = COALESCE(excluded.media_id, messages.media_id),
      media_kind = COALESCE(excluded.media_kind, messages.media_kind),
      media_ref_json = COALESCE(excluded.media_ref_json, messages.media_ref_json),
      media_state = CASE
        WHEN excluded.media_state = 'done' THEN 'done'
        WHEN messages.media_state = 'done' THEN 'done'
        ELSE excluded.media_state
      END,
      edited_at = CASE
        WHEN excluded.edited_at IS NOT NULL AND (messages.edited_at IS NULL OR excluded.edited_at > messages.edited_at)
        THEN excluded.edited_at
        ELSE messages.edited_at
      END,
      starred = MAX(messages.starred, excluded.starred),
      status = CASE
        WHEN excluded.status = 'read' THEN 'read'
        WHEN excluded.status = 'delivered' AND messages.status != 'read' THEN 'delivered'
        WHEN excluded.status = 'sent' AND messages.status NOT IN ('read','delivered') THEN 'sent'
        WHEN excluded.status = 'failed' AND messages.status IN ('pending','failed') THEN 'failed'
        ELSE messages.status
      END
    WHERE messages.sender_id = excluded.sender_id`,
    [
      msg.id,
      msg.peerId,
      msg.senderId,
      msg.direction,
      text,
      msg.replyToId,
      msg.replyPreview,
      msg.mediaId,
      msg.mediaKind ?? null,
      msg.mediaRefJson ?? null,
      msg.mediaState ?? (msg.mediaId ? 'done' : 'none'),
      msg.status,
      msg.readReceiptSent ? 1 : 0,
      editedAt,
      msg.starred ? 1 : 0,
      msg.createdAt,
    ],
  );
  return (res.changes ?? 0) > 0;
}

export async function updateMessageMediaState(
  id: string,
  mediaState: MediaState,
  mediaId?: string | null,
): Promise<void> {
  const db = await getDb();
  if (mediaId !== undefined) {
    await db.runAsync('UPDATE messages SET media_state = ?, media_id = ? WHERE id = ?', [
      mediaState,
      mediaId,
      id,
    ]);
  } else {
    await db.runAsync('UPDATE messages SET media_state = ? WHERE id = ?', [mediaState, id]);
  }
}

/**
 * 1.7 Monotonic receipt status update.
 * When `expectedPeerId` is provided (remote receipt), strictly restricts to sent messages for that peer
 * and NEVER allows downgrading status to 'pending'/'failed'.
 */
export async function updateMessageStatus(
  id: string,
  status: StoredMessage['status'],
  expectedPeerId?: string,
): Promise<void> {
  const db = await getDb();
  if (expectedPeerId) {
    if (status === 'read') {
      await db.runAsync(
        "UPDATE messages SET status = 'read' WHERE id = ? AND peer_id = ? AND direction = 'sent'",
        [id, expectedPeerId],
      );
    } else if (status === 'delivered') {
      await db.runAsync(
        "UPDATE messages SET status = 'delivered' WHERE id = ? AND peer_id = ? AND direction = 'sent' AND status != 'read'",
        [id, expectedPeerId],
      );
    }
    return;
  }

  if (status === 'read') {
    await db.runAsync('UPDATE messages SET status = ? WHERE id = ?', ['read', id]);
  } else if (status === 'delivered') {
    await db.runAsync("UPDATE messages SET status = 'delivered' WHERE id = ? AND status != 'read'", [id]);
  } else if (status === 'sent') {
    await db.runAsync(
      "UPDATE messages SET status = 'sent' WHERE id = ? AND status NOT IN ('read','delivered')",
      [id],
    );
  } else if (status === 'failed') {
    await db.runAsync(
      "UPDATE messages SET status = 'failed' WHERE id = ? AND status IN ('pending','failed')",
      [id],
    );
  } else {
    await db.runAsync(
      "UPDATE messages SET status = 'pending' WHERE id = ? AND status IN ('pending','failed')",
      [id],
    );
  }
}

export async function markMessagesReadLocally(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  const placeholders = ids.map(() => '?').join(',');
  await db.runAsync(
    `UPDATE messages SET status = 'read' WHERE id IN (${placeholders}) AND direction = 'received' AND status != 'read'`,
    ids,
  );
}

export async function markReadReceiptsSent(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  const placeholders = ids.map(() => '?').join(',');
  await db.runAsync(
    `UPDATE messages SET read_receipt_sent = 1, status = 'read' WHERE id IN (${placeholders}) AND direction = 'received'`,
    ids,
  );
}

export async function listPendingReadReceiptIds(peerId: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: string }>(
    "SELECT id FROM messages WHERE peer_id = ? AND direction = 'received' AND read_receipt_sent = 0 ORDER BY created_at ASC LIMIT 200",
    [peerId],
  );
  return rows.map((r) => r.id);
}

export async function updateMessageText(
  id: string,
  text: string,
  editedAt: number,
): Promise<boolean> {
  const db = await getDb();
  const res = await db.runAsync(
    'UPDATE messages SET text = ?, edited_at = ? WHERE id = ? AND (edited_at IS NULL OR edited_at <= ?)',
    [text, editedAt, id, editedAt],
  );
  if ((res.changes ?? 0) > 0) {
    await db.runAsync('UPDATE messages SET reply_preview = ? WHERE reply_to_id = ?', [
      text.slice(0, 60),
      id,
    ]);
    return true;
  }
  return false;
}

export async function savePendingEdit(
  messageId: string,
  senderId: string,
  text: string,
  editedAt: number,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO pending_edits (message_id, sender_id, text, edited_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       text = CASE WHEN excluded.edited_at >= pending_edits.edited_at THEN excluded.text ELSE pending_edits.text END,
       edited_at = MAX(pending_edits.edited_at, excluded.edited_at)`,
    [messageId, senderId, text, editedAt],
  );
}

export async function isMessageTombstoned(messageId: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ message_id: string }>(
    'SELECT message_id FROM tombstones WHERE message_id = ?',
    [messageId],
  );
  return Boolean(row);
}

export async function saveTombstone(
  messageId: string,
  peerId: string,
  senderId: string,
  deletedAt: number,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT INTO tombstones (message_id, peer_id, sender_id, deleted_at) VALUES (?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING',
    [messageId, peerId, senderId, deletedAt],
  );
}

export async function saveQuarantinedEnvelope(
  envelopeId: string,
  senderId: string,
  reason: string,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT INTO quarantine (envelope_id, sender_id, reason, received_at) VALUES (?, ?, ?, ?) ON CONFLICT(envelope_id) DO NOTHING',
    [envelopeId, senderId, reason, Date.now()],
  );
}

export async function toggleMessageStar(id: string, starred: boolean): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE messages SET starred = ? WHERE id = ?', [starred ? 1 : 0, id]);
}

export async function deleteMessageById(
  id: string,
  removeVaultMedia = true,
  recordTombstone?: { peerId: string; senderId: string; deletedAt?: number },
): Promise<{ deleted: boolean; deletedMedia: boolean }> {
  const db = await getDb();
  if (recordTombstone) {
    await saveTombstone(id, recordTombstone.peerId, recordTombstone.senderId, recordTombstone.deletedAt ?? Date.now());
  }
  const row = await db.getFirstAsync<{ media_id: string | null }>(
    'SELECT media_id FROM messages WHERE id = ?',
    [id],
  );
  if (!row) return { deleted: false, deletedMedia: false };

  await db.runAsync('DELETE FROM messages WHERE id = ?', [id]);
  await db.runAsync("UPDATE messages SET reply_preview = 'Deleted message' WHERE reply_to_id = ?", [id]);

  let deletedMedia = false;
  if (removeVaultMedia && row.media_id) {
    const refRow = await db.getFirstAsync<{ c: number }>(
      'SELECT COUNT(*) as c FROM messages WHERE media_id = ?',
      [row.media_id],
    );
    if ((refRow?.c ?? 0) === 0) {
      await db.runAsync('DELETE FROM media_items WHERE uri = ?', [row.media_id]);
      await deleteVaultFile(row.media_id);
      deletedMedia = true;
    }
  }
  return { deleted: true, deletedMedia };
}

export async function clearAllMessages(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM messages');
  await db.runAsync('DELETE FROM outbox');
  await db.execAsync('PRAGMA incremental_vacuum;');
}

// --- 1.6 Persistent Outbox (edits, deletes, read receipts) ---

export async function enqueueOutbox(entry: Omit<OutboxEntry, 'attempts' | 'nextRetryAt' | 'createdAt'>): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  await db.runAsync(
    `INSERT INTO outbox (id, kind, peer_id, target_id, payload_json, attempts, next_retry_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       payload_json = excluded.payload_json,
       next_retry_at = excluded.next_retry_at`,
    [entry.id, entry.kind, entry.peerId, entry.targetId, entry.payloadJson, now, now],
  );
}

export async function listDueOutbox(limit = 40): Promise<OutboxEntry[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    kind: OutboxEntry['kind'];
    peer_id: string;
    target_id: string;
    payload_json: string;
    attempts: number;
    next_retry_at: number;
    created_at: number;
  }>(
    'SELECT * FROM outbox WHERE next_retry_at <= ? ORDER BY created_at ASC LIMIT ?',
    [Date.now(), limit],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    peerId: r.peer_id,
    targetId: r.target_id,
    payloadJson: r.payload_json,
    attempts: r.attempts,
    nextRetryAt: r.next_retry_at,
    createdAt: r.created_at,
  }));
}

export async function markOutboxDone(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM outbox WHERE id = ?', [id]);
}

export async function bumpOutboxAttempt(id: string, attempts: number): Promise<void> {
  const db = await getDb();
  const delayMs = Math.min(5 * 60 * 1000, 3000 * Math.pow(2, Math.min(attempts, 7)));
  await db.runAsync(
    'UPDATE outbox SET attempts = ?, next_retry_at = ? WHERE id = ?',
    [attempts + 1, Date.now() + delayMs, id],
  );
}

// --- Vault Media Items ---

export async function listMediaItems(): Promise<StoredMediaItem[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    kind: MediaKind;
    uri: string;
    title: string;
    mime_type: string;
    size_bytes: number;
    saved: number;
    favourite: number;
    source: StoredMediaItem['source'];
    direction: MediaDirection;
    encrypted: number;
    created_at: number;
  }>('SELECT * FROM media_items ORDER BY created_at DESC');

  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    uri: r.uri,
    title: r.title,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
    saved: r.saved === 1,
    favourite: r.favourite === 1,
    source: r.source,
    direction: r.direction || 'local',
    encrypted: r.encrypted === 1,
    createdAt: r.created_at,
  }));
}

export async function listUnencryptedMediaItems(offset = 0, limit = 50): Promise<StoredMediaItem[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    kind: MediaKind;
    uri: string;
    title: string;
    mime_type: string;
    size_bytes: number;
    saved: number;
    favourite: number;
    source: StoredMediaItem['source'];
    direction: MediaDirection;
    encrypted: number;
    created_at: number;
  }>('SELECT * FROM media_items WHERE encrypted = 0 ORDER BY created_at ASC LIMIT ? OFFSET ?', [limit, offset]);

  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    uri: r.uri,
    title: r.title,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
    saved: r.saved === 1,
    favourite: r.favourite === 1,
    source: r.source,
    direction: r.direction || 'local',
    encrypted: false,
    createdAt: r.created_at,
  }));
}

export async function markMediaItemEncrypted(id: string, newUri: string, oldUri: string, sizeBytes: number): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      'UPDATE media_items SET uri = ?, encrypted = 1, size_bytes = ? WHERE id = ?',
      [newUri, sizeBytes, id],
    );
    await db.runAsync('UPDATE messages SET media_id = ? WHERE media_id = ?', [newUri, oldUri]);
  });
}

export async function saveMediaItem(item: StoredMediaItem): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO media_items (
      id, kind, uri, title, mime_type, size_bytes, saved, favourite, source, direction, encrypted, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      saved = excluded.saved,
      favourite = excluded.favourite,
      title = excluded.title,
      direction = excluded.direction,
      encrypted = MAX(media_items.encrypted, excluded.encrypted)`,
    [
      item.id,
      item.kind,
      item.uri,
      item.title,
      item.mimeType,
      item.sizeBytes,
      item.saved ? 1 : 0,
      item.favourite ? 1 : 0,
      item.source,
      item.direction,
      item.encrypted ? 1 : 0,
      item.createdAt,
    ],
  );
}

export async function toggleMediaFlag(
  id: string,
  flag: 'saved' | 'favourite',
  value: boolean,
): Promise<void> {
  const db = await getDb();
  const col = flag === 'saved' ? 'saved' : 'favourite';
  await db.runAsync(`UPDATE media_items SET ${col} = ? WHERE id = ?`, [value ? 1 : 0, id]);
}

export async function deleteMediaItem(id: string): Promise<void> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ uri: string }>('SELECT uri FROM media_items WHERE id = ?', [id]);
  await db.runAsync('DELETE FROM media_items WHERE id = ?', [id]);
  if (row?.uri) {
    await deleteVaultFile(row.uri);
  }
}

export async function listCalls(): Promise<StoredCall[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    peer_id: string;
    peer_name: string;
    kind: 'audio' | 'video';
    direction: CallDirection;
    status: CallStatus;
    duration_sec: number;
    created_at: number;
  }>('SELECT * FROM calls ORDER BY created_at DESC');

  return rows.map((r) => ({
    id: r.id,
    peerId: r.peer_id,
    peerName: r.peer_name,
    kind: r.kind,
    direction: r.direction,
    status: r.status,
    durationSec: r.duration_sec,
    createdAt: r.created_at,
  }));
}

export async function saveCall(call: StoredCall): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO calls (id, peer_id, peer_name, kind, direction, status, duration_sec, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      call.id,
      call.peerId,
      call.peerName,
      call.kind,
      call.direction,
      call.status,
      call.durationSec,
      call.createdAt,
    ],
  );
}
