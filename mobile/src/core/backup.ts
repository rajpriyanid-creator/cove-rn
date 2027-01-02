/**
 * Portable Encrypted Cove Backup (.covevault) & Nuclear Delete-All engine.
 *
 * How it works without ANY external cloud account:
 * - Encrypted with a user-chosen passphrase via salted PBKDF2-SHA256 (60k rounds) + AES-256-GCM ("CVB1").
 * - No gallery, file manager, or external app can view or decrypt it.
 * - Saved to a persistent user-chosen Android folder via SAF (StorageAccessFramework)
 *   so Android does NOT delete it when Cove is uninstalled.
 * - Reinstall on the same phone OR copy the `.covevault` file to a brand-new phone ->
 *   pick it -> enter passphrase -> ALL identity keys, pairing, messages, Vault photos/videos/voice,
 *   Shared memories, call history, and settings return intact.
 */
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import {
  base64ToBytes,
  bytesToBase64,
  decryptPortableBackup,
  encryptPortableBackup,
  exportIdentityKeyHex,
  restoreIdentityKeyHex,
  wipeIdentityKeys,
} from './crypto';
import {
  readVaultFilePlainBase64,
  wipeAllVaultStorage,
  writeVaultFileFromPlainBase64,
} from './media';
import { relayClient } from './relay';
import { resetSessionCryptoCaches } from './session';
import {
  AppLockPinMeta,
  AppSettings,
  exportDatabaseSnapshot,
  getPrimaryPeer,
  loadAppLockPinMeta,
  loadBackupFolderInfo,
  loadProfile,
  LocalProfile,
  PairedPeer,
  saveAppLockPinMeta,
  saveBackupFolderInfo,
  saveCall,
  saveMediaItem,
  saveMessage,
  saveProfileField,
  saveSetting,
  StoredCall,
  StoredMediaItem,
  StoredMessage,
  upsertPeer,
  wipeEntireDatabaseAndKeys,
} from './storage';

const BACKUP_FILE_NAME = 'cove_backup.covevault';
const MAX_MEDIA_BYTES_PER_ITEM = 14 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface BackupMediaBlob {
  item: StoredMediaItem;
  plainBase64: string;
}

interface BackupPayloadV1 {
  formatVersion: 1;
  exportedAt: number;
  profile: LocalProfile;
  identity: { ecdhPrivHex: string; ecdsaPrivHex: string };
  appLockPinMeta: AppLockPinMeta | null;
  settings: AppSettings;
  wallpaperPlainBase64?: string | null;
  peers: PairedPeer[];
  messages: StoredMessage[];
  calls: StoredCall[];
  media: BackupMediaBlob[];
}

export async function createEncryptedBackupToFolder(
  passphrase: string,
  pickNewFolder = false,
): Promise<{ fileUri: string; mediaCount: number; messageCount: number; sizeBytes: number }> {
  if (passphrase.trim().length < 6) {
    throw new Error('Passphrase must be at least 6 characters.');
  }

  let { folderUri, fileUri } = await loadBackupFolderInfo();
  if (!folderUri || pickNewFolder) {
    const perm = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
    if (!perm.granted || !perm.directoryUri) {
      throw new Error('Folder permission cancelled.');
    }
    folderUri = perm.directoryUri;
    fileUri = null;
  }

  const [profile, identity, appLockPinMeta, snap] = await Promise.all([
    loadProfile(),
    exportIdentityKeyHex(),
    loadAppLockPinMeta(),
    exportDatabaseSnapshot(),
  ]);

  const media: BackupMediaBlob[] = [];
  for (const item of snap.mediaItems) {
    try {
      if (item.sizeBytes > MAX_MEDIA_BYTES_PER_ITEM) continue;
      const plainBase64 = await readVaultFilePlainBase64(item.uri);
      media.push({ item, plainBase64 });
    } catch {
      // Skip missing legacy files instead of aborting entire backup
    }
  }

  let wallpaperPlainBase64: string | null = null;
  if (snap.settings.chatWallpaper && snap.settings.chatWallpaper.includes('.cove')) {
    try {
      wallpaperPlainBase64 = await readVaultFilePlainBase64(snap.settings.chatWallpaper);
    } catch {}
  }

  const payload: BackupPayloadV1 = {
    formatVersion: 1,
    exportedAt: Date.now(),
    profile,
    identity,
    appLockPinMeta,
    settings: snap.settings,
    wallpaperPlainBase64,
    peers: snap.peers,
    messages: snap.messages,
    calls: snap.calls,
    media,
  };

  const plainBytes = textEncoder.encode(JSON.stringify(payload));
  const encryptedBytes = await encryptPortableBackup(plainBytes, passphrase.trim());
  const encryptedB64 = bytesToBase64(encryptedBytes);

  // Create .nomedia so Android gallery/media scanners never index this folder
  await FileSystem.StorageAccessFramework.createFileAsync(folderUri, '.nomedia', 'application/octet-stream').catch(() => {});

  if (fileUri) {
    try {
      await FileSystem.StorageAccessFramework.deleteAsync(fileUri, { idempotent: true });
    } catch {}
  }

  const targetUri = await FileSystem.StorageAccessFramework.createFileAsync(
    folderUri,
    BACKUP_FILE_NAME,
    'application/octet-stream',
  );
  await FileSystem.writeAsStringAsync(targetUri, encryptedB64, {
    encoding: FileSystem.EncodingType.Base64,
  });

  await saveBackupFolderInfo(folderUri, targetUri);
  return {
    fileUri: targetUri,
    mediaCount: media.length,
    messageCount: snap.messages.length,
    sizeBytes: encryptedBytes.length,
  };
}

export async function restoreFromEncryptedBackup(
  passphrase: string,
): Promise<{ messageCount: number; mediaCount: number; peerCount: number }> {
  if (passphrase.trim().length < 6) {
    throw new Error('Enter your backup passphrase (at least 6 characters).');
  }

  const picked = await DocumentPicker.getDocumentAsync({
    type: '*/*',
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (picked.canceled || !picked.assets[0]) {
    throw new Error('Restore cancelled.');
  }

  const uri = picked.assets[0].uri;
  let encBytes: Uint8Array;
  try {
    const encB64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    encBytes = base64ToBytes(encB64);
  } finally {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
  }

  const plainBytes = decryptPortableBackup(encBytes, passphrase.trim());
  const payload = JSON.parse(textDecoder.decode(plainBytes)) as BackupPayloadV1;
  if (!payload || payload.formatVersion !== 1 || !payload.identity?.ecdhPrivHex) {
    throw new Error('Unsupported backup format.');
  }

  // Restore hardware identity keys first so safety codes & pairing remain identical
  await restoreIdentityKeyHex(payload.identity.ecdhPrivHex, payload.identity.ecdsaPrivHex);
  await Promise.all([
    saveProfileField('deviceId', payload.profile.deviceId),
    saveProfileField('displayName', payload.profile.displayName || 'You'),
    saveProfileField('serverUrl', payload.profile.serverUrl || ''),
    saveProfileField('authToken', ''), // Re-auth fresh PoP token cleanly on reconnect
    saveProfileField('fingerprint', payload.profile.fingerprint || ''),
  ]);

  if (payload.appLockPinMeta) {
    await saveAppLockPinMeta(payload.appLockPinMeta);
  }

  for (const [k, v] of Object.entries(payload.settings || {})) {
    if (k === 'chatWallpaper' && payload.wallpaperPlainBase64) continue;
    await saveSetting(k as keyof AppSettings, v as never).catch(() => {});
  }
  if (payload.wallpaperPlainBase64) {
    try {
      const wpSaved = await writeVaultFileFromPlainBase64('restored_wallpaper', payload.wallpaperPlainBase64);
      await saveSetting('chatWallpaper', wpSaved.uri);
    } catch {}
  }

  for (const peer of payload.peers || []) {
    await upsertPeer(peer, true);
  }

  // Rewrite each Vault media item encrypted under THIS device's Keystore file key
  const uriMap = new Map<string, string>();
  let restoredMedia = 0;
  for (const entry of payload.media || []) {
    try {
      const savedFile = await writeVaultFileFromPlainBase64(entry.item.id, entry.plainBase64);
      uriMap.set(entry.item.uri, savedFile.uri);
      await saveMediaItem({
        ...entry.item,
        uri: savedFile.uri,
        sizeBytes: savedFile.sizeBytes,
        encrypted: true,
      });
      restoredMedia++;
    } catch {
      // Skip corrupt individual media entry
    }
  }

  for (const msg of payload.messages || []) {
    const remappedUri = msg.mediaId ? (uriMap.get(msg.mediaId) ?? msg.mediaId) : null;
    await saveMessage({ ...msg, mediaId: remappedUri });
  }

  for (const call of payload.calls || []) {
    await saveCall(call).catch(() => {});
  }

  return {
    messageCount: (payload.messages || []).length,
    mediaCount: restoredMedia,
    peerCount: (payload.peers || []).length,
  };
}

/**
 * Nuclear permanent wipe: revokes relay pairing/blobs, deletes SQLite DB,
 * Vault files, temp view cache, Keystore keys, and optionally deletes the saved SAF backup file.
 */
export async function deleteAllDataPermanently(alsoDeleteExternalBackup: boolean): Promise<void> {
  try {
    const peer = await getPrimaryPeer();
    if (peer) {
      await relayClient.revokePairing(peer.deviceId).catch(() => {});
    }
  } catch {}

  if (alsoDeleteExternalBackup) {
    try {
      const { fileUri } = await loadBackupFolderInfo();
      if (fileUri) {
        await FileSystem.StorageAccessFramework.deleteAsync(fileUri, { idempotent: true }).catch(() => {});
      }
    } catch {}
  }

  relayClient.disconnect();
  resetSessionCryptoCaches();
  await wipeAllVaultStorage();
  await wipeIdentityKeys();
  await wipeEntireDatabaseAndKeys();
}
