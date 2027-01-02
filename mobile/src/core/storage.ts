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
  customNickname?: string | null;
  avatarUri?: string | null;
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
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'opened' | 'failed';
  readReceiptSent?: boolean;
  openedAt?: number | null;
  editedAt: number | null;
  starred: boolean;
  reactionsJson?: string | null;
  pinned?: boolean;
  pinnedAt?: number | null;
  isMoment?: boolean;
  expiresAt?: number | null;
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
  isMoment?: boolean;
  expiresAt?: number | null;
  isSharedMemory?: boolean;
  messageId?: string | null;
  openedAt?: number | null;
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
  kind: 'edit' | 'delete' | 'receipt' | 'reaction' | 'pin' | 'profile' | 'memory' | 'revoke';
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
  showLastSeen: boolean;
  appLockEnabled: boolean;
  appLockTimeoutSec: number;
  appLockBiometric: boolean;
  chatWallpaper: string;
  muteMessagesUntil: number;
  muteCallsUntil: number;
}

export interface AppLockPinMeta {
  saltHex: string;
  hashHex: string;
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
  showLastSeen: true,
  appLockEnabled: false,
  appLockTimeoutSec: 60,
  appLockBiometric: true,
  chatWallpaper: '',
  muteMessagesUntil: 0,
  muteCallsUntil: 0,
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
  appLockPin: 'cove_app_lock_pin_v1',
  backupFolderUri: 'cove_backup_folder_uri',
  backupFileUri: 'cove_backup_file_uri',
} as const;

const CURRENT_SCHEMA_VERSION = 4;

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let cachedCipherVersion = 'unavailable';
let cachedCipherActive = false;

let cachedProfile: LocalProfile | null = null;
let cachedSettings: AppSettings | null = null;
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
      PRAGMA user_version = 2;
    `);
  }

  if (currentVersion < 3) {
    // Phase 4 feature columns (reactions, pins, 24h moments, shared memories, nickname/avatar)
    await addColumnIfMissing(db, 'paired_peers', 'custom_nickname', 'TEXT');
    await addColumnIfMissing(db, 'paired_peers', 'avatar_uri', 'TEXT');

    await addColumnIfMissing(db, 'messages', 'reactions_json', 'TEXT');
    await addColumnIfMissing(db, 'messages', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'messages', 'pinned_at', 'INTEGER');
    await addColumnIfMissing(db, 'messages', 'is_moment', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'messages', 'expires_at', 'INTEGER');

    await addColumnIfMissing(db, 'media_items', 'is_moment', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'media_items', 'expires_at', 'INTEGER');
    await addColumnIfMissing(db, 'media_items', 'is_shared_memory', 'INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, 'media_items', 'message_id', 'TEXT');

    await db.execAsync(`
      CREATE INDEX IF NOT EXISTS idx_messages_peer_pinned
        ON messages(peer_id, pinned, pinned_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_expires
        ON messages(expires_at);
      CREATE INDEX IF NOT EXISTS idx_media_expires
        ON media_items(expires_at);
      CREATE INDEX IF NOT EXISTS idx_media_memory
        ON media_items(is_shared_memory, created_at DESC);
      PRAGMA user_version = 3;
    `);
  }

  if (currentVersion < 4) {
    // Part 2 (Snapchat-style tap-to-view): track opened_at; mark pre-existing media as already opened
    await addColumnIfMissing(db, 'messages', 'opened_at', 'INTEGER');
    await addColumnIfMissing(db, 'media_items', 'opened_at', 'INTEGER');
    await db.execAsync(`
      UPDATE messages SET opened_at = created_at
        WHERE media_id IS NOT NULL AND opened_at IS NULL;
      UPDATE media_items SET opened_at = created_at
        WHERE opened_at IS NULL;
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

export async function loadBackupFolderInfo(): Promise<{ folderUri: string | null; fileUri: string | null }> {
  const [folderUri, fileUri] = await Promise.all([
    SecureStore.getItemAsync(SECURE_KEYS.backupFolderUri, SECURE_STORE_OPTIONS),
    SecureStore.getItemAsync(SECURE_KEYS.backupFileUri, SECURE_STORE_OPTIONS),
  ]);
  return { folderUri: folderUri || null, fileUri: fileUri || null };
}

export async function saveBackupFolderInfo(folderUri: string | null, fileUri: string | null): Promise<void> {
  if (folderUri) await SecureStore.setItemAsync(SECURE_KEYS.backupFolderUri, folderUri, SECURE_STORE_OPTIONS);
  else await SecureStore.deleteItemAsync(SECURE_KEYS.backupFolderUri, SECURE_STORE_OPTIONS).catch(() => {});
  if (fileUri) await SecureStore.setItemAsync(SECURE_KEYS.backupFileUri, fileUri, SECURE_STORE_OPTIONS);
  else await SecureStore.deleteItemAsync(SECURE_KEYS.backupFileUri, SECURE_STORE_OPTIONS).catch(() => {});
}

export async function exportDatabaseSnapshot(): Promise<{
  peers: PairedPeer[];
  messages: StoredMessage[];
  mediaItems: StoredMediaItem[];
  calls: StoredCall[];
  settings: AppSettings;
}> {
  const db = await getDb();
  const [peerRows, msgRows, mediaRows, callRows, settings] = await Promise.all([
    db.getAllAsync<RawPeerRow>('SELECT * FROM paired_peers'),
    db.getAllAsync<RawMessageRow>('SELECT * FROM messages ORDER BY created_at ASC'),
    db.getAllAsync<{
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
      is_moment: number;
      expires_at: number | null;
      is_shared_memory: number;
      message_id: string | null;
      created_at: number;
    }>('SELECT * FROM media_items ORDER BY created_at ASC'),
    db.getAllAsync<{
      id: string;
      peer_id: string;
      peer_name: string;
      kind: 'audio' | 'video';
      direction: CallDirection;
      status: CallStatus;
      duration_sec: number;
      created_at: number;
    }>('SELECT * FROM calls ORDER BY created_at ASC'),
    loadSettings(),
  ]);

  return {
    peers: peerRows.map(mapPeer),
    messages: msgRows.map(mapMsg),
    mediaItems: mediaRows.map((r) => ({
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
      isMoment: r.is_moment === 1,
      expiresAt: r.expires_at ?? null,
      isSharedMemory: r.is_shared_memory === 1,
      messageId: r.message_id ?? null,
      createdAt: r.created_at,
    })),
    calls: callRows.map((r) => ({
      id: r.id,
      peerId: r.peer_id,
      peerName: r.peer_name,
      kind: r.kind,
      direction: r.direction,
      status: r.status,
      durationSec: r.duration_sec,
      createdAt: r.created_at,
    })),
    settings,
  };
}

export async function wipeEntireDatabaseAndKeys(): Promise<void> {
  try {
    const db = await getDb();
    await db.execAsync(`
      DELETE FROM messages;
      DELETE FROM media_items;
      DELETE FROM calls;
      DELETE FROM paired_peers;
      DELETE FROM settings;
      DELETE FROM outbox;
      DELETE FROM tombstones;
      DELETE FROM pending_edits;
      DELETE FROM quarantine;
      VACUUM;
    `);
    await db.closeAsync().catch(() => {});
  } catch {
    // Continue wiping keys even if DB was already closed/corrupt
  }
  dbPromise = null;
  cachedProfile = null;
  cachedSettings = null;
  cachedRegSecret = null;
  cachedDbKeyExists = null;
  await SQLite.deleteDatabaseAsync('cove_encrypted.db').catch(() => {});
  for (const key of Object.values(SECURE_KEYS)) {
    await SecureStore.deleteItemAsync(key, SECURE_STORE_OPTIONS).catch(() => {});
  }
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

export async function loadAppLockPinMeta(): Promise<AppLockPinMeta | null> {
  const raw = await SecureStore.getItemAsync(SECURE_KEYS.appLockPin, SECURE_STORE_OPTIONS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AppLockPinMeta;
    if (parsed?.saltHex && parsed?.hashHex) return parsed;
    return null;
  } catch {
    return null;
  }
}

export async function saveAppLockPinMeta(meta: AppLockPinMeta | null): Promise<void> {
  if (!meta) {
    await SecureStore.deleteItemAsync(SECURE_KEYS.appLockPin, SECURE_STORE_OPTIONS);
  } else {
    await SecureStore.setItemAsync(SECURE_KEYS.appLockPin, JSON.stringify(meta), SECURE_STORE_OPTIONS);
  }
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
    if (row.key === 'showLastSeen') merged.showLastSeen = row.value === 'true';
    if (row.key === 'appLockEnabled') merged.appLockEnabled = row.value === 'true';
    if (row.key === 'appLockTimeoutSec') merged.appLockTimeoutSec = Number(row.value) || 0;
    if (row.key === 'appLockBiometric') merged.appLockBiometric = row.value === 'true';
    if (row.key === 'chatWallpaper') merged.chatWallpaper = row.value;
    if (row.key === 'muteMessagesUntil') merged.muteMessagesUntil = Number(row.value) || 0;
    if (row.key === 'muteCallsUntil') merged.muteCallsUntil = Number(row.value) || 0;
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

export async function getDraftState(
  peerId: string,
): Promise<{ text: string; replyToId: string | null }> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM settings WHERE key = ?',
    [`draft_${peerId}`],
  );
  if (!row?.value) return { text: '', replyToId: null };
  try {
    const parsed = JSON.parse(row.value) as { text?: string; replyToId?: string | null };
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      replyToId: typeof parsed.replyToId === 'string' ? parsed.replyToId : null,
    };
  } catch {
    return { text: '', replyToId: null };
  }
}

export async function saveDraftState(
  peerId: string,
  text: string,
  replyToId: string | null,
): Promise<void> {
  const db = await getDb();
  const key = `draft_${peerId}`;
  if (!text.trim() && !replyToId) {
    await db.runAsync('DELETE FROM settings WHERE key = ?', [key]);
    return;
  }
  await db.runAsync(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, JSON.stringify({ text, replyToId })],
  );
}

interface RawPeerRow {
  device_id: string;
  display_name: string;
  custom_nickname: string | null;
  avatar_uri: string | null;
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
    displayName: row.custom_nickname || row.display_name,
    customNickname: row.custom_nickname ?? null,
    avatarUri: row.avatar_uri ?? null,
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

export async function updatePeerProfile(
  deviceId: string,
  nickname: string | null,
  avatarUri?: string | null,
): Promise<void> {
  const db = await getDb();
  if (avatarUri !== undefined) {
    await db.runAsync(
      'UPDATE paired_peers SET custom_nickname = ?, avatar_uri = ? WHERE device_id = ?',
      [nickname ? nickname.trim().slice(0, 40) : null, avatarUri, deviceId],
    );
  } else {
    await db.runAsync('UPDATE paired_peers SET custom_nickname = ? WHERE device_id = ?', [
      nickname ? nickname.trim().slice(0, 40) : null,
      deviceId,
    ]);
  }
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
  opened_at: number | null;
  edited_at: number | null;
  starred: number;
  reactions_json: string | null;
  pinned: number;
  pinned_at: number | null;
  is_moment: number;
  expires_at: number | null;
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
    openedAt: r.opened_at ?? null,
    editedAt: r.edited_at ?? null,
    starred: r.starred === 1,
    reactionsJson: r.reactions_json ?? null,
    pinned: r.pinned === 1,
    pinnedAt: r.pinned_at ?? null,
    isMoment: r.is_moment === 1,
    expiresAt: r.expires_at ?? null,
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
  const limit = Math.max(1, Math.min(1000, options.limit ?? 80));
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
      opened_at, edited_at, starred, reactions_json, pinned, pinned_at, is_moment, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      opened_at = COALESCE(messages.opened_at, excluded.opened_at),
      edited_at = CASE
        WHEN excluded.edited_at IS NOT NULL AND (messages.edited_at IS NULL OR excluded.edited_at > messages.edited_at)
        THEN excluded.edited_at
        ELSE messages.edited_at
      END,
      starred = MAX(messages.starred, excluded.starred),
      is_moment = MAX(messages.is_moment, excluded.is_moment),
      expires_at = COALESCE(messages.expires_at, excluded.expires_at),
      status = CASE
        WHEN excluded.status = 'opened' THEN 'opened'
        WHEN excluded.status = 'read' AND messages.status != 'opened' THEN 'read'
        WHEN excluded.status = 'delivered' AND messages.status NOT IN ('read','opened') THEN 'delivered'
        WHEN excluded.status = 'sent' AND messages.status NOT IN ('read','delivered','opened') THEN 'sent'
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
      msg.openedAt ?? null,
      editedAt,
      msg.starred ? 1 : 0,
      msg.reactionsJson ?? null,
      msg.pinned ? 1 : 0,
      msg.pinnedAt ?? null,
      msg.isMoment ? 1 : 0,
      msg.expiresAt ?? null,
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
export async function markMessageOpened(
  messageId?: string | null,
  mediaUri?: string | null,
  openedAt = Date.now(),
): Promise<void> {
  const db = await getDb();
  if (messageId) {
    await db.runAsync(
      'UPDATE messages SET opened_at = COALESCE(opened_at, ?) WHERE id = ?',
      [openedAt, messageId],
    );
    await db.runAsync(
      'UPDATE media_items SET opened_at = COALESCE(opened_at, ?) WHERE message_id = ?',
      [openedAt, messageId],
    );
  }
  if (mediaUri) {
    await db.runAsync(
      'UPDATE messages SET opened_at = COALESCE(opened_at, ?) WHERE media_id = ?',
      [openedAt, mediaUri],
    );
    await db.runAsync(
      'UPDATE media_items SET opened_at = COALESCE(opened_at, ?) WHERE uri = ?',
      [openedAt, mediaUri],
    );
  }
}

export async function updateMessageStatus(
  id: string,
  status: StoredMessage['status'],
  expectedPeerId?: string,
): Promise<void> {
  const db = await getDb();
  if (expectedPeerId) {
    if (status === 'opened') {
      await db.runAsync(
        "UPDATE messages SET status = 'opened' WHERE id = ? AND peer_id = ? AND direction = 'sent'",
        [id, expectedPeerId],
      );
    } else if (status === 'read') {
      await db.runAsync(
        "UPDATE messages SET status = 'read' WHERE id = ? AND peer_id = ? AND direction = 'sent' AND status != 'opened'",
        [id, expectedPeerId],
      );
    } else if (status === 'delivered') {
      await db.runAsync(
        "UPDATE messages SET status = 'delivered' WHERE id = ? AND peer_id = ? AND direction = 'sent' AND status NOT IN ('read','opened')",
        [id, expectedPeerId],
      );
    }
    return;
  }

  if (status === 'opened') {
    await db.runAsync("UPDATE messages SET status = 'opened' WHERE id = ?", [id]);
  } else if (status === 'read') {
    await db.runAsync("UPDATE messages SET status = 'read' WHERE id = ? AND status != 'opened'", [id]);
  } else if (status === 'delivered') {
    await db.runAsync("UPDATE messages SET status = 'delivered' WHERE id = ? AND status NOT IN ('read','opened')", [id]);
  } else if (status === 'sent') {
    await db.runAsync(
      "UPDATE messages SET status = 'sent' WHERE id = ? AND status NOT IN ('read','delivered','opened')",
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

// --- Phase 4: Reactions, Pins (max 3), Search, Unread Position, 24h Moments ---

export function parseReactionsMap(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

export async function setMessageReaction(
  messageId: string,
  actorDeviceId: string,
  emoji: string | null,
): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ reactions_json: string | null }>(
    'SELECT reactions_json FROM messages WHERE id = ?',
    [messageId],
  );
  if (!row) return null;
  const map = parseReactionsMap(row.reactions_json);
  if (emoji && emoji.trim().length > 0) {
    map[actorDeviceId] = emoji.trim();
  } else {
    delete map[actorDeviceId];
  }
  const serialized = Object.keys(map).length > 0 ? JSON.stringify(map) : null;
  await db.runAsync('UPDATE messages SET reactions_json = ? WHERE id = ?', [serialized, messageId]);
  return serialized;
}

export async function setMessagePinned(
  messageId: string,
  peerId: string,
  pinned: boolean,
  pinnedAt = Date.now(),
): Promise<{ ok: boolean; error?: string }> {
  const db = await getDb();
  if (pinned) {
    const msg = await db.getFirstAsync<{ is_moment: number; pinned: number }>(
      'SELECT is_moment, pinned FROM messages WHERE id = ?',
      [messageId],
    );
    if (!msg) return { ok: false, error: 'Message not found' };
    if (msg.is_moment === 1) return { ok: false, error: '24-hour moments cannot be pinned.' };
    if (msg.pinned === 0) {
      const countRow = await db.getFirstAsync<{ c: number }>(
        'SELECT COUNT(*) as c FROM messages WHERE peer_id = ? AND pinned = 1',
        [peerId],
      );
      if ((countRow?.c ?? 0) >= 3) {
        return { ok: false, error: 'You can pin up to 3 messages. Unpin one first.' };
      }
    }
    await db.runAsync('UPDATE messages SET pinned = 1, pinned_at = ? WHERE id = ?', [pinnedAt, messageId]);
  } else {
    await db.runAsync('UPDATE messages SET pinned = 0, pinned_at = NULL WHERE id = ?', [messageId]);
  }
  return { ok: true };
}

export async function listPinnedMessages(peerId: string): Promise<StoredMessage[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<RawMessageRow>(
    'SELECT * FROM messages WHERE peer_id = ? AND pinned = 1 ORDER BY pinned_at DESC LIMIT 3',
    [peerId],
  );
  return rows.map(mapMsg);
}

export async function searchMessages(peerId: string, query: string, limit = 100): Promise<StoredMessage[]> {
  const q = query.trim();
  if (!q) return [];
  const db = await getDb();
  const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
  const rows = await db.getAllAsync<RawMessageRow>(
    "SELECT * FROM messages WHERE peer_id = ? AND text LIKE ? ESCAPE '\\' AND NOT (media_kind IN ('photo','video') AND opened_at IS NULL) ORDER BY created_at ASC, id ASC LIMIT ?",
    [peerId, pattern, limit],
  );
  return rows.map(mapMsg);
}

export async function getFirstUnreadMessageId(peerId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM messages WHERE peer_id = ? AND direction = 'received' AND read_receipt_sent = 0 ORDER BY created_at ASC, id ASC LIMIT 1",
    [peerId],
  );
  return row?.id ?? null;
}

export async function getUnreadCount(peerId: string): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) as c FROM messages WHERE peer_id = ? AND direction = 'received' AND read_receipt_sent = 0",
    [peerId],
  );
  return row?.c ?? 0;
}

export async function getMessageByMediaUri(uri: string): Promise<StoredMessage | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<RawMessageRow>(
    'SELECT * FROM messages WHERE media_id = ? LIMIT 1',
    [uri],
  );
  return row ? mapMsg(row) : null;
}

export async function setMediaSharedMemory(id: string, isShared: boolean): Promise<{ ok: boolean; error?: string }> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ is_moment: number }>(
    'SELECT is_moment FROM media_items WHERE id = ?',
    [id],
  );
  if (!row) return { ok: false, error: 'Media item not found' };
  if (isShared && row.is_moment === 1) {
    return { ok: false, error: '24-hour moments cannot be added to Shared memories.' };
  }
  await db.runAsync('UPDATE media_items SET is_shared_memory = ? WHERE id = ?', [
    isShared ? 1 : 0,
    id,
  ]);
  return { ok: true };
}

export async function purgeExpiredMoments(now = Date.now()): Promise<{ deletedCount: number; blobIds: string[] }> {
  const db = await getDb();
  const expiredMsgs = await db.getAllAsync<{
    id: string;
    peer_id: string;
    sender_id: string;
    media_id: string | null;
    media_ref_json: string | null;
  }>('SELECT id, peer_id, sender_id, media_id, media_ref_json FROM messages WHERE is_moment = 1 AND expires_at IS NOT NULL AND expires_at <= ?', [now]);

  const blobIds: string[] = [];
  for (const m of expiredMsgs) {
    if (m.media_ref_json) {
      try {
        const ref = JSON.parse(m.media_ref_json) as { blobId?: string };
        if (ref.blobId) blobIds.push(ref.blobId);
      } catch {}
    }
    await deleteMessageById(m.id, true, { peerId: m.peer_id, senderId: m.sender_id, deletedAt: now });
  }

  const expiredMedia = await db.getAllAsync<{ id: string; uri: string }>(
    'SELECT id, uri FROM media_items WHERE is_moment = 1 AND expires_at IS NOT NULL AND expires_at <= ?',
    [now],
  );
  for (const item of expiredMedia) {
    await db.runAsync('DELETE FROM media_items WHERE id = ?', [item.id]);
    if (item.uri) await deleteVaultFile(item.uri);
  }
  return { deletedCount: expiredMsgs.length + expiredMedia.length, blobIds };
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
    is_moment: number;
    expires_at: number | null;
    is_shared_memory: number;
    message_id: string | null;
    opened_at: number | null;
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
    isMoment: r.is_moment === 1,
    expiresAt: r.expires_at ?? null,
    isSharedMemory: r.is_shared_memory === 1,
    messageId: r.message_id ?? null,
    openedAt: r.opened_at ?? null,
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
      id, kind, uri, title, mime_type, size_bytes, saved, favourite, source, direction, encrypted,
      is_moment, expires_at, is_shared_memory, message_id, opened_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      saved = excluded.saved,
      favourite = excluded.favourite,
      title = excluded.title,
      direction = excluded.direction,
      encrypted = MAX(media_items.encrypted, excluded.encrypted),
      is_shared_memory = MAX(media_items.is_shared_memory, excluded.is_shared_memory),
      message_id = COALESCE(excluded.message_id, media_items.message_id),
      opened_at = COALESCE(media_items.opened_at, excluded.opened_at)`,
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
      item.isMoment ? 1 : 0,
      item.expiresAt ?? null,
      item.isSharedMemory ? 1 : 0,
      item.messageId ?? null,
      item.openedAt ?? null,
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
