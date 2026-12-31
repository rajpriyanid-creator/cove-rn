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
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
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
  turnUsername: 'cove_turn_username',
  turnCredential: 'cove_turn_credential',
} as const;

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let cachedCipherVersion = 'unavailable';
let cachedCipherActive = false;

async function getOrCreateDbKeyHex(): Promise<string> {
  let keyHex = await SecureStore.getItemAsync(SECURE_KEYS.dbKeyHex, SECURE_STORE_OPTIONS);
  if (!keyHex || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    const bytes = await Crypto.getRandomBytesAsync(32);
    keyHex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    await SecureStore.setItemAsync(SECURE_KEYS.dbKeyHex, keyHex, SECURE_STORE_OPTIONS);
  }
  return keyHex;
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
          cachedCipherVersion = 'Standard SQLite';
        }
      } catch {
        cachedCipherActive = false;
        cachedCipherVersion = 'Standard SQLite';
      }

      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
        PRAGMA foreign_keys = ON;
        PRAGMA auto_vacuum = INCREMENTAL;
      `);

      if (cachedCipherActive) {
        await db.execAsync('PRAGMA cipher_memory_security = ON;');
      }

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
          fingerprint TEXT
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
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_peer_time
          ON messages(peer_id, created_at ASC);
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
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_media_created_at
          ON media_items(created_at DESC);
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

      // Safe schema upgrades for existing v1.0 / v1.1 installs
      for (const stmt of [
        'ALTER TABLE paired_peers ADD COLUMN conversation_id TEXT;',
        'ALTER TABLE paired_peers ADD COLUMN ecdh_public_jwk TEXT;',
        'ALTER TABLE paired_peers ADD COLUMN ecdsa_public_jwk TEXT;',
        'ALTER TABLE paired_peers ADD COLUMN fingerprint TEXT;',
        'ALTER TABLE messages ADD COLUMN media_kind TEXT;',
        "ALTER TABLE media_items ADD COLUMN direction TEXT NOT NULL DEFAULT 'local';",
      ]) {
        await db.execAsync(stmt).catch(() => {});
      }

      return db;
    })();
  }
  return dbPromise;
}

export async function getStorageSecurityStatus(): Promise<StorageSecurityStatus> {
  const db = await getDb();
  const [msgRow, mediaRow, callRow, keyExists] = await Promise.all([
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM messages'),
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM media_items'),
    db.getFirstAsync<{ c: number }>('SELECT COUNT(*) as c FROM calls'),
    SecureStore.getItemAsync(SECURE_KEYS.dbKeyHex, SECURE_STORE_OPTIONS),
  ]);
  return {
    cipherActive: cachedCipherActive,
    cipherVersion: cachedCipherVersion,
    keyInKeystore: Boolean(keyExists),
    secureDelete: true,
    messageCount: msgRow?.c ?? 0,
    mediaCount: mediaRow?.c ?? 0,
    callCount: callRow?.c ?? 0,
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
  let deviceId = await SecureStore.getItemAsync(SECURE_KEYS.deviceId, SECURE_STORE_OPTIONS);
  if (!deviceId) {
    deviceId = await generateId('dev');
    await SecureStore.setItemAsync(SECURE_KEYS.deviceId, deviceId, SECURE_STORE_OPTIONS);
  }

  const fingerprint =
    (await SecureStore.getItemAsync(SECURE_KEYS.fingerprint, SECURE_STORE_OPTIONS)) ?? '';
  const authToken =
    (await SecureStore.getItemAsync(SECURE_KEYS.authToken, SECURE_STORE_OPTIONS)) ?? '';
  const displayName =
    (await SecureStore.getItemAsync(SECURE_KEYS.displayName, SECURE_STORE_OPTIONS)) ?? 'You';
  const envDefault = process.env.EXPO_PUBLIC_SERVER_URL ?? DEFAULT_SERVER_URL;
  const storedUrl = await SecureStore.getItemAsync(SECURE_KEYS.serverUrl, SECURE_STORE_OPTIONS);
  const serverUrl = storedUrl && storedUrl.trim().length > 0 ? storedUrl : envDefault;

  return { deviceId, authToken, displayName, serverUrl, fingerprint };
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
}

export async function loadTurnCredentials(): Promise<{ username: string; credential: string }> {
  const [username, credential] = await Promise.all([
    SecureStore.getItemAsync(SECURE_KEYS.turnUsername, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.turnCredential, SECURE_STORE_OPTIONS),
  ]);
  return {
    username: (username ?? '').trim(),
    credential: (credential ?? '').trim(),
  };
}

export async function saveTurnCredentials(username: string, credential: string): Promise<void> {
  await Promise.all([
    saveProfileField('turnUsername', username.trim()),
    saveProfileField('turnCredential', credential.trim()),
  ]);
}

export async function loadSettings(): Promise<AppSettings> {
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
}

export async function getPrimaryPeer(): Promise<PairedPeer | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{
    device_id: string;
    display_name: string;
    safety_number: string;
    paired_at: number;
    last_seen_at: number | null;
    conversation_id: string | null;
    ecdh_public_jwk: string | null;
    ecdsa_public_jwk: string | null;
    fingerprint: string | null;
  }>('SELECT * FROM paired_peers ORDER BY paired_at DESC LIMIT 1');
  if (!row) return null;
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
  };
}

export async function upsertPeer(peer: PairedPeer): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO paired_peers (
       device_id, display_name, safety_number, paired_at, last_seen_at,
       conversation_id, ecdh_public_jwk, ecdsa_public_jwk, fingerprint
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       display_name = excluded.display_name,
       safety_number = excluded.safety_number,
       last_seen_at = excluded.last_seen_at,
       conversation_id = COALESCE(excluded.conversation_id, paired_peers.conversation_id),
       ecdh_public_jwk = COALESCE(excluded.ecdh_public_jwk, paired_peers.ecdh_public_jwk),
       ecdsa_public_jwk = COALESCE(excluded.ecdsa_public_jwk, paired_peers.ecdsa_public_jwk),
       fingerprint = COALESCE(excluded.fingerprint, paired_peers.fingerprint)`,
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
    ],
  );
}

export async function clearPeers(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM paired_peers');
}

const STATUS_RANK: Record<StoredMessage['status'], number> = {
  failed: 0,
  pending: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

export async function listMessages(peerId: string): Promise<StoredMessage[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    peer_id: string;
    sender_id: string;
    direction: 'sent' | 'received';
    text: string;
    reply_to_id: string | null;
    reply_preview: string | null;
    media_id: string | null;
    media_kind: MediaKind | null;
    status: StoredMessage['status'];
    created_at: number;
  }>('SELECT * FROM messages WHERE peer_id = ? ORDER BY created_at ASC', [peerId]);

  return rows.map((r) => ({
    id: r.id,
    peerId: r.peer_id,
    senderId: r.sender_id,
    direction: r.direction,
    text: r.text,
    replyToId: r.reply_to_id,
    replyPreview: r.reply_preview,
    mediaId: r.media_id,
    mediaKind: r.media_kind ?? null,
    status: r.status,
    createdAt: r.created_at,
  }));
}

export async function listPendingOutgoingMessages(peerId: string): Promise<StoredMessage[]> {
  const all = await listMessages(peerId);
  return all.filter((m) => m.direction === 'sent' && (m.status === 'pending' || m.status === 'failed'));
}

export async function saveMessage(msg: StoredMessage): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO messages (
      id, peer_id, sender_id, direction, text, reply_to_id, reply_preview, media_id, media_kind, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      text = excluded.text,
      media_id = COALESCE(excluded.media_id, messages.media_id),
      media_kind = COALESCE(excluded.media_kind, messages.media_kind),
      status = CASE
        WHEN excluded.status = 'read' THEN 'read'
        WHEN excluded.status = 'delivered' AND messages.status NOT IN ('read') THEN 'delivered'
        WHEN excluded.status = 'sent' AND messages.status NOT IN ('read', 'delivered') THEN 'sent'
        ELSE messages.status
      END`,
    [
      msg.id,
      msg.peerId,
      msg.senderId,
      msg.direction,
      msg.text,
      msg.replyToId,
      msg.replyPreview,
      msg.mediaId,
      msg.mediaKind ?? null,
      msg.status,
      msg.createdAt,
    ],
  );
}

export async function updateMessageStatus(
  id: string,
  status: StoredMessage['status'],
): Promise<void> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ status: StoredMessage['status'] }>(
    'SELECT status FROM messages WHERE id = ?',
    [id],
  );
  if (!row) return;
  if (STATUS_RANK[status] <= STATUS_RANK[row.status] && status !== 'failed') return;
  await db.runAsync('UPDATE messages SET status = ? WHERE id = ?', [status, id]);
}

export async function clearAllMessages(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM messages');
  await db.execAsync('PRAGMA incremental_vacuum;');
}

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
    createdAt: r.created_at,
  }));
}

export async function saveMediaItem(item: StoredMediaItem): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO media_items (
      id, kind, uri, title, mime_type, size_bytes, saved, favourite, source, direction, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      saved = excluded.saved,
      favourite = excluded.favourite,
      title = excluded.title,
      direction = excluded.direction`,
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
