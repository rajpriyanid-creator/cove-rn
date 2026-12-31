// Local-first encrypted IndexedDB Vault.
// All sensitive keys remain non-extractable CryptoKeys inside IndexedDB.
// All media blobs and thumbnails are AES-256-GCM encrypted at rest with the device vault master key.

import {
  bytesToBase64,
  base64ToBytes,
  decryptBackupWithPassphrase,
  decryptBytesWithKey,
  encryptBackupWithPassphrase,
  encryptBytesWithKey,
  generateDeviceKeys,
  generateVaultMasterKey,
  type DeviceKeyPair,
} from '../crypto/e2ee';
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type CallRecord,
  type ImportErrorRecord,
  type ImportRecord,
  type LocalMessage,
  type LocalProfile,
  type MediaItem,
  type PairedDevice,
  type TransferJob,
} from './types';

const DB_VERSION = 1;

function getProfileNamespace(): string {
  if (typeof window === 'undefined') return 'default';
  const params = new URLSearchParams(window.location.search);
  const profile = params.get('profile')?.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  return profile || 'default';
}

export function getDbName(): string {
  const ns = getProfileNamespace();
  return ns === 'default' ? 'cove_vault_v1' : `cove_vault_v1_${ns}`;
}

interface EncryptedBlobRecord {
  id: string; // mediaId
  mimeType: string;
  ciphertext: ArrayBuffer;
  iv: Uint8Array;
  sizeBytes: number;
  updatedAt: number;
}

class CoveVaultDb {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private masterKeyCache: CryptoKey | null = null;
  private deviceKeysCache: DeviceKeyPair | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(getDbName(), DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('peers')) db.createObjectStore('peers', { keyPath: 'deviceId' });
        if (!db.objectStoreNames.contains('messages')) {
          const ms = db.createObjectStore('messages', { keyPath: 'id' });
          ms.createIndex('conversationId', 'conversationId', { unique: false });
          ms.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('media_items')) {
          const md = db.createObjectStore('media_items', { keyPath: 'id' });
          md.createIndex('contentHash', 'contentHash', { unique: false });
          md.createIndex('category', 'category', { unique: false });
          md.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('media_blobs')) db.createObjectStore('media_blobs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('media_thumbs')) db.createObjectStore('media_thumbs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('transfers')) db.createObjectStore('transfers', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('calls')) db.createObjectStore('calls', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('imports')) db.createObjectStore('imports', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('import_errors')) db.createObjectStore('import_errors', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbPromise;
  }

  private async getOne<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  private async putOne<T>(store: string, value: T): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  private async deleteOne(store: string, key: IDBValidKey): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  private async getAll<T>(store: string): Promise<T[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result as T[]);
      req.onerror = () => reject(req.error);
    });
  }

  private async clearStore(store: string): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getMasterKey(): Promise<CryptoKey> {
    if (this.masterKeyCache) return this.masterKeyCache;
    const rec = await this.getOne<{ key: string; value: CryptoKey }>('meta', 'vault_master_key');
    if (rec?.value) {
      this.masterKeyCache = rec.value;
      return rec.value;
    }
    const created = await generateVaultMasterKey();
    await this.putOne('meta', { key: 'vault_master_key', value: created });
    this.masterKeyCache = created;
    return created;
  }

  async getOrCreateDeviceKeys(): Promise<DeviceKeyPair> {
    if (this.deviceKeysCache) return this.deviceKeysCache;
    const rec = await this.getOne<{ key: string; value: DeviceKeyPair }>('meta', 'device_keys');
    if (rec?.value?.ecdhPrivateKey && rec?.value?.ecdsaPrivateKey) {
      this.deviceKeysCache = rec.value;
      return rec.value;
    }
    const created = await generateDeviceKeys();
    await this.putOne('meta', { key: 'device_keys', value: created });
    this.deviceKeysCache = created;
    return created;
  }

  async getProfile(): Promise<LocalProfile | null> {
    const rec = await this.getOne<{ key: string; value: LocalProfile }>('meta', 'profile');
    return rec?.value ?? null;
  }

  async saveProfile(profile: LocalProfile): Promise<void> {
    await this.putOne('meta', { key: 'profile', value: profile });
  }

  async getSettings(): Promise<AppSettings> {
    const rec = await this.getOne<{ key: string; value: Partial<AppSettings> }>('meta', 'settings');
    return { ...DEFAULT_SETTINGS, ...(rec?.value ?? {}) };
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    await this.putOne('meta', { key: 'settings', value: settings });
  }

  // Peers
  async getPeers(): Promise<PairedDevice[]> {
    return this.getAll<PairedDevice>('peers');
  }

  async savePeer(peer: PairedDevice): Promise<void> {
    await this.putOne('peers', peer);
  }

  async deletePeer(deviceId: string): Promise<void> {
    await this.deleteOne('peers', deviceId);
  }

  // Messages
  async getMessages(conversationId?: string): Promise<LocalMessage[]> {
    const all = await this.getAll<LocalMessage>('messages');
    const filtered = conversationId ? all.filter((m) => m.conversationId === conversationId) : all;
    return filtered.sort((a, b) => a.createdAt - b.createdAt);
  }

  async saveMessage(msg: LocalMessage): Promise<void> {
    await this.putOne('messages', msg);
  }

  async getMessage(id: string): Promise<LocalMessage | undefined> {
    return this.getOne<LocalMessage>('messages', id);
  }

  async deleteMessage(id: string): Promise<void> {
    await this.deleteOne('messages', id);
  }

  async clearMessages(): Promise<void> {
    await this.clearStore('messages');
  }

  // Media metadata
  async getMediaItems(): Promise<MediaItem[]> {
    const all = await this.getAll<MediaItem>('media_items');
    return all.sort((a, b) => (b.originalTimestamp ?? b.createdAt) - (a.originalTimestamp ?? a.createdAt));
  }

  async getMediaItem(id: string): Promise<MediaItem | undefined> {
    return this.getOne<MediaItem>('media_items', id);
  }

  async findMediaByHash(contentHash: string): Promise<MediaItem | undefined> {
    const all = await this.getAll<MediaItem>('media_items');
    return all.find((item) => item.contentHash === contentHash);
  }

  async saveMediaItem(item: MediaItem): Promise<void> {
    await this.putOne('media_items', item);
  }

  async deleteMediaItem(id: string): Promise<void> {
    await this.deleteOne('media_items', id);
    await this.deleteOne('media_blobs', id);
    await this.deleteOne('media_thumbs', id);
  }

  // Encrypted media binary payload (AES-256-GCM at rest)
  async putEncryptedMediaBlob(mediaId: string, mimeType: string, plainBytes: ArrayBuffer): Promise<void> {
    const key = await this.getMasterKey();
    const { ciphertext, iv } = await encryptBytesWithKey(key, plainBytes);
    const rec: EncryptedBlobRecord = {
      id: mediaId,
      mimeType,
      ciphertext,
      iv,
      sizeBytes: ciphertext.byteLength,
      updatedAt: Date.now(),
    };
    await this.putOne('media_blobs', rec);
  }

  async getDecryptedMediaBlob(mediaId: string): Promise<{ bytes: ArrayBuffer; mimeType: string } | null> {
    const rec = await this.getOne<EncryptedBlobRecord>('media_blobs', mediaId);
    if (!rec) return null;
    const key = await this.getMasterKey();
    const bytes = await decryptBytesWithKey(key, rec.ciphertext, rec.iv);
    return { bytes, mimeType: rec.mimeType };
  }

  async deleteMediaBlobOnly(mediaId: string): Promise<void> {
    await this.deleteOne('media_blobs', mediaId);
  }

  // Encrypted thumbnails
  async putEncryptedThumb(mediaId: string, mimeType: string, plainBytes: ArrayBuffer): Promise<void> {
    const key = await this.getMasterKey();
    const { ciphertext, iv } = await encryptBytesWithKey(key, plainBytes);
    const rec: EncryptedBlobRecord = {
      id: mediaId,
      mimeType,
      ciphertext,
      iv,
      sizeBytes: ciphertext.byteLength,
      updatedAt: Date.now(),
    };
    await this.putOne('media_thumbs', rec);
  }

  async getDecryptedThumb(mediaId: string): Promise<{ bytes: ArrayBuffer; mimeType: string } | null> {
    const rec = await this.getOne<EncryptedBlobRecord>('media_thumbs', mediaId);
    if (!rec) return null;
    const key = await this.getMasterKey();
    const bytes = await decryptBytesWithKey(key, rec.ciphertext, rec.iv);
    return { bytes, mimeType: rec.mimeType };
  }

  // Transfers
  async getTransfers(): Promise<TransferJob[]> {
    const all = await this.getAll<TransferJob>('transfers');
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async saveTransfer(job: TransferJob): Promise<void> {
    await this.putOne('transfers', job);
  }

  async deleteTransfer(id: string): Promise<void> {
    await this.deleteOne('transfers', id);
  }

  // Calls
  async getCalls(): Promise<CallRecord[]> {
    const all = await this.getAll<CallRecord>('calls');
    return all.sort((a, b) => b.startedAt - a.startedAt);
  }

  async saveCall(call: CallRecord): Promise<void> {
    await this.putOne('calls', call);
  }

  // Imports
  async getImports(): Promise<ImportRecord[]> {
    const all = await this.getAll<ImportRecord>('imports');
    return all.sort((a, b) => b.importedAt - a.importedAt);
  }

  async saveImport(record: ImportRecord): Promise<void> {
    await this.putOne('imports', record);
  }

  async getImportErrors(importId?: string): Promise<ImportErrorRecord[]> {
    const all = await this.getAll<ImportErrorRecord>('import_errors');
    return importId ? all.filter((e) => e.importId === importId) : all;
  }

  async saveImportError(err: ImportErrorRecord): Promise<void> {
    await this.putOne('import_errors', err);
  }

  // Storage usage breakdown
  async getStorageUsage(): Promise<{
    messagesCount: number;
    messagesBytes: number;
    mediaCount: number;
    mediaBytes: number;
    thumbCount: number;
    thumbBytes: number;
    transfersBytes: number;
    callsCount: number;
    importsCount: number;
  }> {
    const [msgs, blobs, thumbs, transfers, calls, imports] = await Promise.all([
      this.getAll<LocalMessage>('messages'),
      this.getAll<EncryptedBlobRecord>('media_blobs'),
      this.getAll<EncryptedBlobRecord>('media_thumbs'),
      this.getAll<TransferJob>('transfers'),
      this.getAll<CallRecord>('calls'),
      this.getAll<ImportRecord>('imports'),
    ]);
    const messagesBytes = new Blob([JSON.stringify(msgs)]).size;
    const mediaBytes = blobs.reduce((s, b) => s + (b.sizeBytes || b.ciphertext.byteLength), 0);
    const thumbBytes = thumbs.reduce((s, t) => s + (t.sizeBytes || t.ciphertext.byteLength), 0);
    const transfersBytes = transfers
      .filter((t) => t.status !== 'completed' && t.status !== 'cancelled')
      .reduce((s, t) => s + t.totalBytes, 0);
    return {
      messagesCount: msgs.length,
      messagesBytes,
      mediaCount: blobs.length,
      mediaBytes,
      thumbCount: thumbs.length,
      thumbBytes,
      transfersBytes,
      callsCount: calls.length,
      importsCount: imports.length,
    };
  }

  // Clear cached media blobs while retaining metadata & messages (for items with remoteRef or un-saved items)
  async clearNonSavedCache(): Promise<number> {
    const items = await this.getMediaItems();
    let freed = 0;
    for (const item of items) {
      if (!item.saved && !item.favourite && item.remoteRef) {
        const blob = await this.getOne<EncryptedBlobRecord>('media_blobs', item.id);
        if (blob) {
          freed += blob.sizeBytes;
          await this.deleteMediaBlobOnly(item.id);
          item.isLocalCached = false;
          await this.saveMediaItem(item);
        }
      }
    }
    return freed;
  }

  // Clear conversation history (optionally keeping Vault media)
  async clearLocalConversationData(): Promise<void> {
    await this.clearStore('messages');
    await this.clearStore('calls');
    await this.clearStore('transfers');
  }

  // Encrypted local backup export
  async exportEncryptedBackup(passphrase: string, includeMedia: boolean): Promise<string> {
    const [profile, peers, messages, mediaItems, calls, imports, settings] = await Promise.all([
      this.getProfile(),
      this.getPeers(),
      this.getMessages(),
      this.getMediaItems(),
      this.getCalls(),
      this.getImports(),
      this.getSettings(),
    ]);

    const mediaBlobs: Record<string, { mimeType: string; dataB64: string }> = {};
    const mediaThumbs: Record<string, { mimeType: string; dataB64: string }> = {};

    if (includeMedia) {
      for (const item of mediaItems) {
        const dec = await this.getDecryptedMediaBlob(item.id);
        if (dec && dec.bytes.byteLength <= 15 * 1024 * 1024) {
          mediaBlobs[item.id] = {
            mimeType: dec.mimeType,
            dataB64: bytesToBase64(new Uint8Array(dec.bytes)),
          };
        }
        const th = await this.getDecryptedThumb(item.id);
        if (th) {
          mediaThumbs[item.id] = {
            mimeType: th.mimeType,
            dataB64: bytesToBase64(new Uint8Array(th.bytes)),
          };
        }
      }
    }

    const payload = JSON.stringify({
      format: 'cove-encrypted-backup',
      schemaVersion: 1,
      exportedAt: Date.now(),
      profileSummary: profile ? { displayName: profile.displayName, avatarColor: profile.avatarColor } : null,
      peers,
      messages,
      mediaItems,
      mediaBlobs,
      mediaThumbs,
      calls,
      imports,
      settings,
    });

    const encrypted = await encryptBackupWithPassphrase(payload, passphrase);
    return JSON.stringify(encrypted, null, 2);
  }

  async restoreEncryptedBackup(backupJson: string, passphrase: string): Promise<{
    restoredMessages: number;
    restoredMedia: number;
    restoredCalls: number;
  }> {
    const bundle = JSON.parse(backupJson);
    const plain = await decryptBackupWithPassphrase(bundle, passphrase);
    const data = JSON.parse(plain) as {
      format: string;
      messages?: LocalMessage[];
      mediaItems?: MediaItem[];
      mediaBlobs?: Record<string, { mimeType: string; dataB64: string }>;
      mediaThumbs?: Record<string, { mimeType: string; dataB64: string }>;
      calls?: CallRecord[];
      imports?: ImportRecord[];
      settings?: AppSettings;
    };
    if (data.format !== 'cove-encrypted-backup') {
      throw new Error('Invalid Cove backup file');
    }

    let restoredMessages = 0;
    for (const msg of data.messages ?? []) {
      await this.saveMessage(msg);
      restoredMessages += 1;
    }

    let restoredMedia = 0;
    for (const item of data.mediaItems ?? []) {
      const b = data.mediaBlobs?.[item.id];
      if (b) {
        const bytes = base64ToBytes(b.dataB64);
        await this.putEncryptedMediaBlob(item.id, b.mimeType, bytes.buffer as ArrayBuffer);
        item.isLocalCached = true;
      }
      const th = data.mediaThumbs?.[item.id];
      if (th) {
        const tBytes = base64ToBytes(th.dataB64);
        await this.putEncryptedThumb(item.id, th.mimeType, tBytes.buffer as ArrayBuffer);
        item.hasThumbnail = true;
      }
      await this.saveMediaItem(item);
      restoredMedia += 1;
    }

    let restoredCalls = 0;
    for (const c of data.calls ?? []) {
      await this.saveCall(c);
      restoredCalls += 1;
    }
    for (const imp of data.imports ?? []) {
      await this.saveImport(imp);
    }
    if (data.settings) {
      await this.saveSettings(data.settings);
    }
    return { restoredMessages, restoredMedia, restoredCalls };
  }

  // Real encrypted storage self-test (writes, reads, verifies, cleans up)
  async runStorageSelfTest(): Promise<{ ok: boolean; durationMs: number }> {
    const t0 = performance.now();
    const testId = '__selftest_encrypted_blob__';
    const sample = new TextEncoder().encode('Cove AES-256-GCM at-rest vault verification');
    await this.putEncryptedMediaBlob(testId, 'text/plain', sample.buffer);
    const rawRec = await this.getOne<EncryptedBlobRecord>('media_blobs', testId);
    if (!rawRec) throw new Error('Encrypted blob missing');
    // Confirm stored bytes are NOT plaintext
    const storedText = new TextDecoder().decode(new Uint8Array(rawRec.ciphertext));
    if (storedText.includes('Cove AES-256-GCM')) {
      throw new Error('Blob was stored in plaintext!');
    }
    const dec = await this.getDecryptedMediaBlob(testId);
    if (!dec || new TextDecoder().decode(new Uint8Array(dec.bytes)) !== 'Cove AES-256-GCM at-rest vault verification') {
      throw new Error('Decrypted blob mismatch');
    }
    await this.deleteOne('media_blobs', testId);
    return { ok: true, durationMs: Math.round(performance.now() - t0) };
  }
}

export const vaultDb = new CoveVaultDb();
